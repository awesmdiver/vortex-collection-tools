'use strict';
// Update Collection trace (2026-11-21): one JSON-lines file per Update Collection run, in the Logs folder
// (`<logs>/update-collection/update-collection-trace-<YYYYMMDD-HHMMSS>.jsonl`), recording every step in order so
// Vortex's "External Changes" screen can be matched mod by mod afterwards. READ-ONLY toward everything outside
// the trace file: it only stats files and reads Vortex's deployment manifest. It records paths, names, sizes,
// times, inode and link counts; never file contents, keys or account details. A failure inside the trace is
// logged once and never fails the update (every public function here swallows its own errors).
//
// Line shape: { run, seq, t (ISO time), ms (since the run began), type, ...fields }. One line is appended per
// event with appendFileSync, so a crash mid-run leaves only whole lines. Field names are documented in
// TECHNICAL.md ("Update Collection trace").
//
// The rule used for the predictions mirrors what Vortex's own deploy check does (read 2026-11-21, see
// diagnostics/update-collection-external-changes/findings-log.md): per manifest file it stats the staging file and
// lstats the Data file; for hard links a file counts as still linked only when both have the same inode AND the
// link count is above 1.

const fs = require('fs');
const path = require('path');

const MTIME_TOLERANCE_MS = 2000;

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) {
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function traceFileName(date = new Date()) { return `update-collection-trace-${stamp(date)}.jsonl`; }

// ---------- file-system facts (read-only) ----------

// { exists, size, mtimeMs, nlink, ino, isLink } for one path; lstat so a symbolic link is seen as itself.
function statInfo(p) {
    try {
        const s = fs.lstatSync(p, { bigint: true });
        return {
            exists: true, size: Number(s.size), mtimeMs: Math.round(Number(s.mtimeMs)),
            nlink: Number(s.nlink), ino: String(s.ino), isLink: s.isSymbolicLink(),
        };
    } catch {
        return { exists: false };
    }
}

// Every file under dir: [{ p: relative path with forward slashes, s: size, m: mtimeMs, n: nlink, i: inode }].
function listTree(dir) {
    const out = [];
    const walk = (abs, rel) => {
        let entries;
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const childAbs = path.join(abs, e.name);
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) { walk(childAbs, childRel); continue; }
            const st = statInfo(childAbs);
            if (st.exists) out.push({ p: childRel, s: st.size, m: st.mtimeMs, n: st.nlink, i: st.ino });
        }
    };
    walk(dir, '');
    return out;
}

// ---------- Vortex's deployment manifest (read-only) ----------

// Looks for vortex.deployment*.json in the Data folder, then the staging folder; reads every one it finds.
// Returns { found, files: [{ file, row }], notes: [...] } where row is the manifest's own entry, unchanged.
function readDeploymentManifests({ dataDir, stagingDir }) {
    const notes = [];
    const rows = [];
    const seen = [];
    for (const dir of [dataDir, stagingDir].filter(Boolean)) {
        let names = [];
        try { names = fs.readdirSync(dir).filter((n) => /^vortex\.deployment.*\.json$/i.test(n)); } catch { /* folder unreadable */ }
        for (const name of names) {
            const full = path.join(dir, name);
            try {
                const raw = fs.readFileSync(full, 'utf8').replace(/^﻿/, '');
                const data = JSON.parse(raw);
                const files = Array.isArray(data.files) ? data.files : null;
                if (!files) { notes.push(`${full}: no "files" list`); continue; }
                seen.push({ path: full, entries: files.length, bytes: raw.length, keys: Object.keys(data).filter((k) => k !== 'files') });
                for (const row of files) rows.push({ manifest: full, row });
            } catch (e) {
                notes.push(`${full}: ${e.message}`);
            }
        }
    }
    if (seen.length === 0 && notes.length === 0) notes.push('no vortex.deployment*.json found in the Data or staging folder');
    return { found: seen.length > 0, manifests: seen, rows, notes };
}

