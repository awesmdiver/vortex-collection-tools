'use strict';
// Framework-agnostic orchestration for Safe Collection Removal ("The Quartermaster") -- used by
// web/remove-collection-routes.js. See TECHNICAL.md's "Safe Collection Removal" section for the
// full design writeup.
//
// The real gap this closes: Vortex's own "Remove collection" dialog is a single flat "Remove mods"
// checkbox plus "Please note, some mods may be required by multiple collections" -- checking it
// removes ALL of the collection's mods regardless, with no way to see which ones are actually
// shared with another installed collection, or choose per mod. This tool cross-references every
// OTHER installed collection's own collection.json first, so a shared mod defaults to kept (unchecked)
// instead of getting silently swept away.
//
// Deliberately reuses, not reinvents: update-collection-v2-runner.js's own listCollections (the same
// non-Workshop-filtered installed-collection listing) and buildLiveIdentityIndex/resolveLiveModId (the
// same collection.json-source -> live Vortex modId resolver Update Collection v2's own Removed-mods
// loop already uses).
//
// The mod-identity CROSS-REFERENCE below (buildSharedModIndex/findSharedModMatch) now lives in
// collection-diff.js (relocated 2026-08-21 so Update Collection v2's own Removed-mods review can
// reuse this exact same, already-proven logic) -- see that file's own header comment on those two
// functions for the full reasoning (why they deliberately don't reuse buildIndex/findMatch's own
// bare-modId fallback key, and the real false positive that proved it).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { buildSharedModIndex, findSharedModMatch } = require('./collection-diff');
const { listCollections, buildLiveIdentityIndex, resolveLiveModId, getCollectionsCache, stagingHasRealFiles } = require('./update-collection-v2-runner');
const { locateArchive } = require('./archive-locator');
const syncRunner = require('./sync-runner');
const { allTags } = require('./vortex-sync/lib');
const bridgeClient = require('./vortex-bridge-client');
const syncLib = require('./vortex-sync/lib');
const cleanupScan = require('./cleanup-scan');
const { planRemovedDownloads, readRemovalLists } = require('./removed-mod-downloads');
const removalCheck = require('./removal-check');

// The reasons shown beside a failure on the result screen. An error that arrives from Vortex or Windows in its
// own words is passed on as it is.
const REASON = {
    mod: 'Vortex could not remove this mod. Check the Vortex log.',
    record: 'Vortex could not remove its record of this mod. Check the Vortex log.',
    collection: 'Vortex could not remove this collection. Check the Vortex log.',
    noList: "Could not read Vortex's downloads list to find the download file.",
    notFound: "Could not find this mod's download file. It may already be gone, or was never downloaded through Vortex.",
};

function readCollectionMods(collectionJsonPath) {
    try {
        const raw = JSON.parse(fs.readFileSync(collectionJsonPath, 'utf8'));
        return raw.mods || [];
    } catch {
        return [];
    }
}

// A collection.json's raw mods[] records every mod the collection AUTHOR shipped, including Optional
// installs the user may have declined -- real Vortex's own removal only ever touches what's actually
// live-installed (confirmed via real source: removeCollection's own removeMods derives from
// collection.rules cross-referenced with findModByRef against LIVE state, not the raw mods list).
// Confirmed as a real, live discrepancy 2026-08-19: the director counted 14 real mods to remove on a
// 26-mod collection where this tool showed 18 -- the 4-mod gap was exactly its 4 Optional entries,
// none of them actually installed (verified live via resolveLiveModId against all four). When the
// live matcher is available, this is the authoritative check (matches real Vortex exactly, regardless
// of the optional flag); when the Vortex Bridge isn't reachable, falls back to filtering mod.optional ===
// true only (the same precedent collection-diff.js's own diffCollectionMods already established) --
// a strictly more conservative approximation, not a silent skip.
function filterToLikelyInstalled(mods, liveMatcher) {
    if (liveMatcher) return mods.filter((m) => !!resolveLiveModId(liveMatcher, m.source));
    return mods.filter((m) => m.optional !== true);
}

