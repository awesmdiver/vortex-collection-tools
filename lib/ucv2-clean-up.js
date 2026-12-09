'use strict';
// Update Collection's last step, "Review and clean up" (2026-12-09). Run right after an apply: reads Vortex fresh,
// finishes what a busy Vortex did not take, and reads again to confirm. It only reuses writes the apply and Continue
// Update already make (details, download links, old downloads, removals, on/off, collection rules, leftover folders,
// update arrows). Everything it needs about Vortex and the apply comes in through `deps` (see runCleanUp in
// update-collection-v2-runner.js).
//
// Two kinds of finding:
//   wrong -- something this step tried to fix and could not confirm. The page holds Deploy back until the person
//            presses Try again or Continue anyway.
//   told  -- never changed here, never blocking: two installed copies, missing files or download, an old download
//            something else still uses.

const fs = require('fs');
const path = require('path');
const archiveLink = require('./ucv2-archive-link');
const continueCheck = require('./ucv2-continue-check');
const continueClassify = require('./ucv2-continue-classify');

const CHECKS = ['details', 'links', 'oldDownloads', 'removed', 'onOff', 'rules', 'leftovers'];
const PLUGIN_FILE = /\.(esp|esm|esl)$/i;
const MAX_WAIT_MS = 30 * 60 * 1000; // a Vortex that never answers must not hold the tool for good
const WRITE_ROUNDS = 2;

// The plugin files at the top of one mod's staging folder (a ".ghost" one is not a plugin to Vortex).
function pluginFilesIn(dir) {
    try { return fs.readdirSync(dir).filter((f) => PLUGIN_FILE.test(f)); } catch { return []; }
}

// What each plugin of the mods about to be updated reads as BEFORE the apply: { name: true | false | null (not
// listed) }, per mod. A mod is left out when Vortex could not be asked: then nothing about its plugins is changed.
async function capturePluginStates(bridge, mods) {
    const out = {};
    if (!bridge.getPluginLoadOrder) return out;
    for (const { vortexModId, dir } of mods) {
        const states = {};
        for (const name of pluginFilesIn(dir)) {
            let live = null;
            try { live = await bridge.getPluginLoadOrder(name); } catch { live = null; }
            if (!live) return out; // no answer (or an old Bridge): stop asking
            states[name.toLowerCase()] = live.found ? !!live.enabled : null;
        }
        out[vortexModId] = states;
    }
    return out;
}

