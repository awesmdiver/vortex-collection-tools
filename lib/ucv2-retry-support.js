'use strict';
// What Update Collection's per-mod Retry needs besides the install itself (2026-11-28):
//   - one write at a time: two Retry clicks used to run side by side, both writing to Vortex and the staging folder;
//   - what each Retry is doing right now, for the page to show (the Retry request answers only at the end);
//   - the apply's own entry for every mod that failed, so a Retry does not review the whole collection again;
//   - the download frames a running mod's row shows.

// ---------- one write at a time ----------
let tail = Promise.resolve();
let pending = 0;
function writesBusy() { return pending > 0; }
// Runs fn after every write queued before it has ended (however it ended). onWait fires when it has to wait.
function queueWrite(fn, onWait) {
    if (pending > 0 && onWait) { try { onWait(); } catch { /* display only */ } }
    pending += 1;
    const run = tail.then(() => fn());
    tail = run.then(() => {}, () => {}).then(() => { pending -= 1; });
    return run;
}

// ---------- "Clean up the rules" ----------
// It takes its turn in the same line (an apply or Retry started meanwhile waits), and while it runs the other writes
// that do not wait in line (deploy, the Continue Update buttons) are refused.
let rulesCleaning = false;
function rulesCleanRunning() { return rulesCleaning; }
async function runRulesClean(fn) {
    rulesCleaning = true;
    try { return await queueWrite(fn); } finally { rulesCleaning = false; }
}
const RULES_CLEAN_RUNNING_MESSAGE = "The collection's rules are being cleaned up. Wait for that to finish, then try again.";

// ---------- what a Retry is doing ----------
const statuses = new Map();
const statusKey = (collectionModId, modId) => `${collectionModId}|${modId}`;
function setRetryStatus(collectionModId, modId, stage, extra = {}) { statuses.set(statusKey(collectionModId, modId), { stage, ...extra }); }
function clearRetryStatus(collectionModId, modId) { statuses.delete(statusKey(collectionModId, modId)); }
function getRetryStatus(collectionModId, modId) { return statuses.get(statusKey(collectionModId, modId)) || null; }

// ---------- the failed mods of the last apply(s) ----------
const ENTRY_TTL_MS = 6 * 60 * 60 * 1000;
const kept = new Map(); // collectionModId -> { revision, savedAt, byKey: Map(modId -> { u } | { m }) }
// entries: [[modId, { u } or { m }]]. An optional-mods pass on the same revision adds to the main apply's list.
function rememberFailedMods(collectionModId, revision, entries, now = Date.now()) {
    let rec = kept.get(collectionModId);
    if (!rec || String(rec.revision) !== String(revision)) rec = { revision, savedAt: now, byKey: new Map() };
    rec.savedAt = now;
    for (const [key, value] of entries) rec.byKey.set(String(key), value);
    kept.set(collectionModId, rec);
}
function failedModFor(collectionModId, modId, now = Date.now()) {
    const rec = kept.get(collectionModId);
    if (!rec || now - rec.savedAt > ENTRY_TTL_MS) return null;
    return rec.byKey.get(String(modId)) || null;
}
function forgetFailedMods(collectionModId) { kept.delete(collectionModId); }

// ---------- download progress ----------
const PROGRESS_EVERY_MS = 500;
// Callbacks for one download: report({ received, total }) at most twice a second, and always for the last byte.
function throttledProgress(report, now = Date.now) {
    let last = 0;
    return (received, total) => {
        const t = now();
        if (t - last < PROGRESS_EVERY_MS && !(total && received >= total)) return;
        last = t;
        report({ received, total });
    };
}
// The apply screen's frames for one mod's row.
function downloadFrames(onProgress, modId, name) {
    return {
        onStart: () => onProgress({ type: 'mod-phase', modId, name, phase: 'downloading' }),
        onProgress: throttledProgress((p) => onProgress({ type: 'mod-phase', modId, name, phase: 'downloading', ...p })),
        onEnd: (ok) => onProgress({ type: 'mod-phase', modId, name, phase: ok ? 'downloaded' : 'download-waiting' }),
    };
}

module.exports = {
    queueWrite, writesBusy, rulesCleanRunning, runRulesClean, RULES_CLEAN_RUNNING_MESSAGE, setRetryStatus, clearRetryStatus, getRetryStatus,
    rememberFailedMods, failedModFor, forgetFailedMods, throttledProgress, downloadFrames,
};
