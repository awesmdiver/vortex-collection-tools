'use strict';
// The vortex-bridge.zip that ships with this copy of the tools, and the Bridge version inside it. That
// version is what "your Vortex Bridge is out of date" is measured against, so there is no hand-typed
// number that can fall behind the file a person is told to install.
//
// Where the zip is: at the app's own root, beside web/ and lib/ (build-release.ps1 puts it there; the
// installer packs the same tree). A developer run makes it with `.\build-bridge-zip.ps1` (gitignored).
// VCT_BRIDGE_ZIP points somewhere else (tests).
//
// build-bridge-zip.ps1 also runs this file (`node lib/bridge-package.js <zip>`), so a release cannot be
// built with a zip this reader cannot read.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const semver = require('semver');

const APP_ROOT = path.join(__dirname, '..');
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024; // info.json is a few hundred bytes; the Bridge's index.js is ~200 KB

function bridgeZipPath() {
    return process.env.VCT_BRIDGE_ZIP ? path.resolve(process.env.VCT_BRIDGE_ZIP) : path.join(APP_ROOT, 'vortex-bridge.zip');
}

// Every entry of a plain zip (stored or deflated; no zip64, which a small extension never needs), as
// { name, read() }. Names use '/' (Compress-Archive on Windows PowerShell writes '\').
function zipEntries(zip) {
    let eocd = -1;
    for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0xffff; i--) {
        if (zip.readUInt32LE(i) === EOCD_SIGNATURE) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip file');
    const count = zip.readUInt16LE(eocd + 10);
    let at = zip.readUInt32LE(eocd + 16);
    const entries = [];
    for (let n = 0; n < count; n++) {
        if (zip.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new Error('damaged zip directory');
        const method = zip.readUInt16LE(at + 10);
        const packedSize = zip.readUInt32LE(at + 20);
        const nameLength = zip.readUInt16LE(at + 28);
        const extraLength = zip.readUInt16LE(at + 30);
        const commentLength = zip.readUInt16LE(at + 32);
        const localAt = zip.readUInt32LE(at + 42);
        const name = zip.toString('utf8', at + 46, at + 46 + nameLength).replace(/\\/g, '/');
        entries.push({
            name,
            read() {
                if (zip.readUInt32LE(localAt) !== LOCAL_SIGNATURE) throw new Error('damaged zip entry');
                const start = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
                const packed = zip.subarray(start, start + packedSize);
                if (method === 0) return packed;
                if (method === 8) return zlib.inflateRawSync(packed, { maxOutputLength: MAX_ENTRY_BYTES });
                throw new Error(`unsupported zip compression method ${method}`);
            },
        });
        at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

// One file out of a plain zip.
function readZipEntry(zip, wantedName) {
    const entry = zipEntries(zip).find((e) => e.name === wantedName);
    if (!entry) throw new Error(`${wantedName} is not in the zip`);
    return entry.read();
}

// The files the Bridge loads that the zip lacks: starts at index.js and follows every relative
// require('./...') (in that file and each one it loads). [] means the zip is complete. A zip missing one
// makes Vortex load no Bridge at all (0.33.0 split index.js and history.js), so the build fails on it.
const RELATIVE_REQUIRE = /\brequire\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;
function missingBridgeRuntimeFiles(zip) {
    const byName = new Map(zipEntries(zip).map((e) => [e.name, e]));
    const missing = new Set();
    const seen = new Set();
    const queue = ['index.js'];
    while (queue.length) {
        const name = queue.shift();
        if (seen.has(name)) continue;
        seen.add(name);
        const entry = byName.get(name);
        if (!entry) { missing.add(name); continue; }
        if (!name.endsWith('.js')) continue;
        const text = entry.read().toString('utf8');
        for (const m of text.matchAll(RELATIVE_REQUIRE)) {
            const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), m[2]));
            // Node's own lookup order: exact name, then .js, .json, then a folder's index.js.
            const found = [target, `${target}.js`, `${target}.json`, `${target}/index.js`].find((c) => byName.has(c));
            queue.push(found || (path.posix.extname(target) ? target : `${target}.js`));
        }
    }
    return [...missing];
}

// The version in the zip's own info.json (the file Vortex itself reads). Throws with the reason.
function readBridgeZipVersion(zipPath) {
    const text = readZipEntry(fs.readFileSync(zipPath), 'info.json').toString('utf8').replace(/^﻿/, '');
    const version = semver.valid(JSON.parse(text).version);
    if (!version) throw new Error('info.json in the zip has no readable version');
    return version;
}

let cached = null; // { key, result }

// { zipPath, version, error } -- version is null when there is no zip or it cannot be read.
function getShippedBridge() {
    const zipPath = bridgeZipPath();
    let key;
    try {
        const stat = fs.statSync(zipPath);
        key = `${zipPath}|${stat.size}|${stat.mtimeMs}`;
    } catch {
        return { zipPath, version: null, error: 'not found' };
    }
    if (cached && cached.key === key) return cached.result;
    let result;
    try {
        result = { zipPath, version: readBridgeZipVersion(zipPath), error: null };
    } catch (e) {
        result = { zipPath, version: null, error: e.message };
    }
    cached = { key, result };
    return result;
}

module.exports = { bridgeZipPath, readZipEntry, readBridgeZipVersion, missingBridgeRuntimeFiles, getShippedBridge };

// `node lib/bridge-package.js <zip>`: prints the version, and fails when the zip cannot be read or lacks a
// file the Bridge loads. build-bridge-zip.ps1 and build-installer.ps1 run this.
if (require.main === module) {
    const zipPath = path.resolve(process.argv[2] || bridgeZipPath());
    try {
        const missing = missingBridgeRuntimeFiles(fs.readFileSync(zipPath));
        if (missing.length) {
            console.error(`The Vortex Bridge zip is missing a file the Bridge loads: ${missing.join(', ')}. ` +
                'Add it to bridge-files.json in the Vortex Bridge project.');
            process.exit(1);
        }
    } catch (e) {
        console.error(`Couldn't check the files in the Vortex Bridge zip: ${e.message}`);
        process.exit(1);
    }
    try {
        console.log(readBridgeZipVersion(zipPath));
    } catch (e) {
        console.error(`Couldn't read the Vortex Bridge version from the zip: ${e.message}`);
        process.exit(1);
    }
}