// The manifest entries that belong to one mod: `source` is the mod's staging folder name.
function manifestRowsForMod(manifest, folderName) {
    const want = String(folderName || '').toLowerCase();
    return manifest.rows.filter((r) => r.row && String(r.row.source || '').toLowerCase() === want);
}

// Where the Data file of one manifest row lives: `target` when it is a full path, else under the Data folder.
function dataPathFor(row, dataDir) {
    const rel = String(row.relPath || '');
    const target = row.target ? String(row.target) : '';
    const base = target && path.isAbsolute(target) ? target : path.join(dataDir || '', target);
    return path.join(base, rel);
}

// One row per manifest file of the mod: staging facts and Data facts side by side.
function snapshotModFiles({ stagingModDir, rows, dataDir }) {
    return rows.map(({ row }) => {
        const rel = String(row.relPath || '');
        const stg = statInfo(path.join(stagingModDir, rel));
        const dat = statInfo(dataPathFor(row, dataDir));
        return {
            p: rel.replace(/\\/g, '/'),
            stg, dat,
            sameInode: !!(stg.exists && dat.exists && stg.ino === dat.ino),
            manifestTime: row.time !== undefined ? row.time : null,
        };
    });
}

// ---------- Vortex's own rule, as read from its source ----------

// Category and default action for one file row (from snapshotModFiles), given whether the mod's staging folder exists.
//   modified        both files exist and the Data file is not a link to the staging file (hard-link rule: same inode AND nlink > 1)
//   source-deleted  staging file gone, Data file still there
//   links-deleted   Data file gone, staging file there
//   unchanged       still linked (or both gone)
// defaultAction:  'staging-wins' | 'OLD Data file would overwrite the new staging file' |
//                 'OLD Data file would be moved back into the updated mod' | 'Data file would be deleted' | 'none'
function vortexCategory(f, modFolderExists = true) {
    const { stg, dat } = f;
    if (dat.exists && dat.isLink) return { category: 'unchanged', defaultAction: 'none', note: 'Data file is a symbolic link (not reported by Vortex)' };
    if (stg.exists && dat.exists) {
        const linked = f.sameInode && dat.nlink > 1;
        if (linked) return { category: 'unchanged', defaultAction: 'none' };
        return {
            category: 'modified',
            defaultAction: stg.mtimeMs > dat.mtimeMs ? 'staging-wins' : 'OLD Data file would overwrite the new staging file',
        };
    }
    if (!stg.exists && dat.exists) {
        return {
            category: 'source-deleted',
            defaultAction: modFolderExists ? 'OLD Data file would be moved back into the updated mod' : 'Data file would be deleted',
        };
    }
    if (stg.exists && !dat.exists) return { category: 'links-deleted', defaultAction: 'none' };
    return { category: 'unchanged', defaultAction: 'none' };
}

// Counts and the non-unchanged rows for one mod, plus the "would likely be listed as" summary.
function predictForMod(fileRows, modFolderExists = true) {
    const counts = { modified: 0, 'source-deleted': 0, 'links-deleted': 0, unchanged: 0 };
    const actions = { 'staging-wins': 0, 'OLD Data file would overwrite the new staging file': 0, 'OLD Data file would be moved back into the updated mod': 0, 'Data file would be deleted': 0 };
    const rows = [];
    for (const f of fileRows) {
        const v = vortexCategory(f, modFolderExists);
        counts[v.category] += 1;
        if (actions[v.defaultAction] !== undefined) actions[v.defaultAction] += 1;
        if (v.category !== 'unchanged') rows.push({ p: f.p, category: v.category, defaultAction: v.defaultAction, stgMtime: f.stg.exists ? f.stg.mtimeMs : null, datMtime: f.dat.exists ? f.dat.mtimeMs : null, stgIno: f.stg.ino || null, datIno: f.dat.ino || null, datNlink: f.dat.nlink || null });
    }
    const m = counts.modified > 0, d = counts['source-deleted'] > 0;
    const listedAs = m && d ? 'both' : m ? 'modified' : d ? 'source deleted' : 'neither';
    return { counts, actions, listedAs, rows, isPrediction: true };
}

