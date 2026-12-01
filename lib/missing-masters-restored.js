'use strict';
// What Missing Masters restored and the game does not have yet. Saved with the settings, so a reload, a rescan or a
// restart of this tool still knows which rows it restored and whether each mod stays switched off. The scan alone cannot
// tell: it only reads the disk, and the on/off switch lives in Vortex.
//
// One entry per master: { folder, off }. `off` is the last answer Vortex gave: set by the restore itself, then updated
// from the live mod list (kept as it is while Vortex cannot be read). An entry is dropped when the master stops being a
// problem or its file is no longer in the restored folder.

const fs = require('fs');
const path = require('path');
const appConfig = require('./app-config');
const bridgeClient = require('./vortex-bridge-client');
const syncLib = require('./vortex-sync/lib');

// The mod list is a big request and the page rescans every 5 seconds, so one answer is reused for this long.
const SWITCH_READ_MAX_AGE_MS = 15_000;

function folderHasFile(dir, lowerName) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return false;
    }
    return entries.some((e) => (e.isDirectory()
        ? folderHasFile(path.join(dir, e.name), lowerName)
        : e.name.toLowerCase() === lowerName));
}

function createRestoredMemory({ stagingDir, maxAgeMs = SWITCH_READ_MAX_AGE_MS }) {
    let lastRead = null; // { at, data: Promise }

    const saved = () => appConfig.loadConfig().missingMastersRestored || {};

    // Vortex's live mod list, or null when it cannot be read right now.
    function readSwitches() {
        if (lastRead && Date.now() - lastRead.at < maxAgeMs) return lastRead.data;
        const data = (async () => {
            // The quiet health check first: with Vortex closed this must not log on every rescan.
            const { state, health } = await bridgeClient.peekBridgeHealth();
            if (state !== 'ok' || !health || health.gameId !== syncLib.GAME_ID) return null;
            return bridgeClient.getAllMods();
        })().catch(() => null);
        lastRead = { at: Date.now(), data };
        return data;
    }

    function remember(masterName, folder, off) {
        lastRead = null;
        appConfig.saveConfig({ missingMastersRestored: { ...saved(), [masterName.toLowerCase()]: { folder, off } } });
    }

    // Marks the scan's rows this tool restored: restored, switchedOff, and readyToDeploy.
    async function apply(problemMasters) {
        if (!Object.keys(saved()).length) return;
        const live = await readSwitches();
        // Read again after waiting: a restore may have finished meanwhile. Nothing below waits.
        const before = saved();
        const kept = {};
        for (const master of problemMasters) {
            const key = master.name.toLowerCase();
            const entry = before[key];
            if (!entry || master.status !== 'missing' || !stagingDir
                || !folderHasFile(path.join(stagingDir, entry.folder), key)) continue;
            const off = live && Array.isArray(live.enabledModKeys) && live.mods[entry.folder]
                ? !live.enabledModKeys.includes(entry.folder)
                : entry.off;
            kept[key] = { folder: entry.folder, off };
            // A more exact finding about this row wins.
            if (master.activeAlternate || master.deployedMisplaced || master.dummyCreated) continue;
            // Switched on, but the scan does not see the file waiting to be deployed: the row stays the scan's.
            if (!off && !master.readyToDeploy) continue;
            Object.assign(master, { readyToDeploy: true, restored: true, switchedOff: off, possibleHollowInstall: null });
        }
        if (JSON.stringify(kept) !== JSON.stringify(before)) appConfig.saveConfig({ missingMastersRestored: kept });
    }

    return { remember, apply };
}

module.exports = { createRestoredMemory };
