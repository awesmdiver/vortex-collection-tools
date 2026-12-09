'use strict';
// Cleanup Duplicates: what each list holds and what is ticked. No Vortex calls and no writes: it is given what
// Vortex holds and answers with rows. lib/duplicate-version-cleanup.js reads, and removes what a row names.
// Layout and words: design/mockup-cleanup-duplicates-clear-rows.html. Rules: TECHNICAL.md, "Cleanup Duplicates".
//
// This tool never reinstalls. The CURRENT mod (the installed copy that is switched on) is never removed and no file
// it uses is ever listed for deletion. A download entry whose file another entry names is never listed or removed:
// that is the one kind that can come back after a Vortex restart
// (diagnostics/duplicate-cleanup-restart-proof/root-cause-findings-2026-11-30.md).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const syncLib = require('./vortex-sync/lib');
const { isPlayersIgnore } = require('./player-ignore');
const { sameThing } = require('./ucv2-continue-classify');

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const has = (v) => v !== undefined && v !== null && v !== '';
const normalize = (s) => lc(s).replace(/[^a-z0-9]+/g, '');

// ---------- which version is older ----------

// 1 when a is newer than b, -1 when older, 0 when the same, null when it can't be told. { guess: true } marks an
// answer that rests on a letter suffix ("7.5.2a" after "7.5.2"), which needs Nexus's file numbers to agree.
function compareVersions(a, b) {
    const tokens = (v) => {
        const text = lc(v).replace(/^v(?=\d)/, '');
        return /\d/.test(text) ? text.match(/\d+|[a-z]+/g) : null;
    };
    const left = tokens(a);
    const right = tokens(b);
    if (!left || !right) return null;
    const isNumber = (t) => /^\d+$/.test(t);
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        const x = left[i];
        const y = right[i];
        if (x === undefined || y === undefined) {
            const rest = (x === undefined ? right : left).slice(i);
            const sign = x === undefined ? -1 : 1;
            const first = rest.find((t) => !(isNumber(t) && Number(t) === 0));
            if (first === undefined) return { order: 0 };
            if (isNumber(first)) return { order: sign };
            // "7.5.2a" is a later patch than "7.5.2"; a word ("1.0 beta") says nothing.
            const previous = (x === undefined ? right : left)[i - 1];
            return first.length === 1 && rest.length === 1 && isNumber(previous || '') ? { order: sign, guess: true } : null;
        }
        if (isNumber(x) && isNumber(y)) {
            if (Number(x) !== Number(y)) return { order: Number(x) > Number(y) ? 1 : -1 };
        } else if (x !== y) {
            const letters = x.length === 1 && y.length === 1 && !isNumber(x) && !isNumber(y) && isNumber(left[i - 1] || '');
            return letters ? { order: x > y ? 1 : -1, guess: true } : null;
        }
    }
    return { order: 0 };
}

// 'same' | 'older' | 'newer' | null (can't tell) for `other` against the current file. Nexus numbers files in upload
// order, so a version that reads older but was uploaded later is not called older.
function versionVerdict(other, current) {
    const c = compareVersions(other.version, current.version);
    if (!c) return null;
    if (c.order === 0) return 'same';
    const numbers = has(other.fileId) && has(current.fileId) ? Math.sign(Number(other.fileId) - Number(current.fileId)) : 0;
    if (numbers !== 0 && numbers !== c.order) return null;
    if (c.guess && numbers !== c.order) return null;
    return c.order < 0 ? 'older' : 'newer';
}

// ---------- what an entry is ----------

function modFacts(id, mod) {
    const a = mod.attributes || {};
    return {
        id, mod, md5: a.fileMD5 ? lc(a.fileMD5) : null, modId: has(a.modId) ? String(a.modId) : null,
        fileId: has(a.fileId) ? String(a.fileId) : null, version: a.version ?? null, logical: a.logicalFileName || null,
        name: a.customFileName || a.modName || a.name || id,
    };
}

