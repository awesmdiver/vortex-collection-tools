'use strict';
// The collection package this tool fetched from Nexus, kept so bundled mods of that revision can be read
// (lib/bundle-resolver.js). It lives in this tool's own folder, one per collection. It is never written into
// the downloads folder: "<collectionModId>.7z" there can be the package Vortex itself downloaded.

const fs = require('fs');
const path = require('path');
const appConfig = require('./app-config');

function storeDir() {
    // VCT_COLLECTION_PACKAGES_DIR points somewhere else (tests).
    if (process.env.VCT_COLLECTION_PACKAGES_DIR) return process.env.VCT_COLLECTION_PACKAGES_DIR;
    return appConfig.resolveDataDir('collection-packages', path.join(__dirname, '..', 'config', 'collection-packages'));
}

function packagePath(collectionModId) {
    return path.join(storeDir(), `${path.basename(String(collectionModId))}.7z`);
}

// Copies to a temporary name first, so a copy that fails leaves the one already kept as it was.
function keepPackage(collectionModId, fromPath) {
    const target = packagePath(collectionModId);
    const temp = `${target}.part`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
        fs.copyFileSync(fromPath, temp);
        fs.renameSync(temp, target);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    return target;
}

function keptPackage(collectionModId) {
    const target = packagePath(collectionModId);
    return fs.existsSync(target) ? target : null;
}

module.exports = { keepPackage, keptPackage };
