'use strict';
// Cleanup Duplicates (Utilities): reads what Vortex holds, and removes what one listed row names. What each list
// holds and what is ticked is lib/duplicate-version-lists.js. Layout and words:
// design/mockup-cleanup-duplicates-clear-rows.html. Rules and the reasons for them: TECHNICAL.md, "Cleanup
// Duplicates".
//
// This tool never downloads or reinstalls anything. Removal is Update Collection's way: a "yes" is never proof, the
// mod is shown gone from Vortex's list BEFORE its download is touched, and the download is its file (a plain delete)
// and then its entry, which is what stays gone after a Vortex restart
// (diagnostics/duplicate-cleanup-restart-proof/root-cause-findings-2026-11-30.md).

const fs = require('fs');
const path = require('path');
const syncLib = require('./vortex-sync/lib');
const cleanupScan = require('./cleanup-scan');
const removalCheck = require('./removal-check');
const bridgeClient = require('./vortex-bridge-client');
const archiveLink = require('./ucv2-archive-link');
const lists = require('./duplicate-version-lists');
const { installedModVerdict } = require('./ignored-mod-check');
const { collectionsFromLive } = require('./rebuild-write-guard');

const { resolveDownloadPath, fileKey, fileNameCounts } = lists;
const TAG = '[duplicate-version-cleanup]';

// What the page says about a row that could not be done.
const WHY = {
    notListed: "This wasn't in the last scan's list, so it was left alone.",
    changed: 'This changed since the scan, so it was left alone. Scan again.',
    noRead: "Vortex didn't answer, so nothing was changed.",
    oldBridge: 'Linking a mod to its newer download needs Vortex Bridge 0.27.0 or later. Nothing was changed.',
    noLink: "Vortex didn't confirm the new link, so nothing was removed.",
    notConfirmed: "Vortex didn't confirm the removal, so the download was kept. Check Vortex, then scan again.",
    stillListed: 'Vortex still lists the old copy, so its download was kept.',
    folderLeft: "Vortex removed the old copy but its folder is still there, so the download was kept.",
    inUse: 'The download is now in use, so it was kept.',
    fileStuck: "The download file couldn't be deleted, so it was kept.",
    entryLeft: 'The file was deleted, but Vortex still lists it. Restart Vortex to clear it.',
    rulesLost: (names) => `The old copy was removed, but Vortex also removed load-order rules that couldn't be added back. Check the rules on: ${names}.`,
};

function failure(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

// Each installed collection with its rules and its current published list (collection.json; null when it can't be
// read, or there is none).
async function readCollections(mods, stagingDir) {
    const out = [];
    for (const [id, m] of Object.entries(mods)) {
        if (!m || m.type !== 'collection' || /^__vortex_tmp_/i.test(id)) continue;
        let rules = Array.isArray(m.rules) ? m.rules : await bridgeClient.getLiveRulesForMod(id);
        if (!Array.isArray(rules)) throw failure('RULES_UNREADABLE', "Couldn't read your collections' rules from Vortex, so nothing was listed.");
        let published = null;
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(stagingDir, m.installationPath || id, 'collection.json'), 'utf8'));
            if (Array.isArray(parsed.mods)) published = parsed.mods;
        } catch { /* no list that can be read: Vortex's own rules stand in (lib/duplicate-version-lists.js) */ }
        const a = m.attributes || {};
        out.push({ id, name: a.customFileName || a.modName || a.name || id, rules, published });
    }
    return out;
}

