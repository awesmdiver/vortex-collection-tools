'use strict';
// Save Cleaner's own backup store -- a save file (.ess + its paired .skse) is far more valuable to
// a real playthrough than a re-extractable mod folder, so this deliberately does NOT reuse Rebuild
// Collection's own pruneOldBackups (lib/collection-runner.js) or Update Collection's state-backup
// store (lib/vortex-sync/lib.js's STATE_BACKUPS_DIR) as-is -- neither is a clean fit: the former
// groups by a modId-prefixed folder name (no meaning here) and the latter's root is hardcoded, not
// user-configurable (this tool's backup root IS, per the mockup's own Settings section). Instead
// this combines the SIMPLER slice-and-delete keep-N logic pruneStateBackups uses with a
// user-configurable root the way pruneOldBackups has one -- see each function's own header comment
// for exactly which existing pattern it mirrors.
//
// One backup = one dated subfolder containing BOTH files from one save (never just the .ess), plus
// a tiny metadata.json recording the original filename/directory so Restore knows exactly where a
// backup came from without the user having to remember or retype it.

const fs = require('fs');
const path = require('path');
const own = require('./own-files');

function timestampSlug(date) {
    return date.toISOString().replace(/[:.]/g, '-');
}

// Takes a backup of one save (both files, if the co-save exists) into `<backupRoot>/<original
// basename>-<timestamp>/`. Called right before ANY write that could destroy the original: overwriting
// via "Save", and (defensively) before restoring a different backup over the live saves folder.
// Silently returns null if backupRoot isn't configured -- Save/Save As both still work without one,
// per this tool's own "blank is a supported state" convention (see lib/app-config.js).
function backupSave(backupRoot, essPath, cosavePath) {
    if (!backupRoot) return null;
    const baseName = path.basename(essPath, path.extname(essPath));
    const backupDir = path.join(backupRoot, `${baseName}-${timestampSlug(new Date())}`);
    fs.mkdirSync(backupDir, { recursive: true });
    const essDest = path.join(backupDir, path.basename(essPath));
    fs.copyFileSync(essPath, essDest);
    let cosaveDest = null;
    if (cosavePath && fs.existsSync(cosavePath)) {
        cosaveDest = path.join(backupDir, path.basename(cosavePath));
        fs.copyFileSync(cosavePath, cosaveDest);
    }
    const metadata = {
        originalEssPath: essPath,
        originalCosavePath: cosavePath || null,
        createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(backupDir, 'metadata.json'), JSON.stringify(metadata, null, 2));
    return { backupDir, essPath: essDest, cosavePath: cosaveDest };
}

// ---------- What counts as one of this tool's backups ----------
// The backup folder is one the player chose and may hold anything. Every released version with Save Cleaner (v1.4.0
// to v1.6.1) wrote exactly what backupSave() above writes, and a folder may be deleted only when all of it is
// provably that:
//   - a real folder named <save name>-<time stamp>
//   - a metadata.json that reads, with a real createdAt and an originalEssPath whose save name is that <save name>
//   - nothing in it but metadata.json and the save files that record names (no folder, no link, nothing else)
// A folder with missing or damaged details can't be proven to be ours, so it is kept and reported.
const BACKUP_DIR_NAME = new RegExp(`^(.+)-${own.STAMP}$`);
const DETAILS_FILE = 'metadata.json';

function readDetails(dir) {
    try {
        const file = path.join(dir, DETAILS_FILE);
        if (!own.isRealFile(file)) return null;
        const details = JSON.parse(fs.readFileSync(file, 'utf8'));
        return details && typeof details === 'object' && !Array.isArray(details) ? details : null;
    } catch {
        return null;
    }
}

// { files } when the folder is provably one of ours (files: what is in it, the details file last), otherwise
// { keptBecause }.
function judgeBackupDir(dir) {
    const named = path.basename(dir).match(BACKUP_DIR_NAME);
    if (!named) return { keptBecause: 'its name is not one this tool gives a backup' };
    if (!own.isRealFolder(dir)) return { keptBecause: 'it is a link, not a folder' };
    const details = readDetails(dir);
    if (!details) return { keptBecause: 'its backup details are missing or damaged' };
    const { originalEssPath, originalCosavePath, createdAt } = details;
    if (typeof originalEssPath !== 'string' || typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))
        || !(originalCosavePath === null || typeof originalCosavePath === 'string')) {
        return { keptBecause: 'its backup details are missing or damaged' };
    }
    if (path.basename(originalEssPath, path.extname(originalEssPath)) !== named[1]) {
        return { keptBecause: 'its backup details are for a different save' };
    }
    const expected = [DETAILS_FILE, path.basename(originalEssPath), originalCosavePath && path.basename(originalCosavePath)].filter(Boolean);
    const entries = own.entriesOf(dir);
    if (!entries) return { keptBecause: "it can't be read" };
    if (entries.some((e) => !e.isFile() || !expected.some((n) => own.sameName(n, e.name)))) {
        return { keptBecause: 'it holds something this tool did not put there' };
    }
    const files = entries.map((e) => e.name).sort((a, b) => Number(own.sameName(a, DETAILS_FILE)) - Number(own.sameName(b, DETAILS_FILE)));
    return { files: files.map((n) => path.join(dir, n)) };
}

