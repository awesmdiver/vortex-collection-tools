'use strict';
// Update Collection pre-flight (2026-11-21): two quiet, read-only checks before the person presses Apply.
//   1. Vortex says it has changes it has not deployed, or External Changes are waiting (the Bridge's
//      GET /mods/deploy-all/progress snapshot: needToDeploy / externalChangesPending).
//   2. Files of the mods this update will replace whose copy in the game's Data folder is no longer the mod's own
//      deployed file (a tool such as ESLifier rewrote or replaced it). Vortex's External Changes screen flags
//      exactly these (diagnostics/update-collection-external-changes/findings-log.md): the Data file is not a link
//      to the staging file. Same test here: both files exist and they are not the same file.
// Nothing here writes anything, and nothing is decided from a mod's name: a person's own generated output is not
// part of the update, so it is never looked at. No pattern lists.

const fs = require('fs');
const path = require('path');

// The Bridge's snapshot -> { pending: boolean }. null/old Bridge/unknown values say nothing (never an error).
function pendingFromProgress(progress) {
    if (!progress || typeof progress !== 'object') return { pending: false };
    if (progress.active === true) return { pending: false }; // a deploy is running right now: no news
    return { pending: progress.needToDeploy === true || progress.externalChangesPending === true };
}

// Read the deployment manifest Vortex writes to the Data folder; null when it is missing or unreadable.
function readManifestFiles(dataDir) {
    try {
        const raw = fs.readFileSync(path.join(dataDir, 'vortex.deployment.json'), 'utf8').replace(/^﻿/, '');
        const data = JSON.parse(raw);
        return Array.isArray(data.files) ? data.files : null;
    } catch {
        return null;
    }
}

// Same file? The way Vortex's hard-link check reads it: same device and file number, and more than one link.
// A symbolic link in Data counts as the mod's own (Vortex never reports those).
function sameDeployedFile(stagingFile, dataFile) {
    let d;
    try { d = fs.lstatSync(dataFile, { bigint: true }); } catch { return null; } // Data file missing: not this check's case
    if (d.isSymbolicLink()) return true;
    let s;
    try { s = fs.statSync(stagingFile, { bigint: true }); } catch { return null; } // staging file missing: not this check's case
    return s.ino === d.ino && s.dev === d.dev && d.nlink > 1n;
}

/**
 * mods: [{ name, installationPath }] (the live mods the update will replace).
 * Returns { checked, skipped: [name], differing: [{ name, count }], filesCompared, ms }.
 * A mod whose files are not in the manifest, or when the manifest cannot be read, is skipped (named in `skipped`).
 */
function comparePreflightFiles({ mods, stagingDir, dataDir, log = () => {} }) {
    const t0 = Date.now();
    const out = { checked: 0, skipped: [], differing: [], filesCompared: 0, ms: 0 };
    const files = dataDir ? readManifestFiles(dataDir) : null;
    if (!files) {
        for (const m of mods) out.skipped.push(m.name);
        if (mods.length) log(`pre-flight: the deployment record could not be read; ${mods.length} mod(s) skipped`);
        out.ms = Date.now() - t0;
        return out;
    }
    const wanted = new Map(); // lowercased staging folder -> mod
    for (const m of mods) if (m.installationPath) wanted.set(String(m.installationPath).toLowerCase(), m);
    const perMod = new Map(); // mod -> relPaths
    for (const f of files) {
        if (!f || !f.relPath || !f.source || f.target) continue; // other deployment targets are not the Data folder
        const m = wanted.get(String(f.source).toLowerCase());
        if (!m) continue;
        if (!perMod.has(m)) perMod.set(m, []);
        perMod.get(m).push({ rel: f.relPath, source: f.source });
    }
    for (const m of mods) {
        const list = perMod.get(m);
        if (!list || !list.length) { out.skipped.push(m.name); log(`pre-flight: no deployed files on record for "${m.name}"; skipped`); continue; }
        let differs = 0;
        for (const e of list) {
            out.filesCompared++;
            const same = sameDeployedFile(path.join(stagingDir, e.source, e.rel), path.join(dataDir, e.rel));
            if (same === false) differs++;
        }
        out.checked++;
        if (differs > 0) out.differing.push({ name: m.name, count: differs });
    }
    out.ms = Date.now() - t0;
    return out;
}

/**
 * updated: [{ name, source }] from the review. bridge: { getAllMods, getDeployAllProgress }. Never throws.
 * Returns { pending, differing, totalFiles, skipped, filesCompared, ms } -- empty/false when nothing is wrong or unknown.
 */
async function runPreflight({ updated, bridge, stagingDir, dataDir, matcherTools, log = () => {} }) {
    const result = { pending: false, differing: [], totalFiles: 0, skipped: [], filesCompared: 0, ms: 0 };
    try {
        result.pending = pendingFromProgress(await bridge.getDeployAllProgress()).pending;
    } catch { /* old Bridge or no answer: nothing to say */ }
    try {
        if (!stagingDir || !dataDir || !Array.isArray(updated) || !updated.length) return result;
        const modsData = await bridge.getAllMods();
        if (!modsData || !modsData.mods) return result;
        const matcher = matcherTools.buildLiveIdentityIndex(modsData.mods);
        const mods = [];
        const seen = new Set();
        for (const u of updated) {
            const id = u && u.source ? matcherTools.resolveLiveModId(matcher, u.source) : null;
            const live = id ? modsData.mods[id] : null;
            if (!live || !live.installationPath || seen.has(id)) continue;
            seen.add(id);
            mods.push({ name: String(u.name || id), installationPath: live.installationPath });
        }
        const cmp = comparePreflightFiles({ mods, stagingDir, dataDir, log });
        result.differing = cmp.differing;
        result.totalFiles = cmp.differing.reduce((n, d) => n + d.count, 0);
        result.skipped = cmp.skipped;
        result.filesCompared = cmp.filesCompared;
        result.ms = cmp.ms;
    } catch (e) {
        log(`pre-flight: file check failed quietly (${e.message})`);
    }
    return result;
}

module.exports = { pendingFromProgress, readManifestFiles, sameDeployedFile, comparePreflightFiles, runPreflight };