// ---------- listing diff ----------

// before/after are listTree() results. changed = size or mtime differs; inodeChanged = same path, new inode.
function diffListings(before, after, manifestPaths = null) {
    const b = new Map(before.map((r) => [r.p.toLowerCase(), r]));
    const a = new Map(after.map((r) => [r.p.toLowerCase(), r]));
    const added = [], removed = [], changed = [], unchanged = [], recreated = [], inPlace = [];
    for (const [k, r] of a) {
        const o = b.get(k);
        if (!o) { added.push(r.p); continue; }
        if (o.s !== r.s || o.m !== r.m) changed.push(r.p); else unchanged.push(r.p);
        if (o.i !== r.i) recreated.push(r.p); else inPlace.push(r.p);
    }
    for (const [k, r] of b) if (!a.has(k)) removed.push(r.p);
    const out = { added, removed, changed, unchangedCount: unchanged.length, recreatedNewInode: recreated, writtenInPlaceSameInode: inPlace.length };
    if (manifestPaths) {
        const mp = new Set(manifestPaths.map((p) => String(p).replace(/\\/g, '/').toLowerCase()));
        out.inManifestNotInStaging = [...mp].filter((p) => !a.has(p));
        out.inStagingNotInManifest = after.filter((r) => !mp.has(r.p.toLowerCase())).map((r) => r.p);
    }
    return out;
}

// ---------- the writer ----------

function createTrace({ dir, run, now = Date.now, fileName } = {}) {
    const startedAt = now();
    const runId = run || `${stamp(new Date(startedAt))}-${Math.random().toString(36).slice(2, 6)}`;
    // No folder (logging is off): nothing is written, but the run's counts are still kept for the "Before you deploy" card.
    const file = dir ? path.join(dir, fileName || traceFileName(new Date(startedAt))) : null;
    let seq = 0;
    let broken = false;
    let ready = false;
    const ctx = {};
    const stats = new Map(); // per mod: counts for the summary
    const failures = [];

    function event(type, fields) {
        if (broken || !file) return;
        try {
            if (!ready) { fs.mkdirSync(dir, { recursive: true }); ready = true; }
            seq += 1;
            const t = now();
            const line = JSON.stringify({ run: runId, seq, t: new Date(t).toISOString(), ms: t - startedAt, type, ...(fields || {}) });
            fs.appendFileSync(file, line + '\n', 'utf8');
        } catch (e) {
            broken = true;
            try { console.warn(`[update-trace] could not write the trace (${e && e.message}); the update carries on without it`); } catch { /* nothing */ }
        }
    }
    return {
        runId, file, ctx, stats, failures, startedAt,
        event, now,
        get broken() { return broken; },
        fail(step, err) { failures.push({ step, error: err && err.message ? err.message : String(err) }); event('failure', { step, error: err && err.message ? err.message : String(err) }); },
        modStat(key) { if (!stats.has(key)) stats.set(key, {}); return stats.get(key); },
    };
}

// ---------- the active trace (one apply at a time) ----------

let active = null;
function setActive(t) { active = t || null; }
function getActive() { return active; }
// No-op when no Update Collection run is being traced, so Rebuild Collection and the others are untouched.
function emit(type, fields) {
    if (!active) return;
    try {
        if (type === 'extract-start') active.ctx.extractStartedAtMs = active.now();
        active.event(type, fields);
    } catch { /* never fails the caller */ }
}

module.exports = {
    createTrace, setActive, getActive, emit, traceFileName,
    statInfo, listTree, readDeploymentManifests, manifestRowsForMod, dataPathFor, snapshotModFiles,
    vortexCategory, predictForMod, diffListings, MTIME_TOLERANCE_MS,
};
