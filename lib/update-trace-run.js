'use strict';
// The Update Collection trace, wired to one apply (see lib/update-trace.js for the writer and the rules).
// Every function here is safe to call whether or not a trace is running and never throws: a problem inside the
// trace is logged once and the update carries on exactly as it would without it.

const path = require('path');
const trace = require('./update-trace');

function safe(fn) { try { return fn(); } catch (e) { try { const t = trace.getActive(); if (t) t.fail('trace-internal', e); } catch { /* nothing */ } return undefined; } }

function guessDeployMethod(fileRows) {
    if (fileRows.some((f) => f.dat.exists && f.dat.isLink)) return 'symbolic link (inferred: a Data file is a symbolic link)';
    if (fileRows.some((f) => f.sameInode && f.dat.nlink > 1)) return 'hard link (inferred: a Data file shares its inode with the staging file)';
    if (fileRows.some((f) => f.stg.exists && f.dat.exists)) return 'copy or no longer linked (inferred: both files exist but do not share an inode)';
    return 'unknown';
}

// Starts the trace for one apply. Returns the trace (or null when it could not even start).
async function beginRun({ review, collectionModId, staging, dataDir, logsDir, bridgeClient, now }) {
    return safe(async () => {
        const t = trace.createTrace({ dir: logsDir, now });
        trace.setActive(t);
        t.ctx.stagingDir = staging;
        t.ctx.dataDir = dataDir || null;
        const manifest = trace.readDeploymentManifests({ dataDir, stagingDir: staging });
        t.ctx.manifest = manifest;
        if (!t.file) return t; // logging is off: only the counts are kept, so nothing below is needed
        let bridgeVersion = 'unknown';
        try {
            const h = bridgeClient.getBridgeHealth ? await bridgeClient.getBridgeHealth() : null;
            if (h && h.version) bridgeVersion = String(h.version);
        } catch { /* version stays unknown */ }
        if (bridgeClient.setCallObserver) {
            bridgeClient.setCallObserver((c) => safe(() => {
                if (t.ctx.onBridgeCall) t.ctx.onBridgeCall(c); // the decision log's own list of writes (lib/ucv2-decision-log.js)
                // Reads are listed by route only; a write carries its full body (mod ids, attribute names and values).
                const isWrite = String(c.method).toUpperCase() !== 'GET';
                t.event('bridge-call', {
                    mod: t.ctx.mod || null, method: c.method, route: c.path, ok: c.ok, callMs: c.ms,
                    error: c.error, body: isWrite && c.body !== undefined ? capJson(c.body, 6000) : undefined,
                });
            }));
        }
        t.event('run-start', {
            collectionModId, collectionName: review && review.collectionName,
            oldRevision: review && review.installedRevision != null ? review.installedRevision : null,
            newRevision: review && review.newRevisionNumber != null ? review.newRevisionNumber : null,
            counts: review ? { updated: review.updated.length, added: review.added.length, removed: review.removed.length } : null,
            stagingDir: staging, gameDataDir: dataDir || null,
            bridgeVersion, vortexBridgeAnswering: bridgeVersion !== 'unknown',
            deploymentMethod: 'unknown (the Bridge does not report it; each mod-before line carries a guess from the files)',
            bridgeFailureTotals: bridgeClient.getBridgeFailureTotals ? bridgeClient.getBridgeFailureTotals() : null,
            node: process.version, platform: process.platform,
        });
        t.event('manifest', { found: manifest.found, manifests: manifest.manifests, notes: manifest.notes, totalRows: manifest.rows.length });
        try { console.log(`[update-trace] detailed trace for this run: ${path.basename(t.file)} (in the Logs folder)`); } catch { /* nothing */ }
        return t;
    });
}

function capJson(v, max) {
    let s;
    try { s = JSON.stringify(v); } catch { return '[unserializable]'; }
    if (s && s.length > max) return s.slice(0, max) + `...[cut, ${s.length} chars]`;
    try { return JSON.parse(s); } catch { return s; }
}

// The step the apply is in, so a rule write can be traced to the step that sent it. null = the mod loops.
function setStep(step) { const t = trace.getActive(); if (t) t.ctx.step = step || null; }