// Screen 1's own collection grid. Reuses Update Collection v2's own shared server-side cache
// (getCollectionsCache/refreshCollectionsCache) instead of a second, separate image mechanism -- a
// real bug fixed 2026-08-19: this used to call the Vortex Bridge's own LIVE mod attributes directly, which
// showed blank cards on a fresh server start (same symptom Update Collection v2 had before its own
// startup auto-refresh, commit 5b82bad) and depended on Vortex's live attribute cache already having
// a real pictureUrl set, neither as reliable as the proven Nexus-backed cache. That cache is populated
// automatically once at server startup by update-collection-v2-routes.js's own router factory (which
// server.js always creates before listening, regardless of which tool the user opens first, so there
// is no need for a second startup trigger here) -- this is a pure, instant cache READ, never a Nexus
// call of its own. `refreshing`/`checkedAt` are surfaced the same way Update Collection v2's own GET
// /collections does, so the frontend can poll while the startup refresh is still in flight rather than
// showing a blank grid.
async function getCollectionsOverview({ staging }) {
    const local = listCollections(staging).map((c) => ({ modId: c.modId, name: c.name, author: c.author, modCount: c.modCount, pictureUrl: null }));
    const cache = getCollectionsCache();
    const cached = cache.collections && cache.collections.map((c) => ({
        modId: c.modId, name: c.name, author: c.author, modCount: c.modCount, pictureUrl: c.pictureUrl || null,
        // installedRevision (2026-08-29, director's own direct ask -- match Update Collection's own
        // card badge): already computed by the shared cache's own checkForUpdates pass, just wasn't
        // being forwarded here. undefined (not null) when the cache hasn't populated it yet, matching
        // Update Collection v2's own ucv2RenderCollections `c.installedRevision !== undefined` check
        // for "has /check-updates run yet" -- the frontend badge follows that exact convention.
        installedRevision: c.installedRevision,
    }));
    return {
        collections: cached || local,
        source: cached ? cache.source : 'local',
        refreshing: cache.refreshing, checkedAt: cache.checkedAt,
    };
}

// Every other installed collection and what belongs to it.
function otherCollectionIndexes({ collectionModId, staging, liveData, liveMatcher }) {
    // Leftover folders of collections Vortex no longer has installed are not "other collections"
    // (liveData null = unknown, nothing dropped).
    const others = syncRunner.dropGhostCollections(
        syncRunner.listInstalledCollections(staging).filter((c) => c.modId !== collectionModId),
        liveData ? liveData.mods : null,
    );
    // Membership of each other collection comes from Vortex's own rules for it, not from a cached
    // collection.json (a Workshop draft's folder can hold a whole other collection's list).
    return others.map((c) => ({
        modId: c.modId,
        name: c.name,
        index: buildSharedModIndex(liveData && liveMatcher
            ? syncRunner.liveMembersOfCollection(c, liveData.mods, {
                readMods: (x) => readCollectionMods(x.collectionJsonPath),
                resolveKey: (s) => resolveLiveModId(liveMatcher, s),
            })
            : filterToLikelyInstalled(readCollectionMods(c.collectionJsonPath), liveMatcher)),
    }));
}