// Everything buildLists needs, read now.
async function readWorld({ downloadsDir, stagingDir }) {
    // An unreadable or empty downloads folder would make every download look missing.
    let anything = [];
    try { anything = fs.readdirSync(downloadsDir); } catch { anything = []; }
    if (anything.length === 0) throw failure('DOWNLOADS_UNREADABLE', "Couldn't read your downloads folder, so nothing was listed.");
    const modsData = await bridgeClient.getAllMods();
    if (!modsData || !modsData.mods || !Array.isArray(modsData.enabledModKeys)) throw new Error("Couldn't read Vortex's live mod list.");
    const downloadsData = await bridgeClient.getAllDownloads();
    if (!downloadsData || !downloadsData.files) throw new Error("Couldn't read Vortex's live downloads list.");
    const profiles = await bridgeClient.getLiveProfiles();
    return {
        modsData, gameId: modsData.gameId || syncLib.GAME_ID, mods: modsData.mods, enabledModKeys: modsData.enabledModKeys,
        files: downloadsData.files, collections: await readCollections(modsData.mods, stagingDir),
        // The Bridge only says which mods are on in the profile that is open. With exactly one profile, that is all.
        oneProfile: !!profiles && profiles.profiles.length === 1,
        // The page says why installed copies are missing. Not set when the profiles can't be read.
        manyProfiles: !!profiles && profiles.profiles.length > 1,
        stagingDir, downloadsDir,
    };
}

function scopeFor(world, collectionModIds) {
    const wanted = Array.isArray(collectionModIds) ? collectionModIds.filter(Boolean) : [];
    if (wanted.length === 0) return null;
    const matches = wanted.map((id) => world.collections.find((c) => c.id === id)).filter(Boolean);
    if (matches.length === 0) throw failure('COLLECTION_NOT_FOUND', 'None of the selected collections are currently installed in Vortex.');
    const items = Object.entries(world.mods).map(([id, m]) => {
        const a = m.attributes || {};
        return { id, fileMD5: a.fileMD5, tag: a.referenceTag, tags: a.referenceTags, modId: a.modId, fileId: a.fileId };
    });
    return new Set(matches.flatMap((c) => syncLib.filterToCollectionMembers(items, c.rules).map((m) => m.id)));
}

// Read-only. -> { duplicates: [row], older: [row], manyProfiles }. collectionModIds, when not empty, limits it to current mods that
// belong to those collections.
async function scanForDuplicates({ collectionModIds, downloadsDir, stagingDir } = {}) {
    if (!(await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID))) {
        throw failure('BRIDGE_UNAVAILABLE', 'The Vortex Bridge extension must be reachable (Vortex genuinely open) to scan for duplicate versions.');
    }
    const world = await readWorld({ downloadsDir, stagingDir });
    const result = lists.buildLists({ ...world, scopeIds: scopeFor(world, collectionModIds) });
    console.log(`${TAG} scan: ${Object.keys(world.mods).length} installed mods, ${Object.keys(world.files).length} downloads: ${result.duplicates.length} duplicate row(s), ${result.older.length} older version row(s).`);
    return { ...result, manyProfiles: world.manyProfiles };
}

// ---------- removal ----------

// A download entry whose file another entry names. Only removed-from-main.js asks this here.
function findSharedArchiveConflict(files, orphanDownloadId, orphanLocalPath, batchDownloadIds) {
    if (!orphanLocalPath) return null;
    const conflict = Object.entries(files).find(
        ([id, f]) => id !== orphanDownloadId && f.localPath === orphanLocalPath && !batchDownloadIds.has(id),
    );
    return conflict ? conflict[0] : null;
}

// Removes downloads the way Update Collection removes an archive: delete the file with the plain file-delete
// primitive (cleanupScan.deleteEntries), then drop the download's record through the Bridge
// (removeDownloadRecordOnly). A file that can't be deleted keeps its record and is reported as a leftover. The
// caller has already applied the shared-file protection to downloadIds. Also used by Removed From Main.
async function removeOrphanDownloads({ files, downloadIds, downloadsDir }) {
    const removed = [];
    const leftovers = [];
    const toRecord = [];
    for (const downloadId of downloadIds) {
        const f = files[downloadId];
        if (!f) continue;
        if (f.localPath) {
            const full = resolveDownloadPath(downloadsDir, f.localPath);
            if (fs.existsSync(full)) {
                const [rm] = cleanupScan.deleteEntries([full]);
                if (!rm.ok) {
                    leftovers.push({ downloadId, reason: `Its archive file couldn't be deleted (${path.basename(full)}), so it was left in place.` });
                    continue;
                }
            }
        }
        toRecord.push(downloadId);
    }
    if (toRecord.length > 0) {
        const ok = await bridgeClient.removeDownloadRecordOnly(toRecord);
        toRecord.forEach((downloadId) => {
            if (ok) removed.push(downloadId);
            else leftovers.push({ downloadId, reason: "Its archive file was deleted, but Vortex couldn't remove the download's entry from its list." });
        });
    }
    return { removed, leftovers };
}

