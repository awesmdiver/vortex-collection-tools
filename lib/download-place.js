'use strict';
// The one rule for removing or replacing a file in a downloads folder: only when it can be shown to be
// this mod's own file and that nothing else uses it. Anything that cannot be shown is left where it is.
// Two users:
//   - a download from Nexus (placeDownload / retireOldCopy): a file in the way goes only AFTER a good copy
//     has arrived; otherwise the new download is saved beside it. See TECHNICAL.md, "Never delete a
//     download first".
//   - "also delete the archive" for removed mods (lib/removed-mod-downloads.js), which passes `removal`.
//
// Proof it is this file (either is enough):
//   - Vortex's own download record for the file name carries this Nexus mod id + file id, or
//   - this tool's own record (the ledger below) says it downloaded that path for this mod id + file id.
// And nothing else uses it: no record for the name carries other ids or another game, no other installed mod
// points at it, and no mod, rule or installed collection.json names its md5. All of that needs Vortex's live
// lists, so with Vortex closed nothing is ever replaced.

const fs = require('fs');
const path = require('path');

const appConfig = require('./app-config');
const bridgeClient = require('./vortex-bridge-client');
const { hashFileMd5 } = require('./file-hash');

const lower = (s) => String(s || '').toLowerCase();
const pathKey = (p) => lower(path.resolve(p));
const samePath = (a, b) => pathKey(a) === pathKey(b);

// ---- This tool's own record of what it downloaded ----
function ledgerPath() {
    // VCT_DOWNLOAD_LEDGER points somewhere else (tests).
    if (process.env.VCT_DOWNLOAD_LEDGER) return process.env.VCT_DOWNLOAD_LEDGER;
    const dir = appConfig.resolveDataDir('downloads', path.join(__dirname, '..', 'config'));
    return path.join(dir, 'downloaded-archives.json');
}

function readLedger() {
    try {
        const data = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        return data && typeof data.files === 'object' && data.files ? data : { files: {} };
    } catch {
        return { files: {} }; // no ledger means no proof from it, which only ever keeps a file
    }
}

// Never fails the download: a lost entry only means that file is kept later.
function recordDownload(filePath, { gameDomain, source, md5 }) {
    try {
        const ledger = readLedger();
        ledger.files[pathKey(filePath)] = { gameDomain, modId: source.modId, fileId: source.fileId, md5, at: new Date().toISOString() };
        const file = ledgerPath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(ledger, null, 2));
        fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
        console.warn(`[download-place] couldn't record the download of "${path.basename(filePath)}": ${e.message}`);
    }
}

function ledgerNames(filePath, { gameDomain, source }) {
    const entry = readLedger().files[pathKey(filePath)];
    return !!entry && entry.gameDomain === gameDomain
        && String(entry.modId) === String(source.modId) && String(entry.fileId) === String(source.fileId);
}

// The mods of every installed collection.json. Throws when one cannot be read. `include` skips folders.
function readCollectionFiles(stagingDir, include = () => true) {
    const found = [];
    for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !include(entry.name)) continue;
        let text;
        try {
            text = fs.readFileSync(path.join(stagingDir, entry.name, 'collection.json'), 'utf8');
        } catch (e) {
            if (e.code === 'ENOENT') continue;
            throw e;
        }
        found.push({ folder: entry.name, mods: JSON.parse(text).mods || [] });
    }
    return found;
}

const UNPROVEN = 'unproven'; // it cannot be shown to be this mod's file
const IN_USE = 'in-use'; // something else uses it
const UNCHECKED = 'unchecked'; // whether anything else uses it cannot be checked
const keep = (kind, why) => ({ kind, why });

