'use strict';
// The ONE check made just before a tool writes anything about a mod (download, extract, install, register, enable,
// delete of its archive): is it ignored in Vortex RIGHT NOW, or is it one where the player's own newer copy stays
// (lib/rebuild-own-copy.js)? Planning-time answers are never trusted for a write. Both come back as the same kind of
// refusal (MOD_IGNORED, with a verdict); the verdict's status says which row it becomes.
//
// Where the rules come from:
//   - Vortex open with the Vortex Bridge: live (GET /rules/:modId, the reader Update Collection's apply uses);
//   - Vortex closed: Vortex's saved data on disk (the same isolated read the plan uses), read again whenever it changes;
//   - Vortex open without the Bridge, or any read that fails: RULES_UNREADABLE, and nothing is written.

const fs = require('fs');
const path = require('path');
const bridgeClient = require('./vortex-bridge-client');
const syncLib = require('./vortex-sync/lib');
const { buildLiveIdentityIndex, resolveLiveModId } = require('./vortex-live-fomod-choices');
const { createCollectionCheck, installedModVerdict, rulesUnreadableMessage } = require('./ignored-mod-check');
const { createLeftAloneCheck } = require('./rebuild-own-copy');

const runner = () => require('./collection-runner'); // lazy: collection-runner uses this module too

// During a long run one answer is reused for this long; a single action always asks fresh.
const RUN_REUSE_MS = 5000;
// The whole mod list is large, so a run asks for it far less often than for the rules.
const RUN_MODS_REUSE_MS = 60000;

// savedData: the read that failed was of Vortex's saved data (Vortex closed); it only changes the words.
function rulesUnreadable(detail, { savedData = false } = {}) {
    const err = new Error(rulesUnreadableMessage(savedData));
    err.code = 'RULES_UNREADABLE';
    err.detail = detail || null;
    if (detail) console.warn(`[ignore-check] rules not readable: ${detail}`);
    return err;
}
function modIgnored(verdict) {
    const err = new Error(verdict.reason);
    err.code = 'MOD_IGNORED';
    err.verdict = verdict;
    return err;
}

const vortexMode = async () => {
    if (await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID)) return 'live';
    if (syncLib.isVortexRunning()) throw rulesUnreadable('Vortex is open but the Vortex Bridge did not answer');
    return 'disk';
};

// Changes whenever Vortex writes its saved data.
function stateStamp(stateDir) {
    try {
        return fs.readdirSync(stateDir).map((f) => {
            const s = fs.statSync(path.join(stateDir, f));
            return `${f}:${s.size}:${s.mtimeMs}`;
        }).join('|');
    } catch {
        return null;
    }
}

function readCollectionJson(stagingDir, collectionModId) {
    try {
        return JSON.parse(fs.readFileSync(path.join(stagingDir, collectionModId, 'collection.json'), 'utf8')).mods || [];
    } catch {
        return [];
    }
}

// { mode, check(mod) -> null | verdict } for one collection, read now.
async function readCollection({ collectionModId, stagingDir, stateDir, liveModsNow }) {
    const info = runner().resolveCollectionInfo(stagingDir, collectionModId);
    const listedMods = info.collection.mods || [];
    const mode = await vortexMode();
    if (mode === 'disk') {
        const stamp = stateStamp(stateDir);
        let sync;
        try {
            sync = await runner().loadSyncState({ state: stateDir, collectionModId, collection: info.collection, stagingDir });
        } catch (e) {
            throw rulesUnreadable(e.message, { savedData: true });
        }
        if (!Array.isArray(sync.rules)) throw rulesUnreadable('no rule list in the saved data', { savedData: true });
        const check = createCollectionCheck({ rules: sync.rules, listedMods, resolve: (s) => sync.knownVortexModIds.get(`${s.modId}:${s.fileId}`) || null });
        return { mode, stamp, check: async (mod, folder) => check(mod) || sync.leftAloneCheck(mod, folder) };
    }
    const rules = await bridgeClient.getLiveRulesForMod(collectionModId);
    if (!Array.isArray(rules)) throw rulesUnreadable(`GET /rules for "${collectionModId}" gave no list`);
    // The big mod list is read only when an answer depends on what is installed: for some ignore answers, and for any
    // Nexus mod (whether the player has a copy of their own).
    const resolverNow = async () => {
        const data = await liveModsNow();
        const matcher = data ? buildLiveIdentityIndex(data.mods) : null;
        return matcher ? (s) => resolveLiveModId(matcher, s) : null;
    };
    // Without the list there is no way to tell whether a newer copy is there, so nothing is written.
    const leftAlone = async (mod, folder) => {
        if (!mod || !mod.source || mod.source.modId == null) return null;
        const data = await liveModsNow();
        if (!data || !data.mods || !Array.isArray(data.enabledModKeys)) throw rulesUnreadable('the mod list did not answer');
        return createLeftAloneCheck({ liveMods: data.mods, enabledKeys: data.enabledModKeys, rules, listedMods })(mod, folder);
    };
    const needsIdUpFront = rules.some((r) => r && r.ignored === true && r.reference && !r.reference.repo && (r.reference.id || r.reference.idHint));
    const blind = createCollectionCheck({ rules, listedMods });
    return {
        mode,
        async check(mod, folder) {
            const first = blind(mod);
            let ignored = first;
            if (needsIdUpFront || (first && !first.exact)) {
                const resolve = await resolverNow();
                // The mod list did not answer: the careful answer stands (and without the id nothing can be matched by it).
                if (!resolve) { if (needsIdUpFront && !first) throw rulesUnreadable('the mod list did not answer'); return first; }
                ignored = createCollectionCheck({ rules, listedMods, resolve })(mod);
            }
            return ignored || leftAlone(mod, folder);
        },
    };
}

