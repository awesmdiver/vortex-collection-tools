'use strict';
// PGLite (hakasapl's in-game version of PGPatcher) reads modrules.json and settings.json from a folder of its own,
// normally <Data>\SKSE\Plugins\PGLite. Facts only; no PGPatcher/PGLite code is used here.

const fs = require('fs');
const path = require('path');

// Where the folder picker opens, and nothing else: the folder is never chosen for the person and never created.
function pgliteStartDir(skyrimDataDir) {
    if (!skyrimDataDir) return null;
    const dir = path.join(skyrimDataDir, 'SKSE', 'Plugins', 'PGLite');
    return fs.existsSync(dir) ? dir : null;
}

// A folder is taken as PGLite's when it is named PGLite, or holds a settings.json with "params" (PGLite can be told
// to keep its files elsewhere). PGPatcher's cfg folder has such a settings.json too and is not told apart here.
function looksLikePgliteDir(dir) {
    if (path.basename(path.resolve(dir)).toLowerCase() === 'pglite') return true;
    try {
        return !!JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).params;
    } catch {
        return false;
    }
}

// Keeps the file from before the first save as <name>.bak (never replaced), then writes through a temporary file in
// the same folder and a rename, so whoever reads the file gets all of the old one or all of the new one. Throws without
// having changed the file when either step fails; a missing folder is a failure, not something to create.
function writeKeepingBak(file, text) {
    if (fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) fs.copyFileSync(file, `${file}.bak`);
    const temp = `${file}.tmp-${process.pid}`;
    try {
        fs.writeFileSync(temp, text);
        fs.renameSync(temp, file);
    } catch (e) {
        fs.rmSync(temp, { force: true });
        throw e;
    }
}

module.exports = { pgliteStartDir, looksLikePgliteDir, writeKeepingBak };
