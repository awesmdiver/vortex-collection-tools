'use strict';
// "Your Vortex Bridge is out of date": one answer for the banners (GET /api/settings/bridge-info) and
// for the start-up pop-up (mounted at /api/bridge-update), plus the app log's version line.
//
// "Out of date" = the running Bridge is older than the vortex-bridge.zip that ships with this copy of
// the tools (lib/bridge-package.js). With no readable zip there is nothing to compare with or to offer,
// so nothing is flagged.
//
// The pop-up is offered once per start of the tools: the first page that asks to show it gets it, and
// nobody else does until the server starts again. The tool never copies anything into Vortex's folders:
// /open-folder only shows the zip in File Explorer, and takes no path from the request.

const express = require('express');
const defaultBridge = require('../lib/vortex-bridge-client');
const bridgePackage = require('../lib/bridge-package');
const { revealInExplorer } = require('../lib/open-in-explorer');
const syncLib = require('../lib/vortex-sync/lib');

function createBridgeUpdate({
    bridge = defaultBridge,
    getShipped = bridgePackage.getShippedBridge,
    reveal = revealInExplorer,
    gameId = syncLib.GAME_ID,
    log = console,
} = {}) {
    let popupClaimed = false;
    let loggedVersion; // the running version last written to the log (undefined = none yet)

    // The /bridge-info answer for one /health reply (null = no reply).
    function describe(health) {
        const connected = !!health && health.ok === true && health.gameId === gameId;
        const version = connected ? (health.version || null) : null;
        const shipped = getShipped();
        if (connected) logRunning(version, shipped);
        return {
            connected,
            version,
            shippedVersion: shipped.version,
            zipPath: shipped.version ? shipped.zipPath : null,
            outdated: connected && !!shipped.version && bridge.isBridgeOutdated(version, shipped.version),
            popupPending: !popupClaimed,
        };
    }

    function shippedText(shipped) {
        if (shipped.version) return `this copy of the tools ships v${shipped.version}`;
        return `no readable vortex-bridge.zip at ${shipped.zipPath} (${shipped.error}), so the version is not checked; a developer run makes it with .\\build-bridge-zip.ps1`;
    }

    // One line the first time the Bridge answers, and again only if the running version changes.
    function logRunning(version, shipped) {
        if (loggedVersion === version) return;
        loggedVersion = version;
        const old = shipped.version && bridge.isBridgeOutdated(version, shipped.version);
        log.log(`[vortex-bridge] Vortex Bridge running ${version ? `v${version}` : '(no version reported)'}; ${shippedText(shipped)}${old ? ' -- out of date: update the Vortex Bridge' : ''}.`);
    }

    async function logAtStart() {
        const peek = await bridge.peekBridgeHealth();
        if (peek.state === 'ok' && describe(peek.health).connected) return;
        log.log(`[vortex-bridge] Vortex Bridge not answering at start; ${shippedText(getShipped())}.`);
    }

    // What the open page polls. It stays quiet: no log noise while Vortex is closed, and no call at all
    // while an update or another long job is running.
    async function watch() {
        if (bridge.isJobRunning()) return { busy: true };
        const peek = await bridge.peekBridgeHealth();
        // A busy Vortex that did not answer in time says nothing either way.
        if (peek.state === 'timeout') return { unknown: true };
        return describe(peek.state === 'ok' ? peek.health : null);
    }

    function claimPopup() {
        if (popupClaimed || bridge.isJobRunning()) return false;
        popupClaimed = true;
        return true;
    }

    const router = express.Router();
    router.get('/watch', async (req, res) => res.json(await watch()));
    router.post('/claim-popup', (req, res) => res.json({ show: claimPopup() }));
    router.post('/open-folder', (req, res) => {
        const shipped = getShipped();
        if (!shipped.version) {
            return res.status(404).json({ error: "vortex-bridge.zip isn't in your Vortex Collection Tools folder." });
        }
        try { reveal(shipped.zipPath); } catch (e) { return res.status(400).json({ error: e.message }); }
        res.json({ ok: true });
    });

    return { router, describe, watch, claimPopup, logAtStart };
}

module.exports = { createBridgeUpdate };
