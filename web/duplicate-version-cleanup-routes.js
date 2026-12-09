'use strict';
// Cleanup Duplicates -- thin Express handlers. The lists are lib/duplicate-version-lists.js, the removal is
// lib/duplicate-version-cleanup.js.
//
// /scan is a single, synchronous read (the page shows a plain spinner: there is no per-item progress to report).
// /remove is a real destructive batch, so it gets the same POST-starts-202/GET-.../events-subscribes SSE shape every
// other long-running write in this app uses (see web/sse-session.js). It accepts only row keys, and only keys the last
// scan listed: a request can't name a mod, a download or a path.

const express = require('express');
const dvc = require('../lib/duplicate-version-cleanup');
const bridgeClient = require('../lib/vortex-bridge-client');
const { withHealthCheckPaused } = require('../lib/health-check-pause');
const syncLib = require('../lib/vortex-sync/lib');
const { listPickableCollections } = require('../lib/missing-files-scan');
const { createSseSession } = require('./sse-session');

function createDuplicateVersionCleanupRouter(config) {
    const router = express.Router();
    const { staging, downloads } = config;
    const removeSession = createSseSession();
    // Cancel stops before the next item: the one being removed always finishes, because stopping half way through
    // would leave it half removed.
    let cancelled = false;
    let listed = new Map(); // row key -> { mod, version } of the last scan

    function requireConfigured(res) {
        if (staging && downloads) return true;
        res.status(400).json({ error: 'not-configured', message: 'Set up the staging and downloads folders under Settings first.' });
        return false;
    }

    async function requireBridge(res) {
        const available = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
        if (!available) {
            res.status(409).json({
                error: 'bridge-unavailable',
                message: 'The Vortex Bridge extension must be reachable (Vortex genuinely open) for this tool -- there is no offline equivalent.',
            });
            return false;
        }
        return true;
    }

    // Real, named picker options -- a plain filesystem read of each staged collection's own collection.json (same
    // primitive Rebuild Missing Files' own GET /collections uses), NOT Vortex's live attrs, which are frequently unset
    // and would let a raw "vortex_collection_<id>" into the picker.
    router.get('/collections', (req, res) => {
        if (!staging) return res.json({ configured: false, installed: [], workshop: [] });
        try {
            const { installed, workshop } = listPickableCollections(staging);
            res.json({ configured: true, installed, workshop });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // `collectionModIds`, when not empty, limits the lists to current mods that belong to those collections.
    router.post('/scan', async (req, res) => {
        if (!requireConfigured(res)) return;
        if (!(await requireBridge(res))) return;
        if (removeSession.isActive()) return res.status(409).json({ error: 'A cleanup is already in progress.' });
        const collectionModIds = Array.isArray(req.body?.collectionModIds) ? req.body.collectionModIds : [];
        try {
            const result = await dvc.scanForDuplicates({ collectionModIds, downloadsDir: downloads, stagingDir: staging });
            listed = new Map([...result.duplicates, ...result.older].map((r) => [r.key, { mod: r.mod, version: r.version }]));
            // The page needs what it shows and the key it sends back, nothing it could use to name something else.
            const forPage = (r) => ({ key: r.key, mod: r.mod, currentVersion: r.currentVersion, version: r.version, collections: r.collections, ticked: r.ticked, asks: r.asks });
            res.json({ duplicates: result.duplicates.map(forPage), older: result.older.map(forPage), manyProfiles: result.manyProfiles });
        } catch (e) {
            if (e.code === 'COLLECTION_NOT_FOUND') return res.status(404).json({ error: e.message });
            console.error(`[duplicate-version-cleanup-routes] /scan failed: ${e.message}`);
            res.status(500).json({ error: e.message });
        }
    });

    router.get('/remove/events', (req, res) => {
        if (!removeSession.get()) return res.status(404).end();
        const afterSeq = Number(req.headers['last-event-id'] || 0);
        removeSession.subscribe(res, { afterSeq });
    });

    router.post('/remove/cancel', (req, res) => {
        if (!removeSession.isActive()) return res.status(404).json({ error: 'No cleanup is currently running.' });
        cancelled = true;
        res.json({ ok: true });
    });

    // Body: { keys: [row key] }.
    router.post('/remove', async (req, res) => {
        if (!requireConfigured(res)) return;
        if (!(await requireBridge(res))) return;
        const keys = [...new Set((Array.isArray(req.body?.keys) ? req.body.keys : []).filter((k) => typeof k === 'string'))];
        if (keys.length === 0) return res.status(400).json({ error: 'Nothing selected to remove.' });
        if (removeSession.isActive()) return res.status(409).json({ error: 'A cleanup is already in progress.' });

        cancelled = false;
        const mine = removeSession.start({ id: `remove-${Date.now()}` });
        res.status(202).json({});
        const emit = (event) => { if (removeSession.get() === mine) removeSession.emit(event); };

        (async () => withHealthCheckPaused(async () => {
            try {
                emit({ type: 'cancellable' });
                const results = await dvc.removeRows({
                    keys, listed, downloadsDir: downloads, stagingDir: staging,
                    isCancelled: () => cancelled,
                    onStart: (label) => emit({ type: 'item-start', ...label }),
                    onPhase: (label) => emit({ type: 'item-phase', ...label }),
                    onDone: (label) => emit({ type: 'item-done', ...label }),
                });
                listed = new Map(); // what was listed has changed: scan again before removing more
                emit({ type: 'remove-complete', done: true, results, cancelled: cancelled && results.length < keys.length, totalSelected: keys.length });
            } catch (e) {
                console.error(`[duplicate-version-cleanup-routes] remove failed: ${e.message}`);
                emit({ type: 'remove-error', done: true, error: true, message: e.message });
            }
        }, { onPaused: (line) => console.log(`[duplicate-version-cleanup-routes] ${line}`), onRestoreFailed: (line) => console.warn(`[duplicate-version-cleanup-routes] ${line}`) }))();
    });

    return router;
}

module.exports = { createDuplicateVersionCleanupRouter };
