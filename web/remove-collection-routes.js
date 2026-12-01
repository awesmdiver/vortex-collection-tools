'use strict';
// Thin Express handlers for Safe Collection Removal -- all real logic lives in
// lib/remove-collection-runner.js. See TECHNICAL.md's "Safe Collection Removal" section for the
// full design writeup.

const express = require('express');
const runner = require('../lib/remove-collection-runner');
const bridgeClient = require('../lib/vortex-bridge-client');
const { withHealthCheckPaused } = require('../lib/health-check-pause');
const syncLib = require('../lib/vortex-sync/lib');
const syncLock = require('./sync-lock');
const { createSseSession } = require('./sse-session');

const REMOVAL_BUSY = 'A removal is already in progress.';
const WRITE_BUSY = 'A write to Vortex is already in progress. Wait for it to finish.';

function createRemoveCollectionRouter(config) {
    const router = express.Router();
    const { staging, downloads } = config;

    // Real SSE-streamed progress (2026-08-25, closes docs/UI-PATTERN-MAP.md's "Safe Collection
    // Removal's actual remove step" finding -- a button-label-only "Removing…" with zero real
    // feedback, the closest match in this app to the exact complaint that started the mandatory-
    // progress rule). Same 202-then-stream shape as clear-update-flags-routes.js's own /clear.
    const applySession = createSseSession();
    // True from the moment a request passes the busy checks until its session exists, so two presses can't both start.
    let starting = false;
    // This tool's own removal is running, or Vortex has not yet answered an earlier one.
    const removalBusy = () => starting || applySession.isActive() || runner.isRemovalRunning();

    // Runs one removal or retry and streams it.
    function stream(res, label, collectionModId, work, finished = () => {}) {
        const mySession = applySession.start({ id: `remove-collection-${Date.now()}` });
        res.status(202).json({});
        const emitIfCurrent = (event) => {
            if (applySession.get() === mySession) applySession.emit(event);
        };
        (async () => {
            try {
                const result = await withHealthCheckPaused(() => work((p) => emitIfCurrent({ type: 'phase', ...p })), {
                    onPaused: (message) => emitIfCurrent({ type: 'phase', message }),
                    onRestoreFailed: (message) => emitIfCurrent({ type: 'phase', message }),
                });
                finished();
                emitIfCurrent({ type: 'done', done: true, ...result });
            } catch (e) {
                finished();
                console.error(`[safe-removal] The ${label} of "${collectionModId}" stopped: ${e.message}`);
                emitIfCurrent({ type: 'error', message: e.message, done: true, error: true });
            }
        })();
    }

    router.get('/apply/events', (req, res) => {
        if (!applySession.get()) return res.status(404).end();
        const afterSeq = Number(req.headers['last-event-id'] || 0);
        applySession.subscribe(res, { afterSeq });
    });

    // Screen 1's collection grid -- reads Update Collection v2's own shared, Nexus-backed cache (see
    // remove-collection-runner.js's own getCollectionsOverview comment); never makes a network call
    // itself, so this is always instant.
    router.get('/collections', async (req, res) => {
        if (!staging) return res.json({ collections: [], configured: false, refreshing: false, checkedAt: null });
        try {
            const result = await runner.getCollectionsOverview({ staging });
            res.json({ ...result, configured: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Screen 2's review -- cross-references the chosen collection's mods against every OTHER
    // installed collection. Purely a filesystem read; never requires the Vortex Bridge.
    router.post('/review', async (req, res) => {
        if (!staging) return res.status(400).json({ error: 'Set up the staging folder under Settings first.' });
        const { collectionModId } = req.body || {};
        if (!collectionModId || typeof collectionModId !== 'string') {
            return res.status(400).json({ error: 'No collection given to review.' });
        }
        try {
            const result = await runner.reviewRemoval({ collectionModId, staging });
            res.json(result);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // The real Apply -- removes the collection itself, plus every mod the caller selected, from
    // Vortex's live state. Requires the Vortex Bridge reachable (Vortex genuinely open) -- there is
    // no state.v2 equivalent for a real remove-mods dispatch, same real constraint Update Collection
    // v2's own Apply already has.
    router.post('/apply', async (req, res) => {
        if (!staging || !downloads) return res.status(400).json({ error: 'Set up the staging and downloads folders under Settings first.' });
        const { collectionModId, selectedModIds, deleteArchives } = req.body || {};
        if (!collectionModId || typeof collectionModId !== 'string') {
            return res.status(400).json({ error: 'No collection given to remove.' });
        }
        if (selectedModIds !== undefined && !Array.isArray(selectedModIds)) {
            return res.status(400).json({ error: 'selectedModIds must be an array (or omitted).' });
        }
        if (removalBusy()) {
            console.log(`[safe-removal] Not started for "${collectionModId}": ${REMOVAL_BUSY}`);
            return res.status(409).json({ error: REMOVAL_BUSY });
        }
        starting = true;

        // BRIDGE_UNAVAILABLE is checked synchronously up front (mirroring the not-configured checks
        // above) so a caller with no Vortex open gets a normal, immediate 4xx rather than an SSE
        // session that just opens and instantly errors -- the real, possibly-slow work only starts
        // once this fast precondition is known good.
        try {
            const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
            if (!bridgeAvailable) {
                return res.status(409).json({
                    error: 'bridge-unavailable',
                    message: "The Vortex Bridge extension must be reachable (Vortex genuinely open) to remove a collection -- this real remove-mods/unlink work only exists through it, unlike this tool's read-only Review screen, which never needs it.",
                });
            }
            stream(res, 'removal', collectionModId, (onProgress) => runner.applyRemoval({
                collectionModId, staging, downloads, selectedModIds, deleteArchives, onProgress,
            }));
        } finally {
            starting = false;
        }
    });

    // Retry of a removal Vortex did not confirm. The page sends only the id it was given: what to remove is the
    // original choice, held here, so nothing new can be asked for. Gone after a restart of this tool.
    router.post('/retry', (req, res) => {
        const { retryId } = req.body || {};
        const busy = removalBusy() ? REMOVAL_BUSY : (syncLock.isLocked() || bridgeClient.isJobRunning() ? WRITE_BUSY : null);
        if (busy) {
            console.log(`[safe-removal] Retry not started: ${busy}`);
            return res.status(409).json({ error: busy });
        }
        if (!runner.hasRetry(retryId)) {
            console.log('[safe-removal] Retry not started: that removal is no longer held.');
            return res.status(410).json({ error: 'retry-gone' });
        }
        syncLock.acquire('removal-retry');
        stream(res, 'retry', retryId, (onProgress) => runner.retryRemoval({ retryId, onProgress }), () => syncLock.release());
    });

    return router;
}

module.exports = { createRemoveCollectionRouter };
