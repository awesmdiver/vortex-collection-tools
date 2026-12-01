'use strict';
// The ONE answer to "Download missing archives automatically" (2026-11-28). Every reader asks isAutoDownloadOn();
// nothing reads config.downloadMissingArchives directly.
//
// Director's decision: with a Premium Nexus account the option is On unless the player has chosen otherwise.
//   - downloadMissingArchivesChosen === true (the player changed the box): their saved value, whatever the account.
//   - not chosen, saved true (an older install that ticked it): stays on.
//   - not chosen, saved false: counts as never chosen (the Settings page used to send the box on every save), so
//     the account decides: on only when the last Premium check FOR THIS KEY said Premium.
// The last answer is kept in config.json (nexusPremium: { keyId, isPremium }) so it survives a restart and an
// offline start. keyId is a hash of the key, so a new key never inherits the old key's answer. A check that cannot
// run (offline, Nexus down) records nothing. Nothing here writes downloadMissingArchives itself. The key is never
// logged.

const crypto = require('crypto');
const appConfig = require('./app-config');

const CHECK_WAIT_MS = 4000;

function apiKeyOf(cfg) {
    return cfg.nexusApiKey || (process.env.NEXUS_API_KEY || '').trim() || null;
}
function keyId(apiKey) { return crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16); }

// true / false from the last check of the current key; null when there is no key or it was never checked.
function lastKnownPremium(cfg = appConfig.loadConfig()) {
    const key = apiKeyOf(cfg);
    const known = cfg.nexusPremium;
    if (!key || !known || known.keyId !== keyId(key)) return null;
    return known.isPremium === true;
}

function isAutoDownloadOn(cfg = appConfig.loadConfig()) {
    if (cfg.downloadMissingArchivesChosen === true) return cfg.downloadMissingArchives === true;
    if (cfg.downloadMissingArchives === true) return true;
    return lastKnownPremium(cfg) === true;
}

// Can a missing file be downloaded right now, and if not, why? reason: 'no-key' | 'not-premium' | 'off' | null.
// canDownload is null when the option is on but the account has never been checked (nothing honest to say).
function downloadAbility(cfg = appConfig.loadConfig()) {
    if (!apiKeyOf(cfg)) return { canDownload: false, reason: 'no-key' };
    const premium = lastKnownPremium(cfg);
    if (premium === false) return { canDownload: false, reason: 'not-premium' };
    if (!isAutoDownloadOn(cfg)) return { canDownload: false, reason: 'off' };
    return { canDownload: premium === true ? true : null, reason: null };
}

function record(apiKey, isPremium) {
    const cfg = appConfig.loadConfig();
    if (apiKeyOf(cfg) !== apiKey) return; // the key changed while we were asking
    if (cfg.nexusPremium && cfg.nexusPremium.keyId === keyId(apiKey) && cfg.nexusPremium.isPremium === isPremium) return;
    appConfig.saveConfig({ nexusPremium: { keyId: keyId(apiKey), isPremium } });
}

// Asks Nexus (through the existing cached check) and remembers the answer. Never throws and never waits longer than
// waitMs: a late answer is still recorded when it arrives. A rejected key (401) is a real answer: not Premium.
async function refreshPremium({ force = false, waitMs = CHECK_WAIT_MS, check } = {}) {
    try {
        const apiKey = apiKeyOf(appConfig.loadConfig());
        if (!apiKey) return;
        const ask = check || require('./nexus-mod-download').checkPremiumStatus;
        const done = Promise.resolve()
            .then(() => ask(apiKey, { forceRefresh: force }))
            .then((status) => record(apiKey, !!status.isPremium), (e) => {
                if (e && e.code === 'INVALID_API_KEY') record(apiKey, false);
                else console.warn(`[auto-download] couldn't check the Nexus account (${(e && e.code) || 'no answer'}); keeping the last known answer`);
            })
            .catch((e) => console.warn(`[auto-download] couldn't save the account check: ${e.message}`));
        let timer;
        await Promise.race([done, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); if (timer.unref) timer.unref(); })]);
        clearTimeout(timer);
    } catch (e) {
        console.warn(`[auto-download] couldn't check the Nexus account: ${e.message}`);
    }
}

module.exports = { isAutoDownloadOn, downloadAbility, lastKnownPremium, refreshPremium };
