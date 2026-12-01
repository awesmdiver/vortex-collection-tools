'use strict';
// The review's "these files are missing and can't be downloaded" check (2026-11-28). A user ran an update with
// automatic downloads off and only found out from the result screen. Read-only: it looks at the downloads folder and
// hashes only the files whose size could be the wanted one. Nexus files only (nothing else can be downloaded by
// anyone from here), and only asked when a download really is not possible.

const fs = require('fs');
const path = require('path');
const { ARCHIVE_EXTENSIONS, resolveDomainDownloadsDir } = require('./archive-locator');
const { hashFileMd5 } = require('./file-hash');
const { downloadAbility } = require('./auto-download-setting');
const { plainGameDomain } = require('./game-domain');

const SIZE_TOLERANCE_BYTES = 1024; // the same fallback window lib/archive-locator.js uses
const DEFAULT_DOMAIN = 'skyrimspecialedition';

// One listing per folder, however many mods are asked about.
function indexFolder(cache, dir) {
    if (!cache.has(dir)) {
        let rows = [];
        try {
            rows = fs.readdirSync(dir)
                .filter((n) => ARCHIVE_EXTENSIONS.has(path.extname(n).toLowerCase()))
                .map((n) => { try { return { path: path.join(dir, n), size: fs.statSync(path.join(dir, n)).size }; } catch { return null; } })
                .filter(Boolean);
        } catch { rows = null; } // the folder can't be read: nothing honest to say about it
        cache.set(dir, rows);
    }
    return cache.get(dir);
}

// The same answer locateArchive() would give, as a yes/no.
async function isOnDisk(rows, source) {
    let candidates = rows.filter((r) => r.size === source.fileSize);
    if (candidates.length === 0) candidates = rows.filter((r) => Math.abs(r.size - source.fileSize) <= SIZE_TOLERANCE_BYTES);
    if (!source.md5) return candidates.length > 0;
    for (const c of candidates) {
        try { if ((await hashFileMd5(c.path)) === source.md5) return true; } catch { /* unreadable: not this one */ }
    }
    return false;
}

function nexusFileUrl(mod) {
    const domain = plainGameDomain(mod.domainName) || DEFAULT_DOMAIN;
    return `https://www.nexusmods.com/${domain}/mods/${encodeURIComponent(mod.source.modId)}?tab=files&file_id=${encodeURIComponent(mod.source.fileId)}`;
}

// mods: [{ key, name, source, domainName }]. -> { canDownload, reason, missing: [{ key, name, fileName, url }] }
async function findMissingDownloads({ mods, downloadsDir, ability = downloadAbility() }) {
    if (ability.canDownload !== false) return { ...ability, missing: [] };
    const cache = new Map();
    const missing = [];
    for (const mod of mods || []) {
        const s = mod && mod.source;
        if (!s || s.type !== 'nexus' || s.modId == null || s.fileId == null) continue;
        const rows = indexFolder(cache, resolveDomainDownloadsDir(downloadsDir, mod.domainName));
        if (!rows || await isOnDisk(rows, s)) continue;
        missing.push({ key: mod.key, name: mod.name, fileName: s.logicalFilename || mod.name, url: nexusFileUrl(mod) });
    }
    return { ...ability, missing };
}

module.exports = { findMissingDownloads, nexusFileUrl };