// Before anything about this mod is changed. Returns an opaque state for modAfter.
function modBefore({ u, vortexModId, stagingModDir, bridgeClient }) {
    const t = trace.getActive();
    if (!t) return null;
    return safe(() => {
        const src = (x) => (x && x.source) || {};
        t.ctx.mod = { vortexModId, name: u.new.name };
        t.ctx.extractStartedAtMs = null;
        const listing = trace.listTree(stagingModDir);
        const manifestRows = trace.manifestRowsForMod(t.ctx.manifest || { rows: [] }, path.basename(stagingModDir));
        const files = trace.snapshotModFiles({ stagingModDir, rows: manifestRows, dataDir: t.ctx.dataDir });
        t.event('mod-start', {
            vortexModId, name: u.new.name,
            old: { version: u.old.version, fileId: src(u.old).fileId, modId: src(u.old).modId },
            new: { version: u.new.version, fileId: src(u.new).fileId, modId: src(u.new).modId },
            stagingModDir, stagingFolderExists: listing.length > 0 || trace.statInfo(stagingModDir).exists,
            bridgeFailureTotals: bridgeClient && bridgeClient.getBridgeFailureTotals ? bridgeClient.getBridgeFailureTotals() : null,
        });
        t.event('mod-before-staging', { vortexModId, fileCount: listing.length, files: listing });
        t.event('mod-before-manifest', {
            vortexModId, manifestRowCount: manifestRows.length, deployMethodGuess: guessDeployMethod(files),
            manifestRows: manifestRows.map((r) => r.row), note: t.ctx.manifest && !t.ctx.manifest.found ? 'manifest could not be read: ' + (t.ctx.manifest.notes || []).join('; ') : undefined,
        });
        t.event('mod-before-files', { vortexModId, files });
        return { listing, manifestRows, files, stagingModDir, vortexModId, name: u.new.name };
    });
}

// After this mod has been replaced (or failed). `result` is rebuildSingleMod's answer.
function modAfter({ state, result }) {
    const t = trace.getActive();
    if (!t || !state) return;
    safe(() => {
        const { stagingModDir, vortexModId, manifestRows, listing } = state;
        const after = trace.listTree(stagingModDir);
        const manifestPaths = manifestRows.map((r) => r.row.relPath);
        const diff = trace.diffListings(listing, after, manifestPaths);
        const started = t.ctx.extractStartedAtMs;
        const beforeByPath = new Map(listing.map((x) => [x.p.toLowerCase(), x]));
        const fileOps = after.map((r) => {
            const o = beforeByPath.get(r.p.toLowerCase());
            const op = !o ? 'added' : (o.i !== r.i ? 'replaced-new-inode' : ((o.s !== r.s || o.m !== r.m) ? 'written-in-place' : 'kept-same-file'));
            const row = { p: r.p, op, s: r.s, m: r.m, n: r.n, i: r.i };
            if (op === 'added' || op === 'replaced-new-inode') {
                row.mtimeFrom = started == null ? 'unknown' : (r.m < started - trace.MTIME_TOLERANCE_MS ? 'archive' : 'time-of-writing');
            }
            return row;
        });
        const removed = diff.removed.map((p) => ({ p, op: 'removed' }));
        t.event('mod-after-staging', { vortexModId, fileCount: after.length, files: after });
        t.event('mod-file-ops', {
            vortexModId, replacementMethod: 'whole mod folder is extracted aside, then swapped in (old folder renamed to .old and deleted); every extracted file is a new file with a new inode',
            ops: fileOps.concat(removed),
        });
        t.event('mod-diff', { vortexModId, ...diff, addedCount: diff.added.length, removedCount: diff.removed.length, changedCount: diff.changed.length });
        const files = trace.snapshotModFiles({ stagingModDir, rows: manifestRows, dataDir: t.ctx.dataDir });
        t.event('mod-after-files', { vortexModId, files });
        const folderExists = trace.statInfo(stagingModDir).exists;
        const pred = trace.predictForMod(files, folderExists);
        t.event('mod-vortex-rule', {
            vortexModId, prediction: true,
            wouldLikelyBeListedAs: pred.listedAs, counts: pred.counts, defaultActions: pred.actions, files: pred.rows,
            note: 'A prediction from file facts using the rule read from Vortex\'s source; Vortex decides at its next deploy. "modified" = section "File content modified"; "source-deleted" = section "Source files were deleted".',
        });
        const st = t.modStat(vortexModId);
        Object.assign(st, {
            name: state.name, ok: !!(result && result.status === 'REBUILT'), status: result && result.status,
            filesBefore: listing.length, filesAfter: after.length, added: diff.added.length, removed: diff.removed.length,
            changed: diff.changed.length, recreatedNewInode: diff.recreatedNewInode.length,
            manifestRows: manifestRows.length, predicted: pred.listedAs, vortexCounts: pred.counts, defaultActions: pred.actions,
        });
        t.ctx.mod = null;
    });
}