// Vortex's mod list after a change, or null when it can't be read or believed (a few tries: Vortex may be busy).
async function readListAfterRemoval(expectation, { pauseMs = 1500 } = {}) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        let data = null;
        try { data = await bridgeClient.getAllMods(); } catch { data = null; }
        const trusted = removalCheck.trustedList(data, expectation);
        if (trusted) return trusted;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    return null;
}

const lc = (s) => String(s == null ? '' : s).toLowerCase();
const ruleText = (r) => JSON.stringify([r.type, r.reference]);
const orderRules = (mod) => ((mod && mod.rules) || []).filter((r) => r && r.reference && (r.type === 'before' || r.type === 'after'));

// Could this load-order rule also mean a mod that stays? Generous on purpose: putting back a rule is harmless.
function couldMean(reference, id, mod, files) {
    const a = (mod && mod.attributes) || {};
    const archive = mod && mod.archiveId && files[mod.archiveId];
    const stem = lc(archive && archive.localPath).replace(/\.[a-z0-9]+$/, '');
    if (reference.id && reference.id === id) return true;
    if (reference.idHint && reference.idHint === id) return true;
    if (reference.fileMD5 && a.fileMD5 && lc(reference.fileMD5) === lc(a.fileMD5)) return true;
    const repo = reference.repo;
    if (repo && String(repo.modId) === String(a.modId) && String(repo.fileId) === String(a.fileId)) return true;
    if (reference.logicalFileName && lc(reference.logicalFileName) === lc(a.logicalFileName)) return true;
    return !!reference.fileExpression && !!stem && lc(reference.fileExpression).replace(/\.[a-z0-9]+$/, '') === stem;
}

// When a mod is removed, Vortex's Mod Dependency Manager also deletes every other mod's load-order rule that matches
// it (extensions/mod-dependency-manager, "did-remove-mod"). A rule written for this file matches the current mod too,
// so each such rule that could mean a mod that stays is added back, and read back.
async function restoreOrderRules(before, after, removedId, files) {
    const missingIn = (now) => {
        const out = [];
        for (const [owner, mod] of Object.entries(before)) {
            if (owner === removedId || !now[owner]) continue;
            const kept = new Set(orderRules(now[owner]).map(ruleText));
            for (const rule of orderRules(mod)) {
                if (kept.has(ruleText(rule))) continue;
                if (Object.entries(now).some(([id, m]) => couldMean(rule.reference, id, m, files))) out.push({ modId: owner, add: rule });
            }
        }
        return out;
    };
    const lost = missingIn(after.mods);
    if (lost.length === 0) return { restored: 0, failed: [] };
    await bridgeClient.applyRuleChangesBatch(lost);
    let read = null;
    try { read = await bridgeClient.getAllMods(); } catch { read = null; }
    const still = read && read.mods ? missingIn(read.mods) : lost;
    const nameOf = (id) => { const a = (before[id] && before[id].attributes) || {}; return a.customFileName || a.modName || a.name || id; };
    console.log(`${TAG} put back ${lost.length - still.length} of ${lost.length} load-order rule(s) Vortex removed with "${removedId}".`);
    return { restored: lost.length - still.length, failed: [...new Set(still.map((i) => nameOf(i.modId)))] };
}

