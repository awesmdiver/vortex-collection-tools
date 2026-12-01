'use strict';
// Which files in a merge's output folder the merge made, so deleting a saved merge removes those and nothing else.
// The output folder sits in a folder the player chose, and one with the merge's name may have been there already,
// with their own things in it. The assets a merge copies can have any name, so from 2026-12-01 each merge writes
// the list of files it created (FILE_LIST, beside merge.json). A merge saved before that has no list: only the
// files whose names say they are the merge's are removed, and anything else stays with its folder.

const fs = require('fs');
const path = require('path');
const own = require('./own-files');
const { FLAG_LIGHT_MASTER } = require('./esp-header');

const FILE_LIST = 'vct-merge-files.json';
const PLUGIN_NAME = /\.(esp|esm|esl)$/i;
// lib/merge-v2-worker.js's writeArtifacts and log, in the merge's "merge - <name>" folder.
const RECORD_FILES = ['map.json', 'fidCache.json', FILE_LIST];
const RECORD_LOG = new RegExp(`^merge_v2_${own.STAMP}\\.txt$`);

const plainName = (n) => typeof n === 'string' && !!n && path.basename(n) === n && n !== '.' && n !== '..';

// Every real file under dir, as paths relative to it with forward slashes. Never goes through a link.
function filesUnder(dir, rel = '', found = []) {
    for (const e of own.entriesOf(path.join(dir, rel)) || []) {
        const name = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) filesUnder(dir, name, found);
        else if (e.isFile()) found.push(name);
    }
    return found;
}

function readFileList(recordFolder) {
    try {
        const list = JSON.parse(fs.readFileSync(path.join(recordFolder, FILE_LIST), 'utf8'));
        return Array.isArray(list.files) ? list.files.filter((f) => f && typeof f.path === 'string') : [];
    } catch {
        return [];
    }
}

function stampOf(file) {
    const info = fs.lstatSync(file);
    return { size: info.size, modified: info.mtimeMs };
}
const sameStamp = (a, b) => !!a && !!b && a.size === b.size && Math.abs(a.modified - b.modified) < 2;
const lower = (f) => f.toLowerCase();

// Call before something writes into a merge's output folder (the merge itself, or Relink Scripts): what is there
// now, and the list already saved for this merge.
function startFileList(mergeSubfolder, mergeName) {
    const recordFolder = path.join(mergeSubfolder, `merge - ${mergeName}`);
    return {
        mergeSubfolder,
        before: new Map(filesUnder(mergeSubfolder).map((f) => [lower(f), stampOf(path.join(mergeSubfolder, f))])),
        listed: new Map(readFileList(recordFolder).map((f) => [lower(f.path), f])),
    };
}

// Call after the last write. Listed: every file that wasn't there before, and every already-listed one (with its new
// size and time only if this write changed it, so a file the player changed in between stays theirs). A file that
// was there before and was never listed is not the merge's, even when it was written over.
function writeFileList(started, recordFolder) {
    const files = [];
    for (const rel of filesUnder(started.mergeSubfolder)) {
        if (path.basename(rel) === FILE_LIST) continue;
        const now = stampOf(path.join(started.mergeSubfolder, rel));
        const was = started.before.get(lower(rel));
        const entry = started.listed.get(lower(rel));
        if (!was) files.push({ path: rel, ...now });
        else if (entry) files.push(sameStamp(was, now) ? { path: rel, size: entry.size, modified: entry.modified } : { path: rel, ...now });
    }
    fs.mkdirSync(recordFolder, { recursive: true });
    fs.writeFileSync(path.join(recordFolder, FILE_LIST), JSON.stringify({ files }, null, 2));
    return files;
}

// True when every step from root down to the file is a real folder, ending in a real file inside root.
function realFileInside(root, file) {
    const rel = path.relative(root, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    let current = root;
    const parts = rel.split(path.sep);
    for (const part of parts.slice(0, -1)) {
        current = path.join(current, part);
        if (!own.isRealFolder(current)) return false;
    }
    return own.isRealFile(file);
}

// The files to delete for one saved merge, merge.json last so a delete that stops half way stays listed.
function mergeOwnFiles({ mergeSubfolder, recordFolder, json }) {
    const found = new Map();
    const add = (file) => { if (realFileInside(mergeSubfolder, file)) found.set(path.resolve(file).toLowerCase(), path.resolve(file)); };
    if (plainName(json.filename) && PLUGIN_NAME.test(json.filename)) {
        add(path.join(mergeSubfolder, json.filename));
        add(path.join(mergeSubfolder, 'seq', `${path.basename(json.filename, path.extname(json.filename))}.seq`));
    }
    if (json.action === 'backup-remove') {
        for (const p of json.plugins || []) {
            if (plainName(p.filename) && PLUGIN_NAME.test(p.filename)) add(path.join(mergeSubfolder, 'Backup', p.filename));
        }
    }
    for (const listed of readFileList(recordFolder)) {
        const file = path.join(mergeSubfolder, listed.path);
        if (!realFileInside(mergeSubfolder, file)) continue;
        if (sameStamp(stampOf(file), listed)) add(file);
    }
    for (const e of own.entriesOf(recordFolder) || []) {
        if (e.isFile() && (RECORD_FILES.includes(e.name) || RECORD_LOG.test(e.name))) add(path.join(recordFolder, e.name));
    }
    const details = path.resolve(recordFolder, 'merge.json');
    found.delete(details.toLowerCase());
    return [...found.values(), details];
}

// Deletes the merge's own files, then each folder that held one only if it is then empty, up to and including the
// output folder. Returns { folderRemoved }: false means something that isn't the merge's is still in it.
function deleteMergeFiles(merge) {
    const root = path.resolve(merge.mergeSubfolder);
    const folders = new Set([path.resolve(merge.recordFolder), root]);
    for (const file of mergeOwnFiles(merge)) {
        own.removeFile(file);
        for (let dir = path.dirname(file); dir.length > root.length; dir = path.dirname(dir)) folders.add(dir);
    }
    for (const dir of [...folders].sort((a, b) => b.length - a.length)) own.removeFolderIfEmpty(dir);
    return { folderRemoved: !fs.existsSync(root) };
}

// The plugin's bytes with the light flag cleared (the 4 flag bytes of its first record): "Flag as Light" changes
// that one bit in the merged plugin after the copy was made (lib/esp-light-flag.js's setLightFlag).
function withoutLightFlag(content) {
    if (content.length < 12 || content.toString('latin1', 0, 4) !== 'TES4') return content;
    const copy = Buffer.from(content);
    copy.writeUInt32LE((copy.readUInt32LE(8) & ~FLAG_LIGHT_MASTER) >>> 0, 8);
    return copy;
}

// True when copyPath is a real file holding what the merged plugin holds (the light flag aside): a copy the tool
// made of it.
function isCopyOfMergedPlugin(copyPath, pluginPath) {
    try {
        if (!PLUGIN_NAME.test(copyPath) || !own.isRealFile(copyPath) || !own.isRealFile(pluginPath)) return false;
        if (fs.lstatSync(copyPath).size !== fs.lstatSync(pluginPath).size) return false;
        return withoutLightFlag(fs.readFileSync(copyPath)).equals(withoutLightFlag(fs.readFileSync(pluginPath)));
    } catch {
        return false;
    }
}

const hasFileList = (recordFolder) => own.isRealFile(path.join(recordFolder, FILE_LIST));

module.exports = { FILE_LIST, hasFileList, startFileList, writeFileList, mergeOwnFiles, deleteMergeFiles, isCopyOfMergedPlugin };