function downloadFacts(id, entry) {
    const info = entry.modInfo || {};
    const ids = (info.nexus && info.nexus.ids) || {};
    const fileInfo = (info.nexus && info.nexus.fileInfo) || {};
    const meta = info.meta || {};
    const stem = String(entry.localPath || '').replace(/\.[a-z0-9]+$/i, '');
    const modId = has(ids.modId) ? String(ids.modId) : null;
    // A Nexus download is named "<file name>-<mod id>-<version>-<time>".
    const fromName = stem.match(/^(.+?)-(\d+)(?:-[0-9a-z]+)*-\d{9,}(?:\.\d+)?$/i);
    return {
        id, entry, md5: entry.fileMD5 ? lc(entry.fileMD5) : null, modId: modId || (fromName ? fromName[2] : null),
        fileId: has(ids.fileId) ? String(ids.fileId) : null,
        version: meta.fileVersion || fileInfo.version || null,
        logical: meta.logicalFileName || fileInfo.name || (fromName ? fromName[1] : null),
    };
}

const logicalKey = (f) => {
    if (!f.logical) return '';
    const text = f.version ? String(f.logical).split(String(f.version)).join('') : String(f.logical);
    return normalize(text);
};
const sameContent = (a, b) => !!a.md5 && !!b.md5 && a.md5 === b.md5;
const sameNexusFile = (a, b) => !!a.modId && !!a.fileId && a.modId === b.modId && a.fileId === b.fileId;

// Is this download a version of the same file as the installed one? Patches and add-ons on one mod page are not.
function sameLine(download, current) {
    if (sameContent(download, current)) return true;
    if (!download.modId || download.modId !== current.modId) return false;
    if (sameNexusFile(download, current)) return true;
    const key = logicalKey(download);
    return !!key && key === logicalKey(current);
}

// ---------- Vortex's own grouping of installed copies (modGrouping.ts) ----------

function logicalName(attrs) {
    if (!attrs.logicalFileName || !attrs.version) return attrs.logicalFileName;
    return attrs.logicalFileName.split(attrs.version).join('').trim();
}
function fileMatch(a, b) {
    if (a.newestFileId && a.modId !== undefined && a.newestFileId === b.newestFileId) return true;
    return !!(a.logicalFileName && logicalName(a) === logicalName(b));
}

// Two installed mods that carry the SAME Nexus file id but whose archives differ (different md5, size or name) are
// not versions of one mod: one of them has details copied from the other (2026-10-24: "Modified Overlay Meshes" wearing
// RaceMenu's modId:fileId). They are never grouped as duplicate versions. A real duplicate version has its own file id.
function differentModsWithSameIds(a, b, mods, files) {
    const fa = a.mod.attributes.fileId; const fb = b.mod.attributes.fileId;
    if (fa == null || fb == null || String(fa) !== String(fb)) return false;
    const ma = mods[a.id]; const mb = mods[b.id];
    if (!ma || !mb || !ma.archiveId || !mb.archiveId || !files[ma.archiveId] || !files[mb.archiveId]) return false; // can't tell: leave grouping as it was
    return !sameThing({ archiveId: ma.archiveId, attrs: ma.attributes }, { archiveId: mb.archiveId, attrs: mb.attributes }, files);
}

// [{ current, copies }]: one for every installed Nexus copy that is switched on. Its copies are the switched-off
// installs Vortex shows in its drop-down. A group with nothing switched on has no current mod and is left out.
function installedGroups(mods, files, enabledSet) {
    const byModId = new Map();
    for (const [id, mod] of Object.entries(mods)) {
        const a = (mod && mod.attributes) || {};
        if (!mod || mod.type === 'collection' || a.source !== 'nexus' || a.modId == null) continue;
        if (!byModId.has(String(a.modId))) byModId.set(String(a.modId), []);
        byModId.get(String(a.modId)).push(modFacts(id, mod));
    }
    const groups = [];
    for (const entries of byModId.values()) {
        const fileGroups = [];
        for (const e of entries) {
            const g = fileGroups.find((it) => fileMatch(it[0].mod.attributes, e.mod.attributes) && !differentModsWithSameIds(it[0], e, mods, files));
            if (g) g.push(e); else fileGroups.push([e]);
        }
        for (const g of fileGroups) {
            const on = g.filter((e) => enabledSet.has(e.id))
                .sort((a, b) => -((compareVersions(a.version, b.version) || { order: 0 }).order));
            on.forEach((current, i) => groups.push({ current, copies: i === 0 ? g.filter((e) => !enabledSet.has(e.id)) : [] }));
        }
    }
    return groups;
}