// Screen 2's own real gap-closer: for every mod in the collection being removed, cross-reference it
// against every OTHER installed (non-Workshop) collection's own collection.json mods[] -- a pure,
// read-only filesystem operation; the Vortex Bridge is used opportunistically (best-effort) to
// resolve which mods are ACTUALLY live-installed, but review still works without it (falls back to
// the optional-flag heuristic, same as Apply's own bridge-first/state-fallback convention elsewhere
// in this project). `key` is a deterministic per-mod identity string (JSON of its own collection.json
// `source`) the frontend echoes back in `selectedModIds` at Apply time, so Apply can re-derive the
// exact same rows fresh rather than trusting a client-held list.
async function reviewRemoval({ collectionModId, staging }) {
    const target = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!target) throw new Error(`Collection "${collectionModId}" isn't currently installed (or isn't a real, non-Workshop collection).`);

    // Cross-reference against EVERY other real installed collection, including Workshop-authored
    // ones with genuine content -- deliberately NOT the same Workshop-excluding listCollections used
    // to pick the target above. That exclusion exists because Update Collection v2 genuinely can't
    // update a Workshop collection (a real Vortex-side limitation); this cross-reference only ever
    // READS another collection's own collection.json to check for a shared mod, which carries no
    // such limitation. Reusing the Workshop-excluding list here was a real bug, caught live
    // 2026-08-19: a mod shared only with a Workshop-authored collection (e.g. a cloned "My
    // Environment") silently reported as "safe to remove" when it wasn't. syncRunner's own
    // listInstalledCollections already gates Workshop folders on real on-disk content
    // (hasRealWorkshopContent, vortex-sync/lib.js) -- no extra filtering needed here beyond
    // excluding the target collection itself.
    // One live matcher, reused for both the target collection's own mods AND every other collection's
    // -- a mod is only really "required by" another collection if IT is actually installed there too
    // (an Optional entry the user declined everywhere doesn't block anything real). Best-effort: null
    // when the Vortex Bridge isn't reachable, and filterToLikelyInstalled's own fallback covers that case.
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    const liveData = bridgeAvailable ? await bridgeClient.getAllMods() : null;
    const liveMatcher = liveData ? buildLiveIdentityIndex(liveData.mods) : null;

    const targetMods = filterToLikelyInstalled(readCollectionMods(target.collectionJsonPath), liveMatcher);
    const otherIndexes = otherCollectionIndexes({ collectionModId, staging, liveData, liveMatcher });

    const mods = targetMods.map((m) => {
        const usedBy = [];
        for (const o of otherIndexes) {
            if (findSharedModMatch(o.index, m)) usedBy.push(o.name);
        }
        return {
            key: JSON.stringify(m.source || {}),
            name: m.name, author: m.author, version: m.version, source: m.source, domainName: m.domainName,
            shared: usedBy.length > 0, usedBy,
        };
    });

    const byName = (a, b) => a.name.localeCompare(b.name);
    return {
        collectionModId, collectionName: target.name, collectionAuthor: target.author,
        otherCollectionsUnverified: !liveData,
        modCount: mods.length,
        shared: mods.filter((m) => m.shared).sort(byName),
        only: mods.filter((m) => !m.shared).sort(byName),
    };
}

// ---------- Removing, and Retry (see TECHNICAL.md, "A removal Vortex did not confirm") ----------

// Shown by the page for a mod Vortex still lists; also the log's reason.
const STILL_LISTED = 'Still listed in Vortex.';
// Retry reads Vortex's list twice, this far apart: a list that is still changing means something is still working.
const SETTLE_MS = 5000;

// The one removal Retry may act on: the original choice. In memory only (gone when this tool restarts), replaced by
// the next removal, and dropped as soon as a result is confirmed.
let held = null;
// Removals Vortex has not answered yet. Nothing else is started while there is one.
let unanswered = 0;
const hasRetry = (id) => !!held && !!id && held.id === id;
const isRemovalRunning = () => unanswered > 0;

const logLine = (record, text) => console.log(`[safe-removal] "${record.collectionName}": ${text}`);

// What makes it the same install: a reinstall or a changed file differs in at least one of these.
function installSignature(mod) {
    if (!mod) return null;
    const a = mod.attributes || {};
    return JSON.stringify([mod.installationPath, mod.archiveId, a.installTime, a.fileMD5, a.fileId, a.version]);
}

// Which installed mods and other collections need each item: Map(vortex mod id -> Map(their id -> their name)).
// A collection counts by its membership (as the review shows it) or a requires/recommends rule; a mod by a requires
// rule. The collection being removed and `going` (what is about to be removed with it) do not count.
function whoNeeds({ record, data, items, going }) {
    const liveMatcher = buildLiveIdentityIndex(data.mods);
    const collections = otherCollectionIndexes({ collectionModId: record.collectionModId, staging: record.staging, liveData: data, liveMatcher });
    const rules = Object.entries(data.mods)
        .filter(([key]) => key !== record.collectionModId && !going.has(key))
        .flatMap(([key, m]) => ((m && m.rules) || [])
            .filter((r) => r && r.reference && (r.type === 'requires' || (m.type === 'collection' && r.type === 'recommends')))
            .map((r) => ({ key, name: (m.attributes && m.attributes.name) || key, ref: r.reference })));
    const needs = new Map();
    for (const item of items) {
        const who = new Map();
        for (const c of collections) if (findSharedModMatch(c.index, item.mod)) who.set(c.modId, c.name);
        const attrs = (data.mods[item.vortexModId] && data.mods[item.vortexModId].attributes) || {};
        for (const r of rules) {
            if (r.ref.id ? r.ref.id === item.vortexModId
                : ((r.ref.fileMD5 && r.ref.fileMD5 === attrs.fileMD5) || (r.ref.tag && allTags({ tag: attrs.referenceTag, tags: attrs.referenceTags }).includes(r.ref.tag)))) who.set(r.key, r.name);
        }
        needs.set(item.vortexModId, who);
    }
    return needs;
}

