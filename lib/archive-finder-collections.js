'use strict';
// Archive Finder: "which collection lists this archive". Reads the collection.json of every collection
// Vortex really has installed and stores, in the Archive Finder's own index, which indexed archives each
// one lists. Nothing here reads an archive or hashes a file: the archive is found through what Vortex
// already recorded (its download list gives each file's MD5), then by the collection's logical file name.
//
// Which collections count is decided by the shared helpers from the "Required by" fixes
// (lib/sync-runner.js: dropGhostCollections, liveMembersOfCollection), so a deleted collection's leftover
// folder, or a Workshop draft's cached copy, never counts.

const fs = require('node:fs');
const path = require('node:path');

const NO_BRIDGE_NOTE = 'Vortex could not be reached, so some collections listed here may no longer be installed.';

function normalizeName(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// One lookup over the indexed archives and Vortex's download records, built once per refresh.
//   archives: [{ id, name }]   downloadFiles: Vortex's downloads.files map, or null (Bridge not reached)
function buildArchiveLookup(archives, downloadFiles) {
    const byName = new Map();
    for (const a of archives) byName.set(String(a.name).toLowerCase(), a.id);
    const byMd5 = new Map();
    const byNexus = new Map();
    for (const rec of Object.values(downloadFiles || {})) {
        if (!rec || !rec.localPath) continue;
        const id = byName.get(path.basename(String(rec.localPath)).toLowerCase());
        if (id === undefined) continue;
        if (rec.fileMD5) byMd5.set(String(rec.fileMD5).toLowerCase(), id);
        const ids = rec.modInfo && rec.modInfo.nexus && rec.modInfo.nexus.ids;
        if (ids && ids.modId != null && ids.fileId != null) byNexus.set(`${ids.modId}:${ids.fileId}`, id);
    }
    const normalized = archives.map((a) => ({
        id: a.id,
        base: normalizeName(path.basename(String(a.name), path.extname(String(a.name)))),
        name: String(a.name),
    }));
    return { byMd5, byNexus, normalized };
}

// The indexed archive a collection.json mod entry points at, or null. Same order Update Collection and
// Rebuild use: the file's MD5 first, then the logical file name (the name must also carry the Nexus mod
// id when the entry has one, so a short common name cannot match every archive).
function findArchiveForSource(lookup, source) {
    if (!source) return null;
    if (source.md5) {
        const hit = lookup.byMd5.get(String(source.md5).toLowerCase());
        if (hit !== undefined) return hit;
    }
    if (source.modId != null && source.fileId != null) {
        const hit = lookup.byNexus.get(`${source.modId}:${source.fileId}`);
        if (hit !== undefined) return hit;
    }
    const logical = normalizeName(source.logicalFilename);
    if (logical.length < 4) return null;
    const idToken = source.modId != null ? String(source.modId) : null;
    const matches = lookup.normalized.filter((a) => {
        if (!a.base.includes(logical)) return false;
        if (idToken && !new RegExp(`(^|[^0-9])${idToken}([^0-9]|$)`).test(a.name)) return false;
        return true;
    });
    return matches.length === 1 ? matches[0].id : null;
}

function readCollectionFile(p) {
    try {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        return { mods: Array.isArray(raw.mods) ? raw.mods : [], info: raw.info || {} };
    } catch {
        return { mods: [], info: {} };
    }
}

// Pure matching: collections = [{ key, name, version, mods:[collection.json mod entries] }].
// Returns [{ collectionKey, collectionName, collectionVersion, archiveId }] (one row per archive).
function matchCollectionsToArchives(collections, archives, downloadFiles) {
    const lookup = buildArchiveLookup(archives, downloadFiles);
    const rows = [];
    for (const c of collections) {
        const seen = new Set();
        for (const mod of c.mods) {
            const id = findArchiveForSource(lookup, mod && mod.source);
            if (id === null || seen.has(id)) continue;
            seen.add(id);
            rows.push({ collectionKey: c.key, collectionName: c.name, collectionVersion: c.version || '', archiveId: id });
        }
    }
    return rows;
}

// Refreshes the stored collection info. Never reads an archive. deps (all optional, for tests):
//   bridge { checkBridgeAvailable, getAllMods, getAllDownloads }, syncRunner, matcher { buildLiveIdentityIndex, resolveLiveModId }
async function refreshCollectionInfo({ archiveDb, staging, deps = {} }) {
    const bridge = deps.bridge || require('./vortex-bridge-client');
    const syncRunner = deps.syncRunner || require('./sync-runner');
    const matcherLib = deps.matcher || require('./vortex-live-fomod-choices');

    let liveMods = null;
    let downloadFiles = null;
    try {
        if (await bridge.checkBridgeAvailable()) {
            const mods = await bridge.getAllMods();
            if (mods && mods.mods) liveMods = mods.mods;
            const dl = await bridge.getAllDownloads();
            if (dl && dl.files) downloadFiles = dl.files;
        }
    } catch {
        liveMods = null;
    }

    const installed = staging ? syncRunner.listInstalledCollections(staging) : [];
    const real = syncRunner.dropGhostCollections(installed, liveMods, { log: () => {} });
    const matcher = liveMods ? matcherLib.buildLiveIdentityIndex(liveMods) : null;

    const collections = real.map((c) => {
        const file = readCollectionFile(c.collectionJsonPath);
        const live = liveMods && liveMods[c.modId];
        const version = (live && live.attributes && live.attributes.version) || file.info.version || '';
        const mods = liveMods
            ? syncRunner.liveMembersOfCollection(c, liveMods, {
                readMods: () => file.mods,
                resolveKey: (s) => matcherLib.resolveLiveModId(matcher, s),
            })
            : file.mods;
        return { key: c.modId, name: c.name, version: String(version || ''), mods };
    });

    const rows = matchCollectionsToArchives(collections, archiveDb.listArchivePaths().map((a) => ({ id: a.id, name: path.basename(a.path) })), downloadFiles);
    const matchedArchives = new Set(rows.map((r) => r.archiveId)).size;
    const meta = {
        updatedAt: Date.now(),
        collectionCount: collections.length,
        archiveCount: matchedArchives,
        vortexReached: !!liveMods,
    };
    archiveDb.replaceCollectionLinks(rows, meta);
    return meta;
}

module.exports = { refreshCollectionInfo, matchCollectionsToArchives, findArchiveForSource, buildArchiveLookup, NO_BRIDGE_NOTE };