function modFailed({ state, error }) {
    const t = trace.getActive();
    if (!t) return;
    safe(() => {
        t.fail(`mod ${state ? state.name : (t.ctx.mod ? t.ctx.mod.name : '?')}`, error);
        t.ctx.mod = null;
    });
}

// The numbers for the "Before you deploy" card's counts line, from this run's own trace: mods = mods with at least
// one predicted row, then the three row counts summed over every traced mod. null when there is nothing honest to say
// (no mod was traced, or any trace step failed so the totals could be partial).
function predictionFromStats(stats, failures) {
    if (!stats || stats.size === 0 || (failures && failures.length)) return null;
    const out = { mods: 0, modified: 0, sourceDeleted: 0, linksDeleted: 0 };
    let traced = 0;
    for (const s of stats.values()) {
        const c = s && s.vortexCounts;
        if (!c) continue;
        traced += 1;
        const a = c.modified || 0, b = c['source-deleted'] || 0, d = c['links-deleted'] || 0;
        out.modified += a; out.sourceDeleted += b; out.linksDeleted += d;
        if (a + b + d > 0) out.mods += 1;
    }
    return traced > 0 ? out : null;
}

// The end of the run: totals, then the trace is closed. Returns the prediction for the card's counts line (or null).
function endRun({ error, bridgeClient }) {
    const t = trace.getActive();
    if (!t) return null;
    let prediction = null;
    safe(() => {
        prediction = predictionFromStats(t.stats, t.failures);
        const mods = [...t.stats.entries()].map(([id, s]) => ({ vortexModId: id, ...s }));
        const sum = (f) => mods.reduce((n, m) => n + (m[f] || 0), 0);
        const total = { modified: 0, 'source-deleted': 0, 'links-deleted': 0, unchanged: 0 };
        const actions = {};
        for (const m of mods) {
            for (const k of Object.keys(total)) total[k] += (m.vortexCounts && m.vortexCounts[k]) || 0;
            for (const [k, v] of Object.entries(m.defaultActions || {})) actions[k] = (actions[k] || 0) + v;
        }
        t.event('run-end', {
            modsTraced: mods.length, ok: mods.filter((m) => m.ok).length, failed: mods.filter((m) => !m.ok).length,
            filesAdded: sum('added'), filesRemoved: sum('removed'), filesChanged: sum('changed'), filesRecreatedNewInode: sum('recreatedNewInode'),
            vortexRuleTotals: total, defaultActionTotals: actions,
            predictedBoth: mods.filter((m) => m.predicted === 'both').map((m) => m.name),
            startedAt: new Date(t.startedAt).toISOString(), endedAt: new Date(t.now()).toISOString(),
            failures: t.failures, applyError: error ? (error.message || String(error)) : null,
            mods,
        });
        try { if (t.file) console.log(`[update-trace] trace finished: ${path.basename(t.file)}`); } catch { /* nothing */ }
    });
    safe(() => { if (bridgeClient && bridgeClient.setCallObserver) bridgeClient.setCallObserver(null); });
    trace.setActive(null);
    return prediction;
}

module.exports = { beginRun, setStep, modBefore, modAfter, modFailed, endRun, guessDeployMethod, predictionFromStats };