// What Vortex's list must still agree with for this removal (lib/removal-check.js).
const expectationOf = (record) => ({
    gameId: record.gameId, listedBefore: record.listedBefore,
    chosen: [record.collectionModId, ...record.items.map((i) => i.vortexModId)],
});

// Vortex's mod list, or null when it cannot be trusted.
async function readModList(record) {
    let data = null;
    try { data = await bridgeClient.getAllMods(); } catch { data = null; }
    return removalCheck.trustedList(data, expectationOf(record), (why) => logLine(record, `${why} Not trusted.`));
}

// Sends one removal call and remembers it while Vortex has not answered.
async function send(record, ids, recordOnly) {
    const what = recordOnly ? 'record-only removal' : 'removal';
    let answer;
    try {
        answer = await bridgeClient.sendRemoval(ids, { recordOnly });
    } catch (e) {
        answer = { outcome: 'unconfirmed', why: e.message };
    }
    logLine(record, `${what} of ${ids.length}: ${answer.outcome} (${answer.why || 'no detail'}).`);
    if (answer.finished) {
        unanswered += 1;
        Promise.resolve(answer.finished)
            .then((late) => logLine(record, `Vortex has now finished with the ${what}: ${late && late.outcome} (${(late && late.why) || 'no detail'}).`),
                (e) => logLine(record, `the ${what} ended: ${e.message}`))
            .finally(() => { unanswered -= 1; });
    }
    return answer;
}

// Sends what is to be sent, then works out from Vortex's own list what really happened.
async function attempt(record, { toSend, includeCollection, readBefore = null, unreadable = false, emit }) {
    // Staging/archive pre-check (2026-09-01, director-caught real live failure: "got error in vortex
    // about removing a mod that was already removed, i.e. staging and/or archive was already removed").
    // Ported from update-collection-v2-runner.js's own runApply Removed-mods loop (2026-08-28, same
    // root cause there) -- confirmed via Vortex's own source (mod_management/eventHandlers.ts's
    // undeployMods): when a mod's staging folder is already gone on disk, the real undeploy attempt
    // throws ENOENT, and VORTEX'S OWN CODE (not this project's) catches that by showing a real,
    // BLOCKING "Mod not found" dialog requiring a person to click Ignore/Deploy in the Vortex window
    // itself -- no option on the real remove-mods event suppresses this. A mod with no real staging
    // content (or whose downloaded archive is also gone) has nothing genuine for Vortex to undeploy
    // anyway, so it's routed through the record-only removal instead (deletes just the tracked record, no
    // undeploy attempt, no dialog risk) -- any stale symlink left in Data/ gets cleaned up by the
    // Deploy step this app already prompts for after every apply, same as the dialog's own "Deploy"
    // option would have done regardless. The collection's own tracking entry (collectionModId) is
    // NEVER routed to record-only -- it always needs the real remove-mods event to fully unregister it.
    const real = [];
    const recordOnly = [];
    for (const { item, live } of toSend) {
        const stagingExists = !!(live && live.installationPath
            && stagingHasRealFiles(path.join(record.staging, live.installationPath)));
        let archiveExists = false;
        try {
            await locateArchive(record.downloads, item.source);
            archiveExists = true;
        } catch {
            archiveExists = false;
        }
        item.recordOnly = !(stagingExists && archiveExists);
        (item.recordOnly ? recordOnly : real).push(item);
    }

    const realIds = [...(includeCollection ? [record.collectionModId] : []), ...real.map((i) => i.vortexModId)];
    let main = null;
    let second = null;
    if (realIds.length > 0 || recordOnly.length > 0) {
        emit({ phase: 'removing', message: `Removing "${record.collectionName}" from Vortex…` });
    }
    if (realIds.length > 0) main = await send(record, realIds, false);
    if (recordOnly.length > 0) {
        // Vortex may still be working on the first call: no second removal is started beside it.
        if (main && main.outcome === 'unconfirmed') logLine(record, `record-only removal of ${recordOnly.length} not sent: the first removal is not confirmed.`);
        else second = await send(record, recordOnly.map((i) => i.vortexModId), true);
    }

    const sent = !!(main || second);
    const after = sent ? await readModList(record) : readBefore;
    let unconfirmed = unreadable || [main, second].some((a) => a && a.outcome === 'unconfirmed');

    // A call's answer, checked against the list. "refused" is proof nothing was done; any other answer is only
    // believed as far as the list shows it. With no list nothing is known, a yes included: not confirmed.
    const stateAfter = (answer, id) => {
        const refused = !!answer && answer.outcome === 'refused';
        if (after) {
            if (!after.mods[id]) return 'gone';
            if (refused) return 'refused';
            unconfirmed = true;
            return 'listed';
        }
        if (refused) return 'refused';
        unconfirmed = true;
        return 'unknown';
    };
    for (const { item } of toSend) {
        // A record-only call that was held back was never made: its mods are whatever the list shows.
        item.state = stateAfter(item.recordOnly ? second : main, item.vortexModId);
    }
    if (includeCollection) record.collectionState = stateAfter(main, record.collectionModId);

    // Looking settled it: everything chosen is gone from a list that can be trusted.
    if (unconfirmed && after && record.collectionState === 'gone' && record.items.every((i) => i.state === 'gone')) {
        logLine(record, "Vortex's list shows everything chosen is gone.");
        unconfirmed = false;
    }
    return unconfirmed;
}

