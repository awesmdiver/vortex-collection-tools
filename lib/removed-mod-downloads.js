'use strict';
// Which downloads "also delete the archive" may delete for removed mods (Update Collection and Remove
// Collection). A file is deleted only when lib/download-place.js's judge() can show it is that mod's own file
// and that nothing else uses it. A file is never picked by size alone. Deletes nothing itself.

const fs = require('fs');
const path = require('path');

const { locateArchive, resolveDomainDownloadsDir } = require('./archive-locator');
const { judge } = require('./download-place');
const { plainGameDomain } = require('./game-domain');

const NEXUS_GAME_DOMAIN = 'skyrimspecialedition';
// When a mod has more than one file that stays, the most telling reason is the one shown.
const REASON_ORDER = ['in-use', 'unchecked', 'unproven'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function threeTries(read) {
    for (let i = 0; i < 3; i += 1) {
        const result = await read();
        if (result) return result;
        if (i < 2) await sleep(1500);
    }
    return null;
}

// Vortex's mod and download lists, read once for a whole batch; null when either cannot be read.
async function readRemovalLists(bridge, { attempt = threeTries } = {}) {
    try {
        const modsData = await attempt(() => bridge.getAllMods());
        const downloadsData = modsData && await attempt(() => bridge.getAllDownloads());
        return modsData && modsData.mods && downloadsData && downloadsData.files ? { modsData, downloadsData } : null;
    } catch {
        return null;
    }
}

// Files that could be this mod's download: the ones Vortex's records name for it, and what the archive
// finder returns. Only candidates: the finder can return a file on size alone, and judge() decides.
async function candidatesFor(source, dir, downloadsData) {
    const found = new Map();
    const add = (full) => { if (fs.existsSync(full)) found.set(full.toLowerCase(), full); };
    for (const f of Object.values((downloadsData && downloadsData.files) || {})) {
        if (!f || !f.localPath) continue;
        const ids = f.modInfo && f.modInfo.nexus && f.modInfo.nexus.ids;
        const byIds = !!ids && source.modId != null && source.fileId != null
            && String(ids.modId) === String(source.modId) && String(ids.fileId) === String(source.fileId);
        if (byIds || (source.md5 && f.fileMD5 === source.md5)) add(path.join(dir, path.basename(f.localPath)));
    }
    try {
        add(await locateArchive(dir, source));
    } catch (e) {
        if (e.code === 'AMBIGUOUS') e.candidates.forEach(add);
    }
    return [...found.values()];
}

// mods: [{ name, source, domainName? }]. goingModIds / goingCollectionIds: the Vortex entries that have been
// removed (or whose saved list is being replaced). alsoWanted: collection.json mods that are still to come.
// lists: readRemovalLists()'s answer; null keeps everything.
// Returns { toDelete: [{ index, name, path }], kept: [{ index, name, reason }], notFound: [index] }.
async function planRemovedDownloads({ mods, downloadsDir, stagingDir, lists, goingModIds = [], goingCollectionIds = [], alsoWanted = [] }) {
    const removal = {
        lists: lists || { modsData: null, downloadsData: null },
        modIds: new Set(goingModIds), collectionIds: new Set(goingCollectionIds), alsoWanted, cache: {},
    };
    const plan = { toDelete: [], kept: [], notFound: [] };
    const taken = new Set(); // one file shared by two removed mods is deleted once
    for (let index = 0; index < mods.length; index += 1) {
        const { name, source, domainName } = mods[index];
        const dir = source && resolveDomainDownloadsDir(downloadsDir, domainName);
        const candidates = source ? await candidatesFor(source, dir, removal.lists.downloadsData) : [];
        if (candidates.length === 0) { plan.notFound.push(index); continue; }
        let deleting = false;
        const reasons = [];
        for (const full of candidates) {
            if (taken.has(full.toLowerCase())) { deleting = true; continue; }
            const verdict = await judge(full, { source, gameDomain: plainGameDomain(domainName) || NEXUS_GAME_DOMAIN, stagingDir, removal });
            if (verdict) {
                console.log(`[removed-mod-downloads] "${name}": kept "${path.basename(full)}": ${verdict.why}.`);
                reasons.push(verdict.kind);
                continue;
            }
            deleting = true;
            taken.add(full.toLowerCase());
            plan.toDelete.push({ index, name, path: full });
        }
        if (!deleting) plan.kept.push({ index, name, reason: REASON_ORDER.find((r) => reasons.includes(r)) });
    }
    return plan;
}

module.exports = { planRemovedDownloads, readRemovalLists };