// One switched-off installed copy: Vortex's real removal while its folder exists, its entry only when the folder is
// already gone (the real removal of a missing folder makes Vortex show a blocking "Mod not found" dialog). Then
// Vortex's list has to show it gone, whatever the call answered.
async function removeInstalledCopy({ modId, row, world, stagingDir }) {
    const { modsData } = world;
    const live = modsData.mods[modId];
    const folder = live && live.installationPath ? path.join(stagingDir, live.installationPath) : null;
    if (!folder || path.basename(folder) !== live.installationPath) return { ok: false, reason: WHY.changed };
    // Asked again for every copy of a row: it must still be off, and the current mod still on.
    if (modsData.enabledModKeys.includes(modId) || !modsData.enabledModKeys.includes(row.currentId)) return { ok: false, reason: WHY.changed };
    const folderExists = fs.existsSync(folder);
    const mustList = [row.currentId, ...world.collections.map((c) => c.id)];
    if (folderExists) await bridgeClient.removeMods([modId]);
    else await bridgeClient.removeModsRecordOnly([modId]);
    const after = await readListAfterRemoval(removalCheck.expectationFrom(modsData, { chosen: [modId], mustList }));
    if (!after) return { ok: false, reason: WHY.notConfirmed };
    if (after.mods[modId]) return { ok: false, reason: WHY.stillListed };
    const rules = await restoreOrderRules(modsData.mods, after, modId, world.files);
    if (folder && fs.existsSync(folder)) return { ok: false, reason: WHY.folderLeft, rules };
    return { ok: true, rules };
}

// One download: its file, then its entry, and both looked at afterwards. Asked of Vortex again right before, so a
// download that gained a user, or a second entry for its file, is left alone.
async function removeDownload({ downloadId, gameId, downloadsDir }) {
    const downloads = await bridgeClient.getAllDownloads();
    const mods = await bridgeClient.getAllMods();
    if (!downloads || !downloads.files || !mods || !mods.mods) return { ok: false, reason: WHY.noRead };
    const entry = downloads.files[downloadId];
    if (!entry) return { ok: true };
    if (Object.values(mods.mods).some((m) => m && m.archiveId === downloadId)) return { ok: false, reason: WHY.inUse };
    if (!entry.localPath || path.basename(entry.localPath) !== entry.localPath || entry.state !== 'finished'
        || !Array.isArray(entry.game) || entry.game[0] !== gameId || fileNameCounts(downloads.files).get(fileKey(entry.localPath)) !== 1) {
        return { ok: false, reason: WHY.changed };
    }
    const full = resolveDownloadPath(downloadsDir, entry.localPath);
    if (fs.existsSync(full) && !fs.lstatSync(full).isFile()) return { ok: false, reason: WHY.changed };
    const out = await removeOrphanDownloads({ files: downloads.files, downloadIds: [downloadId], downloadsDir });
    if (fs.existsSync(full)) return { ok: false, reason: WHY.fileStuck };
    let now = null;
    try { now = await bridgeClient.getAllDownloads(); } catch { now = null; }
    if (!now || !now.files || now.files[downloadId]) {
        console.warn(`${TAG} download ${downloadId}: file deleted, entry not confirmed gone${out.leftovers.length ? ` (${out.leftovers[0].reason})` : ''}.`);
        return { ok: false, reason: WHY.entryLeft };
    }
    return { ok: true };
}

// The one change to the current mod: point it at its own download, and read the link back.
async function relinkCurrent({ row, world }) {
    if (!(await archiveLink.supportsArchiveId(bridgeClient))) return { ok: false, reason: WHY.oldBridge };
    await archiveLink.linkNewArchive(bridgeClient, row.relinkTo, row.currentId, null);
    await archiveLink.pointAtNewArchive(bridgeClient, row.currentId, row.relinkTo, row.mod);
    const mustList = [row.currentId, ...world.collections.map((c) => c.id)];
    const after = await readListAfterRemoval(removalCheck.expectationFrom(world.modsData, { mustList }));
    if (!after || !after.mods[row.currentId] || after.mods[row.currentId].archiveId !== row.relinkTo) return { ok: false, reason: WHY.noLink };
    return { ok: true };
}