// Optional "also permanently delete the archive" choice -- same convention (default OFF) and the same
// rule as Update Collection's removed mods (lib/removed-mod-downloads.js): only a file shown to be the
// mod's own, that nothing else uses. A file left in place is said on that mod's own result row.
async function deleteDownloads(record, eligible, { isRetry, emit }) {
    const failRow = (item, error, extra = {}) => record.fileRows.push({ name: item.name, ok: false, error, ...extra });
    const lists = await readRemovalLists(bridgeClient);
    if (!lists || !removalCheck.trustedList(lists.modsData, expectationOf(record), (why) => logLine(record, `${why} Not trusted.`))) {
        eligible.forEach((item) => { failRow(item, REASON.noList); item.fileDone = true; });
        return;
    }
    // "Going" means really out of Vortex now: one that is listed again counts as a user of the file.
    const gone = (id) => !!id && !lists.modsData.mods[id];
    const plan = await planRemovedDownloads({
        mods: eligible.map((item) => ({ name: item.name, source: item.source, domainName: item.mod.domainName })),
        downloadsDir: record.downloads, stagingDir: record.staging, lists,
        goingModIds: record.items.filter((i) => i.state === 'gone').map((i) => i.vortexModId).filter(gone),
        // The collection itself counts as gone only when Vortex really removed it.
        goingCollectionIds: record.collectionState === 'gone' && gone(record.collectionModId) ? [record.collectionModId] : [],
    });
    for (const k of plan.kept) eligible[k.index].downloadKept = k.reason;
    for (const i of plan.notFound) {
        // On a retry, a file that is already gone counts as done.
        if (isRetry) logLine(record, `no download file left for "${eligible[i].name}": nothing to delete.`);
        else failRow(eligible[i], REASON.notFound);
    }
    // Looped one path at a time (rather than one batch cleanupScan.deleteEntries call)
    // purely to get a real per-file count out to onProgress -- deleteEntries' own
    // per-path try/catch behavior is reused as-is, just invoked with a 1-element array
    // each time instead of the full list at once.
    for (let i = 0; i < plan.toDelete.length; i++) {
        const t = plan.toDelete[i];
        emit({ phase: 'deleting-archives', current: i + 1, total: plan.toDelete.length, message: `Deleting archive: ${t.name}` });
        const [rm] = cleanupScan.deleteEntries([t.path]);
        record.fileRows.push({ name: t.name, ok: rm.ok, error: rm.error, path: t.path });
    }
    eligible.forEach((item) => { item.fileDone = true; });
}