// A guard for one collection. reuseMs 0 = read again for every question.
function createWriteGuard({ collectionModId, stagingDir, stateDir, reuseMs = 0, now = Date.now }) {
    let held = null;
    let readAt = 0;
    let reading = null;
    // The mod list: fresh for a single action (once per answer), reused for longer during a run.
    let mods = null;
    let modsAt = 0;
    async function liveModsNow() {
        if (!mods || (reuseMs && now() - modsAt > RUN_MODS_REUSE_MS)) {
            const data = await bridgeClient.getAllMods();
            mods = data || null;
            modsAt = now();
        }
        return mods;
    }
    async function stillGood() {
        if (!held) return false;
        if (held.mode === 'disk') {
            // Nothing on disk has changed and Vortex is still closed.
            const stamp = stateStamp(stateDir);
            return stamp !== null && stamp === held.stamp && !syncLib.isVortexRunning();
        }
        return now() - readAt < reuseMs;
    }
    async function current() {
        if (reading) return reading;
        if (await stillGood()) return held;
        if (!reuseMs) mods = null;
        reading = readCollection({ collectionModId, stagingDir, stateDir, liveModsNow })
            .then((r) => { held = r; readAt = now(); return r; })
            .finally(() => { reading = null; });
        return reading;
    }
    return {
        // null, or the verdict that says to leave this mod alone. Throws RULES_UNREADABLE.
        // folder: the staging folder about to be written, once known.
        async check(mod, folder = null) { return (await current()).check(mod, folder); },
        // Throws MOD_IGNORED or RULES_UNREADABLE; returns quietly when the write may go ahead.
        async assert(mod, folder = null) {
            const verdict = await (await current()).check(mod, folder);
            if (verdict) throw modIgnored(verdict);
        },
        // Reads the rules now (a run asks this before it starts anything).
        async ready() { await current(); },
    };
}

// ---------- for the tools that start from one mod ----------

// Every collection Vortex holds, with its rules and the mods its collection.json lists. `data` is a GET /mods answer.
async function collectionsFromLive(data, stagingDir) {
    if (!data || !data.mods) throw rulesUnreadable('the mod list did not answer');
    const out = [];
    for (const [modId, m] of Object.entries(data.mods)) {
        if (!m || m.type !== 'collection' || /^__vortex_tmp_/i.test(modId)) continue;
        let rules = m.rules;
        if (!Array.isArray(rules)) {
            rules = await bridgeClient.getLiveRulesForMod(modId);
            if (!Array.isArray(rules)) throw rulesUnreadable(`no rule list for the collection "${modId}"`);
        }
        const a = m.attributes || {};
        out.push({ modId, name: a.customFileName || a.modName || a.name || modId, rules, listedMods: readCollectionJson(stagingDir, modId) });
    }
    return out;
}

// The same from Vortex's saved data (Vortex closed).
async function collectionsFromDisk({ stateDir, stagingDir }) {
    let found;
    try {
        found = await runner().loadAllCollectionRules({ state: stateDir, stagingDir });
    } catch (e) {
        throw rulesUnreadable(e.message, { savedData: true });
    }
    return found.map((c) => {
        if (!Array.isArray(c.rules)) throw rulesUnreadable(`no rule list for the collection "${c.modId}"`, { savedData: true });
        return { modId: c.modId, name: c.name, rules: c.rules, listedMods: readCollectionJson(stagingDir, c.modId) };
    });
}

// Throws MOD_IGNORED when this one mod must be left alone. liveData: a GET /mods answer just read, or null to read the
// saved data (only ever with Vortex closed).
async function assertModNotIgnored({ target, liveData, stagingDir, stateDir }) {
    if (!liveData && syncLib.isVortexRunning()) throw rulesUnreadable('Vortex is open but its mod list could not be read');
    const collections = liveData ? await collectionsFromLive(liveData, stagingDir) : await collectionsFromDisk({ stateDir, stagingDir });
    const verdict = installedModVerdict({ collections, target });
    if (verdict) throw modIgnored(verdict);
}

module.exports = { createWriteGuard, assertModNotIgnored, collectionsFromLive, rulesUnreadable, modIgnored, RUN_REUSE_MS };