// ---------- what the collections ask for ----------

// Each installed collection's CURRENT published list. `published` is its collection.json mods, or null when that file
// can't be read (or there is none, as for a collection the person is writing): then Vortex's own rules are the list.
function asksFor(collection) {
    if (Array.isArray(collection.published)) {
        return collection.published.map((m) => m && m.source).filter(Boolean)
            .map((s) => ({ md5: s.md5 ? lc(s.md5) : null, modId: has(s.modId) ? String(s.modId) : null, fileId: has(s.fileId) ? String(s.fileId) : null }));
    }
    return (collection.rules || [])
        .filter((r) => r && r.reference && (r.type === 'requires' || r.type === 'recommends') && !isPlayersIgnore(r))
        .map((r) => {
            const i = syncLib.ruleReferenceIdentity(r) || {};
            return { md5: i.fileMD5 ? lc(i.fileMD5) : null, modId: has(i.modId) ? String(i.modId) : null, fileId: has(i.fileId) ? String(i.fileId) : null };
        });
}
const names = (item, facts) => sameContent(item, facts) || sameNexusFile(item, facts);

// The collections whose list asks for one of `entries` as a file other than the current one.
function collectionsAskingFor(collections, entries, current) {
    return collections.filter((c) => asksFor(c).some((item) => !names(item, current) && entries.some((e) => names(item, e))))
        .map((c) => c.name);
}

function findMembershipRule(rules, ref) {
    const matcher = syncLib.makeIdentityMatcher([ref]);
    return (rules || []).find((rule) => matcher(syncLib.ruleReferenceIdentity(rule)));
}

// ---------- files on disk ----------

function listFiles(dir, rel = '', out = []) {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const name = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) listFiles(dir, name, out);
        else out.push({ name, link: !e.isFile() });
    }
    return out;
}
const hashOf = (file) => crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');

// True only when both folders hold the same files with the same bytes. Anything unreadable is "not the same".
function sameFolderContent(a, b) {
    try {
        const left = listFiles(a);
        const right = new Map(listFiles(b).map((f) => [f.name.toLowerCase(), f]));
        if (left.length === 0 || left.length !== right.size) return false;
        const pairs = left.map((f) => [f, right.get(f.name.toLowerCase())]);
        if (pairs.some(([x, y]) => !y || x.link || y.link || fs.statSync(path.join(a, x.name)).size !== fs.statSync(path.join(b, y.name)).size)) return false;
        return pairs.every(([x, y]) => hashOf(path.join(a, x.name)) === hashOf(path.join(b, y.name)));
    } catch {
        return false;
    }
}

const stable = (v) => JSON.stringify(v === undefined ? null : v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));

function hasRealFiles(dir) {
    try { return listFiles(dir).length > 0; } catch { return false; }
}