// Deletes what may be deleted, builds the result, logs it and keeps or drops the record for Retry.
async function finish(record, { unconfirmed, unreadable = false, isRetry = false, notice = null, emit }) {
    const waiting = record.items.filter((i) => i.state === 'gone' && !i.fileDone);
    // While the collection is not known to be gone, an unconfirmed removal deletes no file: its list still asks for
    // them, and they are dealt with once it is gone.
    const mayDelete = !unconfirmed || (!unreadable && !notice && record.collectionState === 'gone');
    if (record.deleteArchives && mayDelete && waiting.length > 0) {
        await deleteDownloads(record, waiting, { isRetry, emit });
    }
    const filesPending = record.deleteArchives && unconfirmed && !unreadable
        ? record.items.filter((i) => i.state === 'gone' && !i.fileDone).map((i) => i.name) : [];

    const modResults = record.items.map((item) => {
        const row = { name: item.name, ok: item.state === 'gone', action: item.action, error: null, downloadKept: item.downloadKept || null };
        if (item.state === 'unknown') row.ok = null;
        if (item.state === 'refused') row.error = item.recordOnly ? REASON.record : REASON.mod;
        if (item.state === 'listed' || item.state === 'left') row.error = STILL_LISTED;
        return row;
    });
    const collectionRemoved = record.collectionState === 'gone';
    let error = null;
    if (record.collectionState === 'refused') error = REASON.collection;
    else if (record.collectionState === 'listed' || record.collectionState === 'left') error = STILL_LISTED;
    const result = {
        ok: collectionRemoved,
        collectionRemoved,
        collectionName: record.collectionName,
        // Mods of this collection left in place, so the screen never says "all" when some were kept.
        modsKept: record.modsKept,
        modResults,
        deletedArchiveResults: record.fileRows.slice(),
        error,
        unconfirmed,
        unreadable: unconfirmed && unreadable,
        collectionStillListed: unconfirmed && (record.collectionState === 'listed' || record.collectionState === 'refused'
            || record.collectionState === 'left'),
        filesPending,
        retryId: unconfirmed ? record.id : null,
        notice,
    };

    logRemovalFailures({
        collectionName: record.collectionName,
        removeError: collectionRemoved || record.collectionState === 'unknown' ? null : error,
        modResults, deletedArchiveResults: result.deletedArchiveResults,
    });
    for (const name of filesPending) logLine(record, `download file of "${name}" not deleted yet.`);
    const count = (ok) => modResults.filter((r) => r.ok === ok).length;
    logLine(record, `${isRetry ? 'retry' : 'removal'} result: ${unconfirmed ? 'NOT CONFIRMED' : (collectionRemoved && count(false) === 0 ? 'done' : 'not fully removed')}`
        + `${unconfirmed && unreadable ? " (Vortex's list could not be read)" : ''}; collection ${record.collectionState}; `
        + `mods gone ${count(true)}, still there ${count(false)}, unknown ${count(null)}; `
        + `download files deleted ${record.fileRows.filter((r) => r.ok).length}, failed ${record.fileRows.filter((r) => !r.ok).length}.`);

    held = unconfirmed ? record : null;
    return result;
}

