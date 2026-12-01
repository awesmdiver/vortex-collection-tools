'use strict';
// The few things every "delete only what the tools made" rule needs. Backup folders and App Data can be folders the
// player chose and may hold anything, so a delete names what it removes and never goes through a link. Kept free of
// project requires so any module can use it.

const fs = require('fs');
const path = require('path');

// The time stamp the tools put in names: new Date().toISOString().replace(/[:.]/g, '-')
const STAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';

// A folder that really is here: not a link or junction to somewhere else.
function isRealFolder(p) {
    try {
        const info = fs.lstatSync(p);
        return info.isDirectory() && !info.isSymbolicLink();
    } catch {
        return false;
    }
}

function isRealFile(p) {
    try {
        return fs.lstatSync(p).isFile();
    } catch {
        return false;
    }
}

// The folder's entries (a link is neither a file nor a folder in them), or null when it can't be read.
function entriesOf(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return null;
    }
}

// Deletes one real file. A link, a folder or nothing there is left alone. True only when a file was deleted.
function removeFile(p) {
    if (!isRealFile(p)) return false;
    fs.unlinkSync(p);
    return true;
}

// Removes a folder only when nothing is left in it. Never throws; true when it was removed.
function removeFolderIfEmpty(dir) {
    if (!isRealFolder(dir)) return false;
    try {
        fs.rmdirSync(dir); // fails on a folder that holds anything
        return true;
    } catch {
        return false;
    }
}

const sameName = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

module.exports = { STAMP, isRealFolder, isRealFile, entriesOf, removeFile, removeFolderIfEmpty, sameName };