// null = this file may be removed or replaced. Otherwise { kind, why }.
// ownerModId: the installed mod being repaired or updated, when the caller knows it.
// removal (only for removed mods' downloads): { lists: { modsData, downloadsData }, modIds, collectionIds
// (the Vortex entries that are going: they do not count as users), alsoWanted (collection.json mods still
// to come), cache }. In that case the recorded md5 also proves the file, and ANY other user keeps it.
async function judge(filePath, { source, gameDomain, ownerModId = null, stagingDir = null, removal = null }) {
    try {
        const hasIds = !!source && source.modId != null && source.fileId != null;
        if (!source || (!removal && !hasIds)) return keep(UNPROVEN, 'this download has no Nexus file id to compare with');
        const isThisFile = (ids) => !!ids && hasIds && String(ids.modId) === String(source.modId) && String(ids.fileId) === String(source.fileId);

        const modsData = removal ? removal.lists.modsData : await bridgeClient.getAllMods();
        const downloadsData = removal ? removal.lists.downloadsData : modsData && await bridgeClient.getAllDownloads();
        if (!modsData || !modsData.mods || !downloadsData || !downloadsData.files) {
            return keep(UNCHECKED, "Vortex's lists can't be read, so it can't be shown that nothing else uses it");
        }
        const mods = modsData.mods;
        const gameId = modsData.gameId || downloadsData.gameId || 'skyrimse';
        const name = lower(path.basename(filePath));
        const records = Object.entries(downloadsData.files)
            .filter(([, d]) => d && d.localPath && lower(path.basename(d.localPath)) === name);

        let recordProves = false;
        for (const [, d] of records) {
            // Only the active game's mods are listed, so another game's download cannot be shown to be unused.
            if (Array.isArray(d.game) && d.game.length > 0 && !d.game.includes(gameId)) return keep(UNCHECKED, "Vortex lists it for another game, whose mods can't be checked");
            if (d.state && d.state !== 'finished' && d.state !== 'failed') return keep(UNCHECKED, 'Vortex is still working on it');
            const ids = d.modInfo && d.modInfo.nexus && d.modInfo.nexus.ids;
            if (!hasIds || !ids || ids.modId == null || ids.fileId == null) continue;
            if (!isThisFile(ids)) return keep(UNPROVEN, 'Vortex lists it as a different Nexus file');
            recordProves = true;
        }

        const cache = (removal && removal.cache) || {};
        const hashes = cache.hashes || (cache.hashes = new Map());
        const hashed = async () => {
            const key = pathKey(filePath);
            if (!hashes.has(key)) hashes.set(key, lower(await hashFileMd5(filePath)));
            return hashes.get(key);
        };
        let proven = recordProves || (hasIds && ledgerNames(filePath, { gameDomain, source }));
        if (!proven && removal && source.md5) proven = (await hashed()) === lower(source.md5);
        if (!proven) return keep(UNPROVEN, "it can't be shown to be this mod's file");

        const going = (key) => !!removal && (removal.modIds.has(key) || removal.collectionIds.has(key));
        const live = Object.entries(mods).filter(([key, m]) => m && !going(key));
        const recordIds = new Set(records.map(([id]) => id));
        const users = new Set(live.filter(([, m]) => recordIds.has(m.archiveId)).map(([key]) => key));
        for (const [, d] of records) {
            const marked = d.installed && d.installed.modId;
            // For a removal, a marker naming a mod that is going, or no longer there, is left over from it.
            if (marked && (!removal || (mods[marked] && !going(marked)))) users.add(marked);
        }
        if (removal) {
            if (users.size > 0) return keep(IN_USE, `another mod uses it (${[...users].join(', ')})`);
        } else {
            if (users.size > 1) return keep(IN_USE, 'more than one mod uses it');
            for (const key of users) {
                const attrs = (mods[key] && mods[key].attributes) || null;
                if (!attrs || !isThisFile(attrs) || (ownerModId && key !== ownerModId)) return keep(IN_USE, `another mod uses it (${key})`);
            }
        }

        const md5 = await hashed();
        // A removal also keeps a file that something else names by its Nexus ids: another list that includes
        // this same mod. (A download keeps only what names these exact bytes: the same mod listed elsewhere
        // wants the good copy.)
        const names = (hash, ids) => lower(hash) === md5 || (!!removal && isThisFile(ids));
        for (const [key, m] of live) {
            const a = m.attributes || {};
            if (names(a.fileMD5, a)) return keep(IN_USE, `a mod was installed from exactly this file (${key})`);
            // For a removal only "this is needed" rules count: Vortex leaves load-order rules naming removed mods.
            const asks = (m.rules || []).some((r) => r && r.reference && (!removal || r.type === 'requires' || r.type === 'recommends')
                && names(r.reference.fileMD5, r.reference.repo));
            if (asks) return keep(IN_USE, `a collection or rule asks for exactly this file (${key})`);
        }
        const namedBy = (list) => list.some((m) => m && m.source && names(m.source.md5, m.source));
        if (removal && namedBy(removal.alsoWanted || [])) return keep(IN_USE, 'the new revision of the collection still lists it');
        const staging = stagingDir || appConfig.loadConfig().staging;
        if (staging) {
            // For a removal, a folder left over from a collection Vortex no longer has installed is not a user
            // (the same rule as syncRunner.dropGhostCollections).
            const include = removal ? (folder) => !!mods[folder] && !going(folder) : undefined;
            const files = cache.collections || (cache.collections = readCollectionFiles(staging, include));
            const collection = files.find((c) => namedBy(c.mods));
            if (collection) return keep(IN_USE, `a collection asks for exactly this file (${collection.folder})`);
        }
        return null;
    } catch (e) {
        return keep(UNCHECKED, `it couldn't be checked (${e.message})`);
    }
}

