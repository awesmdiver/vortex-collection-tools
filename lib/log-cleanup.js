'use strict';
// The one definition of "a tool's log", for both things that delete logs: old logs deleting themselves (Settings > Logs,
// on by default, 30 days; runs once, in the background, after the server has started) and Settings' Delete Logs button,
// with its count and confirmation (no age limit).
//
// The Logs folder can be one the player chose and may hold anything, so a file is deleted only when BOTH its folder and
// its whole name are ones a tool here writes (LOG_FILES). Everything else stays. It looks only at files directly in
// those folders, never goes through a link, and never removes a folder. rebuild-collection/ is deliberately not listed:
// with no App Data folder set, the saved run reports that Resume and Retry read live there. The one place a file outside
// those folders counts is LOOSE_LOG_FILES.

const fs = require('fs');
const path = require('path');
const appConfig = require('./app-config');

const KEEP_DAYS_CHOICES = [7, 30, 90];
const DAY_MS = 24 * 60 * 60 * 1000;

// Names as written by: lib/app-logger.js, lib/update-trace.js and lib/ucv2-decision-log.js, lib/merge-v2-runner.js,
// lib/pgtools-run-report.js. A new log writer adds its pattern here, or its files are simply never deleted.
const ISO_STAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';
const TRACE = 'update-collection-trace-\\d{8}-\\d{6}';
const REVIEW = '-review(-\\d+)?';
const APP_LOG = /^app-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.log$/;
const MERGE_FAILURE_LOG = new RegExp(`^merge-failure-${ISO_STAMP}\\.log$`);
const LOG_FILES = {
    app: [APP_LOG],
    'update-collection': [
        new RegExp(`^${TRACE}(${REVIEW})?\\.jsonl$`),
        new RegExp(`^${TRACE}(${REVIEW})?-summary\\.txt$`),
    ],
    'merge-plugins': [MERGE_FAILURE_LOG],
    pgpatcher: [new RegExp(`^pgtools-(check|scan|build)-${ISO_STAMP}\\.log$`)],
};
// From 2026-07-27 to 2026-09-14, with no Logs folder chosen, every tool wrote straight into the built-in folder (a
// chosen folder always had the sub-folders), so these two names count loose there and nowhere else. The saved run
// reports that lay beside them (rebuild-*.json) are not logs.
const LOOSE_LOG_FILES = [APP_LOG, MERGE_FAILURE_LOG];

// The settings, read strictly: loadConfig() answers with the defaults when the file can't be read, which here would
// mean deleting in a folder the player didn't choose, or after they turned this off. Returns { skip: reason } whenever
// anything is in doubt.
function readCleanupSettings(configPath = appConfig.CONFIG_PATH) {
    let onDisk;
    try {
        onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
        return { skip: `the settings file couldn't be read (${e.message})` };
    }
    if (!onDisk || typeof onDisk !== 'object' || Array.isArray(onDisk)) return { skip: "the settings file couldn't be read" };
    const settings = { ...appConfig.DEFAULT_CONFIG, ...onDisk };
    const loggingOn = !!settings.appLogEnabled;
    if (settings.logAutoDelete !== true) return { skip: 'off', loggingOn };
    if (!KEEP_DAYS_CHOICES.includes(settings.logKeepDays)) return { skip: 'the number of days to keep logs is not one of the choices', loggingOn };
    const chosen = settings.logsDir || null;
    if (chosen !== null && (typeof chosen !== 'string' || !path.isAbsolute(chosen))) return { skip: 'the Logs folder is not a full path', loggingOn };
    return { logsRoot: chosen || appConfig.DEFAULT_LOGS_DIR, days: settings.logKeepDays, loggingOn };
}

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// logsRoot/name, only when it is a real folder that sits right there (not a link or junction to somewhere else).
async function ownFolder(logsRoot, name) {
    try {
        const folder = path.join(logsRoot, name);
        const info = await fs.promises.lstat(folder);
        if (!info.isDirectory() || info.isSymbolicLink()) return null;
        const [real, realRoot] = await Promise.all([fs.promises.realpath(folder), fs.promises.realpath(logsRoot)]);
        return samePath(real, path.join(realRoot, name)) ? folder : null;
    } catch {
        return null;
    }
}

// The files directly in `folder` whose whole name matches. A link of any kind is not a file here.
async function matchingFiles(folder, patterns) {
    let entries;
    try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); } catch { return []; }
    return entries.filter((e) => e.isFile() && patterns.some((p) => p.test(e.name))).map((e) => path.join(folder, e.name));
}

// Full paths of every tool log under logsRoot. A folder that is not a full path has none.
async function findToolLogs(logsRoot) {
    if (typeof logsRoot !== 'string' || !path.isAbsolute(logsRoot)) return [];
    const found = samePath(logsRoot, appConfig.DEFAULT_LOGS_DIR) ? await matchingFiles(logsRoot, LOOSE_LOG_FILES) : [];
    for (const [name, patterns] of Object.entries(LOG_FILES)) {
        const folder = await ownFolder(logsRoot, name);
        if (folder) found.push(...await matchingFiles(folder, patterns));
    }
    return found;
}

// Deletes the tools' own log files last changed more than `days` ago. keep: files that must stay (the log being
// written now). A file that can't be deleted (in use) stays.
async function deleteOldLogs({ logsRoot, days, keep = [], now = Date.now() }) {
    const cutoff = now - days * DAY_MS;
    let deleted = 0;
    let failed = 0;
    for (const file of await findToolLogs(logsRoot)) {
        if (keep.some((k) => k && samePath(k, file))) continue;
        try {
            const info = await fs.promises.lstat(file);
            if (!info.isFile() || !(info.mtimeMs < cutoff)) continue;
            await fs.promises.unlink(file);
            deleted += 1;
        } catch (e) {
            if (e.code !== 'ENOENT') failed += 1;
        }
    }
    return { deleted, failed };
}

// One whole pass with its one log line (only when logging is on). Never throws.
async function runLogCleanup({ configPath, keep, now } = {}) {
    let settings = {};
    try {
        settings = readCleanupSettings(configPath);
        if (settings.skip) {
            if (settings.skip !== 'off' && settings.loggingOn !== false) console.warn(`[log-cleanup] No old logs deleted: ${settings.skip}.`);
            return { deleted: 0, failed: 0, skipped: settings.skip };
        }
        const result = await deleteOldLogs({ logsRoot: settings.logsRoot, days: settings.days, keep, now });
        if (settings.loggingOn) {
            const stayed = result.failed ? ` ${result.failed} couldn't be deleted and stayed.` : '';
            console.log(`[log-cleanup] Deleted ${result.deleted} old log file${result.deleted === 1 ? '' : 's'} (older than ${settings.days} days).${stayed}`);
        }
        return result;
    } catch (e) {
        if (settings.loggingOn) console.warn(`[log-cleanup] Stopped: ${e.message}`);
        return { deleted: 0, failed: 0, skipped: e.message };
    }
}

// The server's start-up call: returns at once.
function startLogCleanup(options) {
    setImmediate(() => { runLogCleanup(options); });
}

module.exports = { KEEP_DAYS_CHOICES, LOG_FILES, readCleanupSettings, findToolLogs, deleteOldLogs, runLogCleanup, startLogCleanup };