// An ignored mod is left alone. Asked right before the first thing that is touched; rules that can't be read stop
// the row.
async function ignoredReason({ row, world, stagingDir }) {
    const collections = await collectionsFromLive(world.modsData, stagingDir);
    for (const id of [row.currentId, ...row.removeModIds]) {
        const a = (world.mods[id] && world.mods[id].attributes) || {};
        const verdict = installedModVerdict({
            collections,
            target: { vortexModId: id, installed: true, source: { type: 'nexus', modId: a.modId, fileId: a.fileId, md5: a.fileMD5, logicalFilename: a.logicalFileName, tag: a.referenceTag } },
        });
        if (verdict) return verdict.reason;
    }
    return null;
}

// One row the server found again just now. Stops at the first thing that fails: nothing after it is touched.
async function removeRow({ row, world, downloadsDir, stagingDir, onPhase = () => {} }) {
    const result = { key: row.key, name: row.mod, version: row.version, ok: false };
    try {
        onPhase('checking');
        const ignored = await ignoredReason({ row, world, stagingDir });
        if (ignored) return { ...result, reason: ignored };
        if (row.relinkTo) {
            onPhase('linking');
            const linked = await relinkCurrent({ row, world });
            if (!linked.ok) return { ...result, reason: linked.reason };
        }
        onPhase('removing');
        const rulesLost = [];
        let current = world;
        for (const modId of row.removeModIds) {
            const removed = await removeInstalledCopy({ modId, row, world: current, stagingDir });
            if (removed.rules) rulesLost.push(...removed.rules.failed);
            if (!removed.ok) return { ...result, reason: removed.reason };
            const modsData = await bridgeClient.getAllMods();
            if (!modsData || !modsData.mods || !Array.isArray(modsData.enabledModKeys)) return { ...result, reason: WHY.notConfirmed };
            current = { ...current, modsData, mods: modsData.mods };
        }
        for (const downloadId of row.removeDownloadIds) {
            const removed = await removeDownload({ downloadId, gameId: world.gameId, downloadsDir });
            if (!removed.ok) return { ...result, reason: removed.reason };
        }
        if (rulesLost.length) return { ...result, reason: WHY.rulesLost([...new Set(rulesLost)].join(', ')) };
        return { ...result, ok: true };
    } catch (e) {
        console.error(`${TAG} "${row.mod}" failed: ${e.message}`);
        return { ...result, reason: e.message };
    }
}

// keys: the rows the person ticked. listed: Map key -> { mod, version } of the rows the last scan showed. Every row is
// found again in a fresh scan right before it is removed. isCancelled is asked before each row. One failure never
// stops the rest.
async function removeRows({ keys, listed, downloadsDir, stagingDir, isCancelled = () => false, onStart = () => {}, onPhase = () => {}, onDone = () => {} }) {
    const results = [];
    for (let i = 0; i < keys.length; i += 1) {
        if (isCancelled()) break;
        const known = listed.get(keys[i]);
        const label = { index: i + 1, total: keys.length, name: known ? known.mod : '', version: known ? known.version : '' };
        onStart(label);
        let result;
        if (!known) {
            result = { key: keys[i], name: '', version: '', ok: false, reason: WHY.notListed };
        } else {
            try {
                const world = await readWorld({ downloadsDir, stagingDir });
                const fresh = lists.buildLists(world);
                const row = [...fresh.duplicates, ...fresh.older].find((r) => r.key === keys[i]);
                result = row
                    ? await removeRow({ row, world, downloadsDir, stagingDir, onPhase: (phase) => onPhase({ ...label, phase }) })
                    : { key: keys[i], name: known.mod, version: known.version, ok: false, reason: WHY.changed };
            } catch (e) {
                result = { key: keys[i], name: known.mod, version: known.version, ok: false, reason: e.message };
            }
        }
        console.log(`${TAG} ${result.ok ? 'removed' : 'not done'}: "${result.name}" ${result.version}${result.ok ? '' : `: ${result.reason}`}`);
        results.push(result);
        onDone({ ...label, result });
    }
    return results;
}

module.exports = {
    scanForDuplicates, readWorld, WHY,
    removeRows: (args) => bridgeClient.withRunSummary('Duplicate Cleanup', () => removeRows(args)),
    findSharedArchiveConflict, removeOrphanDownloads,
};
