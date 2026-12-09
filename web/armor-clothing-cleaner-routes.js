'use strict';
// Thin Express handlers for the Armor & Clothing Cleaner (Step 1, the read-only list). All real logic lives in
// lib/armor-clothing-cleaner.js. Reading every plugin takes real time, so the read runs the PGPatcher /build shape:
// POST /scan starts it and answers at once, GET /scan/events streams the real "N of M plugins" count, and the page
// fetches the finished list from GET /result. Nothing here writes to Vortex. The only other things it does: open a
// mod's staging folder in Explorer, and keep the tool's own exclude list (App Data); an Exclude redraws the list
// from the last read without reading anything again.

const express = require('express');
const acc = require('../lib/armor-clothing-cleaner');
const excludeStore = require('../lib/armor-clothing-exclude-store');
const bridgeClient = require('../lib/vortex-bridge-client');
const syncLib = require('../lib/vortex-sync/lib');
const appConfig = require('../lib/app-config');
const { isPathInside } = require('../lib/path-containment');
const { openFolderInExplorer } = require('../lib/open-in-explorer');
const { createSseSession } = require('./sse-session');

const BRIDGE_MESSAGE = 'Vortex needs to be open, with the Vortex Bridge running, for this tool to read your mods.';

// deps (tests only): { gather, assemble, getBridgeHealth, openFolder, loadConfig, excludeDir }
function createArmorClothingCleanerRouter(config, deps = {}) {
    const router = express.Router();
    const { staging } = config;
    // Asked on every request, so setting the App Data folder needs no restart. null = not set yet (an empty list).
    const excludeDirOf = deps.excludeDir || (() => appConfig.resolveDataDir('armor-clothing-cleaner', null));
    const gather = deps.gather || acc.gather;
    const assemble = deps.assemble || acc.assemble;
    const getHealth = deps.getBridgeHealth || (() => bridgeClient.getBridgeHealth());
    const openFolder = deps.openFolder || openFolderInExplorer;
    const loadConfig = deps.loadConfig || (() => appConfig.loadConfig());
    const session = createSseSession();
    let lastGathered = null; // what the last read found, so an Exclude can redraw without reading again
    let lastResult = null; // the finished list; folders stay here and never go to the page

    const excludedIds = () => excludeStore.idsOf(excludeStore.load(excludeDirOf()));
    const forPage = () => { const { folders, ...rest } = lastResult; return rest; };
    const redraw = () => { if (lastGathered) lastResult = assemble(lastGathered, excludedIds()); };

    router.post('/scan', async (req, res) => {
        if (!staging) return res.status(400).json({ error: 'Set up the staging folder under Settings first.' });
        if (session.isActive()) return res.status(202).json({ running: true });
        const health = await getHealth();
        if (!health || health.ok !== true || health.gameId !== syncLib.GAME_ID) {
            return res.status(409).json({ error: 'bridge-unavailable', message: BRIDGE_MESSAGE });
        }
        if (!bridgeClient.bridgeHasCategoriesRoute(health.version)) {
            return res.status(409).json({ error: 'bridge-outdated', version: health.version || null, minVersion: bridgeClient.CATEGORIES_MIN_BRIDGE_VERSION });
        }

        const { skyrimDataDir, pluginsListDir } = loadConfig() || {};
        const mine = session.start({ id: `armor-clothing-${Date.now()}` });
        res.status(202).json({});
        const emit = (event) => { if (session.get() === mine) session.emit(event); };
        (async () => {
            try {
                const gathered = await gather({
                    staging, skyrimDataDir: skyrimDataDir || null, pluginsListDir: pluginsListDir || null,
                    onProgress: (p) => emit({ type: 'phase', ...p }),
                });
                lastGathered = gathered;
                lastResult = assemble(gathered, excludedIds());
                const { stats } = lastResult;
                if (stats.unreadable) console.log(`[armor-clothing-cleaner] ${stats.unreadable} of ${stats.plugins} plugins could not be read; those mods were sorted by name instead.`);
                if (stats.catchAll) console.log(`[armor-clothing-cleaner] ${stats.catchAll} mods are tied to more than one family and were left out of every family.`);
                emit({ type: 'done', done: true });
            } catch (e) {
                const bridge = e && e.code === 'BRIDGE';
                emit({ type: 'error', done: true, error: true, bridge, message: bridge ? BRIDGE_MESSAGE : e.message });
            }
        })();
    });

    router.get('/scan/events', (req, res) => {
        if (!session.get()) return res.status(404).end();
        const afterSeq = Number(req.headers['last-event-id'] || 0);
        session.subscribe(res, { afterSeq });
    });

    router.get('/result', (req, res) => {
        if (!lastResult) return res.status(404).json({ error: 'Nothing has been read yet.' });
        res.json(forPage());
    });

    // Opens a listed mod's staging folder. Only a mod from the last list, and only inside the staging folder.
    router.post('/open-folder', (req, res) => {
        const { modKey } = req.body || {};
        const folder = lastResult && typeof modKey === 'string' ? lastResult.folders[modKey] : null;
        if (!folder) return res.status(404).json({ error: "That mod's folder is not in the list." });
        if (!isPathInside(folder, staging)) return res.status(400).json({ error: 'That folder is not inside your staging folder.' });
        try { openFolder(folder); } catch (e) { return res.status(400).json({ error: e.message }); }
        res.json({ ok: true });
    });

    // Exclude: one mod from the list (by its Vortex id) goes on the tool's exclude list; answers with the redrawn list.
    router.post('/exclude', (req, res) => {
        const { modKey } = req.body || {};
        const mod = lastResult && typeof modKey === 'string' ? lastResult.mods[modKey] : null;
        if (!mod) return res.status(404).json({ error: 'That mod is not in the list.' });
        try {
            excludeStore.add(excludeDirOf(), [{ id: modKey, name: mod.name }]);
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        redraw();
        res.json(forPage());
    });

    // Settings' section for this tool: see the list, and take mods off it.
    router.get('/excluded', (req, res) => {
        res.json({ ...excludeStore.load(excludeDirOf()), configured: !!excludeDirOf() });
    });
    router.post('/excluded/remove', (req, res) => {
        const { ids } = req.body || {};
        if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No mods given to remove.' });
        let data;
        try {
            data = excludeStore.remove(excludeDirOf(), ids.filter((id) => typeof id === 'string'));
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
        redraw();
        res.json(data);
    });

    return router;
}

module.exports = { createArmorClothingCleanerRouter };