const resolveDownloadPath = (downloadsDir, localPath) => (path.isAbsolute(localPath) ? localPath : path.join(downloadsDir, localPath));
const fileKey = (localPath) => lc(String(localPath || '').replace(/\//g, '\\'));

// How many download entries name each file, across every game.
function fileNameCounts(files) {
    const counts = new Map();
    for (const f of Object.values(files)) {
        if (!f || !f.localPath) continue;
        counts.set(fileKey(f.localPath), (counts.get(fileKey(f.localPath)) || 0) + 1);
    }
    return counts;
}

// ---------- the rows ----------

// A row's key says exactly what it would do, so a row that changed since a scan no longer has the same key.
function rowKey(row) {
    return crypto.createHash('sha1').update(stable([row.list, row.currentId, row.currentArchiveId, row.version,
        [...row.removeModIds].sort(), [...row.removeDownloadIds].sort(), row.relinkTo, row.ticked, [...row.asks].sort()])).digest('hex').slice(0, 20);
}

// world: { gameId, mods, enabledModKeys, files, collections: [{ id, name, rules, published }], oneProfile,
//          stagingDir, downloadsDir, scopeIds (Set of installed mod ids, or null for all) }
// -> { duplicates: [row], older: [row] }. A row: { key, list, mod, currentId, currentVersion, version, collections,
//    ticked, asks, removeModIds, removeDownloadIds, relinkTo, currentArchiveId }
function buildLists(world) {
    const { gameId, mods, files, collections, oneProfile, stagingDir, downloadsDir, scopeIds = null } = world;
    const enabledSet = new Set(world.enabledModKeys || []);
    const counts = fileNameCounts(files);
    const claimedBy = new Map(); // download id -> the installed mods that point at it
    for (const [id, m] of Object.entries(mods)) {
        if (!m || !m.archiveId) continue;
        if (!claimedBy.has(m.archiveId)) claimedBy.set(m.archiveId, []);
        claimedBy.get(m.archiveId).push(id);
    }
    const folderUsers = new Map(); // two records in one folder: removing one would delete the other's files
    for (const m of Object.values(mods)) {
        if (!m || !m.installationPath) continue;
        folderUsers.set(lc(m.installationPath), (folderUsers.get(lc(m.installationPath)) || 0) + 1);
    }
    const onDisk = (f) => !!f.localPath && fs.existsSync(resolveDownloadPath(downloadsDir, f.localPath));
    const shared = (f) => !!f && !!f.localPath && counts.get(fileKey(f.localPath)) > 1;
    const plainFileName = (f) => !!f.localPath && path.basename(f.localPath) === f.localPath;
    // May this entry (and its file) be removed? ownUsers: installed copies that are being removed with it.
    const removable = (id, ownUsers = []) => {
        const f = files[id];
        return !!f && f.state === 'finished' && Array.isArray(f.game) && f.game[0] === gameId && plainFileName(f)
            && !shared(f) && (claimedBy.get(id) || []).every((modId) => ownUsers.includes(modId));
    };

    const groups = installedGroups(mods, files, enabledSet);
    const unclaimed = Object.keys(files).filter((id) => !claimedBy.has(id)).map((id) => downloadFacts(id, files[id]));
    // Each extra download belongs to one current mod: the one with the same content, else the newest of its line.
    const downloadsOf = new Map(groups.map((g) => [g, []]));
    for (const d of unclaimed) {
        if (!removable(d.id)) continue;
        const matching = groups.filter((g) => sameLine(d, g.current));
        if (matching.length === 0) continue;
        const owner = matching.find((g) => sameContent(d, g.current))
            || matching.reduce((best, g) => ((compareVersions(g.current.version, best.current.version) || { order: 0 }).order > 0 ? g : best));
        downloadsOf.get(owner).push(d);
    }

    const duplicates = [];
    const older = [];
    for (const group of groups) {
        const { current } = group;
        if (scopeIds && !scopeIds.has(current.id)) continue;
        const currentFolder = current.mod.installationPath ? path.join(stagingDir, current.mod.installationPath) : null;
        if (!currentFolder || !hasRealFiles(currentFolder)) continue; // its files are missing: leave the whole mod alone

        const memberOf = collections.filter((c) => !!findMembershipRule(c.rules, { fileMD5: current.mod.attributes.fileMD5, modId: current.modId, fileId: current.fileId }))
            .map((c) => c.name);
        const archiveId = current.mod.archiveId || null;
        const base = { mod: current.name, modId: current.modId, currentId: current.id, currentVersion: current.version, currentArchiveId: archiveId, collections: memberOf };
        const found = { ticked: [], unticked: [], older: new Map() };
        const entry = (facts, { removeModIds = [], removeDownloadIds = [], relinkTo = null }) => ({ facts, removeModIds, removeDownloadIds, relinkTo });
        const addOlder = (item) => {
            const key = normalize(item.facts.version) || item.facts.id;
            const same = [...found.older.values()].find((list) => (compareVersions(list[0].facts.version, item.facts.version) || {}).order === 0);
            if (same) same.push(item); else found.older.set(key, [item]);
        };
        let mine = downloadsOf.get(group);

        // Does the mod's linked download hold its file? "Wrong" has to be shown (other content, or another Nexus file);
        // a record that says nothing is left as it is.
        const linked = archiveId && files[archiveId] ? downloadFacts(archiveId, files[archiveId]) : null;
        const linkedWrong = !!linked && (linked.md5 && current.md5 ? linked.md5 !== current.md5
            : !!(linked.modId && linked.fileId && current.fileId) && !sameNexusFile(linked, current));
        const hasItsFile = !!linked && !linkedWrong && onDisk(files[archiveId]);
        const isItsFile = (d) => (sameContent(d, current) || sameNexusFile(d, current)) && onDisk(files[d.id]);

        // The re-link: the mod points at a download that isn't its file, at one whose file is gone, or at none, and its
        // own download sits unused.
        if (!hasItsFile) {
            const own = mine.filter(isItsFile);
            const target = linked && shared(files[archiveId]) ? null : own.find((d) => sameContent(d, current)) || own[0];
            if (target) {
                mine = mine.filter((d) => d !== target);
                const removeOld = !!linked && removable(archiveId, [current.id]) && (claimedBy.get(archiveId) || []).length === 1;
                const asksOld = removeOld ? collectionsAskingFor(collections, [linked], current) : [];
                (asksOld.length === 0 ? found.ticked : found.unticked).push(entry({ ...current, id: target.id }, { relinkTo: target.id, removeDownloadIds: removeOld ? [archiveId] : [] }));
            } else {
                // Nowhere to link: any download holding its file may be the only copy there is.
                mine = mine.filter((d) => !isItsFile(d));
            }
        }

        for (const d of mine) {
            const content = sameContent(d, current);
            const verdict = content ? 'same' : versionVerdict(d, current);
            if (verdict === 'same') {
                const safe = content && collectionsAskingFor(collections, [d], current).length === 0;
                (safe ? found.ticked : found.unticked).push(entry({ ...d, version: current.version }, { removeDownloadIds: [d.id] }));
            } else if (verdict === 'older') {
                addOlder(entry(d, { removeDownloadIds: [d.id] }));
            } // newer, or can't tell: not listed
        }

        // "Switched off" is only known for the open profile, and removing a mod takes it from every profile. With more
        // than one profile (or when they can't be read), installed copies are left alone.
        for (const copy of oneProfile ? group.copies : []) {
            const folder = copy.mod.installationPath;
            if (!folder || path.basename(folder) !== folder || folderUsers.get(lc(folder)) !== 1) continue;
            const own = copy.mod.archiveId && files[copy.mod.archiveId] ? copy.mod.archiveId : null;
            if (own && shared(files[own])) continue; // its file is named twice: the copy is left as it is
            const takeDownload = own && removable(own, [copy.id]) ? [own] : [];
            const item = entry(copy, { removeModIds: [copy.id], removeDownloadIds: takeDownload });
            const verdict = sameContent(copy, current) ? 'same' : versionVerdict(copy, current);
            if (verdict === 'older') { addOlder(item); continue; }
            if (verdict !== 'same') continue;
            const downloadOk = !own || own === archiveId || sameContent(downloadFacts(own, files[own]), current);
            const safe = downloadOk
                && collectionsAskingFor(collections, [copy], current).length === 0
                && stable(copy.mod.attributes.installerChoices) === stable(current.mod.attributes.installerChoices)
                && (copy.mod.type || '') === (current.mod.type || '')
                && sameFolderContent(path.join(stagingDir, folder), currentFolder);
            (safe ? found.ticked : found.unticked).push({ ...item, facts: { ...copy, version: current.version } });
        }

        const row = (list, items, extra) => {
            const out = {
                ...base, list, version: items[0].facts.version, asks: [], ...extra,
                removeModIds: items.flatMap((i) => i.removeModIds),
                removeDownloadIds: [...new Set(items.flatMap((i) => i.removeDownloadIds))],
                relinkTo: (items.find((i) => i.relinkTo) || {}).relinkTo || null,
            };
            return { ...out, key: rowKey(out) };
        };
        if (found.ticked.length) duplicates.push(row('duplicate', found.ticked, { ticked: true, version: current.version }));
        if (found.unticked.length) duplicates.push(row('duplicate', found.unticked, { ticked: false, version: current.version }));
        for (const items of found.older.values()) {
            older.push(row('older', items, { ticked: false, asks: collectionsAskingFor(collections, items.map((i) => i.facts), current) }));
        }
    }
    const byName = (a, b) => a.mod.localeCompare(b.mod) || String(a.version).localeCompare(String(b.version)) || a.key.localeCompare(b.key);
    return { duplicates: duplicates.sort(byName), older: older.sort(byName) };
}

module.exports = {
    buildLists, installedGroups, compareVersions, versionVerdict, findMembershipRule, fileNameCounts, fileKey,
    resolveDownloadPath, sameFolderContent, collectionsAskingFor,
};