// null = this file may be removed or replaced. Otherwise why it has to stay (for the log).
async function whyKeep(filePath, context) {
    const verdict = await judge(filePath, context);
    return verdict ? verdict.why : null;
}

// Removes a wrong copy once the good one is in at newPath. Never throws; true only when it was removed.
async function retireOldCopy(oldPath, newPath, context) {
    if (!oldPath || !newPath || samePath(oldPath, newPath) || !fs.existsSync(oldPath) || !fs.existsSync(newPath)) return false;
    const why = await whyKeep(oldPath, context);
    if (why) {
        console.log(`[download-place] kept "${path.basename(oldPath)}" beside the new download: ${why}.`);
        return false;
    }
    try {
        fs.unlinkSync(oldPath);
        console.log(`[download-place] removed "${path.basename(oldPath)}", an earlier or broken copy of the file just downloaded.`);
        return true;
    } catch (e) {
        console.warn(`[download-place] couldn't remove "${path.basename(oldPath)}": ${e.message}`);
        return false;
    }
}

// Moves a finished, checked download (tempPath) into destDir and returns where it ended up.
//   name free                      -> that name
//   same bytes already there       -> the file already there is used, the new copy is dropped
//   there, provably replaceable    -> replaced in one rename
//   anything else                  -> "<name>.1.<ext>", ".2", ... (the way Vortex names a second copy)
async function placeDownload({ tempPath, destDir, finalName, md5, source, gameDomain, ownerModId, stagingDir }) {
    const safeName = path.basename(finalName);
    const ext = path.extname(safeName);
    const stem = safeName.slice(0, safeName.length - ext.length);
    for (let n = 0; n < 100; n += 1) {
        const candidate = path.join(destDir, n === 0 ? safeName : `${stem}.${n}${ext}`);
        if (fs.existsSync(candidate)) {
            if (lower(await hashFileMd5(candidate)) === lower(md5)) {
                fs.rmSync(tempPath, { force: true });
                return candidate;
            }
            const why = await whyKeep(candidate, { source, gameDomain, ownerModId, stagingDir });
            if (why) {
                console.log(`[download-place] "${path.basename(candidate)}" stays: ${why}.`);
                continue;
            }
            try {
                fs.renameSync(tempPath, candidate); // replaces it; if this fails the old file is still whole
            } catch (e) {
                console.warn(`[download-place] couldn't replace "${path.basename(candidate)}" (${e.message}); saving beside it.`);
                continue;
            }
        } else {
            fs.renameSync(tempPath, candidate);
        }
        recordDownload(candidate, { gameDomain, source, md5 });
        return candidate;
    }
    throw new Error(`There are too many copies of "${safeName}" in your downloads folder. Remove the extra copies, then try again.`);
}

module.exports = { placeDownload, retireOldCopy, whyKeep, judge, recordDownload };