// plan (built by the apply):
//   touched: [{ vortexModId, name, kind: 'updated'|'added', enabled (what it should be, null = unknown),
//               want (lib/ucv2-archive-link.js want, details = what the apply saved) | null }]
//   pluginsBefore, disabledByCollection (Set of plugin names the new revision ships switched off)
//   review, removedRowKey, keepRemovedModIdSet, sentIds, before (the pre-apply mod list), deleteArchives
//   modRules, leftAlone, skipRules, newRevisionNumber, newRevisionId, newCollectionName, dependencyBreaks
async function runCleanUp({ collectionModId, plan, result, staging, downloads, deps, onProgress = () => {}, skipped = () => false }) {
    const { bridge } = deps;
    const log = deps.log || console;
    const sleep = deps.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
    const pauseMs = deps.pauseMs == null ? 3000 : deps.pauseMs;
    const wrong = [];
    const told = [];
    const facts = { dependencyKeys: new Set(), rulesOk: new Set(), linked: new Set(), onOff: [], checked: [] };
    let current = null;
    let waiting = false;

    class Stopped extends Error {}
    const stopIfSkipped = () => { if (skipped()) throw new Stopped('skipped'); };
    const say = () => { if (!skipped()) onProgress({ type: 'clean-up', checks: CHECKS, checked: [...facts.checked], current, waiting }); };
    const setWaiting = (on) => { if (waiting !== on) { waiting = on; say(); } };
    // A read that keeps trying until Vortex answers or the person presses Skip.
    const read = async (fn) => {
        const started = Date.now();
        for (;;) {
            stopIfSkipped();
            let r = null;
            try { r = await fn(); } catch { r = null; }
            if (r) { setWaiting(false); return r; }
            if (Date.now() - started >= (deps.maxWaitMs || MAX_WAIT_MS)) throw new Stopped('no-answer');
            setWaiting(true);
            await sleep(pauseMs);
        }
    };
    let modsData = null;
    let dlData = null;
    // A list without this collection has not loaded: nothing may be read from it as missing.
    const mods = async () => modsData || (modsData = await read(async () => {
        const d = await bridge.getAllMods();
        return d && d.mods && d.mods[collectionModId] ? d : null;
    }));
    const dls = async () => dlData || (dlData = await read(async () => {
        const d = await bridge.getAllDownloads();
        return d && d.files ? d : null;
    }));
    const stale = () => { modsData = null; dlData = null; };
    const write = async (fn) => {
        stopIfSkipped();
        if (bridge.holdWhileVortexBusy) await bridge.holdWhileVortexBusy();
        try { return await fn(); } catch (e) { log.warn(`[ucv2-clean-up] ${e.message}`); return null; } finally { stale(); }
    };
    const addWrong = (name, code = 'unconfirmed', text = null) => { if (!wrong.some((w) => w.name === name && w.code === code)) wrong.push({ name, code, text }); };
    const addTold = (name, code) => { if (!told.some((t) => t.name === name && t.code === code)) told.push({ name, code }); };

    const nameOf = new Map(plan.touched.map((t) => [t.vortexModId, t.name]));
    const folderOf = (id, live) => path.join(staging, (live && live.installationPath) || id);
    const wants = plan.touched.filter((t) => t.want);
    const resultRow = (t) => [...(result.updatedResults || []), ...(result.addedResults || [])].find((r) => r && r.name === t.name && r.ok === true);

    // The collection's own mods plus what this apply touched: the limit for "leftovers".
    const collectionGroups = async () => {
        const rules = await read(() => bridge.getLiveRulesForMod(collectionModId));
        const liveMods = (await mods()).mods;
        const downloadsFiles = (await dls()).files;
        const identities = continueCheck.ruleIdentitiesOf(rules);
        const groups = continueCheck.computeLiveGroups({
            liveMods, downloadsFiles, ruleIdentities: identities,
            hasFiles: (key, m) => !!(m.installationPath && deps.stagingHasRealFiles(path.join(staging, m.installationPath))),
        });
        const ours = (id) => {
            if (nameOf.has(id)) return true;
            const a = (liveMods[id] && liveMods[id].attributes) || {};
            return identities.has(`${a.modId}:${a.fileId}`);
        };
        return { ...groups, oldDownloads: groups.oldDownloads.filter((o) => ours(o.vortexModId)) };
    };

    const steps = {
        // Updated and added mods have the saved version and file details, and their files.
        async details() {
            for (let round = 0; round <= WRITE_ROUNDS; round += 1) {
                const live = (await mods()).mods;
                const missing = wants.filter((t) => live[t.vortexModId] && !archiveLink.detailsSaved(live[t.vortexModId], t.want.details));
                if (missing.length === 0) break;
                if (round === WRITE_ROUNDS) { missing.forEach((t) => addWrong(t.name)); break; }
                for (const t of missing) await write(() => bridge.setModAttributes(t.vortexModId, t.want.details));
                await sleep(pauseMs);
            }
            const live = (await mods()).mods;
            for (const t of plan.touched) {
                const m = live[t.vortexModId];
                if (!m || !resultRow(t)) continue;
                if (!deps.stagingHasRealFiles(folderOf(t.vortexModId, m))) addTold(t.name, 'files-missing');
                else if (t.want && archiveLink.detailsSaved(m, t.want.details)) {
                    const row = resultRow(t);
                    if (row.attributesRefreshed === false) { row.attributesRefreshed = true; row.error = null; }
                }
            }
        },
        // Each mod points at the download of the file it now holds. Also clears the download it replaced, by today's rules.
        async links() {
            const have = (await dls()).files;
            const live = (await mods()).mods;
            const list = wants.map((t) => ({
                ...t.want,
                previous: t.want.previous && have[t.want.previous] ? t.want.previous : null,
                details: live[t.vortexModId] && archiveLink.detailsSaved(live[t.vortexModId], t.want.details) ? null : t.want.details,
            }));
            const done = await archiveLink.reconcileArchiveLinks(bridge, list, {
                downloadsDir: downloads, pauseMs, sleep, log, read,
                hold: async () => { stopIfSkipped(); if (bridge.holdWhileVortexBusy) await bridge.holdWhileVortexBusy(); },
            });
            stopIfSkipped();
            stale();
            for (const r of done) {
                if (r.state === 'unconfirmed') { addWrong(r.name); continue; }
                facts.linked.add(r.vortexModId);
                if (r.fileError) addWrong(r.name, 'file-in-use', r.fileError);
                else if (['old-in-use', 'own-copy', 'in-progress'].includes(r.oldKeptCode)) addTold(r.name, r.oldKeptCode);
                else if (r.oldKeptCode === 'unconfirmed') addWrong(r.name);
            }
            // A mod of this collection still listed twice from an earlier try.
            const groups = await collectionGroups();
            const rest = groups.strayArchives.filter((s) => !wrong.some((w) => w.name === s.name));
            if (rest.length > 0) {
                stopIfSkipped();
                const repaired = await archiveLink.repairStrayArchives(bridge, rest, log, { downloadsDir: downloads, pauseMs, sleep, read });
                stale();
                for (const r of repaired) {
                    if (r.ok && r.oneEntry) { facts.linked.add(r.vortexModId); continue; }
                    if (r.fileError) addWrong(r.name, 'file-in-use', r.fileError);
                    else if (['old-in-use', 'own-copy', 'in-progress'].includes(r.reason)) addTold(r.name, r.reason);
                    else addWrong(r.name);
                }
            }
            const files = (await dls()).files;
            const now = (await mods()).mods;
            for (const t of wants) {
                const m = now[t.vortexModId];
                if (!m || !t.want.md5 || !resultRow(t)) continue; // a bundled file has no download
                const d = m.archiveId ? files[m.archiveId] : null;
                const onDisk = d && (!d.localPath || fs.existsSync(path.isAbsolute(d.localPath) ? d.localPath : path.join(downloads, d.localPath)));
                if (!d || !onDisk) addTold(t.name, 'download-missing');
            }
        },
        async oldDownloads() {
            const old = (await collectionGroups()).oldDownloads;
            if (old.length === 0) return;
            stopIfSkipped();
            const out = await archiveLink.removeOldDownloads(bridge, old.map((o) => o.downloadId), { downloadsDir: downloads, sleep, pauseMs, log });
            stale();
            const left = new Set((await collectionGroups()).oldDownloads.map((o) => o.downloadId));
            for (const o of old) {
                const r = out.find((x) => x.downloadId === o.downloadId) || {};
                if (r.fileError) addWrong(o.name, 'file-in-use', r.fileError);
                else if (left.has(o.downloadId)) addWrong(o.name);
            }
        },
        // Every removal this apply was asked to make; one Vortex did not take is finished the way the apply retries it.
        async removed() {
            const results = result.removedResults || [];
            const byKey = new Map((plan.review.removed || []).map((m) => [plan.removedRowKey(m), m]));
            const live = (await mods()).mods;
            for (const r of results) {
                if (r.ok !== true || r.action !== 'removed') continue;
                const id = plan.sentIds.get(r.modKey);
                const m = byKey.get(r.modKey);
                const a = id && live[id] && live[id].attributes;
                if (a && m && m.source && String(a.fileId) === String(m.source.fileId)) r.ok = false; // still listed
            }
            const failed = results.filter((r) => r.ok === false);
            if (failed.length > 0) {
                stopIfSkipped();
                await deps.retryRemovals(results, onProgress);
                stale();
            }
            const finished = failed.filter((r) => r.ok === true);
            if (finished.length > 0) deps.markRemovalsFinished(finished.map((r) => r.name));
            results.filter((r) => r.ok === false).forEach((r) => addWrong(r.name, r.code === 'cycle-detected' ? 'cycle' : 'unconfirmed', r.code === 'cycle-detected' ? r.error : null));
            // Their downloads, only when the person asked for that: the newly finished ones and any file that was in use.
            if (!plan.deleteArchives) return;
            const stuck = new Set((result.deletedArchiveResults || []).filter((r) => r.ok === false).map((r) => r.name));
            const again = results.filter((r) => finished.includes(r) || (r.ok === true && stuck.has(r.name)));
            if (again.length === 0) return;
            stopIfSkipped();
            const out = await deps.deleteRemovedDownloads(again);
            result.deletedArchiveResults = [...(result.deletedArchiveResults || []).filter((r) => !again.some((a) => a.name === r.name)), ...out.deleted];
            result.keptArchiveResults = [...(result.keptArchiveResults || []).filter((r) => !again.some((a) => a.name === r.name)), ...out.kept];
            out.deleted.filter((r) => !r.ok).forEach((r) => addWrong(r.name, 'file-in-use', `Couldn't delete ${path.basename(r.path)}: in use.`));
        },
        // Mods and plugins as they were before the update; new ones on.
        async onOff() {
            const mine = plan.touched.filter((t) => t.enabled !== null);
            const differing = async () => {
                const d = await mods();
                const on = new Set(d.enabledModKeys || []);
                return mine.filter((t) => d.mods[t.vortexModId] && on.has(t.vortexModId) !== t.enabled);
            };
            for (let round = 0; round <= WRITE_ROUNDS; round += 1) {
                const off = await differing();
                if (off.length === 0) break;
                if (round === WRITE_ROUNDS) {
                    for (const t of off) { addWrong(t.name); facts.onOff.push({ name: t.name, vortexModId: t.vortexModId, enabled: t.enabled }); }
                    break;
                }
                for (const t of off) await write(() => bridge.setModEnabled(t.vortexModId, t.enabled));
                await sleep(pauseMs);
            }
            const now = (await mods()).mods;
            for (const r of result.disabledResults || []) {
                if (r.ok === false && !wrong.some((w) => w.name === r.name)) { r.ok = true; r.error = undefined; }
            }
            if (!bridge.getPluginLoadOrder) return;
            for (const t of mine) {
                if (!t.enabled || !now[t.vortexModId] || !resultRow(t)) continue;
                const before = t.kind === 'added' ? {} : plan.pluginsBefore[t.vortexModId];
                if (!before) continue; // what it had before is not known
                for (const file of pluginFilesIn(folderOf(t.vortexModId, now[t.vortexModId]))) {
                    const key = file.toLowerCase();
                    const isNew = !(key in before);
                    const wanted = isNew ? !plan.disabledByCollection.has(key) : before[key];
                    if (wanted === null || (isNew && !wanted)) continue;
                    await settlePlugin(t, file, wanted);
                }
            }
        },
        async rules() {
            // Warnings a busy Vortex did not save.
            for (const b of plan.dependencyBreaks || []) {
                const name = `${b.dependentName} -> ${b.updatedModName}`;
                const row = (result.dependencyBreakResults || []).find((r) => r.name === name && r.ok === false);
                if (!row) continue;
                await write(() => deps.confirmOrSaveDependencyBreak(b));
                const live = await read(() => bridge.getLiveRulesForMod(b.dependentVortexModId));
                if (deps.ruleOpAlreadyApplied(live, b.rule, { ...b.rule, ignored: true })) {
                    row.ok = true; row.error = undefined; row.code = undefined;
                    facts.dependencyKeys.add(continueCheck.dependencyAckKey(b));
                } else addWrong(name);
            }
            // Membership: removed mods off the collection's list, updated mods on their new file.
            const gone = (result.removedResults || []).some((r) => r.ok === true && (r.action === 'removed' || r.action === 'already-removed'));
            const cleanupFailed = !!result.removedMembershipCleanup && result.removedMembershipCleanup.ok === false;
            const refreshFailed = !!result.updatedMembershipRefresh && result.updatedMembershipRefresh.ok === false;
            let membershipOk = true;
            if (gone) {
                let first = await write(() => deps.cleanupRemovedMembership());
                if (first && first.ok && first.count > 0) first = await write(() => deps.cleanupRemovedMembership()); // reads again: nothing left to strip
                if (first && first.ok && first.count === 0) result.removedMembershipCleanup = first;
                else membershipOk = false;
            } else if (cleanupFailed) membershipOk = false;
            if (refreshFailed) {
                const again = await write(() => deps.retryUpdatedMembership());
                if (again && again.ok !== false) result.updatedMembershipRefresh = again;
                else membershipOk = false;
            }
            if (membershipOk) facts.rulesOk.add('Collection membership rules');
            else addWrong('Collection membership rules');
            // Load-order rules: only the ones a read shows are not there. Never after a rule cycle (it would come back).
            if (!plan.skipRules && (plan.modRules || []).length > 0) {
                let missing = deps.rulesNotSaved(await mods(), plan.modRules, plan.leftAlone);
                if (missing.size > 0) {
                    const data = await mods();
                    await write(() => deps.writeRules(deps.rulesOfSources(data, plan.modRules, plan.leftAlone, missing)));
                    missing = deps.rulesNotSaved(await mods(), plan.modRules, plan.leftAlone);
                }
                if (missing.size === 0) {
                    facts.rulesOk.add('Load-order rules');
                    const rr = result.modRulesResult;
                    if (rr) { delete rr.error; (rr.modsChanged || []).forEach((m) => { if (m.ok === false) { m.ok = true; m.error = undefined; } }); }
                } else {
                    const live = (await mods()).mods;
                    for (const id of missing) addWrong(((live[id] || {}).attributes || {}).modName || nameOf.get(id) || id);
                }
            }
            // The collection's own record.
            if (plan.newRevisionNumber != null) {
                const shows = async () => String((((await mods()).mods[collectionModId] || {}).attributes || {}).revisionNumber) === String(plan.newRevisionNumber);
                if (result.collectionAttributesUpdated === false && !(await shows())) {
                    await write(() => deps.updateCollectionAttributes(collectionModId, plan.newRevisionNumber, plan.newRevisionId, plan.newCollectionName));
                }
                if (result.collectionAttributesUpdated === false) {
                    if (await shows()) { result.collectionAttributesUpdated = true; result.collectionAttributesError = undefined; }
                    else addWrong("The collection's own record");
                }
            }
        },
        // Half-finished folders of the mods this update replaced, and update arrows left on the collection's mods.
        async leftovers() {
            const live = (await mods()).mods;
            const used = new Set(Object.values(live).map((m) => String((m && m.installationPath) || '').toLowerCase()));
            for (const t of plan.touched) {
                if (!resultRow(t) || !live[t.vortexModId]) continue;
                const folder = folderOf(t.vortexModId, live[t.vortexModId]);
                // A ".old" can be the only copy of a mod whose swap failed: only where the real folder has its files.
                if (!deps.stagingHasRealFiles(folder)) continue;
                for (const suffix of ['.rebuilding', '.old']) {
                    const left = folder + suffix;
                    if (!fs.existsSync(left) || used.has(path.basename(left).toLowerCase())) continue;
                    stopIfSkipped();
                    try { (deps.removeFolder || ((d) => fs.rmSync(d, { recursive: true, force: true })))(left); } catch (e) {
                        log.warn(`[ucv2-clean-up] could not delete ${left}: ${e.message}`);
                    }
                    if (fs.existsSync(left)) addWrong(t.name, 'file-in-use', `Couldn't delete ${path.basename(left)}: in use.`);
                }
            }
            const arrows = (await collectionGroups()).staleArrows;
            if (arrows.length === 0) return;
            for (const a of arrows) await write(() => bridge.setModAttributes(a.vortexModId, a.attributes));
            const after = (await mods()).mods;
            for (const a of arrows) {
                if (after[a.vortexModId] && continueClassify.vortexUpdateState(after[a.vortexModId].attributes) === 'update') addWrong(a.name);
            }
        },
    };

    async function settlePlugin(t, file, wanted) {
        for (let round = 0; round <= WRITE_ROUNDS; round += 1) {
            const live = await read(() => bridge.getPluginLoadOrder(file));
            if (!live.found || !!live.enabled === wanted) return; // not listed until a deploy: nothing to set
            if (round === WRITE_ROUNDS) break;
            await write(() => bridge.setPluginEnabled(file, wanted));
        }
        addWrong(t.name);
        facts.onOff.push({ name: t.name, plugin: file, enabled: wanted });
    }

    let stopped = null;
    try {
        say();
        await mods();
        for (const id of CHECKS) {
            stopIfSkipped();
            current = id;
            say();
            await steps[id]();
            facts.checked.push(id);
        }
        // Reported only.
        const groups = await collectionGroups();
        for (const g of groups.duplicateCopies) addTold(g[0].name, 'duplicate');
        current = null;
        say();
    } catch (e) {
        if (e instanceof Stopped) stopped = e.message;
        else {
            log.error(`[ucv2-clean-up] ${e.stack || e.message}`);
            addWrong('Review and clean up');
        }
    }
    // Vortex never answered at all: that is something still wrong, not a skip.
    if (stopped === 'no-answer') addWrong(plan.review.collectionName || collectionModId, 'no-answer');
    return { checks: CHECKS, checked: facts.checked, wrong, told, skipped: stopped === 'skipped', facts };
}

module.exports = { runCleanUp, capturePluginStates, pluginFilesIn, CHECKS };