// The real Apply. Removes the collection's own mod entry (collectionModId) AND every mod the caller
// selected, in ONE real removal call -- confirmed via real Vortex source
// (mod_management's removeMods action, the same one Vortex's own "Remove collection" dialog
// dispatches) that a collection is just another entry in state.persistent.mods (type: 'collection'),
// so removing its own modId through the exact same generic mod-removal action is what Vortex's own
// dialog does too, not a separate mechanism this tool has to invent. The collection is ALWAYS removed
// (matching Vortex's own real dialog, where "remove the collection" and "remove its mods" are two
// independent choices) -- selectedModIds is purely the per-mod "Remove mods" decision, mod by mod.
//
// Deliberately re-derives the review server-side rather than trusting the caller's own copy (same
// "never trust a client-held diff" principle every other real write in this project already
// follows) -- selectedModIds is matched against THIS fresh review's own `key`s, not blindly used.
// onProgress (2026-08-25, closes the exact "this looks stuck but nothing is happening" gap
// docs/UI-PATTERN-MAP.md flagged for this tool) -- optional; emits real phase transitions so the
// route layer can stream them over SSE the same way every other real write in this app does
// (createSseSession(), mirroring clear-update-flags-routes.js's own shape). Two of these phases
// ('resolving', 'removing') have no meaningful per-item count -- the removal is ONE
// atomic bulk call to the Vortex Bridge with no per-mod feedback possible from this side, so
// there's nothing to count during it, same as Clear Update Flags' own "Starting…" phase-only state
// before its first per-mod event arrives. 'deleting-archives' DOES get a real per-file count, since
// that loop runs locally.
async function applyRemoval({ collectionModId, staging, downloads, selectedModIds, deleteArchives, onProgress }) {
    const emit = onProgress || (() => {});
    held = null; // a new removal ends any earlier Retry
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) {
        const err = new Error("The Vortex Bridge extension must be reachable (Vortex genuinely open) to remove a collection -- this real remove-mods/unlink work only exists through it, unlike this tool's read-only Review screen, which never needs it.");
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }

    emit({ phase: 'resolving', message: 'Checking what needs to change…' });
    const review = await reviewRemoval({ collectionModId, staging });
    const selectedSet = new Set(selectedModIds || []);
    const toConsider = [...review.shared, ...review.only].filter((m) => selectedSet.has(m.key));

    const data = await bridgeClient.getAllMods();
    if (!data) throw new Error("Couldn't read Vortex's live mod list -- try again.");
    const matcher = buildLiveIdentityIndex(data.mods);

    // Resolve each selected mod's real, live Vortex modId up front -- a mod that no longer resolves
    // live (an earlier attempt on this same collection already removed it) is treated as already
    // achieved, same "already-removed" success case Update Collection v2's own Removed-mods loop
    // already established, rather than re-flagged as a failure.
    const items = toConsider.map((m) => {
        const vortexModId = resolveLiveModId(matcher, m.source) || null;
        return {
            name: m.name, source: m.source, mod: m, vortexModId,
            signature: vortexModId ? installSignature(data.mods[vortexModId]) : null,
            state: vortexModId ? 'listed' : 'gone', action: vortexModId ? 'removed' : 'already-removed',
            recordOnly: false, fileDone: false, downloadKept: null,
        };
    });
    const record = {
        id: crypto.randomUUID(), collectionModId, collectionName: review.collectionName, staging, downloads,
        deleteArchives: !!deleteArchives, gameId: data.gameId, listedBefore: Object.keys(data.mods),
        modsKept: review.modCount - toConsider.length, items, fileRows: [],
        collectionSignature: installSignature(data.mods[collectionModId]), collectionState: 'listed',
    };
    const present = items.filter((i) => i.vortexModId);
    // What needed each mod when the person made the choice (the review showed them the collections).
    const needed = whoNeeds({ record, data, items: present, going: new Set(present.map((i) => i.vortexModId)) });
    for (const item of present) item.neededBefore = new Set(needed.get(item.vortexModId).keys());

    logLine(record, `removing the collection and ${items.length} chosen mod(s); delete download files: ${record.deleteArchives ? 'yes' : 'no'}.`);
    const unconfirmed = await attempt(record, {
        toSend: present.map((item) => ({ item, live: data.mods[item.vortexModId] })), includeCollection: true, emit,
    });
    return finish(record, { unconfirmed, unreadable: unconfirmed && unreadableState(record), emit });
}

// True when an unconfirmed removal's list could not be read.
const unreadableState = (record) => record.collectionState === 'unknown' || record.items.some((i) => i.state === 'unknown');

