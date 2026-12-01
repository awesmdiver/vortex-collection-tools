'use strict';
// The names the tools give their own files in the App Data folders that hold more than one. One answer for the list
// and delete (lib/app-data-manager.js) and for the one-time move into App Data (lib/app-data-migration.js): App Data
// and the old folders are ones the player chose, so a file is the tools' own only when its whole name says so.
// Every released version used these names (git history of the writers named below).

const path = require('path');
const { STAMP } = require('./own-files');

// web/rebuild-routes.js and cli/rebuild-collection.js: rebuild-<collectionModId>-<time stamp>.json
const RUN_REPORT = new RegExp(`^rebuild-.+-${STAMP}\\.json$`);
// lib/cycle-helper-history.js: <session time stamp>.json
const HISTORY_FILE = new RegExp(`^${STAMP}\\.json$`);
// lib/update-collection-v2-runner.js, one folder per collection
const TRACKING_FILE = new RegExp(`^(ucv2-apply-status|pre-update-${STAMP})\\.json$`);
// lib/archive-finder-db.js, with SQLite's own side files
const ARCHIVE_INDEX_FILE = /^vct_archive\.db(-wal|-shm|-journal)?$/i;
// Its name before 2026-08-27. Another program could use it too, so the content has to say it is ours.
const OLD_ARCHIVE_INDEX_FILE = /^archive\.db(-wal|-shm|-journal)?$/i;

const isRunReport = (name) => RUN_REPORT.test(name);
const isHistoryFile = (name) => HISTORY_FILE.test(name);
const isTrackingFile = (name) => TRACKING_FILE.test(name);

function isArchiveIndexFile(name, dir) {
    if (ARCHIVE_INDEX_FILE.test(name)) return true;
    if (!OLD_ARCHIVE_INDEX_FILE.test(name)) return false;
    // Required here so that listing App Data doesn't load SQLite unless an old index is really there.
    return require('./archive-finder-db').probeDatabase(path.join(dir, 'archive.db')) === 'ours';
}

module.exports = { isRunReport, isHistoryFile, isTrackingFile, isArchiveIndexFile };