function readBackupRoot(backupRoot) {
    if (!backupRoot) return [];
    return (own.entriesOf(backupRoot) || []).filter((e) => e.isDirectory()).map((e) => {
        const dir = path.join(backupRoot, e.name);
        const details = readDetails(dir) || {};
        return { name: e.name, dir, createdAt: details.createdAt || null, originalEssPath: typeof details.originalEssPath === 'string' ? details.originalEssPath : null, ...judgeBackupDir(dir) };
    });
}

const newestFirst = (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();

// What Restore offers, newest first ({name, dir, createdAt, originalEssPath}): every folder whose details say where
// it came from, including one the player has since added a file to.
function listSaveBackups(backupRoot) {
    return readBackupRoot(backupRoot).filter((b) => b.originalEssPath)
        .map(({ name, dir, createdAt, originalEssPath }) => ({ name, dir, createdAt, originalEssPath }))
        .sort(newestFirst);
}

// What may be deleted, newest first. The count, Delete all and "keep the newest N" all use this.
function listOwnSaveBackups(backupRoot) {
    return readBackupRoot(backupRoot).filter((b) => b.files).sort(newestFirst);
}

// Folders that look like backups of ours but can't be proven to be: they stay, and are reported.
function listKeptSaveFolders(backupRoot) {
    return readBackupRoot(backupRoot).filter((b) => !b.files && BACKUP_DIR_NAME.test(b.name))
        .map(({ name, keptBecause }) => ({ name, keptBecause }));
}

// Deletes the given backups file by file, then each folder only if it is then empty. Looked at again right before
// deleting. One that fails doesn't stop the others; the first error is thrown at the end. Returns the names deleted.
function removeBackups(backups) {
    const deleted = [];
    let firstError = null;
    for (const backup of backups) {
        try {
            const now = judgeBackupDir(backup.dir);
            if (!now.files) continue;
            for (const file of now.files) own.removeFile(file);
            if (own.removeFolderIfEmpty(backup.dir)) deleted.push(backup.name);
        } catch (e) {
            firstError = firstError || e;
        }
    }
    if (firstError) throw firstError;
    return deleted;
}

// "Keep the newest N": null/undefined means unlimited, and so does anything that isn't a whole number of 1 or more
// (these backups are a safety net, there is no "keep none").
function pruneSaveBackups(backupRoot, maxToKeep) {
    if (!Number.isInteger(maxToKeep) || maxToKeep < 1) return { deleted: [] };
    return { deleted: removeBackups(listOwnSaveBackups(backupRoot).slice(maxToKeep)) };
}

function deleteAllSaveBackups(backupRoot) {
    const deleted = removeBackups(listOwnSaveBackups(backupRoot));
    const kept = listKeptSaveFolders(backupRoot);
    for (const k of kept) console.warn(`[save-cleaner] Kept "${k.name}" in the save backup folder: ${k.keptBecause}.`);
    return { deleted, kept };
}

// Restores one backup's own files back to their ORIGINAL recorded location (metadata.json's
// originalEssPath/originalCosavePath) -- a real, hard-to-reverse overwrite of whatever currently
// sits there, so callers (web/save-cleaner-routes.js) must gate this behind the same explicit
// confirmation any other real overwrite in this app requires. Validates the backup dir is genuinely
// inside the configured backupRoot first (same "never trust a client-submitted path" guard every
// other restore/delete route in this app already applies -- e.g. Merge History's own resolveMergeById).
function restoreSaveBackup(backupRoot, backupDirName) {
    const resolvedRoot = path.resolve(backupRoot);
    const backupDir = path.resolve(backupRoot, backupDirName);
    if (backupDir !== resolvedRoot && !backupDir.startsWith(resolvedRoot + path.sep)) {
        throw new Error('That backup could not be found.');
    }
    const metadataPath = path.join(backupDir, 'metadata.json');
    if (!fs.existsSync(metadataPath)) throw new Error('That backup is missing its own metadata and cannot be restored automatically.');
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    if (!metadata.originalEssPath) throw new Error('That backup does not record where it came from.');

    const essName = path.basename(metadata.originalEssPath);
    const backedUpEss = path.join(backupDir, essName);
    if (!fs.existsSync(backedUpEss)) throw new Error(`Backup is missing its own .ess file (${essName}).`);
    fs.mkdirSync(path.dirname(metadata.originalEssPath), { recursive: true });
    fs.copyFileSync(backedUpEss, metadata.originalEssPath);

    let restoredCosave = false;
    if (metadata.originalCosavePath) {
        const cosaveName = path.basename(metadata.originalCosavePath);
        const backedUpCosave = path.join(backupDir, cosaveName);
        if (fs.existsSync(backedUpCosave)) {
            fs.copyFileSync(backedUpCosave, metadata.originalCosavePath);
            restoredCosave = true;
        }
    }
    return { restoredEssPath: metadata.originalEssPath, restoredCosavePath: restoredCosave ? metadata.originalCosavePath : null };
}

module.exports = { backupSave, listSaveBackups, listOwnSaveBackups, listKeptSaveFolders, pruneSaveBackups, deleteAllSaveBackups, restoreSaveBackup };