// Retry: reads Vortex first, then acts only on what is left of the original choice. Anything reinstalled or changed,
// or newly needed by another collection or mod, is left alone.
async function retryRemoval({ retryId, onProgress, settleMs = SETTLE_MS }) {
    const emit = onProgress || (() => {});
    if (!hasRetry(retryId)) throw new Error('That removal can no longer be retried.');
    const record = held;
    logLine(record, 'retry: checking what is left in Vortex.');
    emit({ phase: 'resolving', message: 'Checking what is left in Vortex…' });
    // With no list nothing is known about what was left, so no row may repeat an earlier read.
    const noList = () => {
        for (const item of record.items) if (item.state !== 'gone') item.state = 'unknown';
        if (record.collectionState !== 'gone') record.collectionState = 'unknown';
        return finish(record, { unconfirmed: true, unreadable: true, isRetry: true, emit });
    };

    if (!(await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID))) return noList();
    const first = await readModList(record);
    if (!first) return noList();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const data = await readModList(record);
    if (!data) return noList();

    const open = record.items.filter((i) => i.state !== 'gone');
    const watched = [...(record.collectionState === 'gone' ? [] : [record.collectionModId]), ...open.map((i) => i.vortexModId)];
    if (isRemovalRunning() || watched.some((id) => !!first.mods[id] !== !!data.mods[id])) {
        logLine(record, 'retry: Vortex is still removing; nothing was started.');
        for (const item of open) item.state = data.mods[item.vortexModId] ? 'listed' : 'gone';
        if (record.collectionState !== 'gone') record.collectionState = data.mods[record.collectionModId] ? 'listed' : 'gone';
        return finish(record, { unconfirmed: true, isRetry: true, notice: 'A removal is already in progress.', emit });
    }

    const matcher = buildLiveIdentityIndex(data.mods);
    const listedBefore = new Set(record.listedBefore);
    // The same file under an id Vortex did not have at the time: put back since.
    const reinstalledAs = (item) => {
        const id = resolveLiveModId(matcher, item.source);
        return id && !listedBefore.has(id) ? id : null;
    };
    const leave = (item, why) => { item.state = 'left'; logLine(record, `retry: "${item.name}" left alone: ${why}.`); };

    let collectionLeft = false;
    if (record.collectionState !== 'gone') {
        const live = data.mods[record.collectionModId];
        if (!live) {
            record.collectionState = 'gone';
        } else if (installSignature(live) !== record.collectionSignature) {
            collectionLeft = true;
            record.collectionState = 'left';
            logLine(record, 'retry: the collection was reinstalled or changed: it and its mods are left alone.');
        } else {
            record.collectionState = 'listed';
        }
    }

    const candidates = [];
    for (const item of open) {
        const live = data.mods[item.vortexModId];
        if (!live) {
            const newId = reinstalledAs(item);
            if (newId) leave(item, `it was installed again since (${newId})`);
            else { item.state = 'gone'; logLine(record, `retry: "${item.name}" is already gone.`); }
        } else if (installSignature(live) !== item.signature) {
            leave(item, 'it was reinstalled or changed since');
        } else if (collectionLeft) {
            leave(item, 'the collection was reinstalled or changed since');
        } else {
            candidates.push({ item, live });
        }
    }
    // Checked again from this read: anything that needs a mod now and did not when it was chosen keeps it.
    // A mod that is kept can itself need another, so this repeats until nothing more is kept.
    let toSend = candidates;
    for (;;) {
        const needs = whoNeeds({
            record, data, items: toSend.map((c) => c.item), going: new Set(toSend.map((c) => c.item.vortexModId)),
        });
        const stay = toSend.filter(({ item }) => [...needs.get(item.vortexModId).keys()].some((id) => !item.neededBefore.has(id)));
        if (stay.length === 0) break;
        for (const { item } of stay) {
            const names = [...needs.get(item.vortexModId)].filter(([id]) => !item.neededBefore.has(id)).map(([, name]) => name);
            leave(item, `now needed by ${names.join(', ')}`);
        }
        toSend = toSend.filter((c) => !stay.includes(c));
    }

    const unconfirmed = await attempt(record, {
        toSend, includeCollection: record.collectionState === 'listed', readBefore: data, emit,
    });
    return finish(record, { unconfirmed, unreadable: unconfirmed && unreadableState(record), isRetry: true, emit });
}

// One log line for each thing that failed, with its reason (for a player's bug report). When the whole removal fails,
// a mod's own row only says "check Vortex's own log", so the real reason is on the collection's own line.
function logRemovalFailures({ collectionName, removeError, modResults, deletedArchiveResults }) {
    const say = (what, reason) => console.error(`[safe-removal] "${collectionName}": ${what} failed: ${reason || 'no reason given'}`);
    if (removeError) say('removing the collection', removeError);
    for (const r of modResults) if (r.ok === false) say(`removing the mod "${r.name}"`, r.error);
    for (const r of deletedArchiveResults) {
        if (r.ok === false) say(`deleting the download for "${r.name}"${r.path ? ` (${r.path})` : ''}`, r.error);
    }
}

module.exports = {
    getCollectionsOverview, reviewRemoval,
    applyRemoval: (args) => bridgeClient.withRunSummary('Safe Removal', () => applyRemoval(args)),
    retryRemoval: (args) => bridgeClient.withRunSummary('Safe Removal retry', () => retryRemoval(args)),
    hasRetry, isRemovalRunning,
};
