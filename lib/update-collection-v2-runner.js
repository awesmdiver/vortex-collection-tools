'use strict';
// Framework-agnostic orchestration for Update Collection v2 (Phase 1: read-only Check for Updates +
// Review, no real apply/deploy yet) -- used by web/update-collection-v2-routes.js. See
// TECHNICAL.md's "Update Collection v2" section for the full design writeup.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const semver = require('semver');
const { spawn } = require('child_process');
const syncRunner = require('./sync-runner');
const { withHealthCheckPaused } = require('./health-check-pause');
const nexusCollectionDownload = require('./nexus-collection-download');
const { checkPremiumStatus, resolveApiKey: resolveModDownloadApiKey } = require('./nexus-mod-download');
const { findSevenZip, listArchive } = require('./sevenzip');
const { findOlderInstalled, liveSourceOf } = require('./ucv2-older-installed');
const collectionRulesAudit = require('./collection-rules-audit');
const { diffCollectionMods, optionalUpdatePairs, didFileChange, buildIndex, findMatch, buildSharedModIndex, findSharedModMatch, collapseRepeatedMods, repeatKey, needsReinstallForChoices } = require('./collection-diff');
const ignoreMatch = require('./ucv2-ignore-match');
const oppositeRules = require('./ucv2-opposite-rules');
const { isPlayersIgnore, isNotPicked } = require('./player-ignore');
// The two row notes live with the check every other tool uses, so there is one copy of the words.
const { IGNORED_OTHER_FILE_NOTE, ignoredUncertainNote } = require('./ignored-mod-check');
const ownCopy = require('./ucv2-own-copy');
const { restoreOlderCopies } = require('./ucv2-older-copy');
const continueClassify = require('./ucv2-continue-classify');
const continueCheck = require('./ucv2-continue-check');
const changeRecords = require('./ucv2-change-records');
const archiveLink = require('./ucv2-archive-link');
const ucv2CleanUp = require('./ucv2-clean-up');
const { locateArchive } = require('./archive-locator');
const { findModRoot } = require('./mod-root');
const { hasUnhandledFeatures } = require('./fomod-parser');
const bridgeClient = require('./vortex-bridge-client');
const updateTrace = require('./update-trace-run');
const { isAutoDownloadOn, downloadAbility, lastKnownPremium, refreshPremium } = require('./auto-download-setting');
const { ucv2MissingFileText } = require('../web/public/update-collection-v2-missing-file-words');
const retrySupport = require('./ucv2-retry-support');
const decisionLog = require('./ucv2-decision-log');
const syncLib = require('./vortex-sync/lib');
const { nameToWrite, renameNote, vortexNameOf, withLiveName, displayName } = require('./ucv2-collection-name');
const {
    detectFomodChoiceNeed, buildFomodChoicesFromPicks, serveFomodImage, resolveInstalledFileState,
} = require('./fomod-picker-data');
const { buildLiveIdentityIndex, resolveLiveModId, isRealFomodChoices } = require('./vortex-live-fomod-choices');
const { rebuildSingleMod } = require('./rebuild-single-mod');
const { planRemovedDownloads, readRemovalLists } = require('./removed-mod-downloads');
const removalCheck = require('./removal-check');
const { getInstalledGameVersion } = require('./game-version');
const { classifyMod } = require('./rebuild-mod');
const appConfig = require('./app-config');
const rulesGen = require('./rules-generator');
const cycleDetector = require('./cycle-detector');
const cleanupScan = require('./cleanup-scan');
const { scanOneMod } = require('./missing-files-scan');
const { buildMergedPluginLookup, computeMergedPluginFlag } = require('./merged-plugin-lookup');

const WORKER_PATH = path.join(__dirname, 'update-collection-v2-worker.js');
const OP_TIMEOUT_MS = 30_000;
// Nexus's own game-domain slug for this game -- same convention already established elsewhere in
// this project (rebuild-single-mod.js's own NEXUS_GAME_DOMAIN), hardcoded since this toolkit is
// Skyrim SE specific throughout. Used by buildCollectionMembershipRule below for a rule reference's
// own repo.gameId, which is the NEXUS domain, not this project's internal GAME_ID ('skyrimse').
const NEXUS_GAME_DOMAIN = 'skyrimspecialedition';

function runIsolated(input) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [WORKER_PATH], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, OP_TIMEOUT_MS);

        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                reject(new Error('This is taking too long -- Vortex may have a hidden error dialog open. Check your taskbar, close it, then try again.'));
                return;
            }
            if (code === 0) {
                try {
                    resolve(JSON.parse(stdout));
                } catch (e) {
                    reject(new Error(`Update Collection v2 worker produced invalid output: ${e.message}`));
                }
                return;
            }
            const message = stderr.trim();
            if (message) console.error(`[update-collection-v2-runner] worker exited ${code}: ${message}`);
            reject(new Error(message || 'Couldn\'t read Vortex\'s database for this. Make sure Vortex is fully closed and try again.'));
        });
        child.stdin.write(JSON.stringify(input));
        child.stdin.end();
    });
}

// Every locally-installed, non-Workshop ("Added Collections") collection -- the mockup's own screen 1
// explicitly locks its "Workshop" tab ("Workshop collections aren't handled by this tool yet --
// manage those in Vortex directly"), so this tool must never show one.
//
// listInstalledCollections/scanStagingCollections' own vortex_collection_* exclusion is NOT
// sufficient by itself for this -- confirmed live, a real, genuine finding (not assumed): that
// function deliberately LETS a Workshop-tab folder through once it has real on-disk content (see its
// own header comment/hasRealWorkshopContent -- built for the OTHER tools that share this same
// function, e.g. Rules Generator's own "old collection" picker, which legitimately wants to see a
// content-bearing Workshop draft too). A real Workshop collection on this machine ("Currently
// testing", modId "vortex_collection_4WLXM1cNK") genuinely appeared in listInstalledCollections'
// own output during this task's own verification.
//
// 2026-08-27: this used to be its own local copy of the Workshop-folder exclusion (the same bug
// class then confirmed recurring in Merge Plugins/classic Update Collection/Save Cleaner, none of
// which had it at all) -- now just delegates to lib/sync-runner.js's own
// listInstalledCollectionsExcludingWorkshop, the ONE shared implementation every caller with this
// same constraint should use. Own name/signature kept unchanged -- lib/remove-collection-runner.js
// already imports `listCollections` from here for target selection.
function listCollections(stagingDir) {
    return syncRunner.listInstalledCollectionsExcludingWorkshop(stagingDir);
}

// Live-bridge path (2026-08-18) -- same bridge-first pattern as every other tool in this project's
// "remove the Vortex-must-be-closed requirement" effort. Reads collectionSlug/revisionNumber/author/
// pictureUrl straight off the Vortex Bridge's already-fetched GET /mods response instead of state.v2 --
// confirmed live against a real install that these fields exist at the expected nested
// mod.attributes.* path (collectionSlug, revisionNumber, author, pictureUrl, customFileName), same
// parity every other *FromLiveData/*ViaBridge function in this project already established for its
// own field set. Returns null (never throws) only when the Vortex Bridge's own /mods read fails -- the
// caller falls back to the state.v2 path in that case.
async function resolveNexusInfoViaBridge(collectionModIds) {
    const data = await bridgeClient.getAllMods();
    if (!data) return null;
    const out = {};
    for (const modId of collectionModIds) {
        const mod = data.mods[modId];
        const attrs = (mod && mod.attributes) || {};
        out[modId] = {
            collectionSlug: attrs.collectionSlug ?? null,
            revisionNumber: attrs.revisionNumber ?? null,
            author: attrs.author ?? null,
            pictureUrl: attrs.pictureUrl ?? null,
            liveName: attrs.customFileName ?? null,
        };
    }
    return out;
}

// State.v2 fallback -- used only when the Vortex Bridge isn't reachable.
async function resolveNexusInfo(stateDir, collectionModIds) {
    return runIsolated({ stateDir, mode: 'resolve-nexus-info', collectionModIds });
}

// Sequential, not parallel -- same pacing Workshop Report's own /check already established (its own
// header comment: "a director with many Workshop collections hitting Nexus's GraphQL endpoint in
// parallel risks rate limits"), reused here for the identical reason against the identical API.
async function fetchNewestRevisions(apiKey, collections) {
    const results = new Map();
    for (const c of collections) {
        if (!c.collectionSlug) {
            results.set(c.modId, { checkError: 'no-slug' });
            continue;
        }
        try {
            // Published revisions only: a draft is not downloadable by anyone but its author, so it is never an update to offer.
            const { revisions } = await nexusCollectionDownload.fetchCollectionRevisions(apiKey, c.collectionSlug, { publishedOnly: true });
            const newest = nexusCollectionDownload.resolveNewestRevision(revisions);
            results.set(c.modId, newest
                ? { newestRevisionNumber: newest.revisionNumber, newestUpdatedAt: newest.updatedAt, checkError: null }
                : { checkError: 'no-revisions' });
        } catch (e) {
            results.set(c.modId, { checkError: e.message });
        }
    }
    return results;
}

// Where Update Collection v2's own small per-collection tracking files live -- NEVER inside the
// collection's own Vortex staging folder (2026-09-01, director's own explicit correction: that folder
// belongs to Vortex, and a user updating the SAME collection through Vortex's own native flow, not
// this tool, can freely replace or clear its contents -- silently destroying this tool's own tracking
// data with zero warning). One subfolder per collection, keyed by the collection's own stable Nexus
// modId (not its staging folder name, which the director's own broader collection.json write-up
// already establishes can be reused/renamed by Vortex across a real update).
//
// App Data (2026-09-14, "split Logs from App Data") -- ucv2TrackingDir (the old Settings field, now
// retired from the Settings UI, see app-config.js's own LEGACY comment on it) is kept as the
// fallback legacy value for anyone who had customized it. REQUIRED either way (App Data or a
// customized legacy value) -- throws if truly unset; every real caller already wraps its own use of
// this in a non-fatal try/catch (see runApply's and computeNeedsRecheck's own call sites), so an
// unconfigured folder degrades to "no tracking this run", never a hard failure.
function getUcv2TrackingDir(collectionModId) {
    const { ucv2TrackingDir } = appConfig.loadConfig();
    const root = appConfig.resolveDataDir('update-collection/tracking', ucv2TrackingDir);
    if (!root) throw new Error('Set the "App Data folder" in Settings before applying a collection update.');
    const dir = path.join(root, String(collectionModId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// The "Check for Updates" button -- for every installed, non-Workshop collection, resolves its real
// Nexus collectionSlug + currently-installed revisionNumber (bridge-first, state.v2 fallback), then
// asks Nexus for the newest published revision and compares. Read-only throughout -- never touches
// Vortex's database for a write, never downloads a bundle (that only happens in reviewUpdate below,
// once the user actually asks to review one specific collection's update).
//
// "Continue update" (the button previously called Re-check) computation -- REWRITTEN 2026-09-01,
// twice, after the director's own direct corrections. FINAL scope, in the director's own words: "no
// collection should say re-check unless we performed an update on it... no other collection should
// show re-check, as we have never updated the collection. This is why I say we need a file to track
// this," and, ruling out a live-Vortex fallback entirely: "a disabled mod is not ours to fix, that is
// handled in vortex - we only care about updating the collection, nothing more." So this is Tier 1
// ONLY -- this tool's OWN tracked record of its OWN last apply attempt on this collection (runApply's
// own end-of-apply write, see that function's own "Tracked apply outcome" comment) -- and NOTHING
// else. No live Vortex read, no rules check, no collection.json completeness audit: a collection this
// tool has never touched has NOTHING to continue, full stop, regardless of what Vortex's own live
// per-mod status happens to show (that's Vortex's own concern, not this tool's).
function computeNeedsRecheck(collection) {
    try {
        const statusPath = path.join(getUcv2TrackingDir(collection.modId), 'ucv2-apply-status.json');
        if (!fs.existsSync(statusPath)) return false; // never touched by this tool -- nothing to continue
        const record = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        return !!(record && record.cleanApply === false && record.continueDone !== true); // our own last attempt didn't finish clean, and Continue Update has not found everything done
    } catch {
        return false; // can't read our own tracking file -- default to no button, not a false alarm
    }
}

async function checkForUpdates({ staging, state }) {
    const apiKey = nexusCollectionDownload.resolveApiKey(); // fail fast if unconfigured
    const local = listCollections(staging);
    const modIds = local.map((c) => c.modId);

    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    let nexusInfoByModId = bridgeAvailable ? await resolveNexusInfoViaBridge(modIds) : null;
    let source = 'bridge-extension';
    if (!nexusInfoByModId) {
        source = 'state.v2';
        if (syncLib.isVortexRunning()) {
            // Read-only fallback (2026-08-30, director-caught real false alarm): this ISN'T "you must
            // close Vortex" -- Vortex genuinely being closed is only required for the direct state.v2
            // read just below, one of two ways to satisfy this same need. The Vortex Bridge (the OTHER way)
            // is confirmed installed and normally works fine WHILE Vortex runs -- it just failed to
            // answer THIS time, most often because Vortex is busy on its own main thread (mid-deploy,
            // still starting up, etc. -- see vortex-bridge-client.js's own header comment, "the Vortex Bridge
            // genuinely, reproducibly blocks during a real Vortex deploy", a confirmed, not guessed,
            // mechanism). Telling the user to close Vortex here is actively wrong advice for that real
            // case -- they don't need to close anything, just wait a moment and retry.
            const err = new Error("Vortex is currently busy. Please wait for Vortex to finish its current activity, then try again.");
            err.code = 'VORTEX_RUNNING';
            throw err;
        }
        nexusInfoByModId = await resolveNexusInfo(state, modIds);
    }

    const enriched = local.map((c) => ({ ...c, ...(nexusInfoByModId[c.modId] || {}) }));
    const revisionResults = await fetchNewestRevisions(apiKey, enriched);

    // No live Vortex read here at all -- see computeNeedsRecheck's own header comment for why: this
    // button is purely this tool's own tracked-record question, nothing live-state ever answers it.
    const collections = enriched.map((c) => {
        const rev = revisionResults.get(c.modId) || {};
        const installedRevision = c.revisionNumber ?? null;
        const updateAvailable = rev.newestRevisionNumber != null && installedRevision != null
            && rev.newestRevisionNumber > installedRevision;

        return {
            modId: c.modId, name: c.liveName || c.name, author: c.author, modCount: c.modCount,
            pictureUrl: c.pictureUrl, collectionSlug: c.collectionSlug,
            installedRevision, newestRevisionNumber: rev.newestRevisionNumber ?? null,
            updateAvailable, checkError: rev.checkError || null,
            needsRecheck: computeNeedsRecheck(c),
            deployPending: readCardFlags(c.modId).deployPending,
        };
    });
    collections.sort((a, b) => a.name.localeCompare(b.name));
    return { collections, source };
}

// Server-side cache for the collections-overview screen (2026-08-18) -- director's own explicit
// model: "when you start Vortex it will do a collection refresh... let's do the same, when someone
// first starts the server - do this refresh to cache, images, metadata - then it's a manual
// 'Refresh' like Vortex." One real checkForUpdates pass runs automatically when the server process
// starts (web/update-collection-v2-routes.js's createUpdateCollectionV2Router triggers it once, at
// router-creation time); after that, this cache is authoritative until the user clicks Refresh --
// deliberately NO TTL, NO background re-polling. In-memory only (module-level, not persisted) --
// lost on a server restart by design, since a restart is exactly the "someone first starts the
// server" moment that re-triggers the auto-refresh anyway, same as reopening Vortex re-triggers its
// own collections refresh.
let ucv2Cache = { collections: null, source: null, checkedAt: null, refreshing: false, error: null, errorCode: null };

function getCollectionsCache() {
    return ucv2Cache;
}

// The ONE function that ever writes to the cache -- both the server-startup auto-refresh and the
// manual Refresh button call this SAME function, so there's one real cache being updated, not two
// separate mechanisms that could drift out of sync with each other. Guards against a genuine
// double-run (the startup pass and an eager manual click racing each other) by just returning the
// in-flight state rather than starting a second concurrent Nexus sweep. Never throws -- a real
// failure (Vortex running, no API key, a Nexus error) is captured INTO the cache's own `error` field,
// same "quietly skip, don't crash startup, re-checked next time" precedent shell.js's own startup
// Vortex-version-check already established, so a bad first run never takes the server down or wedges
// the cache in a permanently-refreshing state.
async function refreshCollectionsCache({ staging, state }) {
    if (ucv2Cache.refreshing) return ucv2Cache;
    ucv2Cache = { ...ucv2Cache, refreshing: true, error: null, errorCode: null };
    try {
        const result = await checkForUpdates({ staging, state });
        ucv2Cache = {
            collections: result.collections, source: result.source,
            checkedAt: Date.now(), refreshing: false, error: null, errorCode: null,
        };
    } catch (e) {
        // errorCode preserved (not just e.message) so a caller (the /check-updates route) can
        // re-derive the exact same VORTEX_RUNNING 409 checkForUpdates itself would have thrown,
        // without fragile message-string matching.
        ucv2Cache = { ...ucv2Cache, refreshing: false, error: e.message, errorCode: e.code || null };
    }
    return ucv2Cache;
}

// Patches ONE collection's own cached revision after a real Apply, instead of triggering a full
// refreshCollectionsCache -- that would mean a real Nexus API sweep across EVERY installed
// collection just to update one. runApply's own result already carries the real new revision number
// (result.newRevisionNumber -- the same value the Apply Result screen's own "Now on Rev
// {result.newRevisionNumber}" text already uses), so this just writes it straight into the existing
// cache entry rather than re-deriving it.
//
// Without this, the cache stays stale until the next manual Refresh or server restart -- the
// collections-overview screen's own reload-on-Back (ucv2CancelReview's own comment: "a real apply may
// have changed what's installed -- always reload fresh") just re-reads this SAME stale cache, since
// nothing else ever told it a real Apply happened.
//
// No-ops (never throws) when the cache isn't populated yet or doesn't contain this modId -- a real
// Apply failing to find its own collection in an unpopulated cache must never ALSO crash the apply
// that just succeeded. Every other collection's own cache entry, and every OTHER field on this one,
// is left completely untouched.
function patchCollectionCacheRevision(collectionModId, newRevisionNumber) {
    if (!ucv2Cache.collections) return;
    const index = ucv2Cache.collections.findIndex((c) => c.modId === collectionModId);
    if (index === -1) return;
    const entry = ucv2Cache.collections[index];
    const updatedEntry = {
        ...entry,
        installedRevision: newRevisionNumber,
        updateAvailable: entry.newestRevisionNumber != null && newRevisionNumber != null
            && entry.newestRevisionNumber > newRevisionNumber,
    };
    const updatedCollections = ucv2Cache.collections.slice();
    updatedCollections[index] = updatedEntry;
    ucv2Cache = { ...ucv2Cache, collections: updatedCollections };
}

// For tests only -- ucv2Cache is real module-level singleton state with no other way to seed it
// without going through a real Nexus sweep (refreshCollectionsCache/checkForUpdates). Same
// "*ForTest" convention as lib/idle-close-handle.js's own isOpenForTest.
function setCollectionsCacheForTest(cache) {
    ucv2Cache = cache;
}

// Pure: given every real revision Nexus has (newest-first) and the currently-installed revision
// number, narrows to the range a director would ever want to pick FROM this Review screen -- never
// offering a downgrade below what's already installed, per the director's own framing ("pull all the
// revisions from the currently installed revision to the newest") -- then resolves which ONE revision
// this review actually diffs against: the explicit pick if one was given (must be in that same
// narrowed range -- picking something below the installed revision, or a revisionNumber Nexus doesn't
// have at all, is refused with REVISION_NOT_FOUND rather than silently clamped), or the real newest
// (draft-inclusive, see reviewUpdate's own header comment on resolveNewestRevision) when none was.
// installedRevisionNumber === null (the installed revision couldn't be resolved at all) skips the
// range filter entirely -- every real revision stays pickable rather than guessing a floor.
function resolveReviewRevisions(revisions, installedRevisionNumber, targetRevisionNumber) {
    const revisionsInRange = installedRevisionNumber == null
        ? revisions
        : revisions.filter((r) => r.revisionNumber >= installedRevisionNumber);
    if (targetRevisionNumber == null) {
        return { revisionsInRange, target: nexusCollectionDownload.resolveNewestRevision(revisionsInRange) };
    }
    const target = revisionsInRange.find((r) => r.revisionNumber === targetRevisionNumber);
    if (!target) {
        const err = new Error(
            `Revision ${targetRevisionNumber} isn't available to pick here -- it must be between the ` +
            'currently-installed revision and the newest one Nexus has.'
        );
        err.code = 'REVISION_NOT_FOUND';
        throw err;
    }
    return { revisionsInRange, target };
}

// getInstalledGameVersion() moved 2026-09-15 ("conditionalFileInstalls has to evaluate real
// conditions, not just flags") to lib/game-version.js, since lib/choice-resolver.js also needs it
// now and can't require this file (this file already requires lib/fomod-picker-data.js, which
// requires lib/choice-resolver.js -- a reverse require would be circular). Imported above and
// re-exported below unchanged, so every existing importer of getInstalledGameVersion from this
// module keeps working. checkGameVersionMismatch below is unrelated and stays here.

// Pure comparison, no I/O -- mirrors Vortex's own real InstallDriver.ts check EXACTLY (confirmed via
// source, ~line 875: `gv.reference === gameVersion`, plain string equality against each declared
// recommended version, never a semver range). Returns { mismatch: false } whenever either side is
// missing/empty -- "can't check" skips the warning entirely rather than guessing, same "never block
// a feature on data that isn't there" convention getInstalledGameVersion above already follows.
// On-screen words for ignored mods (lib/ucv2-ignore-match.js; approved 2026-11-28, design/mockup-ignored-mods-words.html).
// A line break is a new line or paragraph on screen; where a message shows as one plain line it reads as a space.
const IGNORE_CHECK_FAILED_MESSAGE = "Could not read this collection's rules from Vortex.\nWithout them, there is no way to tell which mods you ignored. Nothing can be updated until those rules can be read.\nMake sure Vortex is open and has finished loading. Then review the update again.";
// The old ignore entries of your own updated copies could not be confirmed cleared (approved 2026-11-28,
// design/mockup-own-copy-words.html). First line is the heading. count: how many mods, null when it is not known.
const REPLACED_IGNORE_HEADING = 'Clean-up not confirmed';
const replacedIgnoreNotSavedMessage = (count = null) => `${REPLACED_IGNORE_HEADING}\n${count === 1
    ? "Your own mod copy was updated, but Vortex couldn't confirm that its old ignore entry was cleared. Press Retry."
    : "Your own mod copies were updated, but Vortex couldn't confirm that their old ignore entries were cleared. Press Retry."}`;
// The result page shows this one with Retry in bold (UCV2_IGNORE_NOT_SAVED_TEXT in the page script holds the same text).
const IGNORE_NOT_SAVED_MESSAGE = 'Vortex did not confirm that your ignored mods are still marked as ignored for their new versions.\nPress Retry. Then check those mods in Vortex before you install anything from the collection.';

function checkGameVersionMismatch(installedVersion, recommendedVersions) {
    if (!installedVersion || !recommendedVersions || recommendedVersions.length === 0) {
        return { mismatch: false };
    }
    if (recommendedVersions.includes(installedVersion)) return { mismatch: false };
    return { mismatch: true, actual: installedVersion, intended: recommendedVersions.join(' or ') };
}

// Curator's own install instructions (2026-08-28, director's own real Vortex screenshot as reference --
// its own "Instructions" tab). Real Vortex's ICollectionInfo type confirms the field name
// (installInstructions: string). Pure, no I/O -- only surfaces a real, non-empty string; an unset or
// whitespace-only value returns null so the frontend renders nothing extra (not an empty callout).
// Returns the ORIGINAL string, not trimmed -- trimming is only for the emptiness check, never applied
// to the curator's own text that actually gets displayed.
function resolveInstallInstructions(newCollectionRaw) {
    const raw = newCollectionRaw && newCollectionRaw.info && newCollectionRaw.info.installInstructions;
    return (typeof raw === 'string' && raw.trim()) ? raw : null;
}

// The "Review update" flow -- for ONE collection, downloads a revision's real collection.json from
// Nexus (the newest by default, or a specific one the director explicitly picked from the Review
// screen's own revision dropdown -- see resolveReviewRevisions above), reads the currently-installed
// one straight off disk (the same established "installed collection.json is the authoritative record
// of what's installed" source captureBackupSnapshot already relies on), and diffs them. Vortex is NOT
// required to be closed for this at all -- resolving the slug/installed-revision is the only
// Vortex-touching step, same bridge-first/state.v2-fallback pattern as checkForUpdates above; reading
// the OLD collection.json is a plain local file read, and fetching the NEW one is a Nexus API call,
// neither ever needs Vortex.
// Renamed from reviewUpdate (2026-08-29, real redundancy fix, director-requested) -- this is the
// REAL implementation; reviewUpdate below is now a thin public wrapper. The reason for the split:
// this function's own internal getAllMods() read (liveModsData, built for the keep-installed/
// optional-mod live matching just above) used to be silently wasted the instant it returned, because
// every internal caller that needed a live-mod snapshot for its OWN purposes (prepareApply's
// dependency-break check, prepareApplyOptional's identical check, retryModExtraction's live-modId
// resolve) called plain reviewUpdate() and then fetched a SECOND, completely separate ~46MB
// getAllMods() snapshot right after -- two full reads of the same live state, seconds apart, for
// the exact same live-review pass. liveModsData is NOT added to reviewUpdate's own public return
// object (that object is sent verbatim as the /review route's real HTTP response body, res.json(result)
// in update-collection-v2-routes.js -- a 46MB field on every Review click would be a severe
// regression), so this internal-only variant returns it separately, and only the three genuinely
// internal callers (prepareApply, prepareApplyOptional, retryModExtraction) reach for it.
// Review result cache (2026-08-30, director's own real catch: "why can't we do everything in the
// first pass including the dependency check? I would think vortex does not do two passes." He's
// right -- prepareApply used to call this SAME function a second time, from scratch, purely so its
// own dependency-break check (findBrokenDependencies, further down) could see the freshest data. But
// that check only needs review.updated + liveModsData, both of which THIS function already computed
// and returned the first time; nothing about the expensive part (the Nexus fetch, diffCollectionMods,
// and above all the ~1787-mod unchanged-archive scan the concurrency fix above exists for) needed to
// be redone at all. Confirmed live: a real ~2000-mod collection paid that full ~2-3 minute scan THREE
// times in a row for one Apply attempt -- once for Review, once for prepareApply's own gate, and
// again for the retry after resolving the dependency-break choice it surfaced -- with zero progress
// shown for any of the second/third passes (prepareApply never had onProgress wired to it at all).
//
// The fix keeps the ORIGINAL safety principle ("never trust a client-held diff that may be stale")
// fully intact -- this cache is keyed and populated entirely server-side, never by anything the
// client sends, so it's a bounded-time reuse of the server's OWN just-verified computation, not a
// trust concession. REVIEW_CACHE_TTL_MS bounds how stale a reused review can ever be; a real write
// (runApply, retryModExtraction) invalidates its own collection's entry the moment it starts, so a
// SUBSEQUENT apply attempt on the same collection can never reuse pre-write data by accident.
// 2026-10-24: no longer a 5 minute limit. The review stays until the person leaves Update Collection (releaseReview, called
// by the page), starts another collection's review, or a real write starts (invalidateReviewCache). This long limit is only
// a safety net. The real guard against a stale review is the cheap live check Apply does (prepareApply): one read of Vortex,
// compared with what the person confirmed. The cached copy holds no live mod snapshot (46 MB), only the review itself.
const REVIEW_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const reviewCache = new Map(); // key -> { result: {review, liveModsData}, computedAt }

function reviewCacheKey(collectionModId, targetRevisionNumber) {
    return `${collectionModId}::${targetRevisionNumber ?? 'latest'}`;
}

function invalidateReviewCache(collectionModId) {
    for (const key of reviewCache.keys()) {
        if (key.startsWith(`${collectionModId}::`)) reviewCache.delete(key);
    }
}

function hasCachedReview(collectionModId, targetRevisionNumber) {
    const cached = reviewCache.get(reviewCacheKey(collectionModId, targetRevisionNumber));
    return !!(cached && Date.now() - cached.computedAt < REVIEW_CACHE_TTL_MS);
}

// The person left Update Collection (or went back to the list): forget this collection's review.
function releaseReview(collectionModId) {
    invalidateReviewCache(collectionModId);
}

// Which dropped mods another installed collection still lists, and which of those collections ignore it.
// otherIndexes: [{ name, index (buildSharedModIndex), ignoreCheck (createIgnoreCheck or null) }].
// A mod is "shared" (kept by default) only while at least one collection that lists it does NOT ignore it.
function markSharedRemoved(removed, otherIndexes) {
    return removed.map((m) => {
        const usedBy = [];
        const ignoredBy = [];
        for (const o of otherIndexes) {
            if (!findSharedModMatch(o.index, m)) continue;
            usedBy.push(o.name);
            // Only a sure match counts: a guess by file name must not drop the protection.
            const hit = o.ignoreCheck ? o.ignoreCheck.find(m) : null;
            if (hit && !hit.uncertain) ignoredBy.push(o.name);
        }
        return { ...m, shared: usedBy.length > 0 && ignoredBy.length < usedBy.length, usedBy, ignoredBy };
    });
}

async function reviewUpdateCore(args) {
    const { collectionModId, targetRevisionNumber } = args;
    const key = reviewCacheKey(collectionModId, targetRevisionNumber);
    const cached = reviewCache.get(key);
    if (cached && Date.now() - cached.computedAt < REVIEW_CACHE_TTL_MS) return cached.result;
    // Reviewing a different collection drops the others: a review is kept only for the collection the person is on.
    for (const k of [...reviewCache.keys()]) if (!k.startsWith(collectionModId + '::')) reviewCache.delete(k);
    const result = await (args._computeForTest || reviewUpdateCoreUncached)(args);
    // A light review (Apply's rebuild when the cache is gone) skips the unchanged-mods archive scan, so it is less
    // complete than a full review and is never stored as one.
    if (args.light) return result;
    // A review whose checks could not all be completed is never cached: Refresh must really check again.
    if (result.review.checksIncomplete && result.review.checksIncomplete.length > 0) return result;
    // Stored under BOTH the key this call actually asked for AND the concrete resolved revision
    // (2026-08-30, real cache-miss bug caught live: the Review screen's own initial call omits
    // targetRevisionNumber entirely -- key "...::latest" -- but ucv2ConfirmApply always sends the
    // real resolved number it got back -- key "...::116" -- so prepareApply's own re-review missed
    // the cache it had JUST populated seconds earlier and redid the full scan anyway. Writing both
    // keys means either caller's own natural request shape hits the same entry.
    const stored = { ...result, liveModsData: null }; // no 46 MB snapshot in the cache; callers re-read Vortex when they need it
    reviewCache.set(key, { result: stored, computedAt: Date.now() });
    const resolvedKey = reviewCacheKey(collectionModId, result.review.newRevisionNumber);
    if (resolvedKey !== key) reviewCache.set(resolvedKey, { result: stored, computedAt: Date.now() });
    return result;
}

async function reviewUpdateCoreUncached({ collectionModId, staging, state, targetRevisionNumber, downloads, onProgress = () => {}, light = false }) {
    const local = listCollections(staging);
    let collection = local.find((c) => c.modId === collectionModId);
    if (!collection) throw new Error(`Collection "${collectionModId}" isn't currently installed (or isn't a real, non-Workshop collection).`);

    onProgress({ type: 'phase', message: 'Fetching the latest revision from Nexus…' });
    await refreshPremium();
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    // Hard-blocked, not a degraded fallback (2026-08-30, director's own explicit call: "if vortex
    // isn't up - we don't do anything"). Real, live-confirmed incident this fixes: with Vortex closed,
    // this function used to silently keep going -- nexusInfo alone has its own legitimate state.v2
    // fallback (fine, read-only metadata), but every LIVE per-mod check further down (getAllMods,
    // getLiveRulesForMod -- Ignored/Disabled status, "still actually installed", "keep installed
    // version") quietly went null instead, and the Review screen showed confident-looking Ignored (0)/
    // Disabled (0) with no indication anything was missing. The director caught it by memory (knew
    // they'd only fixed Disabled mods, not Ignored ones) -- a less attentive read of the same screen
    // would have looked completely trustworthy. prepareApply/prepareApplyOptional/retryModExtraction
    // already refuse outright (BRIDGE_UNAVAILABLE) rather than degrade; review gets the exact same
    // treatment now instead of a partial result nobody asked for.
    if (!bridgeAvailable) {
        console.log(`[ucv2-decision-log] review of "${collectionModId}" refused: the Vortex Bridge is not answering, so nothing was reviewed`);
        const err = new Error('Vortex needs to be open and reachable to review an update -- Ignored/Disabled status and live-installed checks all need real data from it, and a partial review would be misleading rather than just less complete. Open Vortex and try again.');
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }
    let nexusInfo = bridgeAvailable ? await resolveNexusInfoViaBridge([collectionModId]) : null;
    let source = 'bridge-extension';
    if (!nexusInfo) {
        source = 'state.v2';
        if (syncLib.isVortexRunning()) {
            // Same real false alarm as checkForUpdates' own identical fallback just above -- see that
            // throw's own header comment for the full reasoning. Not "close Vortex", just "wait for
            // it to finish whatever it's doing and retry" -- closing it is not actually required for
            // the Vortex Bridge path to recover.
            const err = new Error("Vortex is currently busy. Please wait for Vortex to finish its current activity, then try again.");
            err.code = 'VORTEX_RUNNING';
            throw err;
        }
        nexusInfo = await resolveNexusInfo(state, [collectionModId]);
    }
    const info = nexusInfo[collectionModId] || {};
    if (!info.collectionSlug) throw new Error(`No Nexus collection id is on record for "${collection.name}" -- can't look up its revisions.`);

    const apiKey = nexusCollectionDownload.resolveApiKey();
    const sevenZipExe = findSevenZip();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-collection-v2-'));
    // Real bug, confirmed live (2026-08-23): fetchAndExtractCollectionJson's own revisionNumber:null
    // path resolves "latest" via fetchCollectionRevision's collection(slug){latestPublishedRevision},
    // which -- same real gap fetchCollectionRevisions/resolveNewestRevision were already fixed for
    // elsewhere in this file (see that pair's own header comment, "revisionStatus: draft does NOT
    // mean nothing real here") -- silently SKIPS an unlisted/draft revision even when it's genuinely
    // the newest. checkForUpdates already resolves the real newest revision the director-correct way
    // (draft-inclusive); reviewUpdate must use that SAME resolution before downloading, or it can
    // silently download and diff against an OLDER published revision while still labeling it with the
    // newer revision number the update-check found -- exactly what happened live: the real Rev 7 had
    // no recorded FOMOD choices for "Window Shadows Ultimate - Patch Hub" (a genuine Open FOMOD, per
    // its own real instructions field), but the download that actually ran pulled in stale choices
    // from an older revision instead, so the FOMOD picker never triggered.
    onProgress({ type: 'phase', message: 'Listing this collection’s revisions on Nexus…' });
    const { revisions } = await nexusCollectionDownload.fetchCollectionRevisions(apiKey, info.collectionSlug, { publishedOnly: true });
    const installedRevisionNumber = info.revisionNumber ?? null;
    const { revisionsInRange, target } = resolveReviewRevisions(revisions, installedRevisionNumber, targetRevisionNumber);
    if (!target) throw new Error(`No revisions found on Nexus for "${collection.name}" (slug="${info.collectionSlug}").`);
    // Real file size/game version/adult-content richness for the revision picker (2026-08-28,
    // director's own follow-up -- see fetchRevisionsRichness's own header comment for the full real
    // investigation/why this is safe to pay). Fetched for the WHOLE range in one aliased GraphQL
    // request, merged into each revision object here so the frontend never needs a second round
    // trip. Best-effort: fetchRevisionsRichness never throws, and a specific revision simply missing
    // from the response leaves that revision's own richness fields undefined -- the picker already
    // degrades gracefully to "just revision number + date" for those.
    onProgress({ type: 'phase', message: `Checking file size/game version for ${revisionsInRange.length} revision${revisionsInRange.length === 1 ? '' : 's'}…` });
    const richnessByRevision = await nexusCollectionDownload.fetchRevisionsRichness(
        apiKey, info.collectionSlug, revisionsInRange.map((r) => r.revisionNumber),
    );
    const revisionsInRangeWithRichness = revisionsInRange.map((r) => ({ ...r, ...(richnessByRevision[r.revisionNumber] || {}) }));
    onProgress({ type: 'phase', message: `Downloading Revision ${target.revisionNumber}’s own collection.json from Nexus…` });
    let newRevision;
    try {
        newRevision = await nexusCollectionDownload.fetchAndExtractCollectionJson({
            slug: info.collectionSlug, revisionNumber: target.revisionNumber, destDir: tmpDir, sevenZipExe,
            downloadsDir: downloads, collectionModId,
        });
    } finally {
        // extracted collection.json is re-read below before cleanup -- fs.rmSync only removes the
        // temp dir, the parsed data already lives in memory by then.
    }
    onProgress({ type: 'phase', message: 'Reading the downloaded revision…' });
    // Raw bytes kept verbatim (2026-09-01, director's own explicit correction: "we NEVER change the
    // collection.json file - never, it's read only... it belongs to the mod author", "Vortex uses it
    // too" -- the local collection.json must stay whatever Vortex's own native flow would have placed
    // there, never a hand-serialized reconstruction). Threaded through review/prepared as
    // newCollectionJsonRaw (a sibling of `review`, deliberately NOT a field ON review -- review is
    // sent to the frontend verbatim over SSE, see this function's own return-site comment, and this
    // string is the full multi-MB collection.json text on a large collection) all the way to runApply,
    // which writes it byte-for-byte in place of the old local collection.json once (and only once) a
    // full apply against this exact revision finishes completely clean -- see runApply's own "Replace
    // local collection.json with the pristine new revision" comment for the full write-site reasoning.
    const newCollectionJsonRaw = fs.readFileSync(newRevision.collectionJsonPath, 'utf8');
    const newCollectionRaw = JSON.parse(newCollectionJsonRaw);
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // Game version mismatch (2026-08-27, director's own request, matching Vortex's real
    // InstallDriver.ts modal exactly) -- recommendedGameVersions comes straight from THIS revision's
    // own collection.json (info.gameVersions, confirmed real and populated on every real downloaded
    // collection.json this session -- zero extra Nexus calls, already-parsed data). installedVersion
    // is read directly off SkyrimSE.exe's own file version (see getInstalledGameVersion's own header
    // comment) -- independent of Vortex/the Vortex Bridge entirely. Computed here, once, so the frontend
    // never has to re-derive the comparison itself.
    const recommendedGameVersions = (newCollectionRaw.info && newCollectionRaw.info.gameVersions) || null;
    const installedGameVersion = await getInstalledGameVersion();
    const gameVersionMismatch = checkGameVersionMismatch(installedGameVersion, recommendedGameVersions);

    const installInstructions = resolveInstallInstructions(newCollectionRaw);

    onProgress({ type: 'phase', message: 'Comparing against what’s currently installed…' });
    const oldCollectionRaw = JSON.parse(fs.readFileSync(collection.collectionJsonPath, 'utf8'));
    // Real gap the director caught: `u.old.version` is just what the OLD collection revision happens
    // to have recorded, not necessarily what's actually installed right now -- the moment a mod is
    // updated by the user OUTSIDE this collection's own tracking, that recording goes stale and every
    // comparison built on it (the version arrow, the "keep installed" default below) silently reads
    // backwards relative to what's really going to happen to the user's files. Resolve the REAL live
    // version for each Updated mod here (bridge-first, same fallback-to-stale-data convention this
    // whole file already follows when the Vortex Bridge isn't reachable) -- see
    // resolveLiveVersionForUpdatedMod's own header comment for the three-tier match it uses.
    const liveModsData = bridgeAvailable ? await timedGetAllMods('reviewUpdate') : null;
    console.log(`[update-collection-v2-runner] PERF: liveModsData.mods has ${liveModsData ? Object.keys(liveModsData.mods).length : 0} entries`);
    const t_liveMatcherStart = Date.now();
    const liveMatcher = liveModsData ? buildLiveIdentityIndex(liveModsData.mods) : null;
    console.log(`[update-collection-v2-runner] PERF: buildLiveIdentityIndex took ${Date.now() - t_liveMatcherStart}ms`);
    const t_nexusIdxStart = Date.now();
    const liveModsByNexusId = liveModsData ? buildNexusIdIndex(liveModsData.mods) : null;
    console.log(`[update-collection-v2-runner] PERF: buildNexusIdIndex took ${Date.now() - t_nexusIdxStart}ms`);
    const enabledSet = liveModsData ? new Set(liveModsData.enabledModKeys) : null;
    // The name Vortex shows (see lib/ucv2-collection-name.js): the local collection.json title is Nexus's name, not Vortex's.
    if (liveModsData) collection = withLiveName(collection, liveModsData.mods);

    const t_rulesStart = Date.now();
    const collectionMemberRules = bridgeAvailable
        ? await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId)).catch(() => null)
        : null;
    console.log(`[update-collection-v2-runner] PERF: getLiveRulesForMod took ${Date.now() - t_rulesStart}ms, rules=${collectionMemberRules ? collectionMemberRules.length : 'null'}`);

    // The saved list as Vortex really holds it: an update that did not finish left the old copy installed while
    // collection.json already names the new file (lib/ucv2-older-copy.js). Everything below compares against this.
    const older = restoreOlderCopies({
        savedMods: oldCollectionRaw.mods, newMods: newCollectionRaw.mods, liveMods: liveModsData && liveModsData.mods,
        rules: collectionMemberRules, resolve: (source) => (liveMatcher ? resolveLiveModId(liveMatcher, source) : null),
        staysAsItIs: (key, installed, listed) => !!enabledSet && enabledSet.has(key) && compareCopyVersions(installed, listed) === 'newer',
    });
    const savedMods = older.mods;
    if (older.restored.length > 0) {
        console.log(`[update-collection-v2-runner] ${older.restored.length} mod(s) still have their older copy installed (an update that did not finish): ${older.restored.map((r) => r.listed.name).join(' | ')}`);
    }

    const diffStartedAt = Date.now();
    const diff = diffCollectionMods(savedMods, newCollectionRaw.mods);
    const diffMs = Date.now() - diffStartedAt;
    // Notes only, for the decision log: why each mod ends up in its bucket.
    const why = decisionLog.createWhy((m) => sourceModFileKey(m.source, m.name));
    why.note(diff.added, 'in the new revision, not in the installed revision\'s saved list');
    for (const u of diff.updated) why.note([u.new], didFileChange(u.old, u.new) ? 'the file differs between the two revisions' : 'same file, other install choices');
    why.note(diff.removed, 'in the installed revision\'s saved list, not in the new one');
    // Real, live-confirmed finding (2026-08-30): this comparison alone took long enough on a real
    // ~2000-mod collection (Gate To Sovngarde) to be the actual bottleneck behind a real "why is this
    // stuck on Fetching..." report -- confirmed via live process inspection (zero established network
    // connections, ~100% CPU) DURING what the UI's own single "Fetching..." label made look like one
    // step. Logged server-side (not surfaced as its own onProgress phase, since it's typically fast --
    // this is a diagnostic breadcrumb for the next time this needs investigating, not a promise this
    // step always needs its own UI phase) so a slow run like this one is visible in the server log
    // without needing to re-instrument blind.
    if (diffMs > 500) {
        console.log(`[update-collection-v2-runner] diffCollectionMods took ${diffMs}ms for ${savedMods.length} old / ${newCollectionRaw.mods.length} new mods -- worth profiling if this recurs.`);
    }
    // An optional mod the person HAS installed and whose file changed in this revision is updated like any other
    // (2026-10-24: "Asherana" stayed on 1.0.10 while the revision lists 1.0.12; diffCollectionMods leaves optional mods
    // out, so such a mod was only ever offered again under Optional Installs). One that is not installed stays there.
    // Needs the live list to know what is installed: without Vortex's answer nothing is added.
    const optionalUpdatedKeys = new Set();
    if (liveMatcher) {
        for (const pair of optionalUpdatePairs(savedMods, newCollectionRaw.mods)) {
            if (!resolveLiveVersionForUpdatedMod(liveMatcher, liveModsByNexusId, pair)) continue;
            diff.updated.push(pair);
            why.note([pair.new], 'optional mod that is installed in Vortex and changed in this revision');
            optionalUpdatedKeys.add(sourceModFileKey(pair.new.source, pair.new.name));
        }
    }

    const restoredEntries = new Set(older.restored.map((r) => r.entry));
    for (const u of diff.updated) if (restoredEntries.has(u.old)) why.note([u.new], 'an earlier update did not finish: Vortex still has the older copy');

    // Look at what Vortex ALREADY holds before calling anything an update (2026-10-23, Gate To Sovngarde
    // Rev 118 after a run that died when Vortex ran out of memory). diff.* compares the collection's LOCAL
    // collection.json (only replaced after a clean apply, so it still holds the previous revision) with the
    // new one; after a partial run most "Update" rows were mods whose new file was already installed (54 of
    // 55 in the real case), and 3 "Remove" rows were mods that were never installed. See
    // lib/ucv2-continue-classify.js for the rules. Read-only: one extra GET /downloads, only when a pair
    // could still be explained by saved details that never got written.
    let finishDetails = [];
    // Checks that could not be completed because Vortex did not answer (2026-10-23): a group must never vanish
    // because a read failed. Named here, carried on the review, shown by the page as "not checked".
    const checksIncomplete = [];
    // ONE downloads read for the whole review (it used to be two), tried again once after a pause.
    const readDownloadsOnce = continueClassify.createDownloadsReader(
        () => withBridgeRetry(() => bridgeClient.getAllDownloads()),
        () => bridgeClient.holdWhileVortexBusy(),
    );
    let strayArchives = [];
    let oldDownloads = [];
    let staleArrows = [];
    let picksOnlyList = [];
    let duplicateCopies = [];
    let alreadyUpToDateCount = 0;
    if (liveMatcher && liveModsData && liveModsData.mods) {
        const resolveSrc = (s) => resolveLiveModId(liveMatcher, s);
        const resolveCandidate = (u) => resolveLiveVersionForUpdatedMod(liveMatcher, liveModsByNexusId, u);
        let cls = continueClassify.classifyUpdatedPairs({ updated: diff.updated, liveMods: liveModsData.mods, resolve: resolveSrc, resolveCandidate, downloadsFiles: null });
        if (cls.stillUpdated.some((u) => resolveCandidate(u))) {
            const dls = await readDownloadsOnce();
            if (dls) {
                cls = continueClassify.classifyUpdatedPairs({ updated: diff.updated, liveMods: liveModsData.mods, resolve: resolveSrc, resolveCandidate, downloadsFiles: dls.files });
            } else {
                checksIncomplete.push('finishDetails');
            }
        }
        diff.updated = cls.stillUpdated;
        picksOnlyList = continueClassify.picksOnlyMods(cls.stillUpdated);
        // An optional mod whose new file is already in place has nothing left to do; it is not a required "unchanged" row.
        diff.unchanged = [...diff.unchanged, ...cls.alreadyNew.filter((m) => !(m.optional === true && optionalUpdatedKeys.has(sourceModFileKey(m.source, m.name))))];
        // An "updated" mod Vortex does not have installed is a new install (its old record named it; Vortex never had it, or lost it).
        diff.added = [...diff.added, ...cls.notInstalled];
        why.note(cls.notInstalled, 'listed as an update, but Vortex has no copy installed');
        alreadyUpToDateCount = cls.alreadyNew.length;
        finishDetails = cls.finishDetails;
        const rem = continueClassify.classifyRemoved({ removed: diff.removed, newModsAll: newCollectionRaw.mods, resolve: resolveSrc });
        diff.removed = rem.removed;
        // A mod the new revision still lists is never a removal: installed -> nothing to do; not installed -> New.
        for (const m of rem.stillRequired) {
            if (resolveSrc(m.source)) diff.unchanged.push(m); else diff.added.push(m);
            if (!resolveSrc(m.source)) why.note([m], 'the comparison called it removed, but the new revision still lists this exact file, and it is not installed');
        }
        const identities = new Set((newCollectionRaw.mods || [])
            .filter((m) => m.source && m.source.modId != null && m.source.fileId != null)
            .map((m) => `${m.source.modId}:${m.source.fileId}`));
        // Mods whose own newest archive sits in Downloads linked to nothing (Vortex lists it as a second entry).
        const dlsForStray = await readDownloadsOnce();
        if (!dlsForStray) { checksIncomplete.push('strayArchives'); checksIncomplete.push('oldDownloads'); }
        if (dlsForStray && dlsForStray.files) {
            oldDownloads = archiveLink.findOldDownloadsOfInstalledMods({ liveMods: liveModsData.mods, downloadsFiles: dlsForStray.files });
            const found = archiveLink.findStrayOwnArchives({ liveMods: liveModsData.mods, downloadsFiles: dlsForStray.files, identities });
            strayArchives = found.strays;
            if (found.ambiguous.length) console.warn(`[update-collection-v2-runner] ${found.ambiguous.length} unlinked download(s) match more than one mod and were left alone: ${found.ambiguous.join(', ')}`);
        }
        staleArrows = continueClassify.findStaleUpdateArrows({ liveMods: liveModsData.mods, identities });
        duplicateCopies = continueClassify.findDuplicateCopies({
            liveMods: liveModsData.mods, identities, downloadsFiles: dlsForStray ? dlsForStray.files : null,
            hasFiles: (key, m) => !!(m.installationPath && stagingHasRealFiles(path.join(staging, m.installationPath))),
        });
    }
    // A file the revision lists more than once is installed ONCE (2026-11-23: "Animated Forge Water" listed twice in GTS Rev 66,
    // with two different install choices, was extracted and registered three times and got three identical rules). The new
    // revision's own entries come first in diff.added, so the first of those is the one kept. Repeats are reported on the
    // review (addedRepeats, keyed like the Apply rows) so the page can show a count and the "different choices" line.
    const collapsedAdded = collapseRepeatedMods(diff.added, newCollectionRaw.mods);
    diff.added = collapsedAdded.kept;
    const addedRepeats = {};
    for (const m of diff.added) {
        const rec = collapsedAdded.repeats.get(repeatKey(m));
        if (rec) addedRepeats[sourceModFileKey(m.source, m.name)] = { count: rec.count, choicesDiffer: rec.choicesDiffer, labels: rec.labels };
    }
    // Continue Update after a run that already moved the collection's own record to the new revision:
    // the "from" revision is not known any more (the record says the new one). Flagged so the screen does
    // not print "Rev 118 -> Rev 118"; previousRevision is filled when the earlier run recorded it.
    let continuing = false;
    let previousRevision = null;
    try {
        const priorStatus = JSON.parse(fs.readFileSync(path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json'), 'utf8'));
        if (priorStatus && priorStatus.cleanApply === false && installedRevisionNumber != null
            && Number(priorStatus.revisionApplied) === Number(installedRevisionNumber)) {
            continuing = true;
            previousRevision = priorStatus.previousRevision ?? null;
        }
    } catch { /* no tracking file: a normal review */ }

    // Ignored/Disabled real status (2026-08-30, director-caught real bug, screenshot evidence: "ELFX
    // Shadows"/"ELFX Shadows Patches Hub" showing as New when Vortex itself already shows them
    // Ignored). Root cause: diffCollectionMods is a pure collection.json-vs-collection.json diff --
    // an Ignored required mod (per real Vortex convention, `rule.ignored === true` -- see
    // buildCollectionMembershipRule's own header comment) was often NEVER actually installed, so it
    // was never written into this collection's own LOCAL collection.json to begin with, which makes
    // it look identical to a genuinely brand-new mod from a pure-diff standpoint. The real signal
    // diffCollectionMods can't see is this collection's own LIVE rules, not its local file.
    //
    // collectionMemberRules (read above, once) is used here for its `ignored` flag, and memberIdentities again by the
    // Optional Mods block.
    const t_setsStart = Date.now();
    const memberIdentities = new Set(
        (collectionMemberRules || [])
            .filter((r) => r.reference && r.reference.repo)
            .map((r) => `${r.reference.repo.modId}:${r.reference.repo.fileId}`),
    );
    // A removal for a mod that is not installed and has no rule left was already finished by an earlier, partly
    // finished apply: nothing to do, so it is not offered again (only when the live rules were really read).
    if (collectionMemberRules) {
        diff.removed = diff.removed.filter((m) => !(m.notInstalled && m.source && m.source.modId != null && !memberIdentities.has(`${m.source.modId}:${m.source.fileId}`)));
    }
    // Which listed mods the person ignored (lib/ucv2-ignore-match.js: more than the exact file, see its header).
    const resolveForIgnore = (source) => (liveMatcher ? resolveLiveModId(liveMatcher, source) : null);
    const ignoreCheck = ignoreMatch.createIgnoreCheck({ rules: collectionMemberRules, listedMods: newCollectionRaw.mods || [], resolve: resolveForIgnore });
    // The rules could not be read: nothing can be recognised as ignored, so the review says so and Apply refuses.
    const ignoreCheckFailed = !Array.isArray(collectionMemberRules);
    console.log(`[update-collection-v2-runner] PERF: memberIdentities build took ${Date.now() - t_setsStart}ms`);
    const t_afterSets = Date.now();
    global.__ucv2PerfAfterSets = t_afterSets;
    // Genuinely a display-only overlay, never a bucket move -- an Updated mod that's currently
    // Disabled still needs its file re-extracted exactly like any other Updated mod (Phase 2b's own
    // existing disabled-restoration logic, captureLiveBackupSnapshot/touchedVortexModIds in runApply
    // below, already re-disables it once that real work finishes); this only labels the row so the
    // Review screen stops implying it's a plain New/Update like any other.
    const isDisabledMod = (mod) => {
        if (!liveMatcher || !enabledSet) return false;
        const vortexModId = resolveLiveModId(liveMatcher, mod.source);
        return !!vortexModId && !enabledSet.has(vortexModId);
    };

    // "New" mods that are actually already live-installed AND already a real member of THIS
    // collection (2026-09-01, director-caught real bug, screenshot evidence: re-checked "GTS - PBR
    // Visual Overhaul" at Rev 59 -> Rev 59 -- no real revision change at all -- and the Review screen
    // still showed 5 "New" mods, including "Angi'S Camp Archery Targets", which Vortex's own real Mods
    // table showed as Enabled/Collection: GTS - PBR Visual Overhaul/installed 2 weeks ago. Director's
    // own words: "I just did a re-check and there is nothing to fix but we say these files are 'new' --
    // confusing." Root cause: diffCollectionMods' own `added` bucket (collection-diff.js, ~line 279) is
    // pure set subtraction against the OLD local collection.json -- it has no idea whether a mod is
    // actually already installed, only whether the local file ever recorded it. If local tracking is
    // missing an entry for a mod that's genuinely already installed (a prior partial apply, a manual
    // install outside this tool's own tracking, whatever caused the drift), that mod is
    // indistinguishable from a genuinely brand-new one to a pure-file diff. Same root cause family as
    // the unchanged-bucket fix just below and the Ignored fix further down -- local collection.json
    // drifting from live Vortex reality -- just hitting `added` instead.
    //
    // Two real checks, both required, reusing liveMatcher/memberIdentities already built above (same
    // bridge-first/fallback-to-stale-data convention this whole file already follows -- both are
    // simply empty/null when the Vortex Bridge isn't reachable, so this silently no-ops rather than false-
    // reclassifying anything when live data can't be trusted):
    //   1. Is this mod's NEW-revision identity actually live-installed right now (liveMatcher)?
    //   2. Is it ALSO genuinely tied to THIS collection's own live rules (memberIdentities -- the same
    //      set the Ignored check above and Optional Mods' own membership filter below both already
    //      use)? A live-installed mod that ISN'T actually ruled to this collection (a coincidental
    //      identity match -- another collection happens to also require the exact same file) is
    //      deliberately LEFT in `added` -- registering this collection's own membership rule is still
    //      real, needed work for that case, not a false positive.
    // Reclassified into `unchanged` (plain `mod` shape, not a diff pair -- there's no genuine old/new
    // version pair to show, mirroring the SAME reclassification convention the unchanged bucket's own
    // live-installed check just below already uses in reverse) BEFORE that check runs, so a
    // reclassified mod still gets the exact same "still live-installed"/"needs an Open FOMOD choice"
    // treatment every other unchanged mod already gets, rather than skipping that check entirely.
    if (liveMatcher) {
        const isMemberIdentity = (mod) => !!(mod.source && mod.source.modId && mod.source.fileId
            && memberIdentities.has(`${mod.source.modId}:${mod.source.fileId}`));
        // A file listed twice with different choices installs once with the LAST listing's choices: when what is installed
        // carries other choices it is not "already installed" -- it is removed and installed again (flagged, applied in runApply).
        const installedChoicesDiffer = (m) => {
            const live = liveModsData && liveModsData.mods[resolveLiveModId(liveMatcher, m.source)];
            return !!live && needsReinstallForChoices(m, collapsedAdded.repeats.get(repeatKey(m)), live.attributes && live.attributes.installerChoices);
        };
        diff.added = diff.added.map((m) => (installedChoicesDiffer(m) ? { ...m, reinstallForChoices: true } : m));
        const actuallyAlreadyInstalled = diff.added.filter((m) => !!resolveLiveModId(liveMatcher, m.source) && isMemberIdentity(m) && !m.reinstallForChoices);
        if (actuallyAlreadyInstalled.length > 0) {
            const alreadySet = new Set(actuallyAlreadyInstalled);
            diff.added = diff.added.filter((m) => !alreadySet.has(m));
            diff.unchanged = [...diff.unchanged, ...actuallyAlreadyInstalled];
        }
    }

    // Two real, live-confirmed gaps in the "unchanged" bucket (2026-08-29), fixed together here since
    // both need the SAME reclassification mechanism -- move an entry from unchanged into added, so it
    // flows through the exact same, already-proven Added-mod pipeline (FOMOD gate -> extraction ->
    // registration) instead of Apply silently never touching it:
    //
    // 1. "unchanged" only ever meant "this mod's identity didn't change between the old and new
    //    collection.json" -- it never checked whether the mod is STILL ACTUALLY installed in Vortex.
    //    A mod the director deleted directly in Vortex (outside this collection's own tracking) stays
    //    "unchanged" here forever, since nothing about its recorded identity ever changed -- Apply
    //    then never re-offers it. liveMatcher (built just above) already has everything needed to
    //    check this; it just was never asked here. Live-confirmed: 6 real mods the director deleted
    //    from Vortex, but not from the collection, silently never got reinstalled across a real apply.
    //
    // 2. An "Open FOMOD" (the archive has a real FOMOD installer wizard, but the collection has no
    //    recorded choices for it -- Vortex's OWN Install Type marks these mods "Fresh Install", not
    //    "Same Installer Options") has no static default to silently replay, so before this fix,
    //    detectFomodChoiceNeeds only ever scanned the updated/added buckets, so an Open FOMOD mod that
    //    happened to be file-identical to the last revision was invisible to that gate forever.
    //
    //    CORRECTED 2026-09-01 (director-caught real bug, screenshot evidence: re-checked "GTS - PBR
    //    Visual Overhaul" at Rev 59 -> Rev 59 -- no real revision change -- and 3 of 5 "New" mods
    //    were genuinely already correctly installed, real FOMOD choices already made, showing as
    //    "New" purely because THIS collection's own local collection.json never recorded those
    //    choices). Director's own standing scope for this whole tool: "we update the collection, if
    //    updated, we're done -- until the next update shows up... for the fomod, if installed
    //    correctly, it's skipped in the clean-up phase (re-check)... should they want to change the
    //    FOMOD items, they can do it in Vortex." This SUPERSEDES the original 2026-08-29 "ask every
    //    apply, regardless of whether the file changed" decision quoted in this file's own git
    //    history -- that decision assumed no real signal existed for "already correctly resolved";
    //    it does (Vortex's own live `attributes.installerChoices`, set the moment the real FOMOD
    //    wizard is genuinely completed, independent of whether THIS collection's own local file ever
    //    captured it). So `hasRecordedFomodChoices` now ALSO true when the mod is live-installed with
    //    real, non-empty live choices already recorded -- not just when local collection.json has its
    //    own copy. A mod with no real choices recorded anywhere (never actually installed through a
    //    completed FOMOD wizard) still correctly falls through to the real archive-read check below.
    //
    // Parallelized (Promise.all) -- the open-FOMOD check needs a real archive read per candidate
    // (locateArchive + listArchive + findModRoot), same "independent per-mod reads, no shared state"
    // reasoning the Added-mod loop's own bucketedAddedItems already uses elsewhere in this file.
    // findModRoot THROWS (not a falsy return) for an archive with no real fomod/ModuleConfig.xml --
    // caught here the same way detectFomodChoiceNeed's own header comment already documents (a plain,
    // non-FOMOD mod is a legitimate, common outcome, not an error).
    // Real, live progress (2026-08-30, director-caught real gap: a large collection's own Review can
    // spend real time here -- one archive read (locateArchive + a real `7z l` listing) per unchanged
    // mod with no recorded FOMOD choices -- with nothing on screen to show it's working, not hung.
    // Same activity-reporting shape this project's own Apply flow already established (onProgress
    // {type:'progress', current, total, message}, rendered as "current / total — message") -- reused
    // here rather than inventing a second convention. Promise.all runs every mod's own check
    // concurrently (unchanged, deliberately -- see this loop's own header comment above for why), so
    // "current" counts completions as they land, not array order; still an honest, live count.
    let unchangedCheckedCount = 0;
    console.log(`[update-collection-v2-runner] PERF: gap between sets-build and unchanged-loop start: ${Date.now() - global.__ucv2PerfAfterSets}ms; diff.unchanged.length=${diff.unchanged.length}`);
    if (diff.unchanged.length > 0) {
        onProgress({ type: 'phase', message: 'Checking installed mods for changes…' });
    }
    // Real, live-confirmed bottleneck (2026-08-30): an unthrottled Promise.all here fires one real
    // `7z.exe` child-process spawn (locateArchive + listArchive) PER unchanged mod all at once -- on
    // Gate To Sovngarde's real 1787-mod unchanged bucket, that's ~1787 simultaneous process spawns,
    // which pegged a full CPU core for 75+ seconds straight with no sign of finishing (confirmed via
    // live process CPU sampling: continuous ~100% single-core usage, zero network connections). Fixed
    // with the same bounded-concurrency `pool()` helper archive-finder-scanner.js already uses for the
    // identical "bulk listArchive calls" shape -- CONCURRENCY=6 matches that proven, already-tuned
    // value for the exact same kind of operation rather than guessing a new one.
    const UNCHANGED_CHECK_CONCURRENCY = 6;
    const unchangedClassifications = await poolMap(diff.unchanged, UNCHANGED_CHECK_CONCURRENCY, async (mod) => {
        const vortexModId = liveMatcher ? resolveLiveModId(liveMatcher, mod.source) : null;
        const stillLiveInstalled = !liveMatcher || !!vortexModId;
        // Real, already-completed live choices count too (see this block's own "CORRECTED 2026-09-01"
        // header comment above) -- Vortex's own live attributes.installerChoices is set the moment a
        // real FOMOD wizard genuinely finishes, independent of whether THIS collection's own local
        // collection.json ever captured a copy of it.
        const liveInstallerChoices = vortexModId && liveModsData && liveModsData.mods[vortexModId]
            && liveModsData.mods[vortexModId].attributes && liveModsData.mods[vortexModId].attributes.installerChoices;
        // isRealFomodChoices (lib/vortex-live-fomod-choices.js) -- the SAME "type==='fomod' AND at
        // least one real option" check every other caller of that module now shares, instead of this
        // file keeping its own independent copy of the same boolean expression.
        const hasRecordedFomodChoices = isRealFomodChoices(mod.choices) || isRealFomodChoices(liveInstallerChoices);
        let isOpenFomod = false;
        // light (Apply's rebuild): the archive listing of every unchanged mod only finds installed FOMOD mods to offer a pick; the
        // person already saw that in the review, and the apply works on updated/added/removed only.
        if (!hasRecordedFomodChoices && !light) {
            try {
                const archivePath = await locateArchive(downloads, mod.source);
                const entries = await listArchive(sevenZipExe, archivePath);
                findModRoot(entries);
                isOpenFomod = true;
            } catch {
                isOpenFomod = false; // no archive on disk yet, or genuinely not a FOMOD archive
            }
        }
        unchangedCheckedCount += 1;
        onProgress({ type: 'progress', current: unchangedCheckedCount, total: diff.unchanged.length, message: `Checking ${mod.name}` });
        if (!stillLiveInstalled) why.note([mod], 'unchanged between the revisions, but not installed in Vortex');
        else if (isOpenFomod) why.note([mod], 'unchanged and installed, but an installer (FOMOD) with no recorded choices');
        return { mod, reclassify: !stillLiveInstalled || isOpenFomod };
    });
    diff.unchanged = unchangedClassifications.filter((c) => !c.reclassify).map((c) => c.mod);
    diff.added = [...diff.added, ...unchangedClassifications.filter((c) => c.reclassify).map((c) => c.mod)];

    // Ignored (2026-08-30, director-caught real bug -- screenshot evidence: "You Got Caught for
    // OStim SA," genuinely never installed per Vortex's own real Mods table ("Uninstalled"), showing
    // as "Installed" here instead of "Ignored"). Deliberately placed HERE, AFTER every bucket is
    // fully settled (including the unchanged->added reclassification just above) rather than filtered
    // early -- a first version of this fix only ever checked diff.added right after diffCollectionMods
    // returned, which missed two real cases live-confirmed the same session: (1) a mod ALREADY a
    // tracked member (still sitting in the local collection.json, so it starts in `unchanged` or
    // `updated`, never `added`), and (2) a mod that starts in `unchanged` but gets reclassified INTO
    // `added` by the block just above (not live-installed) -- checking added only ONCE, before that
    // reclassification ran, silently missed anything it moved in afterward. Checking all three FINAL
    // buckets, once, after every reclassification is done, is the only ordering that's actually
    // correct regardless of which bucket a real Ignored mod happens to start in.
    //
    // Pulled OUT of all three (not just flagged) -- Ignored genuinely means "don't install this," and
    // runApply below only ever processes review.added/review.updated/review.removed, so a mod that
    // never lands in one of those three can never reach the install pipeline. Only the player's own
    // ignore counts (lib/player-ignore.js): Vortex also sets this flag itself on every optional rule.
    // Your own copy comes first (lib/ucv2-own-copy.js): a listed file you hold another enabled copy of is either left
    // alone or updated, whatever an ignore rule for an older file says.
    const collectionSources = [...diff.removed.map((m) => m.source), ...diff.updated.map((u) => u.old.source)].filter(Boolean);
    const ownCheck = ownCopy.createOwnCopyCheck({
        liveMods: liveModsData ? liveModsData.mods : null, enabledKeys: liveModsData ? liveModsData.enabledModKeys : [],
        rules: collectionMemberRules, listedMods: newCollectionRaw.mods || [], collectionSources, resolve: resolveForIgnore, compareVersions: compareCopyVersions,
    });
    const leftAlone = [];
    const ownUpdates = [];
    const replacedIgnores = [];
    // Is the very file an ignore rule names installed?
    const ignoredFileInstalled = (r) => !!liveModsData && Object.values(liveModsData.mods).some((m) => m.type !== 'collection' && ownCopy.sameFile(m.attributes || {},
        { modId: r.reference.repo && r.reference.repo.modId, fileId: r.reference.repo && r.reference.repo.fileId, md5: r.reference.fileMD5 }));
    const noteReplacedIgnores = (mod, oldMod) => {
        // An old file that is still installed keeps its ignore: that copy is still the one the person ignored.
        const rules = ignoreCheck.allAbout(mod, oldMod).filter((r) => !ignoredFileInstalled(r));
        if (rules.length) replacedIgnores.push({ mod, rules });
    };
    const settledByOwnCopy = (mod, oldMod) => {
        const d = ownCheck.decide(mod, oldMod);
        if (!d) return false;
        const { copy, reason } = d;
        if (d.action === 'leave') {
            leftAlone.push({
                name: mod.name, optional: mod.optional === true, source: mod.source, vortexModId: copy.vortexModId,
                installedVersion: copy.version, listedVersion: mod.version ?? null, reason,
                oldKey: oldMod ? sourceModFileKey(oldMod.source, mod.name) : null,
            });
            why.note([mod], `your own enabled copy (${copy.version || 'no version'}) is left as it is: ${LEFT_ALONE_WHY[reason]}`);
        } else {
            ownUpdates.push({
                old: { ...mod, source: liveSourceOf(copy.attributes, mod.source), version: copy.version, choices: copy.attributes.installerChoices },
                new: mod, listedOld: oldMod || null, ownCopy: { vortexModId: copy.vortexModId, reason },
            });
            why.note([mod], `your own enabled copy (${copy.version}) ${reason === 'same-version' ? 'is the same version as the listed file, another file' : 'is older than the listed version'}, so it is updated`);
            noteReplacedIgnores(mod, oldMod);
        }
        return true;
    };
    diff.updated = diff.updated.filter((u) => !settledByOwnCopy(u.new, u.old));
    diff.added = diff.added.filter((m) => !settledByOwnCopy(m, null));
    // Optional entries that are in no bucket yet (offered, or already tied to the collection) follow the same rule.
    const optionalByOwnCopy = new Set((newCollectionRaw.mods || [])
        .filter((m) => m.optional === true && !optionalUpdatedKeys.has(sourceModFileKey(m.source, m.name)))
        .filter((m) => settledByOwnCopy(m, null)));

    // An update is tested on BOTH files: the rule may name the old one (2026-08-30, "Gladys the Corgi": ignored in
    // Vortex, still updated), the new one, or neither (an older file of the same mod, 2026-11-28).
    // Only the player's own ignore counts: an optional rule's flag does not (lib/player-ignore.js).
    const ignoreMatches = new Map(); // listed mod object -> match
    const takeIgnored = (list, modOf, oldOf) => {
        const kept = [];
        const taken = [];
        for (const item of list) {
            const m = modOf(item);
            const old = oldOf(item);
            const match = ignoreCheck.find(m, old);
            if (!match) { kept.push(item); continue; }
            // The listed file itself is installed and on: the player's copy is the collection's mod.
            if (ownCheck.listedCopyWins(m, match)) {
                noteReplacedIgnores(m, old);
                kept.push(old ? { ...item, ignoreReplaced: true } : item);
                continue;
            }
            ignoreMatches.set(m, match);
            taken.push(item);
        }
        return { kept, taken };
    };
    const fromUpdated = takeIgnored(diff.updated, (u) => u.new, (u) => u.old);
    const fromUnchanged = takeIgnored(diff.unchanged, (m) => m, () => null);
    const fromAdded = takeIgnored(diff.added, (m) => m, () => null);
    diff.updated = [...fromUpdated.kept, ...ownUpdates];
    diff.unchanged = fromUnchanged.kept;
    diff.added = fromAdded.kept;
    const ignoredFromUpdated = fromUpdated.taken;
    const ignoredFromUnchanged = fromUnchanged.taken;
    const ignoredFromAdded = fromAdded.taken;
    // A mod this revision lists as optional is never installed unasked: one that is not installed (it was required
    // before, or its old record named it) is not "new". The Optional Installs list is where it is picked.
    const listedOptionalOnly = (m) => {
        const entries = (newCollectionRaw.mods || []).filter((x) => repeatKey(x) === repeatKey(m));
        return entries.length > 0 && entries.every((x) => x.optional === true);
    };
    diff.added = diff.added.filter((m) => !listedOptionalOnly(m) || !!resolveForIgnore(m.source));
    const ignoredAdded = [...ignoredFromUpdated.map((u) => u.new), ...ignoredFromUnchanged, ...ignoredFromAdded];

    // Flags a real, director-reported scenario: the installed (old) version is genuinely NEWER than
    // what this revision pins ("I already have Mod version 2.3.0 installed, and the collection
    // replaced it 2.2.5") -- lets the Review screen default that row's "keep installed version"
    // checkbox to checked instead of leaving the choice buried. See isInstalledVersionNewer's own
    // header comment for why this is deliberately conservative (false whenever unsure).
    // fileChanged: whether the actual mod FILE differs (md5/fileId/version), vs. the same file with
    // only its recorded FOMOD choices changed (see collection-diff.js's own didFileChange/choicesEqual
    // split). The Review screen uses this to label a choices-only row "FOMOD" instead of a same-to-
    // same version arrow, and to hide "keep installed version" for it -- that choice is about which
    // FILE is installed, meaningless when the file itself never changed.
    const updatedWithVersionFlag = diff.updated.map((u) => {
        let liveInstalledVersion = null;
        if (liveMatcher) {
            const vortexModId = resolveLiveVersionForUpdatedMod(liveMatcher, liveModsByNexusId, u);
            if (vortexModId) {
                const attrs = (liveModsData.mods[vortexModId] || {}).attributes || {};
                if (attrs.version) liveInstalledVersion = attrs.version;
            }
        }
        // Real live data wins when we have it; the collection's own stale recording is only ever the
        // fallback (Vortex Bridge unreachable, or this specific mod genuinely couldn't be resolved live).
        const effectiveInstalledVersion = liveInstalledVersion || u.old.version;
        return {
            ...u,
            fileChanged: u.fileAlreadyNew ? false : didFileChange(u.old, u.new),
            installedIsNewer: isInstalledVersionNewer(effectiveInstalledVersion, u.new.version),
            // Only set when it's a REAL live version that differs from the collection's own recorded
            // one -- the Review screen uses this to show what's actually about to happen
            // (real-installed -> new) instead of the stale old-revision-pin -> new arrow. null (not
            // just falsy-absent) is deliberate here so the frontend can tell "checked and same" apart
            // from "never checked" if that distinction is ever needed later.
            liveInstalledVersion: liveInstalledVersion && liveInstalledVersion !== u.old.version ? liveInstalledVersion : null,
        };
    });

    // "Shared with another collection" annotation on Removed mods (2026-08-21) -- reuses Safe
    // Collection Removal's own real, proven cross-reference wholesale (buildSharedModIndex/
    // findSharedModMatch, now shared via collection-diff.js so both tools run the exact same
    // identity-matching logic, not two separately-maintained copies -- see that file's own header
    // comment on those two functions). Same reasoning remove-collection-runner.js's own reviewRemoval
    // already documents: cross-reference against EVERY other real installed collection, including
    // Workshop-authored ones with genuine content (syncRunner.listInstalledCollections, deliberately
    // NOT the Workshop-excluding `local`/listCollections used to resolve `collection` above -- that
    // exclusion is about what THIS tool can update, not about what counts as "another collection" for
    // shared-mod purposes). Skipped entirely when nothing was removed -- no other collection.json
    // needs reading if there's no removed mod to check them against.
    let removedWithSharedFlag = diff.removed.map((m) => ({ ...m, shared: false, usedBy: [], ignoredBy: [] }));
    let otherCollectionsUnverified = false;
    if (diff.removed.length > 0) {
        // Leftover folders of collections Vortex no longer has are dropped (liveModsData null = unknown, nothing dropped).
        const otherCollections = syncRunner.dropGhostCollections(
            syncRunner.listInstalledCollections(staging).filter((c) => c.modId !== collectionModId),
            liveModsData ? liveModsData.mods : null,
        );
        otherCollectionsUnverified = !liveModsData;
        // Same optional-mod fallback convention as remove-collection-runner.js's own
        // filterToLikelyInstalled -- not reused directly (it isn't exported, and this file already
        // has its own local resolveLiveModId to call, so importing it back would just re-create the
        // circular require this whole relocation was written to avoid).
        const filterToLikelyInstalled = (mods) => (liveMatcher
            ? mods.filter((m) => !!resolveLiveModId(liveMatcher, m.source))
            : mods.filter((m) => m.optional !== true));
        const readOtherMods = (c) => {
            try {
                return JSON.parse(fs.readFileSync(c.collectionJsonPath, 'utf8')).mods || [];
            } catch {
                return [];
            }
        };
        const otherIndexes = otherCollections.map((c) => {
            // Membership comes from Vortex's own rules for that collection (a Workshop draft's cached
            // collection.json can hold a whole other collection's list); no live data = the folder list.
            const mods = liveModsData && liveMatcher
                ? syncRunner.liveMembersOfCollection(c, liveModsData.mods, {
                    readMods: readOtherMods,
                    resolveKey: (s) => resolveLiveModId(liveMatcher, s),
                })
                : filterToLikelyInstalled(readOtherMods(c));
            // That collection's own live rules, for "does it ignore this mod" (the same ignore check the review's
            // Ignored rows use). No live data: no rules, so nothing counts as ignored and the mod stays protected.
            const collMod = liveModsData && liveModsData.mods ? liveModsData.mods[c.modId] : null;
            const ignoreCheck = collMod && Array.isArray(collMod.rules)
                ? ignoreMatch.createIgnoreCheck({ rules: collMod.rules, listedMods: [], resolve: resolveForIgnore })
                : null;
            return { name: c.name, index: buildSharedModIndex(mods), ignoreCheck };
        });
        removedWithSharedFlag = markSharedRemoved(diff.removed, otherIndexes);
    }

    // Merged-plugin flag (2026-08-25) -- Update Collection v2's own Review already flags every OTHER
    // change before Apply would touch anything (version arrows, FOMOD-choice changes, shared-mod
    // warnings on Removed); this is the one real gap: an Updated mod gets RE-EXTRACTED into its
    // existing staging slot, and an Added mod gets freshly installed+enabled, either of which would
    // silently bring back a plugin that's on record as merged away by Merge Plugins, fighting with
    // whatever merged plugin now covers it. Only Updated/Added need this -- Removed is the opposite
    // direction (nothing to re-enable/re-stage), and Unchanged isn't touched by Apply at all. Reuses
    // Merge History's own saved-merge discovery wholesale (lib/merged-plugin-lookup.js's
    // buildMergedPluginLookup -> web/merge-history-routes.js's findAllMergeJsons) -- a plain, cheap
    // disk read, no live Plugins.txt/staging check (that drift computation is Merge History's own,
    // separate, already-shipped concern; this only asks "is this plugin ON RECORD as merged").
    const { mergeOutputDir } = appConfig.loadConfig();
    const mergedPluginLookup = buildMergedPluginLookup(mergeOutputDir);
    // .disabled tacked on here (not earlier) so it rides along with every other real per-mod flag
    // this same map pass already computes (fileChanged/installedIsNewer/mergedPluginFlag) instead of
    // a fourth separate pass over the same array.
    const updatedWithMergeFlag = updatedWithVersionFlag.map((u) => ({
        ...u,
        mergedPluginFlag: computeMergedPluginFlag(mergedPluginLookup, u.new),
        // The installed copy is usually still the OLD file.
        disabled: isDisabledMod(u.new) || isDisabledMod(u.old),
    }));
    const addedWithMergeFlag = diff.added.map((m) => ({
        ...m,
        mergedPluginFlag: computeMergedPluginFlag(mergedPluginLookup, m),
        disabled: isDisabledMod(m),
    }));
    const unchangedWithDisabledFlag = diff.unchanged.map((m) => ({ ...m, disabled: isDisabledMod(m) }));

    // Installed mods older than this revision lists (2026-10-24): not part of the update (the two revisions may list the
    // same file), only reported, with ready-made update pairs the page can add to the Updated list on request. See
    // lib/ucv2-older-installed.js for the (strict) rule.
    let olderInstalled = [];
    if (liveMatcher && liveModsData) {
        const idOf = (m) => (m.source && m.source.modId != null ? `${m.source.modId}:${m.source.fileId}` : null);
        const handled = new Set([...diff.updated.map((u) => idOf(u.new)), ...diff.added.map(idOf), ...ignoredAdded.map(idOf),
            ...ownUpdates.map((u) => idOf(u.new)), ...leftAlone.map(idOf)].filter(Boolean));
        olderInstalled = findOlderInstalled({
            mods: newCollectionRaw.mods, liveMods: liveModsData.mods, resolve: (s) => resolveLiveModId(liveMatcher, s),
            nexusIndex: liveModsByNexusId, isOlder: isInstalledVersionOlder, skipKeys: handled,
        }).filter((f) => !ignoreCheck.find(f.mod, { ...f.mod, source: liveSourceOf(f.attributes, f.mod.source) }))
        .map((f) => ({
            name: f.mod.name, optional: f.mod.optional === true, installedVersion: f.installedVersion, listedVersion: f.mod.version,
            pair: {
                old: { ...f.mod, source: liveSourceOf(f.attributes, f.mod.source), version: f.installedVersion },
                new: f.mod,
                fileChanged: true, installedIsNewer: false, liveInstalledVersion: f.installedVersion,
                mergedPluginFlag: computeMergedPluginFlag(mergedPluginLookup, f.mod),
                disabled: !!enabledSet && !enabledSet.has(f.vortexModId),
            },
        }));
    }

    // What the rule tidy will clean up in the collection's own rules (null when nothing, or Vortex was not read).
    const ruleTidyPreview = (liveModsData && liveModsData.mods)
        ? previewRuleTidy(collectionModId, liveModsData.mods, newCollectionRaw.mods) : null;

    // Optional mods (2026-08-28, director's own build-out of the Optional Mods Gate/Installs flow --
    // TECHNICAL.md's own Phase 1 write-up already flagged this as deliberately deferred). Raw
    // collection.json entries with `optional === true` -- diffCollectionMods excludes these from
    // removed/updated/added/unchanged entirely (see that function's own header comment), so this is
    // the ONE place they're read from newCollectionRaw.mods directly.
    //
    // CORRECTED 2026-08-30 (real bug the director caught live: "Skyshards Framework"/"Skyshards DLCs
    // And SubWorlds" -- already installed independently, never a member of THIS collection -- never
    // got offered at all, so they could never be associated). The original filter excluded any
    // optional mod that resolved to ANY live-installed mod, on the theory that "already installed"
    // meant "already handled" -- wrong: an optional mod can easily be installed completely
    // independently of this collection (a manual install, a different collection sharing it). The
    // real question is COLLECTION MEMBERSHIP, not install status -- exactly the same identity check
    // fixCollectionMembershipGaps already uses for its own "installed but not yet a member" gap
    // (memberIdentities, built once further up this function alongside ignoredIdentities -- see that
    // block's own header comment). A mod that's already a real member (an earlier optional-mods apply
    // pass, or a native Vortex association) is still correctly excluded here -- it just no longer
    // conflates "installed somewhere" with "installed as part of THIS collection". Falls back to
    // showing every optional mod unfiltered when the Vortex Bridge isn't reachable (memberIdentities empty)
    // -- same "can't verify, don't silently hide" convention as this file's other live-Bridge
    // fallbacks.
    const offeredOptional = (newCollectionRaw.mods || [])
        .filter((m) => m.optional === true)
        .filter((m) => !optionalUpdatedKeys.has(sourceModFileKey(m.source, m.name)))
        .filter((m) => !optionalByOwnCopy.has(m))
        .filter((m) => !(m.source && m.source.modId && m.source.fileId
            && memberIdentities.has(`${m.source.modId}:${m.source.fileId}`)));
    // An ignored optional mod that is not installed is not offered; it is listed with the Ignored ones.
    const alreadyIgnored = new Set(ignoredAdded.map((m) => sourceModFileKey(m.source, m.name)));
    const fromOptional = takeIgnored(offeredOptional, (m) => m, () => null);
    const optionalMods = fromOptional.kept;
    const ignoredFromOptional = fromOptional.taken.filter((m) => !alreadyIgnored.has(sourceModFileKey(m.source, m.name)));
    ignoredAdded.push(...ignoredFromOptional);
    // Offered optional mods that Vortex has marked "not picked" (on another file of the mod): the picker leaves their box
    // empty, so one is only installed when the person ticks it.
    const notPickedCheck = ignoreMatch.createIgnoreCheck({
        rules: collectionMemberRules, listedMods: newCollectionRaw.mods || [], resolve: resolveForIgnore, counts: isNotPicked,
    });
    const notPickedOptional = optionalMods.filter((m) => !resolveForIgnore(m.source) && notPickedCheck.find(m))
        .map((m) => sourceModFileKey(m.source, m.name));

    // The review's own line under an ignored mod that was not recognised by its exact file, and the rules that move
    // to the listed file when the update is applied.
    const ignoredNotes = {};
    const ignoredCarry = [];
    for (const m of ignoredAdded) {
        const match = ignoreMatches.get(m);
        if (!match) continue;
        if (match.uncertain) ignoredNotes[sourceModFileKey(m.source, m.name)] = ignoredUncertainNote(ignoreMatch.ruleName(match.rule));
        else if (match.byName) ignoredNotes[sourceModFileKey(m.source, m.name)] = IGNORED_OTHER_FILE_NOTE;
        if (ignoreMatch.movesToListedFile(match, m, resolveForIgnore)) ignoredCarry.push({ mod: m, rule: match.rule, keepOld: ignoredFileInstalled(match.rule) });
    }

    const review = {
        collectionModId, collectionName: displayName({ vortexName: collection.liveName, fallbackName: collection.name }),
        installedRevision: installedRevisionNumber, newRevisionNumber: newRevision.revisionNumber,
        continuing, previousRevision, alreadyUpToDateCount, checksIncomplete, finishDetails, strayArchives, oldDownloads, staleArrows, picksOnlyMods: picksOnlyList, duplicateCopies,
        newRevisionId: newRevision.revisionId ?? null,
        // The collection's current Nexus name, the name an update writes into Vortex (null = leave it: same name, no name from
        // Nexus, or a name the person chose), and the one quiet line the review shows when the two differ.
        nexusName: newRevision.collectionName || null,
        nameToWrite: nameToWrite({
            nexusName: newRevision.collectionName, vortexName: collection.liveName,
            recordedNexusName: (readApplyStatus(collectionModId) || {}).nexusName,
        }),
        renameNote: renameNote(newRevision.collectionName, collection.liveName || collection.name),
        // Every revision from what's currently installed up to the newest (2026-08-27, the Review/
        // Removed screens' own revision picker) -- lets the frontend build that dropdown without a
        // second round trip. Always the SAME range regardless of which one this particular review
        // actually diffed against (target/newRevisionNumber above), so re-rendering after a pick still
        // shows every other pickable revision, not just the one just chosen.
        revisions: revisionsInRangeWithRichness,
        // Game version mismatch (2026-08-27) -- see the computation above for the real source of
        // each field. gameVersionMismatch.mismatch is false whenever either side couldn't be
        // determined (no Settings path configured, exe not found, etc.) -- the frontend shows the
        // warning modal ONLY when this is explicitly true, never on missing data.
        recommendedGameVersions, installedGameVersion, gameVersionMismatch, installInstructions,
        removed: removedWithSharedFlag, otherCollectionsUnverified, updated: updatedWithMergeFlag, added: addedWithMergeFlag, addedRepeats,
        // Ignored required mods (2026-08-30) -- real Vortex-confirmed status (rule.ignored === true),
        // pulled OUT of `added` above rather than flagged, since runApply below only ever installs
        // what's in review.added -- see the ignoredAdded/isIgnoredMod computation's own header
        // comment further up this function for the full real-bug writeup. Display + filter-pill only
        // on this screen; never processed by Apply, by construction.
        ignored: ignoredAdded,
        ignoredNotes, ignoredCarry,
        // Your own copies: left as they are (shown in their own short lists), the old ignore entries an update of your
        // copy replaces, and what the apply re-checks them against.
        leftAlone, replacedIgnores, collectionSources,
        ignoreCheckFailed: ignoreCheckFailed ? IGNORE_CHECK_FAILED_MESSAGE : null,
        // Originally display-only (2026-08-18) -- every mod matched with no genuine update, so the
        // Review screen's total row count can reconcile against the collection's real total mod
        // count. ALSO read by runApply below now (2026-08-27, diagnostics/unchanged-mod-metadata-
        // staleness's own Finding 1) -- a mod can land here with a cosmetic-only change (a rename,
        // same file) that Review already displays correctly since this array already holds the
        // fresh new-revision object, but which used to never get persisted back to the local
        // collection.json at all. Still never used to decide WHETHER to act (that's still only
        // removed/updated/added) -- only to refresh what gets written for an item nothing else
        // touched.
        unchanged: unchangedWithDisabledFlag,
        // The new revision's own author-written load-order/conflict rules -- Phase 2's own finalize
        // step applies these against the just-updated live mod set (see applyCollectionModRules).
        // Purely additive field; harmless to any caller (e.g. Phase 1's own Review screen) that
        // doesn't read it.
        modRules: newCollectionRaw.modRules || [],
        // Keys of the previous revision's authored rules (to see which rules did not change between revisions).
        previousModRuleKeys: (oldCollectionRaw.modRules || []).map(continueCheck.ruleKey),
        optionalMods, notPickedOptional,
        olderInstalled,
        ruleTidyPreview: ruleTidyPreview && ruleTidyPreview.total > 0 ? ruleTidyPreview : null,
        source,
    };
    // Which mods were New, Updated or Ignored and why (logs only, lib/ucv2-decision-log.js; never changes or fails the review).
    if (appConfig.isLoggingOn()) await decisionLog.recordReview({
        bridgeClient,
        build: () => {
            const applyIgnoreMatcher = syncLib.makeIdentityMatcher(syncLib.extractIgnored(collectionMemberRules || []));
            return {
                collectionModId, collectionName: review.collectionName, light,
                fromRevision: installedRevisionNumber, toRevision: review.newRevisionNumber,
                logsDir: appConfig.getLogsDir('update-collection'),
                rules: collectionMemberRules, liveMods: liveModsData ? liveModsData.mods : null,
                enabledModKeys: liveModsData ? liveModsData.enabledModKeys : [],
                resolve: (source) => (liveMatcher ? resolveLiveModId(liveMatcher, source) : null),
                why: (m) => why.get(m), applyWouldSkip: (source) => applyIgnoreMatcher(source),
                keptDespiteName: (m, old) => ignoreCheck.keptDespiteName(m, old),
                replacedIgnores: review.replacedIgnores,
                unchangedCount: review.unchanged.length,
                buckets: {
                    added: review.added, updated: review.updated, removed: review.removed, optional: review.optionalMods,
                    leftAlone: review.leftAlone,
                    ignored: [
                        ...ignoredFromUpdated.map((u) => ({ mod: u.new, testedMod: ignoreMatches.get(u.new).side === 'old' ? u.old : u.new, from: 'Updated', match: ignoreMatches.get(u.new) })),
                        ...ignoredFromUnchanged.map((m) => ({ mod: m, testedMod: m, from: 'Unchanged', match: ignoreMatches.get(m) })),
                        ...ignoredFromAdded.map((m) => ({ mod: m, testedMod: m, from: 'New', match: ignoreMatches.get(m) })),
                        ...ignoredFromOptional.map((m) => ({ mod: m, testedMod: m, from: 'Optional', match: ignoreMatches.get(m) })),
                    ],
                },
            };
        },
    });

    // liveModsData/newCollectionJsonRaw kept OUT of the object above deliberately -- see this
    // function's own header comment for why (the /review route sends that object verbatim as its
    // real HTTP response).
    return { review, liveModsData, newCollectionJsonRaw };
}

// ---- Continue Update, light and live (2026-10-23; lib/ucv2-continue-check.js) ----
// One read of Vortex as it is NOW (mods, downloads, the collection's rules), never the cached full review.
async function readLiveForGroups(collectionModId, staging) {
    const modsData = await withBridgeRetry(() => timedGetAllMods('continue-check'));
    // A list without this collection has not loaded: it must not show what was to be removed as gone.
    if (!modsData || !modsData.mods || !modsData.mods[collectionModId]) {
        const err = new Error("Couldn't read Vortex's live mod list -- try again.");
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }
    const readDownloads = continueClassify.createDownloadsReader(
        () => withBridgeRetry(() => bridgeClient.getAllDownloads()),
        () => bridgeClient.holdWhileVortexBusy(),
    );
    const dls = await readDownloads();
    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId)).catch(() => null);
    const checksIncomplete = [];
    if (!dls) checksIncomplete.push('strayArchives', 'oldDownloads');
    if (!rules) checksIncomplete.push('strayArchives', 'staleArrows', 'duplicateCopies');
    const groups = continueCheck.computeLiveGroups({
        liveMods: modsData.mods, downloadsFiles: dls ? dls.files : null,
        ruleIdentities: continueCheck.ruleIdentitiesOf(rules),
        hasFiles: (key, m) => !!(m.installationPath && staging && stagingHasRealFiles(path.join(staging, m.installationPath))),
    });
    return { modsData, dlData: dls, groups, checksIncomplete: [...new Set(checksIncomplete)] };
}

// What "Continue Update" opens with. Starts from the list the last apply left unfinished (saved with the
// collection's record), re-checks it and the groups against Vortex now, and says "nothing left" when all is done.
// A record written before this list existed (no "unfinished" key) answers { legacy: true } so the page falls back
// to the full review once; that apply then writes the list.
// Closes what the mod list cannot prove (2026-10-24). A dependency warning is closed when it is on the saved list,
// or Vortex's rules say it is already ignored, or (settle only) its write answered; the collection's own record when
// Vortex already shows the revision, or (settle only) its write answered. Anything else stays open. Without
// `settle` (the check on coming back to the page) nothing is written. Returns { open, savedKeys }.
async function settleUnfinishedRuleItems({ collectionModId, items, modsData, settle }) {
    const savedKeys = new Set();
    const known = readSavedDependencyKeys(collectionModId);
    let writeFailed = false;
    const open = [];
    for (const item of items) {
        if (item.kind === 'rule' && item.dependency) {
            const d = item.dependency;
            if (known.has(d.ackKey)) continue;
            const b = { dependentVortexModId: d.dependentVortexModId, rule: d.rule };
            const ignored = { ...d.rule, ignored: true };
            let live = null;
            try { live = await bridgeClient.getLiveRulesForMod(d.dependentVortexModId); } catch { /* stays open below */ }
            let done = !!live && ruleOpAlreadyApplied(live, d.rule, ignored);
            if (!done && settle && !writeFailed) {
                done = await acknowledgeDependencyBreak(b);
                if (!done) writeFailed = true; // Vortex is not answering: no point trying the rest now
            }
            if (done) { savedKeys.add(d.ackKey); continue; }
        } else if (item.kind === 'onoff' && item.onoff) {
            const { vortexModId, plugin, enabled } = item.onoff;
            if (plugin) {
                let live = bridgeClient.getPluginLoadOrder ? await bridgeClient.getPluginLoadOrder(plugin) : null;
                if (live && live.found && !!live.enabled !== enabled && settle) {
                    await bridgeClient.setPluginEnabled(plugin, enabled);
                    live = await bridgeClient.getPluginLoadOrder(plugin);
                }
                if (live && (!live.found || !!live.enabled === enabled)) continue;
            } else {
                if (!modsData.mods[vortexModId]) continue;
                let done = (modsData.enabledModKeys || []).includes(vortexModId) === enabled;
                if (!done && settle) {
                    await bridgeClient.setModEnabled(vortexModId, enabled);
                    const after = await timedGetAllMods('continue-onoff');
                    done = !!after && (after.enabledModKeys || []).includes(vortexModId) === enabled;
                }
                if (done) continue;
            }
        } else if (item.kind === 'collection' && item.revision) {
            const attrs = (modsData.mods[collectionModId] || {}).attributes || {};
            let done = String(attrs.revisionNumber) === String(item.revision.number);
            if (!done && settle) done = (await updateCollectionAttributes(collectionModId, item.revision.number, item.revision.id, item.revision.name)).ok === true;
            if (done) continue;
        }
        open.push(item);
    }
    return { open, savedKeys };
}

// The Continue Update press (settle: true) is a bridge job of its own: paced and counted like the apply, and its numbers saved
// in the same status record (bridgeStats). The check on coming back to the page only reads, so it keeps no record.
async function continueCheckRun(args) {
    return withBridgeSession('Continue Update', async () => {
        const result = await continueCheckRunUnpaced(args);
        if (args.settle === true) saveBridgeStatsToRecord(args.collectionModId, 'Continue Update');
        return result;
    });
}

// Adds the counters so far to the collection's apply status record, when there is one. Never throws.
function saveBridgeStatsToRecord(collectionModId, label) {
    try {
        const stats = bridgeStatsForRecord(label);
        if (!stats) return;
        const statusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
        const record = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        fs.writeFileSync(statusPath, JSON.stringify({ ...record, bridgeStats: stats }, null, 2));
    } catch { /* no record, or it could not be written: the log block still has the numbers */ }
}

async function continueCheckRunUnpaced({ collectionModId, staging, downloads = null, settle = false }) {
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) {
        const err = new Error('The Vortex Bridge extension must be reachable (Vortex genuinely open) to check what is left.');
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }
    const collection = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!collection) throw new Error('Collection "' + collectionModId + '" isn\'t currently installed (or isn\'t a real, non-Workshop collection).');
    const statusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
    let status = null;
    try { status = JSON.parse(fs.readFileSync(statusPath, 'utf8')); } catch { status = null; }
    if (!status || !Array.isArray(status.unfinished)) return { legacy: true };

    const live = await readLiveForGroups(collectionModId, staging);
    const { modsData, dlData, checksIncomplete } = live;
    let { groups } = live;
    const matcher = buildLiveIdentityIndex(modsData.mods);
    const settled = await settleUnfinishedRuleItems({ collectionModId, items: status.unfinished, modsData, settle });
    // Saved download links: finished here on a press of Continue Update (also after a restart); only checked otherwise.
    const links = settled.open.filter((i) => i.kind === 'link' && i.link);
    if (links.length > 0) {
        let closed = new Set();
        if (settle) {
            const done = await reconcileLinks(links.map((i) => ({ ...i.link })), downloads);
            closed = new Set(done.filter((r) => r.state !== 'unconfirmed').map((r) => r.vortexModId));
        } else {
            for (const { link } of links) {
                const m = modsData.mods[link.vortexModId];
                const d = m && dlData && dlData.files && dlData.files[m.archiveId];
                const pointed = !!(m && m.archiveId) && (m.archiveId === link.archiveId || (!!d && !!link.md5 && String(d.fileMD5).toLowerCase() === String(link.md5).toLowerCase()));
                if (!m || (pointed && archiveLink.detailsSaved(m, link.details))) closed.add(link.vortexModId);
            }
        }
        settled.open = settled.open.filter((i) => !(i.kind === 'link' && i.link && closed.has(i.link.vortexModId)));
        groups = { ...groups, strayArchives: groups.strayArchives.filter((s) => !closed.has(s.vortexModId)) };
    }
    recordSavedDependencies(collectionModId, settled.savedKeys);
    status = readApplyStatus(collectionModId) || status; // recordSavedDependencies has just updated the file
    const open = continueCheck.stillOpen(settled.open, (src) => resolveLiveModId(matcher, src));
    groups = withPendingLinks(groups, open, modsData);
    // A link with a known download shows once, in its own group with its button; one without stays under "Still open".
    const shown = open.filter((i) => !(i.kind === 'link' && i.link && i.link.archiveId && modsData.mods[i.link.vortexModId]));
    const groupsEmpty = !groups.strayArchives.length && !groups.oldDownloads.length && !groups.staleArrows.length && !groups.duplicateCopies.length;
    const nothingLeft = open.length === 0 && groupsEmpty && checksIncomplete.length === 0;
    if (checksIncomplete.length === 0) {
        try {
            if (nothingLeft) closeUpdateRecord(collectionModId, { extra: { acknowledgedDependencies: status.acknowledgedDependencies } });
            else fs.writeFileSync(statusPath, JSON.stringify({ ...status, unfinished: open }, null, 2));
        } catch (e) {
            console.error('[update-collection-v2-runner] could not save the unfinished list: ' + e.message);
        }
    }
    const attrs = (modsData.mods[collectionModId] || {}).attributes || {};
    return {
        collectionModId, collectionName: displayName({ vortexName: vortexNameOf(modsData.mods, collectionModId) || collection.liveName, fallbackName: collection.name }),
        continueOnly: true, continuing: true, nothingLeft,
        newRevisionNumber: status.revisionApplied ?? attrs.revisionNumber ?? null, previousRevision: status.previousRevision ?? null,
        installedRevision: attrs.revisionNumber ?? null,
        unfinished: shown, ...groups, checksIncomplete,
        finishDetails: [], removed: [], updated: [], added: [], unchanged: [], ignored: [], optionalMods: [], modRules: [], revisions: [],
    };
}

// "Finish saving details" (2026-10-23): the light step for a mod whose NEW file is already in place but whose
// saved details (file id, version, md5 ...) are still the old ones. set-attributes and nothing else: no
// re-extract, no download, no rules. Takes only Vortex mod ids; the values come from the server's own
// review of the collection, never from the page.
async function finishSavingDetails({ collectionModId, staging, state, downloads, vortexModIds }) {
    const { review } = await reviewUpdateCore({ collectionModId, staging, state, downloads });
    const wanted = new Set(vortexModIds || []);
    const results = [];
    // The review can be minutes old: check each item against Vortex as it is now and skip what is already done.
    const liveNow = await withBridgeRetry(() => timedGetAllMods('finish-details-recheck')).catch(() => null);
    for (const item of review.finishDetails || []) {
        if (!wanted.has(item.vortexModId)) continue;
        const liveAttrs = liveNow && liveNow.mods && liveNow.mods[item.vortexModId] && liveNow.mods[item.vortexModId].attributes;
        if (liveAttrs && String(liveAttrs.fileId) === String(item.attributes.fileId) && String(liveAttrs.version) === String(item.attributes.version)) {
            results.push({ name: item.mod.name, vortexModId: item.vortexModId, ok: true, alreadyDone: true });
            continue;
        }
        const ok = await withBridgeRetry(() => bridgeClient.setModAttributes(item.vortexModId, item.attributes));
        results.push({ name: item.mod.name, vortexModId: item.vortexModId, ok: !!ok });
    }
    return { results };
}

// "Link its new download" (2026-10-23): the repair for a mod whose own newest archive is a stray, unlinked
// download. set-installed only: no re-extract, no download. Takes only Vortex mod ids; what to link comes from
// the server's own review, never from the page.
async function linkStrayArchives({ collectionModId, staging, state, downloads, vortexModIds }) {
    // Checked against Vortex as it is NOW (not a cached review): a mod fixed by hand since is simply done.
    const read = await readLiveForGroups(collectionModId, staging);
    const groups = withPendingLinks(read.groups, (readApplyStatus(collectionModId) || {}).unfinished, read.modsData);
    const wanted = new Set(vortexModIds || []);
    const live = groups.strayArchives.filter((s) => wanted.has(s.vortexModId));
    const results = await archiveLink.repairStrayArchives(bridgeClient, live, console, {
        downloadsDir: downloads, pauseMs: linkTiming.pauseMs, read: linkTiming.read || ((fn) => withBridgeRetry(fn, END_OF_APPLY_RETRY_OPTIONS)),
    });
    const seen = new Set(live.map((s) => s.vortexModId));
    for (const id of wanted) if (!seen.has(id)) results.push({ vortexModId: id, ok: true, oneEntry: true, alreadyDone: true });
    return { results };
}

// "They already have the new options" (2026-10-24): saves the new revision's install picks as the mod's
// installerChoices (set-attributes, nothing else, nothing re-extracted) for mods whose NEW file is installed. Takes only
// Vortex mod ids; the picks come from the server's own review, and each mod is checked against Vortex as it is NOW:
// a mod whose installed file is not the new one is never written.
async function confirmNewOptions({ collectionModId, staging, state, downloads, vortexModIds }) {
    const { review } = await reviewUpdateCore({ collectionModId, staging, state, downloads });
    const wanted = new Set(vortexModIds || []);
    const liveNow = await withBridgeRetry(() => timedGetAllMods('confirm-new-options'));
    const results = [];
    const plan = continueClassify.planConfirmNewOptions(review.picksOnlyMods, [...wanted], liveNow && liveNow.mods);
    for (const r of plan.refused) results.push({ name: r.name, vortexModId: r.vortexModId, ok: false, reason: 'not-new-file' });
    for (const w of plan.writes) {
        const ok = await withBridgeRetry(() => bridgeClient.setModAttributes(w.vortexModId, w.attributes));
        results.push({ name: w.name, vortexModId: w.vortexModId, ok: !!ok });
    }
    invalidateReviewCache(collectionModId); // the next review must see the picks just saved
    return { results };
}

// "Clear the update arrow" (2026-10-23): writes only newestFileId / newestVersion for mods that are on the file the
// collection asks for. Takes only Vortex mod ids; the values come from the server's own review.
async function clearUpdateArrows({ collectionModId, staging, state, downloads, vortexModIds }) {
    const { groups, modsData } = await readLiveForGroups(collectionModId, staging);
    const wanted = new Set(vortexModIds || []);
    const results = [];
    const seen = new Set();
    for (const item of groups.staleArrows) {
        if (!wanted.has(item.vortexModId)) continue;
        // Belt and braces (2026-11-21): the list above came from this very fresh read, but the write itself
        // re-checks the mod on that read against Vortex's own rule and never writes where Vortex shows no arrow.
        const liveAttrs = modsData.mods[item.vortexModId] && modsData.mods[item.vortexModId].attributes;
        if (continueClassify.vortexUpdateState(liveAttrs) !== 'update') continue;
        seen.add(item.vortexModId);
        const ok = await withBridgeRetry(() => bridgeClient.setModAttributes(item.vortexModId, item.attributes));
        results.push({ name: item.name, vortexModId: item.vortexModId, ok: !!ok });
    }
    for (const id of wanted) if (!seen.has(id)) results.push({ vortexModId: id, ok: true, alreadyDone: true });
    return { results };
}

// "Remove its old download" (2026-10-23): old archives Vortex re-listed as Never Installed. Takes only download
// ids; each is re-checked against a fresh read before anything is deleted.
async function removeOldDownloadsRepair({ downloads, downloadIds }) {
    const results = await archiveLink.removeOldDownloads(bridgeClient, downloadIds || [], { downloadsDir: downloads });
    return { results };
}

// Public wrapper -- the ONLY thing the /review route (and anything else outside this file) ever
// calls. Same real result the original single reviewUpdate() always returned; the internal
// liveModsData reviewUpdateCore also computed stays server-side, reused by the three callers below
// that actually need it instead of each paying for a second ~46MB read of their own.
async function reviewUpdate(args) {
    const { review } = await reviewUpdateCore(args);
    return review;
}

// ---------------------------------------------------------------------------------------------
// Phase 2 (2026-08-18): real Apply for the Updated and Removed buckets only -- see TECHNICAL.md's
// "Update Collection v2 Phase 2" section for the full research/design writeup (real Vortex source
// findings on deploy-single-mod/remove-mods/setModAttributes, the fast-extraction-plus-metadata-
// refresh design the director explicitly asked for instead of mimicking Vortex's own slow
// InstallManager reinstall, and the live-data backup this phase uses to keep Vortex open
// throughout). Added mods and Optional Installs are explicitly OUT of scope here -- a genuinely NEW
// mod (no existing state.v2 entry) raises a real, unresolved registration question this phase
// deliberately does not guess at; see the research doc for what Phase 3 needs to answer first.
// ---------------------------------------------------------------------------------------------

// buildLiveIdentityIndex/resolveLiveModId moved to lib/vortex-live-fomod-choices.js 2026-09-17
// ("Open FOMOD mods get an Install button") -- Rebuild Missing Files and Rebuild Collection need the
// exact same live-identity matching for their own new "use Vortex's recorded choices first" check,
// so it's imported back from there now instead of living only here. Same identity-matching primitive
// vortex-sync/lib.js already uses for same-session resolution (rule references against currently-
// installed mods) -- confirmed the RIGHT strictness for THIS use case (unlike collection-diff.js's
// own cross-revision matcher, which deliberately avoids makeIdentityMatcher/tag -- see that file's
// own header comment for why). Here, both sides of the match come from the SAME collection.json
// snapshot (the currently-installed one): the OLD collection.json's own mod.source, and the live
// Vortex mod's own attributes, which were set from that EXACT same collection.json at install time --
// confirmed live 2026-08-18 that attrs.referenceTag/modId/fileId/fileMD5 match a real installed
// mod's own collection.json source.tag/modId/fileId/md5 exactly.

// modId:fileId, NOT just modId (2026-08-28) -- shared by the Updated/Added apply loops' own SSE
// row-key construction AND retryModExtraction's own lookup below, so both sides always agree on the
// same key shape. A single Nexus mod PAGE can ship several separate files (confirmed real, live,
// this same session: "HDT-SMP Distinct Falmer Hardened Armor - HIMBO"/"- CBBE 3BA", two fileIds
// under modId 189269, one of five such collision groups found in a single real collection) -- keying
// on modId alone let one mod's mod-start/mod-phase/mod-complete SSE frames silently overwrite a
// DIFFERENT mod's row on the frontend's modId-keyed Map (ucv2ApplyProgressRows), leaving the
// overwritten mod's own row frozen at "Download pending" forever even though it had already finished
// processing successfully. Same fix ucv2RemovedModId/keepRemovedModIdSet already got on 2026-08-26 for
// the exact same class of bug in the Removed bucket. Must match the frontend's own
// ucv2UpdatedModId/ucv2AddedModId exactly -- keep all in sync if this key ever changes again.
function sourceModFileKey(source, fallbackName) {
    const modId = source && source.modId;
    const fileId = source && source.fileId;
    return modId != null && fileId != null ? `${modId}:${fileId}` : String(modId ?? fallbackName);
}

// Bare-Nexus-modId index over Vortex's live mods -- Map<String(modId), vortexModId[]>. Only ever
// consulted as a LAST resort (see resolveLiveVersionForUpdatedMod below); a mod page contributing
// more than one live-installed file (a Main file plus a separately-installed Patch, same real
// ambiguity collection-diff.js's own modIdentityKeys header comment documents for the cross-revision
// case) shows up here as a multi-entry list, and the caller refuses to guess between them.
function buildNexusIdIndex(mods) {
    const byNexusId = new Map();
    for (const [vortexModId, mod] of Object.entries(mods)) {
        const attrs = mod.attributes || {};
        if (attrs.modId == null) continue;
        const key = String(attrs.modId);
        if (!byNexusId.has(key)) byNexusId.set(key, []);
        byNexusId.get(key).push(vortexModId);
    }
    return byNexusId;
}

// Resolves the REAL live Vortex mod id for one Updated-bucket pair, for reading its actual current
// version -- three tiers, checked in order, never guesses:
//   1. `u.old.source` via the strict identity matcher (md5/tag/modId+fileId -- vortex-sync/lib.js's
//      own identityKeys) -- the common case: this mod hasn't been touched outside the collection, so
//      its live identity still matches exactly what the OLD revision recorded.
//   2. `u.new.source` via the same strict matcher -- an earlier partial apply already moved this mod
//      forward to the NEW revision's identity (same real case applyUpdate's own "already-up-to-date"
//      check handles, see that function's header comment).
//   3. Bare Nexus modId (same mod PAGE, any file) -- the real gap the director caught: a mod updated
//      by the user OUTSIDE this collection's own tracking has live fileId/md5/tag that match NEITHER
//      side of this diff at all (it's a genuinely different, third file), so tiers 1-2 correctly find
//      nothing. Only trusted when it resolves to EXACTLY ONE live mod -- same "ambiguous -> refuse"
//      rule buildNexusIdIndex's own header comment describes, so a Main+Patch mod page never gets
//      guessed between.
function resolveLiveVersionForUpdatedMod(matcher, liveModsByNexusId, u) {
    let vortexModId = resolveLiveModId(matcher, u.old.source);
    if (!vortexModId) vortexModId = resolveLiveModId(matcher, u.new.source);
    if (!vortexModId && liveModsByNexusId && u.old.source && u.old.source.type === 'nexus' && u.old.source.modId != null) {
        const candidates = liveModsByNexusId.get(String(u.old.source.modId));
        if (candidates && candidates.length === 1) vortexModId = candidates[0];
    }
    return vortexModId;
}

// Live-data equivalent of vortex-sync/lib.js's own captureBackupSnapshot (see sync-runner.js's own
// version for the state.v2 original) -- same {ignored, disabled, oldMods} shape, same
// buildBackupSnapshot/saveBackup so the result lands in the SAME backups folder, in the SAME file
// format, visible in the SAME "restore a previous backup" UI Update Collection (Classic) already
// has -- just sourced from the Vortex Bridge's already-fetched live data instead of state.v2, so Vortex
// never has to close for this (director's own explicit call, 2026-08-18: keep Vortex open the whole
// time, don't reintroduce the close-then-reopen hang this whole mechanism exists to avoid). Returns
// null (never throws) if the collection's own live rules can't be read -- caller decides whether a
// missing backup should block the apply.
async function captureLiveBackupSnapshot({ collectionModId, collectionName, staging, data }) {
    // withBridgeRetry + the widened END_OF_APPLY_RETRY_OPTIONS budget (2026-09-01, director-caught
    // live: a real apply against GTS Legacy Lite hit BACKUP_FAILED because THIS was the one
    // getLiveRulesForMod call in this whole file with no retry patience at all -- every other call
    // site already wraps it. A missing backup blocks the entire apply outright (see runApply's own
    // "no backup, no apply" gate), so this is exactly the read that can least afford to give up on
    // one slow response.
    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
    if (rules === null) return null;
    const ignored = syncLib.extractIgnored(rules);

    const enabledSet = new Set(data.enabledModKeys);
    const disabledCandidates = [];
    for (const [vortexModId, mod] of Object.entries(data.mods)) {
        if (enabledSet.has(vortexModId)) continue;
        const attrs = mod.attributes || {};
        disabledCandidates.push({
            vortexModId, name: attrs.customFileName || attrs.modName || vortexModId,
            fileMD5: attrs.fileMD5, tag: attrs.referenceTag, tags: attrs.referenceTags, modId: attrs.modId, fileId: attrs.fileId,
            author: attrs.author, category: attrs.category, version: attrs.version,
        });
    }
    let disabled = syncLib.filterToCollectionMembers(disabledCandidates, rules);
    if (staging) disabled = syncLib.attachPluginFiles(disabled, staging);

    let oldMods = null;
    try {
        const collectionJsonPath = path.join(staging, collectionModId, 'collection.json');
        const raw = JSON.parse(fs.readFileSync(collectionJsonPath, 'utf8'));
        oldMods = syncLib.extractModsForSnapshot(raw);
    } catch {
        oldMods = null;
    }

    return syncLib.buildBackupSnapshot({
        collectionModId, collectionName, profileId: data.profileId, profileName: null,
        stagingDir: staging, ignored, disabled, oldMods,
    });
}

// ---------------------------------------------------------------------------------------------
// Dependency-break detection (2026-08-18) -- replicates Vortex's own real "Updating may break
// dependencies" modal (InstallManager.ts, around its queryIgnoreDependent call), confirmed against
// real source, not guessed. Vortex's real check: for a mod being updated, find every OTHER
// currently-installed mod with a `requires` rule that currently resolves to the OLD version but
// would NOT resolve to the NEW one. ONLY `requires` rules trigger this -- confirmed via real source,
// NOT before/after/conflicts, even though real installed rule data on this machine has plenty of
// non-"*" versionMatch values on those OTHER types too (load-order rules, not dependency rules --
// checked and confirmed via a live grep across this machine's own real /mods data before assuming
// otherwise).
// ---------------------------------------------------------------------------------------------

// Mirrors Vortex's own real coerceToSemver/safeCoerce (mod_management/util/coerceToSemver.ts,
// confirmed via real source) -- turns a loose, non-strict version string (very common in real mod
// metadata, e.g. "1.5", "2.3.5a") into something `semver` can actually compare, without changing
// what it means (a bare "1.5" becomes "1.5.0", never silently widened into a range).
function coerceToSemverLoose(version) {
    const trimmed = (version || '').trim();
    if (!trimmed) return undefined;
    const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)(.*)$/);
    if (match) {
        const [, major, minor, patch, rest] = match;
        const preRelease = rest.trim().replace(/^[.\-+]/, '');
        return preRelease ? `${major}.${minor}.${patch}-${preRelease}` : `${major}.${minor}.${patch}`;
    }
    if (/^v?[0-9.]+$/.test(trimmed)) {
        const sanitized = trimmed.replace(/\b0+(\d)/g, '$1');
        const coerced = semver.coerce(sanitized);
        return coerced ? coerced.version : trimmed;
    }
    return undefined;
}

function safeCoerceLoose(input) {
    return /^v?[0-9.]+$/.test(input || '') ? (coerceToSemverLoose(input) || input) : input;
}

// Reimplements Vortex's own real collectionModToRule (collections/util/transformCollection.ts,
// confirmed via real source, not guessed) -- a director-caught, real gap in Phase 3 (2026-08-18): a
// newly-Added mod installed correctly (registered, attributes, enabled, deployed -- confirmed live,
// enabled+deployed in Vortex's own Mods table with the right version) but showed NO collection
// association at all. Traced the real mechanism: Vortex does NOT mark a member mod with a
// "belongs to collection X" attribute of its own -- it adds a real `requires` RULE to the
// COLLECTION's OWN live mod entry, referencing the member's identity (confirmed by reading
// state-query-worker.js's own scanAllCollections, already established in this project: collection
// membership is resolved by matching a live mod's identity against the COLLECTION mod's own
// `rules[]`, never a per-member attribute).
//
// Bundle-type source handling (2026-08-28, real gap found live: MP_Melony.7z, a bundle-type Updated
// mod, kept showing "Download pending" on Vortex's own Collections page after a real, successful
// apply) -- Vortex's own real collectionModToRule explicitly EXCLUDES fileMD5 for a bundle source
// ("we can't use the md5 hash for a bundled file because they are recompressed during collection
// install and then the hash won't match", confirmed verbatim in transformCollection.ts) and never
// builds a `repo` block for it either (that's Nexus-only -- a bundle member has no modId/fileId).
// Mirrored here: repo is now built ONLY for source.type === 'nexus', and fileMD5 is omitted for a
// bundle source. Every other source.type this project's own mod objects can carry (nexus is the
// only one this project ever actively builds an Added/Updated rule for in practice) still gets the
// full nexus-shaped reference.
// `ignored`: Vortex's per-rule flag. Passed only to keep the player's own ignore (see the end of the builder and
// lib/player-ignore.js).
// The identities a rule points at: its fileMD5, then its Nexus modId:fileId. Two rules sharing any of these are for one file.
function ruleTargetKeys(rule) {
    const ref = (rule && rule.reference) || {};
    const keys = [];
    if (ref.fileMD5) keys.push(`md5:${String(ref.fileMD5).toLowerCase()}`);
    if (ref.repo && ref.repo.modId != null && ref.repo.fileId != null) keys.push(`id:${ref.repo.modId}:${ref.repo.fileId}`);
    return keys;
}

function buildCollectionMembershipRule(mod, effectiveMod, { ignored } = {}) {
    const { source } = mod;
    const coerced = coerceToSemverLoose(mod.version);
    const { updatePolicy } = source;
    let versionMatch;
    if (updatePolicy === 'prefer') {
        versionMatch = coerced ? `>=${coerced}+prefer` : mod.version;
    } else if (updatePolicy === 'latest') {
        versionMatch = '*';
    } else {
        // Default to 'exact' for undefined or explicit 'exact' updatePolicy -- matches Vortex's own
        // real fallback exactly.
        versionMatch = coerced || mod.version;
    }
    const reference = {
        description: mod.name,
        // Bundle sources never get a real fileMD5 on the rule -- see this function's own header
        // comment above for the exact real-Vortex reasoning (recompression on collection install).
        fileMD5: source.type === 'bundle' ? undefined : source.md5,
        gameId: syncLib.GAME_ID,
        fileSize: source.fileSize,
        versionMatch,
        logicalFileName: source.logicalFilename,
    };
    // Only a fuzzy (prefer/latest) reference gets md5Hint -- matches Vortex's own real conditional
    // exactly (an 'exact' reference already pins the file precisely via versionMatch itself).
    if (updatePolicy === 'latest' || updatePolicy === 'prefer') reference.md5Hint = source.md5;
    if (source.type === 'nexus') {
        reference.repo = {
            repository: 'nexus', gameId: NEXUS_GAME_DOMAIN,
            modId: String(source.modId), fileId: String(source.fileId), campaign: 'collection',
        };
    }
    // Real mods on this project's own machine always carry their own collection-assigned tag
    // (confirmed: every real reference this project has ever read has one) -- no deterministic-tag
    // fallback needed the way Vortex's own function has for a tagless/legacy case. This is the
    // PRIMARY identity signal for a bundle source (no fileMD5, no repo above).
    reference.tag = source.tag;
    const rule = {
        type: mod.optional ? 'recommends' : 'requires', reference, phase: mod.phase ?? 0,
        extra: { author: mod.author, version: mod.version, name: mod.name, instructions: mod.instructions || undefined },
    };
    // Real Vortex's own collectionModToRule stamps this on a bundle member's rule too (extra.localPath
    // = path.join('bundled', fileExpression)) -- mirrored for parity, though nothing in this project
    // currently reads it back.
    if (source.type === 'bundle' && source.fileExpression) {
        rule.extra.localPath = path.join('bundled', source.fileExpression);
    }
    // A tool only writes a rule for a mod that is installed (or for the player's own ignore). An installed optional mod's
    // rule says ignored: false outright: Vortex flags every optional rule that has NO flag when an install starts, and
    // leaves a false one alone while the mod is installed.
    if (ignored) rule.ignored = true;
    else if (rule.type === 'recommends') rule.ignored = false;
    // A FOMOD-choice mod's real rule carries its own resolved installerChoices -- effectiveMod (not
    // mod) so a freshly-resolved picker choice this apply made is what's recorded, same "persist
    // what was ACTUALLY extracted" reasoning as effectiveAddedByOriginal's own collection.json entry.
    if (effectiveMod.choices) rule.installerChoices = effectiveMod.choices;
    return rule;
}

// A collection revision can specify an OLDER version than what's already installed -- a curator
// downgrading, or the director having manually updated past what the collection currently pins
// ("I already have Mod version 2.3.0 installed, and the collection replaced it 2.2.5", his own real
// test case). Uses the SAME semver coercion as the dependency-break check above -- deliberately
// conservative: returns false (don't pre-check the "keep installed" box) whenever either version
// can't be interpreted as a real version, rather than guessing. Never throws.
function isInstalledVersionNewer(installedVersion, collectionVersion) {
    const installedCoerced = coerceToSemverLoose(installedVersion);
    const collectionCoerced = coerceToSemverLoose(collectionVersion);
    if (!semver.valid(installedCoerced) || !semver.valid(collectionCoerced)) return false;
    return semver.gt(installedCoerced, collectionCoerced);
}

// The other way round, for "installed mods older than the collection lists": true only when both versions read as
// versions and the installed one is lower. Unreadable on either side = false (never guess "older").
function isInstalledVersionOlder(installedVersion, collectionVersion) {
    const installedCoerced = coerceToSemverLoose(installedVersion);
    const collectionCoerced = coerceToSemverLoose(collectionVersion);
    if (!semver.valid(installedCoerced) || !semver.valid(collectionCoerced)) return false;
    return semver.lt(installedCoerced, collectionCoerced);
}

// Which is newer, the installed copy or the listed file: the same two tests as above ("installed mod is older than this
// collection lists"), never the text. 'unknown' whenever they cannot say, including a letter or a fourth number on only
// one side ("1.9.5a" against "1.9.5"), which the loose reading would turn upside down.
function compareCopyVersions(installedVersion, listedVersion) {
    const a = String(installedVersion ?? '').trim();
    const b = String(listedVersion ?? '').trim();
    if (!a || !b) return 'unknown';
    if (a.toLowerCase() === b.toLowerCase()) return 'same';
    const x = semver.valid(coerceToSemverLoose(a));
    const y = semver.valid(coerceToSemverLoose(b));
    if (!x || !y) return 'unknown';
    const core = (v) => `${semver.major(v)}.${semver.minor(v)}.${semver.patch(v)}`;
    if (core(x) === core(y) && !!semver.prerelease(x) !== !!semver.prerelease(y)) return 'unknown';
    if (isInstalledVersionNewer(a, b)) return 'newer';
    if (isInstalledVersionOlder(a, b)) return 'older';
    return semver.eq(x, y) ? 'same' : 'unknown';
}

const LEFT_ALONE_WHY = {
    'newer-copy': 'it is newer than the listed version',
    'unknown-version': 'it cannot be told whether it is older or newer than the listed version',
    'uncertain-match': 'it is not certain that it is the same mod file as the listed one',
    'several-copies': 'there is more than one enabled copy of this mod file',
};

// The identity matcher used for the collection's load-order rules: a surely-matched copy that was left alone stands in
// for the listed file (the file itself, when installed, always wins).
function buildRulesMatcher(mods, leftAlone) {
    const installed = buildLiveIdentityIndex(mods);
    const standIns = syncLib.makeIdentityMatcher(ownCopy.standInRefs(leftAlone, mods));
    return (source) => installed(source) || standIns(source);
}

// Mirrors Vortex's own real testRef version-match block (mod_management/util/testModReference.ts,
// confirmed via real source, including its exact escape-hatch order) -- given a mod's real
// version/fileMD5 and a rule reference's own versionMatch constraint, returns whether that version
// satisfies it. Three escape hatches checked before ever reaching real semver-range comparison,
// exactly matching Vortex's own real priority: an exact string match, a byte-identical file (the
// version STRING can differ while the content is still literally the same file), or the two
// version strings coercing to the same normalized form. Only once all three fail does this fall to
// `semver.satisfies` -- and if the version can't even be interpreted as a version at all, Vortex's
// own real behavior is to refuse (require the exact string match), not guess compatible.
function versionSatisfiesRequirement(modVersion, modFileMD5, ref) {
    if (!ref || !ref.versionMatch || ref.versionMatch === '*' || !modVersion) return true; // nothing to check
    const versionMatch = ref.versionMatch.split('+')[0];
    if (modVersion === ref.versionMatch) return true;
    if (ref.fileMD5 && ref.fileMD5 === modFileMD5) return true;
    if (safeCoerceLoose(modVersion) === safeCoerceLoose(versionMatch)) return true;
    const versionCoerced = coerceToSemverLoose(modVersion);
    if (semver.valid(versionCoerced)) {
        return semver.satisfies(versionCoerced, versionMatch, { loose: true, includePrerelease: true });
    }
    return false;
}

// Mirrors Vortex's own real idOnlyRef (mod_management/util/testModReference.ts) -- a reference with
// nothing but a bare live-id link has no real identifying data to ever go stale, so it can never
// "break" via a version bump; Vortex's own real dependency-break check excludes these too.
function isIdOnlyRef(ref) {
    if (!ref || ref.id === undefined) return false;
    const realKeys = Object.keys(ref).filter((k) => !['id', 'archiveId', 'versionMatch', 'idHint'].includes(k));
    return realKeys.length === 0;
}

// For each mod in the Updated bucket, finds every OTHER currently-installed mod (excluding the
// collection's own entry -- its own rules get refreshed by applyCollectionModRules above, a separate
// concern) whose own `requires` rule currently resolves to the mod being updated but would NOT
// resolve to it once updated to the new revision's own version. Uses the SAME identity-matching
// primitive (syncLib.makeIdentityMatcher/ruleReferenceIdentity) already established throughout this
// file, not a new/different matcher.
//
// Deliberately goes FURTHER than Vortex's own real modal, per the director's own explicit complaint
// that it "doesn't tell me anything" -- returns full detail per break (which mod depends on which,
// old/new version, the failing constraint) instead of a bare "may be incompatible" flag.
// "The same break" = same dependent mod, same updated mod, same old and new version, same required
// version range. Not updatedIndex: that position can shift between round trips of one apply.
function dependencyBreakKey(dependentVortexModId, u, rule) {
    return [dependentVortexModId, u.new.name, u.old.version, u.new.version, rule.reference && rule.reference.versionMatch].join('|');
}
function unacknowledgedDependencyBreaks(breaks, ignoreAll, ignoredKeys) {
    if (ignoreAll) return [];
    const keys = new Set(ignoredKeys || []);
    return breaks.filter((b) => !keys.has(b.key));
}
function findBrokenDependencies(updated, mods, collectionModId) {
    const breaks = [];
    updated.forEach((u, updatedIndex) => {
        const oldMatcher = syncLib.makeIdentityMatcher([u.old.source]);
        for (const [dependentVortexModId, mod] of Object.entries(mods)) {
            if (dependentVortexModId === collectionModId) continue;
            for (const rule of (mod.rules || [])) {
                if (rule.type !== 'requires') continue;
                if (isIdOnlyRef(rule.reference)) continue;
                if (!oldMatcher(syncLib.ruleReferenceIdentity(rule))) continue; // not about the mod being updated
                const newVersionOk = versionSatisfiesRequirement(u.new.version, u.new.source && u.new.source.md5, rule.reference);
                if (newVersionOk) continue;
                const attrs = mod.attributes || {};
                breaks.push({
                    key: dependencyBreakKey(dependentVortexModId, u, rule),
                    updatedIndex,
                    dependentVortexModId,
                    dependentName: attrs.customFileName || attrs.modName || dependentVortexModId,
                    updatedModName: u.new.name,
                    oldVersion: u.old.version,
                    newVersion: u.new.version,
                    versionMatch: rule.reference.versionMatch,
                    // The dependency's file ids before and after: part of the name of a remembered warning.
                    oldFileId: u.old.source ? u.old.source.fileId : null,
                    newFileId: u.new.source ? u.new.source.fileId : null,
                    rule,
                });
            }
        }
    });
    return breaks;
}

// (2026-10-24: the Nexus "requirements" check for new mods, its helpers and its window were removed. A collection's own
// mods[] list is the truth: Vortex itself never refuses to install a collection's mod over a Nexus requirements-tab entry,
// and its own Nexus requirements check skips mods a collection manages.)

// Applies a collection.json's own `modRules` array (author-written load-order/conflict rules) into
// Vortex's live per-mod rules database -- the "applying collection rules" half of Vortex's own real
// finalize step (see applyUpdate's own call site for the full context). Genuinely NOT the same job as
// rules-generator.js's own applyRules/computeRulesToApply -- those transcribe rules BETWEEN two
// DIFFERENT installed collections (an old collection's proven rules, carried into a newer/different
// collection variant, via analyzeCollections' own cross-collection mapping). This writes the SAME
// collection's own new-revision-authored rules, matched against its own just-updated live mod set --
// a plain identity resolution, not a cross-collection mapping problem at all. Reuses the SAME
// low-level primitives applyRules itself uses internally (computeUpsertOp, CONFLICT_RULE_TYPES,
// bridgeClient.applyRuleChange) rather than a third rule-writing mechanism.
//
// Identity: confirmed via real data (a real installed collection.json's own modRules array) that each
// entry's `source`/`reference` are shaped `{fileMD5, fileExpression, versionMatch, logicalFileName}`
// -- fileMD5-first, no modId/fileId at all. This is a SAME-REVISION identity question (this revision's
// own rules, against mods just re-extracted to this SAME revision's own exact archives), matching
// buildLiveIdentityIndex/resolveLiveModId's own already-established md5-priority matcher (used
// elsewhere in this file for the identical reason) -- NOT collection-diff.js's own deliberately
// different matcher, which exists specifically to compare mods ACROSS two revisions where fileMD5 is
// proven worthless (see that file's own header comment). Different problem, different tool -- reusing
// collection-diff.js's matcher here would be reaching for the wrong one, not more reuse.
//
// modRules is a flat, whole-collection array (not scoped to one mod's own rules[]) -- each entry names
// BOTH sides explicitly. A rule whose source or target mod isn't currently installed (an Added/Optional
// mod still deferred to Phase 3, or a Removed mod the user chose to keep untracked but not reinstall)
// is silently skipped -- expected, not an error; counted in unresolvedCount for transparency.
// Removes B's rule that is the exact reverse of the rule about to be written on A (see lib/ucv2-opposite-rules.js).
// Reads B's live rules fresh, removes with the same bounded retry the writes use, and never throws. False when B's
// rules can't be read or a reverse rule stays: the caller then does not write A's rule, so no loop is made. The
// Bridge's change history records the removal like any rule change.
// The report entry for one rule removed (or not removed) because this update says the opposite.
function oppositeRuleEntry({ mods, rule, holderId, pointsAtId, newType, newHolderId, newTargetId, ok, error = null }) {
    const nameOf = (id) => { const a = (mods && mods[id] && mods[id].attributes) || {}; return a.customFileName || a.name || a.modName || id; };
    const origin = oppositeRules.ruleOrigin(rule);
    return {
        ok, holderModId: holderId, holderName: nameOf(holderId), ruleType: rule.type,
        pointsAtModId: pointsAtId, pointsAtName: nameOf(pointsAtId), newRuleType: newType, origin,
        text: oppositeRules.describeRemoval({
            holderName: nameOf(holderId), rule, targetName: nameOf(pointsAtId),
            newType, newHolderName: nameOf(newHolderId), newTargetName: nameOf(newTargetId), origin,
        }),
        error,
    };
}
// Reads the rules Vortex saved by file details, against the installed mods only (no stand-ins).
function savedRuleResolver(mods) {
    return rulesGen.makeSavedRuleResolver(rulesGen.buildModIndexFromLiveData(mods || {}));
}

async function removeOppositeRules(sourceId, type, targetId, wantedOnTarget, mods, out, resolveRef) {
    try {
        if (!targetId || !['before', 'after'].includes(type)) return true;
        const liveTarget = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(targetId), END_OF_APPLY_RETRY_OPTIONS);
        if (!Array.isArray(liveTarget)) return false;
        let clear = true;
        for (const rule of oppositeRules.findOppositeRules(sourceId, type, targetId, liveTarget, wantedOnTarget, resolveRef)) {
            let res = { ok: false };
            for (let attempt = 1; attempt <= RULE_WRITE_ATTEMPTS; attempt += 1) {
                res = await bridgeClient.applyRuleChangeDetailed(targetId, rule, undefined);
                if (res.ok) break;
                if (attempt < RULE_WRITE_ATTEMPTS) {
                    await sleep(rulesRetryPauseMs);
                    const now = await bridgeClient.getLiveRulesForMod(targetId);
                    if (now && ruleOpAlreadyApplied(now, rule, undefined)) { res = { ok: true }; break; }
                }
            }
            out.push(oppositeRuleEntry({
                mods, rule, holderId: targetId, pointsAtId: sourceId, newType: type, newHolderId: sourceId, newTargetId: targetId,
                ok: res.ok === true, error: res.ok ? null : (res.error || "Couldn't remove it."),
            }));
            if (res.ok !== true) clear = false;
        }
        return clear;
    } catch (e) {
        console.warn(`[update-collection-v2-runner] removeOppositeRules failed for "${targetId}": ${e.message}`);
        return false;
    }
}

async function applyCollectionModRules(modRules, matcher, mods, onProgress = () => {}, ruleStats = null) {
    const byMod = new Map(); // sourceVortexModId -> [{type, targetVortexModId}]
    let unresolvedCount = 0;
    for (const rule of modRules) {
        if (!rulesGen.CONFLICT_RULE_TYPES.includes(rule.type)) continue; // requires/recommends are handled via mods[].source dependencies elsewhere, not this phase's job
        const sourceVortexModId = resolveLiveModId(matcher, rule.source);
        const targetVortexModId = resolveLiveModId(matcher, rule.reference);
        if (!sourceVortexModId || !targetVortexModId) { unresolvedCount += 1; continue; }
        if (!byMod.has(sourceVortexModId)) byMod.set(sourceVortexModId, []);
        byMod.get(sourceVortexModId).push({ type: rule.type, targetVortexModId });
    }

    // Decide from the mod list this step already has (2026-10-24): each mod's own `rules` are in the same /mods snapshot.
    // A mod whose wanted rules are all there already needs no call at all. Only a mod whose rules differ gets the fresh
    // per-mod read (kept: it guards against a stale snapshot) and the write. The same decision as the write step makes
    // (computeUpsertOp), just made from data in hand instead of one GET /rules per mod on a busy Vortex.
    const toLookAt = [];
    let alreadyThere = 0;
    const resolveRef = savedRuleResolver(mods);
    for (const entry of byMod) {
        const snapshotRules = mods && mods[entry[0]] && mods[entry[0]].rules;
        if (Array.isArray(snapshotRules)) {
            let working = snapshotRules;
            let differs = false;
            for (const { type, targetVortexModId } of entry[1]) {
                const result = rulesGen.computeUpsertOp(working, type, targetVortexModId, resolveRef);
                working = result.workingRules;
                if (result.ops.length > 0) differs = true;
            }
            if (!differs) { alreadyThere += 1; continue; }
        }
        toLookAt.push(entry);
    }

    const modsChanged = [];
    const oppositeRemoved = []; // rules removed because they were the exact reverse of a rule written here (report lines)
    let totalRulesWritten = 0;
    // "N of M" counts only the mods that really need a look; with none, there are no progress frames at all (a success is silent).
    let modsDone = 0;
    const rulesProgressText = 'Checking the rules of ' + toLookAt.length + ' mod' + (toLookAt.length === 1 ? '' : 's');
    for (const [sourceVortexModId, rulesToAdd] of toLookAt) {
        onProgress({ type: 'progress', current: modsDone, total: toLookAt.length, message: rulesProgressText });
        modsDone += 1;
        const attrs = (mods && mods[sourceVortexModId] && mods[sourceVortexModId].attributes) || {};
        const name = attrs.customFileName || attrs.modName || sourceVortexModId;
        // Read fresh right before writing, same as rules-generator.js's own applyRules -- don't trust
        // even THIS function's own just-fetched matcher snapshot for the mutation itself.
        //
        // withBridgeRetry (2026-08-27) -- same exact race applyModRulesFresh's own getAllMods() call
        // above already hits and was already fixed for (see that function's own comment): this fires
        // in the same window, right after that same fresh read, while Vortex's own renderer can
        // genuinely still be busy finishing per-mod deploy work. Confirmed live, director's own
        // report: Apply showed 5 "Couldn't read this mod's current live rules" failures while Vortex
        // itself went on to deploy the collection successfully -- a transient "still busy" moment was
        // permanently failing this mod's rules step even though nothing was actually wrong.
        // Widened to END_OF_APPLY_RETRY_OPTIONS (2026-08-27) -- same reasoning as
        // END_OF_APPLY_RETRY_OPTIONS' own header comment: this call runs after the main apply's
        // heaviest real work, live-confirmed to fail under the standard budget while Vortex was
        // still genuinely catching up minutes later ("Bikini Mage Robes... couldn't read this mod's
        // current live rules").
        const currentRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(sourceVortexModId), END_OF_APPLY_RETRY_OPTIONS);
        if (currentRules === null) {
            modsChanged.push({ vortexModId: sourceVortexModId, name, ok: false, error: "Couldn't read this mod's current live rules." });
            continue;
        }
        let workingRules = currentRules;
        const ops = [];
        const replaced = []; // this mod's own by-details rules that said the opposite
        let heldBack = 0; // rules not written because the one pointing the other way could not be cleared
        for (const { type, targetVortexModId } of rulesToAdd) {
            const result = rulesGen.computeUpsertOp(workingRules, type, targetVortexModId, resolveRef);
            // Vortex's own install removes the target's rule that points back at this mod; do the same, only for a rule
            // about to be written (new or changed), so a cycle the person already fixed by hand is left alone. Removed
            // FIRST: a failure then leaves a rule missing (Retry writes it), never both directions at once.
            if (result.ops.some((o) => o.add)) {
                const wantedOnTarget = (byMod.get(targetVortexModId) || []).filter((w) => w.targetVortexModId === sourceVortexModId).map((w) => w.type);
                if (!(await removeOppositeRules(sourceVortexModId, type, targetVortexModId, wantedOnTarget, mods, oppositeRemoved, resolveRef))) {
                    heldBack += 1;
                    continue;
                }
            }
            workingRules = result.workingRules;
            ops.push(...result.ops);
            replaced.push(...result.replacedByDetails.map((rule) => ({ rule, type, targetVortexModId })));
        }
        // every rule for this mod already exactly matches -- true no-op, nothing to write or report
        if (ops.length === 0 && heldBack === 0) continue;
        try {
            for (const { remove, add } of ops) {
                // Bounded retry against genuine "Vortex still catching up" rejections (2026-08-31,
                // director-caught real incident: a live apply's rule write failed here with zero
                // detail, right at the end of a big apply -- the exact same "Vortex's own renderer can
                // genuinely still be busy" window this function's own getLiveRulesForMod() call above
                // was already fixed for). applyRuleChangeDetailed() itself only retries once, and only
                // on a network-level failure -- this outer loop also retries a genuine same-process
                // rejection (ok:false with no networkFailure), same 3-attempt/3s-delay shape as
                // withBridgeRetry's own default, since a plain object result can't use withBridgeRetry
                // directly (its truthy-return check would stop after the very first attempt even when
                // ok is false).
                // 2026-10-23: 4 tries with a real pause (rulesRetryPauseMs) between them, and before each
                // retry a read of the mod's own rules -- a timed-out write may still have landed (the
                // Bridge guide: "a retry can double-dispatch"), so a rule already there counts as written.
                let attemptResult;
                for (let attempt = 1; attempt <= RULE_WRITE_ATTEMPTS; attempt += 1) {
                    attemptResult = await bridgeClient.applyRuleChangeDetailed(sourceVortexModId, remove, add);
                    if (attemptResult.ok) break;
                    if (attempt < RULE_WRITE_ATTEMPTS) {
                        if (bridgeClient.announceRetryWait) bridgeClient.announceRetryWait();
                        await sleep(rulesRetryPauseMs);
                        const liveNow = await bridgeClient.getLiveRulesForMod(sourceVortexModId);
                        if (liveNow && ruleOpAlreadyApplied(liveNow, remove, add)) { attemptResult = { ok: true }; break; }
                    }
                }
                if (!attemptResult.ok) {
                    throw new Error(attemptResult.error || `Couldn't apply a rule change for "${sourceVortexModId}".`);
                }
            }
            const rulesWritten = ops.filter((o) => o.add).length;
            totalRulesWritten += rulesWritten;
            modsChanged.push(heldBack === 0
                ? { vortexModId: sourceVortexModId, name, ok: true, rulesWritten }
                : { vortexModId: sourceVortexModId, name, ok: false, rulesWritten, error: "Couldn't remove an opposite rule, so the new rule wasn't added." });
            for (const { rule, type, targetVortexModId } of replaced) {
                oppositeRemoved.push(oppositeRuleEntry({
                    mods, rule, holderId: sourceVortexModId, pointsAtId: targetVortexModId, newType: type,
                    newHolderId: sourceVortexModId, newTargetId: targetVortexModId, ok: true,
                }));
            }
        } catch (e) {
            modsChanged.push({ vortexModId: sourceVortexModId, name, ok: false, error: e.message });
        }
    }
    if (toLookAt.length > 0) onProgress({ type: 'progress', current: toLookAt.length, total: toLookAt.length, message: rulesProgressText });
    console.log(`[update-collection-v2-runner] applyCollectionModRules: ${byMod.size} mod(s) with rules, ${alreadyThere} already complete in the snapshot (no call), ${toLookAt.length} read and checked.`);
    if (ruleStats) console.log(`[update-collection-v2-runner] applyCollectionModRules: of the authored rules, ${ruleStats.unchangedUntouched} are unchanged since the previous revision and touch no mod this apply replaced, ${ruleStats.changed} are new or changed, ${ruleStats.touchReplaced} touch a mod this apply replaced.`);
    console.log(`[update-collection-v2-runner] applyCollectionModRules: ${modRules.length} authored rule(s), ${unresolvedCount} unresolved (source or target not currently installed), `
        + `${totalRulesWritten} written across ${modsChanged.length} mod(s), ${modsChanged.filter((m) => m.ok === false).length} failed.`);
    modsChanged.filter((m) => m.ok === false).forEach((m) => {
        console.warn(`[update-collection-v2-runner] applyCollectionModRules failure for "${m.name}" (${m.vortexModId}): ${m.error}`);
    });
    return { modsChanged, totalRulesWritten, unresolvedCount, oppositeRemoved };
}

// ---------------------------------------------------------------------------------------------
// FOMOD-choice-needed detection (2026-08-18) -- lib/choice-resolver.js is REPLAY-only by its own
// design (its own header comment: reproduces a mod's already-recorded choices "with zero UI
// interaction"). That's the right tool when a collection's own curator already made the choice --
// but Update Collection v2's real Apply can hit an Updated mod where there's genuinely no valid
// prior choice to replay. Two REAL, distinct cases, confirmed via real source before assuming
// otherwise (rebuild-mod.js's own classifyMod, extract-mod.js's own real extraction path):
//
//   1. "Open" -- the new revision's own collection.json recorded NO choices at all for a mod whose
//      real archive genuinely has a FOMOD installer. This is the SAME real signal classifyMod's own
//      SKIP_OPEN_FOMOD already detects for Rebuild Collection -- confirmed via real source, not
//      rebuilt here, just reused for the Updated-bucket case specifically.
//   2. "Choices mismatch" -- recorded choices DO exist, but the new revision's own ModuleConfig.xml
//      changed shape enough that they no longer cleanly map. Confirmed via real source
//      (choice-resolver.js's own resolveChoices): this does NOT throw or refuse today -- it
//      degrades silently via `warnings[]` (a missing installStep entry drops that step's files
//      entirely; a step NAME mismatch still applies the stale choices anyway, position-matched,
//      with only a warning) -- meaning a shape-changed FOMOD currently produces a wrong or
//      incomplete extraction with NO hard failure surfaced anywhere. This detection runs
//      resolveChoices in a dry preview (same real parser, same real resolver, zero writes) and
//      treats ANY warning as "needs a fresh human choice", rather than trusting the silent
//      degradation.
// ---------------------------------------------------------------------------------------------

// Real mod-type FOMOD group selection semantics (SelectExactlyOne/SelectAtMostOne = radio,
// SelectAny/SelectAtLeastOne/SelectAll = checkbox) live in the group's own real `type` attribute,
// already parsed verbatim by fomod-parser.js -- the frontend picker reads this directly, no new
// classification needed here.

// fomodImageCache/registerFomodImages/serveFomodImage/detectFomodChoiceNeed/
// buildFomodChoicesFromPicks moved to lib/fomod-picker-data.js 2026-09-17 ("Open FOMOD mods get an
// Install button") -- Rebuild Missing Files and Rebuild Collection need the exact same data layer
// for their own new Install action, so it's imported back from there now instead of living only
// here. See that module's own header comment for the full reasoning.
//
// (Original detectFomodChoiceNeed header, kept for context on WHY this gate exists at all --
// allowAutoDownload (2026-08-29, real root-cause fix, director-mandated -- "can't leave a FOMOD not
// installed correctly, it has to be part of the flow"): a BRAND-NEW mod (an Added mod, or an Optional
// install -- never previously installed) has no archive on disk yet at gate-check time. Locating
// nothing used to just return null here ("no need detected"), silently waving the apply past the
// gate -- the real Open FOMOD wall only got hit deep inside actual extraction, minutes later, surfacing
// as a plain failed "Open FOMOD" status instead of the real picker. Live-confirmed: "Skyshards DLCs
// And SubWorlds", a genuine Open FOMOD, sailed straight through this gate during an Optional-mods
// apply and failed live instead of prompting. Fixed by downloading the archive right here when it's
// missing (same downloadModArchive real download path rebuildSingleMod's own auto-download already
// uses) so the gate can actually look inside it -- the real extraction that follows later finds this
// SAME archive already on disk via its own locateArchive call, so this is never a second download.
// Scans every Updated-bucket entry for a real FOMOD-choice need, in parallel with the SAME
// concurrency reasoning this project's own extraction already uses (independent per-mod archive
// reads, no shared state). Returns an array of `{updatedIndex, name, reason, warnings?,
// parsedFomod}` -- `updatedIndex` is safe to use here (unlike a value round-tripped through the
// client) since it's only ever consumed within this SAME applyUpdate call, immediately after.
// One need = one collection entry (2026-10-24): picks are keyed by modId:fileId, not the Nexus modId. Several entries of one collection
// share a Nexus modId (BnP male skin 2k and its patches are all 65402); keyed by modId one mod's picks were applied to the others
// and their install failed ("Recorded choices at position 0 are for Normals selection, not Introduction").
function fomodNeedKey(mod) {
    return sourceModFileKey(mod && mod.source, mod && mod.name);
}

async function detectFomodChoiceNeeds(updated, downloadsDir, sevenZipExe, allowAutoDownload, onProgress = () => {}, ignoreFomodValidationModIds = new Set()) {
    // The apply screen's rows are keyed by the installed (old) file for an update, by the file itself for a new mod.
    const rowKey = (u) => sourceModFileKey((u.old || u.new).source, u.new.name);
    // Same real thundering-herd bug as the unchanged-mod archive scan above (poolMap's own header
    // comment) -- an unthrottled Promise.all here fires one real 7z.exe spawn per mod all at once.
    // Smaller scale than that 1787-mod case (prepareApply's two callers pass ~41 and ~28 mods), but
    // confirmed live (2026-08-30) as a real contributor to prepareApply's own multi-minute, totally
    // invisible "Applying..." delay -- same fix, same CONCURRENCY, for the same reason.
    // Resolved ONCE for the whole batch (2026-09-15) -- resolveInstalledFileState() does a real
    // Data-folder scan + Plugins.txt read (lib/missing-masters-scan.js), and this loop can run up to
    // ~41 mods concurrently (poolMap below); passing the same result into every detectFomodChoiceNeed
    // call avoids re-scanning the whole Data folder that many times for what is, within one batch,
    // the exact same real install state.
    const installedFileState = resolveInstalledFileState();
    let checkedCount = 0;
    const results = await poolMap(updated, 6, async (u) => {
        // ignoreFomodValidationModIds (2026-09-15, "validate the installer against the real
        // schema"): per-mod, since this gate covers a whole batch and only SOME of them may have
        // already gone through a director's own "Install Anyway" override on an earlier round trip.
        const needKey = fomodNeedKey(u.new);
        const ignoreFomodValidation = ignoreFomodValidationModIds.has(needKey);
        const result = await detectFomodChoiceNeed(u.new, downloadsDir, sevenZipExe, allowAutoDownload, installedFileState, ignoreFomodValidation, needKey,
            retrySupport.downloadFrames(onProgress, rowKey(u), u.new.name));
        checkedCount += 1;
        onProgress({ type: 'progress', current: checkedCount, total: updated.length, message: `Checking FOMOD choices for ${u.new.name}` });
        return result;
    });
    const needs = [];
    results.forEach((r, updatedIndex) => { if (r) needs.push({ updatedIndex, ...r }); });
    return needs;
}

// The actual apply -- re-extracts each Updated mod's NEW archive into its EXISTING staging slot
// (lib/rebuild-single-mod.js, the SAME engine Missing Masters' Rebuild This Mod uses -- deliberately
// NOT going through Vortex's own InstallManager, which is the multi-hour hang this whole mechanism
// exists to route around), refreshes that mod's own metadata so Vortex's UI shows correct info
// afterward, then deploys just that one mod. Removed mods: "remove" fully uninstalls them via
// Vortex's own real remove-mods event; "keep" takes no Vortex action at all -- the mod simply stops
// being tracked in this project's own saved copy of the collection once Apply finishes (see the
// collection.json overwrite at the end). Added mods are deliberately left untouched -- Phase 3, not
// this phase; each Added row in the result is marked skipped so the caller can render that plainly
// rather than implying nothing happened to them.
//
// REQUIRES the Vortex Bridge (Vortex genuinely open) -- there is no state.v2 equivalent for
// deploy-single-mod/remove-mods/setModAttributes; these are real Vortex actions dispatched through
// Vortex's own running process, not database rows this project could otherwise write directly.
//
// Split into prepareApply (this) + runApply (below) 2026-08-21, for real live streamed progress
// (director's own task: mirror PGPatcher's /build + /build/events SSE shape). Everything that can
// genuinely REFUSE the whole apply before any write happens -- the dependency-break and FOMOD-choice
// gates -- has to stay a synchronous, pre-202 check (same "check first, only then kick off the real
// background work" shape PGPatcher's own DynDoLOD gate already uses): the user needs to make a real
// decision before any write proceeds, so these can never be represented as progress events on the
// real stream. prepareApply is exactly the old applyUpdate's own top half, UNCHANGED logic, just
// returning its resolved state instead of falling through into the real write work. runApply is the
// old bottom half (backup onward), now accepting that resolved state plus an onProgress callback.
// Right before an apply writes anything: the rules are read again. Unreadable = nothing can be checked, so nothing is
// applied; a mod ignored since the review = the review is out of date.
async function assertIgnoresStillRight({ collectionModId, review, liveMods, enabledKeys, newCollectionJsonRaw, updated, added }) {
    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId)).catch(() => null);
    if (!Array.isArray(rules) || review.ignoreCheckFailed) {
        invalidateReviewCache(collectionModId);
        const err = new Error(IGNORE_CHECK_FAILED_MESSAGE);
        err.code = 'IGNORE_CHECK_FAILED';
        throw err;
    }
    const matcher = buildLiveIdentityIndex(liveMods);
    const resolve = (source) => resolveLiveModId(matcher, source);
    const listedMods = JSON.parse(newCollectionJsonRaw).mods || [];
    const check = ignoreMatch.createIgnoreCheck({ rules, listedMods, resolve });
    const own = ownCopy.createOwnCopyCheck({
        liveMods, enabledKeys, rules, listedMods, collectionSources: review.collectionSources || [], resolve, compareVersions: compareCopyVersions,
    });
    const isIgnored = (m, old) => {
        const match = check.find(m, old);
        return !!match && !own.listedCopyWins(m, match);
    };
    const updateDiffers = (u) => {
        if (u.ownCopy) {
            const d = own.decide(u.new, u.listedOld);
            return !(d && d.action === 'update' && d.copy.vortexModId === u.ownCopy.vortexModId);
        }
        const d = own.decide(u.new, u.old);
        if (d) return !(d.action === 'update' && ownCopy.sameFile(d.copy.attributes, u.old.source));
        return isIgnored(u.new, u.old);
    };
    const differs = updated.filter(updateDiffers).length + added.filter((m) => !!own.decide(m) || isIgnored(m, null)).length;
    if (differs > 0) {
        invalidateReviewCache(collectionModId);
        const err = new Error('Vortex changed since you reviewed: ' + differs + ' mod' + (differs === 1 ? '' : 's') + ' differ.');
        err.code = 'REVIEW_CHANGED';
        err.differs = differs;
        throw err;
    }
}

async function prepareApply({ collectionModId, staging, downloads, state, ignoreDependencyBreaks, ignoredDependencyBreakKeys, keepInstalledModIds, fomodPicks, ignoreFomodValidationModIds, targetRevisionNumber, confirmed, includeOlderInstalled, onProgress = () => {} }) {
    const ignoreFomodValidationSet = new Set((ignoreFomodValidationModIds || []).map(String));
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) {
        const err = new Error('The Vortex Bridge extension must be reachable (Vortex genuinely open) to apply an update -- this real deploy/remove/metadata work only exists through it, unlike this tool\'s read-only routes, which can also fall back to state.v2.');
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }

    // Fresh re-review right before writing anything -- never trust a client-held diff that may be
    // stale (same "always re-derive server-side" principle every real write in this project follows).
    // targetRevisionNumber (2026-08-27, the Review/Removed screens' own revision picker) MUST be
    // threaded through here, not dropped -- a real, confirmed bug found live building this: without
    // it, this fresh re-review has no idea a specific OLDER revision was reviewed and silently
    // re-resolves to the true newest instead (resolveReviewRevisions' own no-target branch), discarding
    // the director's own deliberate pick at the exact moment it was supposed to take effect. The
    // frontend always sends whatever revision it actually just reviewed (ucv2CurrentReview.
    // newRevisionNumber, see ucv2ConfirmApply) -- not ONLY when a manual pick happened -- so this
    // fresh re-review is pinned to the SAME revision the director's own per-mod decisions (keep-
    // installed choices, removed-mod keep/remove, FOMOD picks) were actually made against, rather than
    // whatever Nexus's true newest happens to be by the time Apply fires moments later.
    // liveModsData (2026-08-29, real redundancy fix) -- reviewUpdateCore already reads Vortex's whole
    // live mod list once, internally, to build ITS OWN keep-installed/optional-mod matcher. This used
    // to be immediately followed by a SECOND, completely separate ~46MB getAllMods() read right below
    // for this gate's own dependency-break check -- two full reads of the same live state, seconds
    // apart. Reused directly now; only falls back to a fresh read if the Vortex Bridge genuinely went
    // unreachable in between (rare, and the exact same failure mode a fresh read would hit anyway).
    // onProgress threaded into the fresh re-review too (2026-08-30, same director-caught gap this
    // whole block is being fixed for) -- a cache MISS here (first-ever apply on this collection, or
    // the TTL genuinely expired) still does the full multi-minute scan reviewUpdateCore's own cache
    // header comment describes, and without this it would go right back to being invisible. A cache
    // HIT just never fires any of reviewUpdateCoreUncached's own onProgress calls, resolving near-
    // instantly -- exactly the fast path this whole cache exists for.
    // The review the person just confirmed is reused for as long as they stay in Update Collection. If it is gone (the server
    // restarted, a long break), only a LIGHT review is rebuilt: no archive listing for the mods that are not in the update.
    const reviewArgs = { collectionModId, staging, state, targetRevisionNumber, downloads, onProgress };
    const warm = hasCachedReview(collectionModId, targetRevisionNumber);
    const reviewed = await reviewUpdateCore(warm ? reviewArgs : { ...reviewArgs, light: true });
    const { liveModsData, newCollectionJsonRaw } = reviewed;
    // "Update them" on the installed-mods-older-than-listed line: those pairs join Updated (a copy; the cached review stays as it was).
    const review = includeOlderInstalled && (reviewed.review.olderInstalled || []).length > 0
        ? { ...reviewed.review, updated: [...reviewed.review.updated, ...reviewed.review.olderInstalled.map((o) => o.pair)] }
        : reviewed.review;

    const collection = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!collection) throw new Error(`Collection "${collectionModId}" isn't currently installed (or isn't a real, non-Workshop collection).`);

    onProgress({ type: 'phase', message: 'Checking if you curated this collection…' });
    // "You curated this collection" (2026-08-18) -- purely informational (see the note below in the
    // final result), so a failure here (no API key configured, a Nexus API hiccup) never blocks the
    // real apply -- defaults to false and moves on.
    const isOwnCollection = await checkIsOwnCollection(collection.author);

    onProgress({ type: 'phase', message: 'Checking the ' + (review.updated.length + review.added.length + review.removed.filter((m) => !m.notInstalled).length) + ' mods in this update…' });
    const data = liveModsData || await timedGetAllMods('prepareApply-fallback');
    if (!data) throw new Error("Couldn't read Vortex's live mod list -- try again.");
    // Has Vortex changed since the person reviewed? One live read, compared for the mods this apply touches only.
    {
        const nowMatcher = buildLiveIdentityIndex(data.mods);
        const differs = continueCheck.countReviewDifferences(review, (src) => resolveLiveModId(nowMatcher, src))
            + continueCheck.confirmedMismatch(review, confirmed, {
                updated: (u) => sourceModFileKey(u.old.source, u.new.name),
                added: (m) => sourceModFileKey(m.source, m.name),
                removed: (m) => sourceModFileKey(m.source, m.name),
            });
        if (differs > 0) {
            invalidateReviewCache(collectionModId);
            const err = new Error('Vortex changed since you reviewed: ' + differs + ' mod' + (differs === 1 ? '' : 's') + ' differ.');
            err.code = 'REVIEW_CHANGED';
            err.differs = differs;
            throw err;
        }
    }

    await assertIgnoresStillRight({ collectionModId, review, liveMods: data.mods, enabledKeys: data.enabledModKeys, newCollectionJsonRaw, updated: review.updated, added: review.added });

    // Keep-installed-version choice ("I already have Mod version 2.3.0 installed, and the
    // collection replaced it 2.2.5 -- I want to keep the newer mod"). Keyed by the Nexus modId of
    // the OLD (currently-installed) entry -- stable across the diff (the mod PAGE doesn't change on
    // an update, only fileId/version do), so the client can hold onto it between Review and Apply
    // without depending on array order. String-coerced since collection.json's own modId is a
    // number while a client-held id might round-trip as a string.
    const keptModIds = new Set((keepInstalledModIds || []).map(String));

    // Dependency-break gate -- checked BEFORE any real write (backup included), so a refusal is
    // instant and side-effect-free, matching Vortex's own real "Cancel" default. Re-derived fresh
    // here (never trusted from a stale client-held copy), reusing `data` already fetched above --
    // zero extra network cost. See findBrokenDependencies' own header comment for the full design.
    //
    // A mod kept at its installed version can never genuinely "break" a dependent -- its version
    // literally isn't changing, so whatever already satisfied a dependent's rule keeps satisfying
    // it. Modeled by substituting `new: u.old` for a kept mod before break-detection runs, rather
    // than adding a second special-case branch inside findBrokenDependencies itself.
    onProgress({ type: 'phase', message: 'Checking whether this update breaks anything mods depend on…' });
    const updatedForBreakCheck = review.updated.map((u) => (keptModIds.has(sourceModFileKey(u.old.source, u.new.name)) ? { ...u, new: u.old } : u));
    const dependencyBreaks = findBrokenDependencies(updatedForBreakCheck, data.mods, collectionModId);
    // An "Ignore" answer covers the breaks the person was shown (matched by dependencyBreakKey), and
    // stays valid on every later round trip of the same apply; a break that was NOT shown yet (e.g.
    // one a prerequisite install brings in) still stops here. The bare ignoreDependencyBreaks flag
    // still means "all of them".
    const unacknowledgedBreaks = unacknowledgedDependencyBreaks(dependencyBreaks, ignoreDependencyBreaks, ignoredDependencyBreakKeys);
    if (unacknowledgedBreaks.length > 0) {
        const err = new Error(`Updating ${unacknowledgedBreaks.length} mod's dependents may break -- see dependencyBreaks for detail. Set ignoreDependencyBreaks to proceed anyway.`);
        err.code = 'DEPENDENCY_BREAKS_FOUND';
        err.dependencyBreaks = unacknowledgedBreaks;
        throw err;
    }

    // FOMOD-choice gate -- same "check before any real write, refuse with real detail, let the
    // caller resolve and re-call" pattern as the dependency-break gate above. `fomodPicks` (keyed
    // by the mod's stable Nexus modId, same reasoning as keepInstalledModIds) carries whatever the
    // caller already resolved in an earlier round trip -- a need covered by a supplied pick is
    // resolved here, not re-flagged; anything NOT covered still blocks the apply outright.
    const fomodPicksSupplied = fomodPicks || {};
    const sevenZipExe = findSevenZip();
    // Added mods (2026-08-18, Phase 3) need the SAME real FOMOD-choice gate Updated mods already
    // get -- collection.json always records the curator's own choices for EVERY mod, installed or
    // not, so detectFomodChoiceNeed works unmodified against an Added mod too; it doesn't assume
    // the mod was ever previously installed, it just checks the recorded `choices` against the
    // archive's real FOMOD structure. No recorded choices at all (a genuine "Open FOMOD" the
    // curator left to installer discretion) surfaces as reason:'open', same real picker either way
    // -- there's no separate "fresh install" picker to build, the existing one already covers it.
    // detectFomodChoiceNeeds expects `{new: mod}` pairs (matching review.updated's own shape); Added
    // mods are wrapped inline rather than changing that shared function's contract. allowAutoDownload
    // (2026-08-29) -- see detectFomodChoiceNeed's own header comment; without this, a brand-new Added
    // mod's own Open FOMOD sails straight past this gate undetected (no archive on disk yet to peek
    // inside) and only fails for real, deep inside extraction, later.
    const fomodGateAllowAutoDownload = isAutoDownloadOn();
    if (review.updated.length > 0) {
        onProgress({ type: 'phase', message: `Checking FOMOD install choices for ${review.updated.length} updated mod${review.updated.length === 1 ? '' : 's'}…` });
    }
    const updatedFomodNeeds = await detectFomodChoiceNeeds(review.updated, downloads, sevenZipExe, fomodGateAllowAutoDownload, onProgress, ignoreFomodValidationSet);
    if (review.added.length > 0) {
        onProgress({ type: 'phase', message: `Checking FOMOD install choices for ${review.added.length} new mod${review.added.length === 1 ? '' : 's'}…` });
    }
    const addedFomodNeeds = await detectFomodChoiceNeeds(review.added.map((m) => ({ new: m })), downloads, sevenZipExe, fomodGateAllowAutoDownload, onProgress, ignoreFomodValidationSet);
    // modId resolved once here (not deferred via updatedIndex) so the rest of this gate -- and the
    // Added-mod install loop below -- can treat Updated/Added needs identically from this point on.
    const fomodChoiceNeeds = [
        ...updatedFomodNeeds.map((n) => ({ ...n, modId: fomodNeedKey(review.updated[n.updatedIndex].new) })),
        ...addedFomodNeeds.map((n) => ({ ...n, modId: fomodNeedKey(review.added[n.updatedIndex]) })),
    ];
    const stillNeeded = fomodChoiceNeeds.filter((n) => !Object.prototype.hasOwnProperty.call(fomodPicksSupplied, n.modId));
    if (stillNeeded.length > 0) {
        const err = new Error(`${stillNeeded.length} mod(s) need a real FOMOD choice before Apply can continue -- see fomodChoiceNeeds for detail.`);
        err.code = 'FOMOD_CHOICES_NEEDED';
        // Spread each need whole, minus `updatedIndex` (2026-09-15, "the Install picker never
        // receives the installed-file state") -- the old hand-list silently dropped
        // detectFomodChoiceNeed's own `installedFileState` (added after this hand-list was written).
        // `updatedIndex` is the one field genuinely not meant for the client -- an internal indexing
        // artifact only ever consumed within this same function (see detectFomodChoiceNeeds' own
        // header comment), never something the picker itself uses.
        err.fomodChoiceNeeds = stillNeeded.map(({ updatedIndex, ...clientFields }) => clientFields);
        throw err;
    }
    // Resolve fresh choices for every need the caller DID supply a pick for -- reuses the SAME
    // parsedFomod the detection pass already extracted, no redundant second archive read.
    const resolvedFomodChoices = new Map(); // modId (string) -> fresh choices object
    for (const n of fomodChoiceNeeds) {
        if (Object.prototype.hasOwnProperty.call(fomodPicksSupplied, n.modId)) {
            resolvedFomodChoices.set(n.modId, buildFomodChoicesFromPicks(n.parsedFomod, fomodPicksSupplied[n.modId], ignoreFomodValidationSet.has(n.modId)));
        }
    }

    // Every gate has cleared -- this is everything runApply below needs, already resolved, so it
    // never has to re-derive (or re-fetch) any of this itself.
    // Reaching here means every break was acknowledged (or there were none), so runApply may mark them all.
    return { review, collection, isOwnCollection, data, keptModIds, dependencyBreaks, dependencyBreaksAcknowledged: true, resolvedFomodChoices, newCollectionJsonRaw };
}

// The Optional Mods Gate/Installs flow's own real Apply (2026-08-28, director's own build-out --
// TECHNICAL.md's Phase 1 write-up already flagged Optional Installs as deliberately deferred).
// Deliberately reuses runApply UNCHANGED rather than writing a second, parallel install pipeline --
// runApply already treats `prepared.review.added` completely generically (a plain list of raw
// collection.json mod entries to extract+register+configure for real, the exact machinery Phase 3's
// own Added-mod loop already proved), so the safest, lowest-risk way to install a director-picked
// set of optional mods is to hand it the SAME real, already-battle-tested code path with a
// synthetic review shaped `{ ...review, updated: [], removed: [], added: <picked optional mods> }`
// -- zero new real-write logic, zero chance of this new flow silently drifting from the proven one.
// updated/removed empty is exactly what a genuine no-updates-no-removals review already looks like
// (runApply's own `if (review.removed.length > 0)`/per-mod loops already no-op cleanly on empty
// arrays -- this isn't a special case runApply needs to know about).
async function prepareApplyOptional({ collectionModId, staging, downloads, state, optionalModKeys, fomodPicks, ignoreFomodValidationModIds, targetRevisionNumber, onProgress = () => {} }) {
    const ignoreFomodValidationSet = new Set((ignoreFomodValidationModIds || []).map(String));
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) {
        const err = new Error('The Vortex Bridge extension must be reachable (Vortex genuinely open) to apply an update -- this real deploy/remove/metadata work only exists through it, unlike this tool\'s read-only routes, which can also fall back to state.v2.');
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }

    // Same "fresh re-review right before writing anything, never trust a client-held list" principle
    // every other real write in this file follows -- review.optionalMods is reviewUpdate's own
    // already-live-filtered set (excludes anything already installed), so this can't re-offer
    // something a concurrent action already installed since the director last saw the gate screen.
    // liveModsData reused, same real redundancy fix as prepareApply above -- see that call site's own
    // header comment. onProgress threaded the same way too, same reasoning.
    const { review, liveModsData, newCollectionJsonRaw } = await reviewUpdateCore({ collectionModId, staging, state, targetRevisionNumber, downloads, onProgress });
    const wantedKeys = new Set((optionalModKeys || []).map(String));
    if (wantedKeys.size === 0) {
        const err = new Error('No optional mods were selected to install.');
        err.code = 'NO_OPTIONAL_MODS_SELECTED';
        throw err;
    }
    // modId:fileId, NOT bare modId -- see sourceModFileKey's own header comment. Without this, picking
    // just ONE of two optional file variants sharing a modId (e.g. HIMBO but not CBBE 3BA) would
    // silently install BOTH, since a bare-modId compare can't tell them apart.
    const added = review.optionalMods.filter((m) => wantedKeys.has(sourceModFileKey(m.source, m.name)));

    const collection = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!collection) throw new Error(`Collection "${collectionModId}" isn't currently installed (or isn't a real, non-Workshop collection).`);
    onProgress({ type: 'phase', message: 'Checking if you curated this collection…' });
    const isOwnCollection = await checkIsOwnCollection(collection.author);
    const data = liveModsData || await timedGetAllMods('prepareApplyOptional-fallback');
    if (!data) throw new Error("Couldn't read Vortex's live mod list -- try again.");
    await assertIgnoresStillRight({ collectionModId, review, liveMods: data.mods, enabledKeys: data.enabledModKeys, newCollectionJsonRaw, updated: [], added });

    // Same real FOMOD-choice gate the main Added-mod path already gets -- an optional mod is still a
    // real archive that can need a real installer choice, same as any other fresh install.
    // allowAutoDownload (2026-08-29) -- see detectFomodChoiceNeed's own header comment; an optional
    // mod is ALWAYS a fresh install with no archive on disk yet, so without this, its own Open FOMOD
    // gate is unconditionally blind (live-confirmed, "Skyshards DLCs And SubWorlds").
    const fomodPicksSupplied = fomodPicks || {};
    const sevenZipExe = findSevenZip();
    const fomodGateAllowAutoDownload = isAutoDownloadOn();
    if (added.length > 0) {
        onProgress({ type: 'phase', message: `Checking FOMOD install choices for ${added.length} optional mod${added.length === 1 ? '' : 's'}…` });
    }
    const optionalFomodNeeds = await detectFomodChoiceNeeds(added.map((m) => ({ new: m })), downloads, sevenZipExe, fomodGateAllowAutoDownload, onProgress, ignoreFomodValidationSet);
    const fomodChoiceNeeds = optionalFomodNeeds.map((n) => ({ ...n, modId: fomodNeedKey(added[n.updatedIndex]) }));
    const stillNeeded = fomodChoiceNeeds.filter((n) => !Object.prototype.hasOwnProperty.call(fomodPicksSupplied, n.modId));
    if (stillNeeded.length > 0) {
        const err = new Error(`${stillNeeded.length} mod(s) need a real FOMOD choice before Apply can continue -- see fomodChoiceNeeds for detail.`);
        err.code = 'FOMOD_CHOICES_NEEDED';
        // Spread each need whole, minus `updatedIndex` -- see prepareApply's own identical fix and
        // comment above for the full rationale.
        err.fomodChoiceNeeds = stillNeeded.map(({ updatedIndex, ...clientFields }) => clientFields);
        throw err;
    }
    const resolvedFomodChoices = new Map();
    for (const n of fomodChoiceNeeds) {
        if (Object.prototype.hasOwnProperty.call(fomodPicksSupplied, n.modId)) {
            resolvedFomodChoices.set(n.modId, buildFomodChoicesFromPicks(n.parsedFomod, fomodPicksSupplied[n.modId], ignoreFomodValidationSet.has(n.modId)));
        }
    }

    return {
        // An optional pass installs the picked mods only: nothing of the main update's rule work.
        review: { ...review, updated: [], removed: [], added, replacedIgnores: [] },
        collection, isOwnCollection, data,
        keptModIds: new Set(), dependencyBreaks: [], resolvedFomodChoices,
        newCollectionJsonRaw,
    };
}

// Plain-language replacements for the real internal status/kind values a failed rebuildSingleMod()
// call can still return once resolveMode:'all' is wired into both Apply loops below (2026-08-22) --
// confirmed by reading rebuild-mod.js/rebuild-single-mod.js's own current real output, not assumed.
// FAILED_MISMATCH_NOT_TOUCHED should no longer be reachable from EITHER loop at all now that
// resolveMode is always passed -- kept here only as a harmless defensive fallback, not because it's
// expected to fire. CRITICAL_MANUAL_RESTORE_NEEDED is deliberately NOT in this table -- rebuild-mod.js
// already returns a good, actionable `.detail` for it (the real "go to Rebuild Collection and Resume
// from previous incomplete run" instruction), so the fallback chain below already surfaces it
// correctly without needing an override.
// Copy pass by Gemini (queue: update-collection-v2-apply-failure-messages-gemini-pass, 2026-08-22).
//
// SKIP_OPEN_FOMOD ("Open FOMOD mods get an Install button", 2026-09-17): this status should never
// actually reach here anymore. Both Apply loops below already resolve a real Open FOMOD's choices
// through the shared picker BEFORE calling rebuildSingleMod (the `fomod-choices-needed` SSE gate
// during prepareApply/prepareApplyOptional, using detectFomodChoiceNeed() + the picker + injecting
// the result into effectiveNewMod.choices/resolvedFomodChoices), and both single-mod Retry paths
// re-check detectFomodChoiceNeed() fresh and short-circuit with their own dedicated message before
// ever calling rebuildSingleMod at all if a real need is still there. So a raw SKIP_OPEN_FOMOD
// making it all the way to this fallback formatter would mean those two independent checks
// disagreed -- confirmed unreachable in the normal flow by reading both call sites, kept only as a
// defensive net (never reproduced) rather than left to leak a raw internal status string.
const FOMOD_CHOICE_NEEDED_TEXT = 'Needs a FOMOD choice.';
const APPLY_FAILURE_MESSAGES = {
    FAILED_MISMATCH_NOT_TOUCHED: "This mod's installed files did not match the update archive, so no changes were made. This should rarely happen, but if repeating Apply Update does not fix it, open Rebuild Collection to resolve this mod.",
    FAILED_EXTRACTION_NOT_TOUCHED: "Unpacking the archive failed, so the installed files were left unchanged. Delete the downloaded archive, then press Retry to fetch a fresh copy.",
    FAILED_EXTRACTION_NO_PRIOR_DATA: "Unpacking the archive failed, so this mod was not installed. Delete the downloaded archive, then press Retry to fetch a fresh copy.",
    SKIP_OPEN_FOMOD: FOMOD_CHOICE_NEEDED_TEXT,
};

// Shared by both the Updated and Added loops below -- same priority order both already used inline
// (downloadError/downloadSkipped describe what JUST happened during a real auto-download attempt,
// more relevant than a stale classify detail), now also checking APPLY_FAILURE_MESSAGES before
// falling back to rebuildMod's own `.detail`/kind/status, so a known real failure gets a real
// sentence instead of a raw internal string leaking straight to the user.
function modFileLabel(mod) {
    return (mod && mod.source && (mod.source.logicalFilename || mod.source.fileName)) || (mod && mod.name) || null;
}

// A file that is missing and Nexus could normally supply gets the words that fit the person's setup
// (web/public/update-collection-v2-missing-file-words.js). Read right after the attempt, so a Retry uses the setup at
// the time of the Retry. Whether downloads were on is the attempt's own answer, not read again.
// Whether an install attempt may try a download. With no key it could only throw ("No Nexus API key configured"), and
// the mod would show that line instead of the words for having no key.
const mayTryDownload = () => isAutoDownloadOn() && downloadAbility().reason !== 'no-key';
const currentDownloadSetup = () => ({ reason: downloadAbility().reason, premium: lastKnownPremium() });

// -> which of the five. A saved key that was never checked, with the setting off, is "off": that message says nothing
// about Premium. "unknown" is only for the setting on and an account never checked.
function missingFileSetup(attemptDownloadsOn, { reason, premium }) {
    if (reason === 'no-key') return 'noKey';
    if (reason === 'not-premium') return 'notPremium';
    if (attemptDownloadsOn === false) return 'off';
    return premium === true ? 'notFound' : 'unknown';
}

// "File Hash Mismatch" is only for a file that really failed its check: a fresh download that did not match, or an
// off-site file nothing can download. A Nexus file that is simply not there can leave another file of nearly the same
// size behind as the "candidate"; with no download (off, not Premium, or it failed) that is a missing file.
function applyFailureCode(rebuildResult) {
    if (rebuildResult.downloadErrorCode === 'HASH_MISMATCH') return 'HASH_MISMATCH';
    if (rebuildResult.code === 'HASH_MISMATCH' && rebuildResult.canAutoDownload) return undefined;
    return rebuildResult.code;
}

function describeApplyFailure(rebuildResult, fileName, setup = currentDownloadSetup) {
    const file = fileName || 'the file';
    if (rebuildResult.downloadError) return `Couldn't download ${file}: ${rebuildResult.downloadError}`;
    if (rebuildResult.downloadSkipped === 'not-premium') return ucv2MissingFileText('notPremium');
    const notThere = rebuildResult.code === 'NOT_FOUND' || rebuildResult.code === 'HASH_MISMATCH';
    if (notThere && !rebuildResult.downloadSkipped && rebuildResult.canAutoDownload) {
        return ucv2MissingFileText(missingFileSetup(rebuildResult.autoDownloadEnabled, setup()));
    }
    const status = rebuildResult.status || rebuildResult.kind;
    return APPLY_FAILURE_MESSAGES[status] || rebuildResult.detail || status || 'Extraction did not complete.';
}

// ---- Apply Result "Retry" support (2026-08-23) ----
// A few of the Apply Result screen's own "problems" are genuinely isolated, single operations that
// don't need a whole fresh Apply to re-run -- this section gives each one a real, standalone re-run
// path. Shared functions here are used BOTH by runApply's own real first-time run above and by the
// retry* functions below, so the two can never silently drift apart.
//
// applyRetryCache: review.modRules / review.newRevisionNumber / review.newRevisionId /
// review.removed / removedResults aren't persisted anywhere once the original /apply request
// completes. A fresh reviewUpdate() COULD stand in for the first three (a real, if heavier, Nexus
// re-fetch) -- but NOT for removed/removedResults: a fresh review's own `removed` list only shows
// mods NOT YET removed from this collection's tracking, so a mod whose file-removal already
// succeeded (just its membership-rule cleanup failed) would no longer appear in it at all, making a
// fresh-review-based retry silently unable to find (and re-strip) its stale rule. Caching the
// ACTUAL originally-computed values sidesteps that mismatch honestly, for every category, rather
// than re-deriving three of the four one way and the fourth another way. Keyed by collectionModId,
// overwritten by the next successful apply for that same collection, and expired after a bounded
// window so this never grows unbounded across many collections/sessions.
//
// A single Updated/Added mod's own extraction retry (retryModExtraction below) deliberately does
// NOT use this cache -- it re-runs a fresh reviewUpdate() instead, which is the honestly-correct
// choice there: the whole point of that retry is re-checking this mod's real current state (its
// live Vortex identity, whether it's already been resolved some other way since) before trying
// again, not replaying stale data from the original failed attempt.
const APPLY_RETRY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour -- covers "reviewing the Apply Result screen", not meant as a durable record
const applyRetryCache = new Map(); // collectionModId -> { savedAt, modRules, newRevisionNumber, newRevisionId, removed, removedResults }

function cacheApplyRetryData(collectionModId, fields) {
    applyRetryCache.set(collectionModId, { savedAt: Date.now(), ...fields });
}

function getApplyRetryData(collectionModId) {
    const entry = applyRetryCache.get(collectionModId);
    if (!entry) return null;
    if (Date.now() - entry.savedAt > APPLY_RETRY_CACHE_TTL_MS) {
        applyRetryCache.delete(collectionModId);
        return null;
    }
    return entry;
}

function retryDataExpiredError() {
    const err = new Error("This apply's own data has expired -- run Apply Update again to retry.");
    err.code = 'RETRY_DATA_EXPIRED';
    return err;
}

// Fetches ONE specific revision's pristine collection.json content, verbatim -- the lean subset of
// reviewUpdateCoreUncached's own fetch sequence, skipping revision-listing/resolution entirely (the
// caller already knows exactly which revision it wants, from applyRetryCache) and skipping
// diffCollectionMods entirely too (confirmed elsewhere in this file to be the genuinely expensive
// part on a large collection -- irrelevant here, this is a pure fetch, never a review).
async function fetchPristineCollectionJson(collectionSlug, revisionNumber, collectionModId, downloads) {
    const sevenZipExe = findSevenZip();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-collection-v2-'));
    try {
        const newRevision = await nexusCollectionDownload.fetchAndExtractCollectionJson({
            slug: collectionSlug, revisionNumber, destDir: tmpDir, sevenZipExe, downloadsDir: downloads, collectionModId,
        });
        return fs.readFileSync(newRevision.collectionJsonPath, 'utf8');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

// Post-deploy quick reconciliation (2026-09-01, director's own explicit design, after a real,
// live-reproduced "Mod not found" incident interrupted a genuine apply): rather than requiring a
// manual "Continue update" click -- a real, full re-apply -- for something that may already be
// completely fine after the director manually resolved a Vortex dialog and deployed, this checks
// ONLY the specific items THIS apply's own cached retry data (getApplyRetryData) says failed, and
// finalizes directly if they're now genuinely fixed. Director's own words: "before we attempt to do
// something again, we should check quickly if we really need to" -- Vortex is already known to be
// slow, so a full re-apply should be the FALLBACK, not the first move.
//
// Two possible outcomes:
//   - Everything that failed is now confirmed fixed (AND every other bucket the original apply
//     touched was already clean, per otherBucketsClean) -> finalize directly: replace
//     collection.json with the pristine revision and write a clean Tier 1 record -- the SAME
//     finalization runApply's own tail end does, just reached via a cheap live-state check instead
//     of a fresh full apply.
//   - Something genuinely still isn't right, or there's nothing cached to check against -> report
//     that plainly and change nothing. The existing "Continue update" button remains the correct
//     next step for a genuine re-apply; this function never attempts one itself.
//
// Scope note: only re-verifies Removed/Updated failures (the two buckets applyRetryCache has always
// cached, and the ones a real Vortex-side timeout can leave stale) -- Added-mod failures aren't
// cached here yet and always fall through to "not confirmed clean", same as before this existed.
// Removed-mod verification is "no longer live" only (not a separate staging re-check): Vortex's own
// real remove-mods event deletes staging as PART of removing the database record, so an absent live
// record already implies staging is gone too -- confirmed by reading that event's own real behavior,
// not assumed.
async function quickVerifyAndFinalize(collectionModId, staging, downloads, { deployed = false } = {}) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached) return { ok: false, reason: 'no-cached-data' };
    if (!cached.otherBucketsClean) return { ok: false, reason: 'other-buckets-not-clean' };

    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) return { ok: false, reason: 'bridge-unavailable' };
    const data = await timedGetAllMods('quickVerifyAndFinalize');
    // A list without this collection has not loaded: nothing may be read from it as removed.
    if (!data || !data.mods || !data.mods[collectionModId]) return { ok: false, reason: 'live-read-failed' };
    const matcher = buildLiveIdentityIndex(data.mods);

    const failedRemovedNames = new Set((cached.removedResults || []).filter((r) => r.ok === false).map((r) => r.name));
    const stillBrokenRemoved = (cached.removed || [])
        .filter((m) => failedRemovedNames.has(m.name))
        .filter((m) => !!resolveLiveModId(matcher, m.source)); // still live -- genuinely not removed yet

    const stillBrokenUpdated = (cached.updated || [])
        .filter((u, i) => cached.updatedResults && cached.updatedResults[i] && cached.updatedResults[i].ok === false)
        .filter((u) => !resolveLiveModId(matcher, u.new.source)); // not live under the new identity -- genuinely not updated yet

    if (stillBrokenRemoved.length > 0 || stillBrokenUpdated.length > 0) {
        return {
            ok: false, reason: 'still-broken',
            stillBrokenNames: [...stillBrokenRemoved.map((m) => m.name), ...stillBrokenUpdated.map((u) => u.new.name)],
        };
    }

    // Everything that failed is now confirmed genuinely fixed -- finalize exactly like a clean
    // runApply would, just without redoing the real work.
    const collection = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!collection) return { ok: false, reason: 'collection-not-found' };
    // Vortex Bridge already confirmed reachable just above -- go straight to it, no state.v2 fallback
    // needed here (unlike reviewUpdateCoreUncached, which can run with Vortex closed).
    const nexusInfo = await resolveNexusInfoViaBridge([collectionModId]);
    const info = (nexusInfo && nexusInfo[collectionModId]) || {};
    if (!info.collectionSlug) return { ok: false, reason: 'no-collection-slug' };

    let newCollectionJsonRaw;
    try {
        newCollectionJsonRaw = await fetchPristineCollectionJson(info.collectionSlug, cached.newRevisionNumber, collectionModId, downloads);
    } catch (e) {
        console.error(`[update-collection-v2-runner] quickVerifyAndFinalize couldn't fetch the pristine revision: ${e.message}`);
        return { ok: false, reason: 'fetch-failed' };
    }

    try {
        const collectionJsonPath = collection.collectionJsonPath;
        const currentRaw = fs.readFileSync(collectionJsonPath, 'utf8');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(getUcv2TrackingDir(collectionModId), `pre-update-${stamp}.json`), currentRaw);
        fs.writeFileSync(collectionJsonPath, newCollectionJsonRaw);
    } catch (e) {
        console.error(`[update-collection-v2-runner] quickVerifyAndFinalize couldn't replace local collection.json: ${e.message}`);
        return { ok: false, reason: 'write-failed' };
    }
    try {
        closeUpdateRecord(collectionModId, {
            deployPending: deployed ? false : 'keep',
            extra: {
                revisionApplied: cached.newRevisionNumber, appliedAt: new Date().toISOString(),
                // The removals that had not finished are confirmed gone by the check above.
                changeRecords: changeRecords.markRemovalsFinished((readApplyStatus(collectionModId) || {}).changeRecords, [...failedRemovedNames]),
                acknowledgedDependencies: [...readSavedDependencyKeys(collectionModId)],
            },
        });
    } catch (e) {
        console.error(`[update-collection-v2-runner] quickVerifyAndFinalize couldn't write the apply-status record: ${e.message}`);
        return { ok: false, reason: 'status-write-failed' };
    }
    return { ok: true };
}

// The new revision's own author-written collection rules, applied against a FRESH live mod read --
// shared by runApply's own real first-time run and retryModRules below. See runApply's own call
// site (further down) for why a fresh read (not the pre-apply one) is required, and why it's
// wrapped in withBridgeRetry.
async function applyModRulesFresh(modRules, onProgress = () => {}, ruleContext = null, leftAlone = (ruleContext && ruleContext.leftAlone) || []) {
    // No total exists for this read (one big answer at the end), so the bar is the indeterminate one.
    onProgress({ type: 'phase', message: RULES_READING_TEXT, indeterminate: true });
    // withBridgeRetry (2026-08-23), widened to END_OF_APPLY_RETRY_OPTIONS (2026-08-27) -- this was
    // a single, un-retried call, unlike most other Vortex Bridge reads in this file. Real gap: Vortex's own
    // renderer can genuinely still be busy finishing per-mod deploy work from the Updated/Added
    // loops just above when this fires (or, for a retry, from whatever the director was just doing
    // in Vortex), and a real ~46MB /mods payload competing with that can plausibly miss
    // MODS_TIMEOUT_MS (5s) -- confirmed live, director's own report ("Couldn't re-read Vortex's live
    // mod list..."), TWICE now: the original standard-budget gap, and again under the standard
    // budget even after that fix, this time a real ~10-minute block. See END_OF_APPLY_RETRY_OPTIONS'
    // own header comment for the full reasoning on the widened budget.
    const freshData = await withBridgeRetry(() => timedGetAllMods('applyModRulesFresh'), END_OF_APPLY_RETRY_OPTIONS);
    if (!freshData) {
        return { modsChanged: [], totalRulesWritten: 0, unresolvedCount: 0, error: "Couldn't re-read Vortex's live mod list to apply this revision's own collection rules." };
    }
    const freshMatcher = buildRulesMatcher(freshData.mods, leftAlone);
    let ruleStats = null;
    if (ruleContext) {
        const touchedIds = new Set((ruleContext.touchedSources || []).map((s) => resolveLiveModId(freshMatcher, s)).filter(Boolean));
        ruleStats = continueCheck.computeRuleStats({
            modRules: modRules.filter((r) => rulesGen.CONFLICT_RULE_TYPES.includes(r.type)),
            previousKeys: ruleContext.previousRuleKeys, touchedIds, resolve: (src) => resolveLiveModId(freshMatcher, src),
        });
    }
    return applyCollectionModRules(modRules, freshMatcher, freshData.mods, onProgress, ruleStats);
}

// Is this collection rule one for exactly this file? A rule naming a Nexus file is judged by that file alone (a shared
// collection tag does not make it another file's rule); one that names none, by its file hash or tag.
function isRuleOfFile(rule, source) {
    const ref = (rule && rule.reference) || null;
    if (!ref || !source) return false;
    if (ref.repo && ref.repo.modId != null && ref.repo.fileId != null && source.modId && source.fileId) {
        return String(ref.repo.modId) === String(source.modId) && String(ref.repo.fileId) === String(source.fileId);
    }
    return ignoreMatch.namesFile(rule, source) || (!!source.tag && ref.tag === source.tag);
}

// Strips a removed mod's own stale membership rule off the COLLECTION mod's own live `rules` array --
// shared by runApply's own real first-time run and retryMembershipCleanup below. See runApply's own
// call site (further down) for the full real-Vortex-source reasoning on why this exists at all.
// `listed`: the sources the new revision still lists. A rule that is also one of theirs is never removed.
async function cleanupRemovedMembershipRules(collectionModId, removed, removedResults, onProgress = () => {}, listed = []) {
    const eligibleForCleanup = removedResults.filter((r) => r.ok === true && (r.action === 'removed' || r.action === 'already-removed'));
    if (eligibleForCleanup.length === 0) return { ok: true, count: 0, error: null };
    const removedSourceByNameForRules = new Map(removed.map((m) => [m.name, m.source]));
    try {
        // Widened to END_OF_APPLY_RETRY_OPTIONS (2026-08-27, real live gap found the SAME session
        // this function's own original bug -- "Vortex didn't confirm every membership-rule removal"
        // -- was fixed) -- this call was still a bare, completely un-retried read, the exact
        // opposite of the "give end-of-apply reads real breathing room" fix applied everywhere else
        // in this file. This runs AFTER the Added loop's own heavy real work, structurally the same
        // "Vortex might still be catching up" race as applyModRulesFresh/applyCollectionModRules.
        const liveRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!liveRules) return { ok: false, count: 0, error: "Couldn't read the collection's own live rules." };

        // Resolve which removed mods actually still have a real stale rule to strip -- pure, no I/O.
        // Matches EITHER membership rule type (2026-09-01, director-caught real bug, live-confirmed):
        // buildCollectionMembershipRule writes 'requires' for a required member but 'recommends' for
        // an OPTIONAL one (mod.optional ? 'recommends' : 'requires') -- this was hardcoded to
        // 'requires' only, so a removed OPTIONAL mod's stale rule was never found here and never
        // stripped, leaving a permanent phantom "recommends" entry pointing at a mod no longer
        // installed.
        // EVERY rule of the removed file goes, not only the first: a second one that differs (the other type, another
        // version match) is not "the same rule" to Vortex, so it used to stay behind.
        const members = liveRules.filter((rl) => (rl.type === 'requires' || rl.type === 'recommends') && rl.reference
            && !listed.some((source) => isRuleOfFile(rl, source)));
        const toStrip = []; // {source, rules}
        const claimed = new Set();
        for (const r of eligibleForCleanup) {
            const source = removedSourceByNameForRules.get(r.name);
            if (!source) continue;
            const rules = members.filter((rl) => !claimed.has(rl) && isRuleOfFile(rl, source));
            rules.forEach((rl) => claimed.add(rl));
            if (rules.length === 0) continue; // no stale rule found on the collection -- nothing to strip
            toStrip.push({ source, rules });
        }
        // Logged (2026-09-01) -- this exact "found nothing to strip" path is what silently hid
        // today's real Bittercup bug for weeks: a stale rule of the WRONG type never showed up here
        // as an error, it just quietly never got stripped. Naming every mod checked (not just the
        // ones with something to strip) means a future recurrence is visible on inspection instead
        // of requiring a live API forensic session to rediscover.
        console.log(`[update-collection-v2-runner] cleanupRemovedMembershipRules: ${eligibleForCleanup.length} removed mod(s) checked, ${toStrip.length} had a stale membership rule to strip.`
            + (toStrip.length > 0 ? ` Stripping: ${toStrip.map((t) => `${t.source.modId}/${t.source.fileId} (${t.rules.map((x) => x.type).join('+')})`).join(', ')}` : ''));
        if (toStrip.length === 0) return { ok: true, count: 0, error: null };

        // Batched (2026-08-28, director-caught real gap, live-confirmed on a 39-removed-mod apply):
        // this used to be one applyRuleChange HTTP round trip PER removed mod, each with its own full
        // END_OF_APPLY_RETRY_OPTIONS budget (up to 8 attempts x 15s = ~2.5 minutes worst case) -- a
        // busy/slow Vortex compounds that to well over half an hour across a real 39-mod removal, even
        // with the 2-consecutive-failure circuit breaker below never tripping (each individual call
        // was eventually succeeding, just slowly, so consecutiveFailures kept resetting to 0). Matches
        // the SAME excess-round-trip fix the Added-mod registration loop already got on 2026-08-27
        // (applyRuleChangesBatch) -- vortex-bridge's own version dispatches every rule
        // removal in one Redux pass per HTTP request, real Vortex source (collections/index.ts,
        // collectionCreate.ts, InstallDriver.ts) never does this one-call-per-mod either. The old
        // per-mod circuit breaker is gone -- there's only one call left to retry now, not 39.
        // Written in small chunks (2026-10-23) so the apply screen can say "N of M" from real counts and
        // no single call has to fit a long list into one timeout -- see writeRuleBatchesChunked.
        // Where a rule that stays is "the same rule" to Vortex as one that goes, that write adds it back.
        const items = collectionRulesAudit.removalItems(collectionModId, [...claimed], liveRules.filter((rl) => !claimed.has(rl)));
        const results = await writeRuleBatchesChunked(items, RULES_PROGRESS_REMOVED, onProgress);
        if (Array.isArray(results) && results.length === items.length && results.every((x) => x.ok === true)) {
            return { ok: true, count: toStrip.length, error: null };
        }

        // The batch call itself didn't confirm -- same verify-after-retry fallback every other real
        // write in this file already uses (Vortex's own dispatch runs synchronously and can complete
        // before the HTTP response makes it back, so a lost response doesn't necessarily mean a lost
        // write). ONE fresh rules read here, checked against every mod locally -- a per-mod re-fetch
        // would reintroduce the exact excess-round-trip problem this rewrite exists to fix.
        const freshRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!freshRules) {
            return { ok: false, count: 0, error: "Vortex didn't confirm every membership-rule removal -- the collection may still list a removed mod as a member." };
        }
        let count = 0;
        let allOk = true;
        const stillThere = (rule) => !items.some((i) => i.add && collectionRulesAudit.vortexSameRule(i.add, rule))
            && freshRules.some((rl) => collectionRulesAudit.vortexSameRule(rl, rule));
        for (const { rules } of toStrip) {
            if (!rules.some(stillThere)) count += 1; else allOk = false;
        }
        return {
            ok: allOk, count,
            error: allOk ? null : "Vortex didn't confirm every membership-rule removal -- the collection may still list a removed mod as a member.",
        };
    } catch (e) {
        return { ok: false, count: 0, error: e.message };
    }
}

// Refreshes the COLLECTION mod's own membership rule for every Updated mod that actually succeeded
// this apply (2026-08-28, real live-confirmed gap) -- the Added-mod loop already keeps a member's
// rule in sync at install time (buildCollectionMembershipRule, applied via applyRuleChangesBatch);
// the Updated loop never did the equivalent. Real consequence, confirmed live: Update Collection
// v2's own Updated loop correctly re-extracts a mod's files and refreshes its OWN attributes
// (fileMD5/version/etc via setModAttributes), but the COLLECTION's `requires` rule for that mod is a
// SEPARATE piece of state pinned to the OLD revision's fileMD5/tag/version -- and Vortex's own
// Collections page ("Mods" tab, Download pending/Install) resolves membership by matching a rule's
// CONTENT identity (installSession/itemRows.ts's persistentRow: tag -> fileMD5 -> findModByRef),
// never the live mod's current attributes directly. Left stale, an Updated mod that genuinely
// succeeded still shows "Download pending" there forever (confirmed live 2026-08-28: MP_Melony.7z, a
// bundle mod, and Pandora XPMSE Behavior Patch, a Nexus mod -- both re-extracted and enabled
// correctly, both still "Download pending" on that page afterward). Note this is independent of the
// MAIN Mods table's own "Collection" column, which matches by the rule's raw `reference.id` instead
// (generateCollectionMap) -- that stays correct regardless, since `id` doesn't depend on content and
// this apply never touches it, which is why that column alone can't be trusted to catch this gap.
//
// Same batched remove+add shape cleanupRemovedMembershipRules above already established (one
// applyRuleChangesBatch call for the whole set, not one applyRuleChange per mod) -- a single item can
// carry BOTH remove and add (vortex-bridge's own /rules/apply(-batch) dispatches whichever
// of the two are present on that item), so this replaces each Updated mod's stale rule in one
// dispatch per mod, still one HTTP round trip for the whole batch.
async function refreshUpdatedMembershipRules(collectionModId, updated, updatedResults, effectiveNewByOld, onProgress = () => {}) {
    const eligible = [];
    for (let i = 0; i < updated.length; i += 1) {
        if (updatedResults[i] && updatedResults[i].ok === true) eligible.push(updated[i]);
    }
    if (eligible.length === 0) return { ok: true, count: 0, error: null };
    try {
        const liveRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!liveRules) return { ok: false, count: 0, error: "Couldn't read the collection's own live rules." };

        // Resolve pure, no I/O -- old rule to remove (matched against the PRE-update identity, same
        // makeIdentityMatcher/ruleReferenceIdentity pairing cleanupRemovedMembershipRules already
        // uses) plus the fresh rule to add (built from whatever this apply actually extracted --
        // effectiveNewByOld so a FOMOD-resolved fresh pick is what gets recorded, same convention the
        // Updated loop's own collection.json merge already follows).
        // Matches EITHER membership rule type (2026-09-01, director-caught real bug, live-confirmed
        // live: a real optional mod -- "Anniversary Edition Upgrade - Bittercup - Tweaks and
        // Enhancements" -- updated from 1.5 to 1.5.1, but this lookup was hardcoded to 'requires'
        // only, so the OLD 'recommends' rule (buildCollectionMembershipRule writes 'recommends' for
        // any mod.optional member) was never found/removed here. Vortex's own Collections page then
        // considered BOTH the old and new file legitimate members, and both stayed installed and
        // enabled side by side -- the real duplicate-install root cause, not a Vortex quirk. Content
        // identity (oldMatcher) already pins the specific old file precisely, so widening the type
        // check can't cause a false match against some other mod's rule.
        const plans = eligible.map((u) => {
            const oldMatcher = syncLib.makeIdentityMatcher([u.old.source]);
            // For your own copy only a rule naming that very file counts, and never the ignore of another file (a shared
            // tag would otherwise carry its ignore flag over to the new file).
            const oldRule = liveRules.find((rl) => (rl.type === 'requires' || rl.type === 'recommends') && (u.ownCopy
                ? !isPlayersIgnore(rl) && ignoreMatch.namesFile(rl, u.old.source)
                : oldMatcher(syncLib.ruleReferenceIdentity(rl))));
            const effectiveNewMod = effectiveNewByOld.get(u.old) || u.new;
            // Only the player's own ignore is carried over. Vortex's flag on an optional rule is dropped: the mod is installed.
            const newRule = buildCollectionMembershipRule(effectiveNewMod, effectiveNewMod, { ignored: isPlayersIgnore(oldRule) });
            // A "not picked" rule already naming the new file would leave the installed mod flagged: it is replaced too.
            const flagged = liveRules.filter((rl) => rl !== oldRule && isNotPicked(rl) && ignoreMatch.namesFile(rl, effectiveNewMod.source));
            const going = oldRule ? [oldRule, ...flagged] : flagged;
            return { going, add: newRule };
        });
        // One write per mod puts the new rule in; the other old ones go after it, and none of those may take a new rule
        // with it (Vortex removes every rule with the same type and reference, whatever its ignore flag says).
        const items = plans.map(({ going, add }) => collectionRulesAudit.replacementItems(collectionModId, going.slice(0, 1), add)[0]);
        const newRules = plans.map((p) => p.add);
        const extras = collectionRulesAudit.removalItems(collectionModId, plans.flatMap((p) => p.going.slice(1)), newRules);
        // Logged (2026-09-01) -- names any item with NO oldRule found (add-only, nothing removed):
        // that's exactly the silent shape today's real Bittercup bug took before the fix above --
        // the new rule got added correctly every time, only the OLD one's removal quietly never
        // happened. Visible here now instead of requiring a live rules diff to notice.
        const addOnly = items.filter((it) => !it.remove);
        console.log(`[update-collection-v2-runner] refreshUpdatedMembershipRules: ${items.length} updated mod(s) refreshed, ${addOnly.length} had no old rule found to remove (add-only).`
            + (addOnly.length > 0 ? ` Add-only: ${addOnly.map((it) => `${it.add.reference.repo?.modId}/${it.add.reference.repo?.fileId} (${it.add.type})`).join(', ')}` : ''));
        const writes = [...items, ...extras];
        const results = await writeRuleBatchesChunked(writes, RULES_PROGRESS_UPDATED, onProgress);
        if (Array.isArray(results) && results.length === writes.length && results.every((x) => x.ok === true)) {
            return { ok: true, count: items.length, error: null };
        }

        // Same verify-after-retry fallback every other real write in this file uses -- a lost response
        // doesn't necessarily mean a lost write (Vortex's own dispatch runs synchronously). One fresh
        // rules read, checked locally against every mod, not a per-mod re-fetch.
        const freshRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!freshRules) {
            return { ok: false, count: 0, error: "Vortex didn't confirm the collection's own membership rules were refreshed -- some updated mods may still show as needing install there." };
        }
        let count = 0;
        let allOk = true;
        for (const { add } of items) {
            const newMatcher = syncLib.makeIdentityMatcher([{ md5: add.reference.fileMD5, tag: add.reference.tag, modId: add.reference.repo?.modId, fileId: add.reference.repo?.fileId }]);
            // Checks against add.type itself (2026-09-01, same real bug as above) rather than a
            // hardcoded 'requires' -- an optional mod's own newly-written rule is 'recommends', so the
            // old hardcoded check would report "not confirmed" here even when the write genuinely
            // succeeded, a false-negative error on top of the missed cleanup above.
            const nowPresent = freshRules.some((rl) => rl.type === add.type && newMatcher(syncLib.ruleReferenceIdentity(rl)));
            if (nowPresent) count += 1; else allOk = false;
        }
        return {
            ok: allOk, count,
            error: allOk ? null : "Vortex didn't confirm the collection's own membership rules were refreshed -- some updated mods may still show as needing install there.",
        };
    } catch (e) {
        return { ok: false, count: 0, error: e.message };
    }
}

// After an apply, a mod ignored on an older file stays ignored the way Vortex does it: the collection's rule names the
// listed file and carries `ignored: true`. Reads the rules now; only moves a rule that is still there and still ignored.
async function keepIgnoredRules(collectionModId, carries, onProgress = () => {}) {
    if (!carries || carries.length === 0) return { ok: true, count: 0, moved: [], error: null };
    const failed = (moved = []) => ({ ok: false, count: 0, moved, error: IGNORE_NOT_SAVED_MESSAGE });
    try {
        const liveRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!liveRules) return failed();
        const { items, done } = ignoreMatch.planCarry({
            collectionModId, liveRules, carries, buildRule: (m) => buildCollectionMembershipRule(m, m, { ignored: true }),
        });
        console.log(`[update-collection-v2-runner] keepIgnoredRules: ${done.length} ignored rule(s) move to the listed file${done.length ? `: ${done.map((d) => d.name).join(' | ')}` : ''}`);
        if (items.length === 0) return { ok: true, count: 0, moved: done, error: null };
        const results = await writeRuleBatchesChunked(items, RULES_PROGRESS_UPDATED, onProgress);
        if (Array.isArray(results) && results.length === items.length && results.every((x) => x.ok === true)) {
            return { ok: true, count: done.length, moved: done, error: null };
        }
        const fresh = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        return fresh && ignoreMatch.carryConfirmed(fresh, carries, done) ? { ok: true, count: done.length, moved: done, error: null } : failed(done);
    } catch (e) {
        console.error(`[update-collection-v2-runner] keepIgnoredRules: ${e.message}`);
        return failed();
    }
}

// After your own copy was moved to the listed file (or was the listed file all along), the ignore left from an older
// file is removed, so nothing shows the mod as ignored; the listed file gets a normal rule if it has none. Only for a
// listed file that is installed now, and only a rule that is still there and still ignored.
async function dropReplacedIgnores(collectionModId, replaced, onProgress = () => {}) {
    if (!replaced || replaced.length === 0) return { ok: true, count: 0, dropped: [], error: null };
    const failed = (count = null) => ({ ok: false, count: 0, dropped: [], error: replacedIgnoreNotSavedMessage(count) });
    const modsIn = (list) => new Set(list.map((d) => d.name)).size;
    try {
        const data = await withBridgeRetry(() => timedGetAllMods('dropReplacedIgnores'), END_OF_APPLY_RETRY_OPTIONS);
        const liveRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        if (!data || !liveRules) return failed();
        const matcher = buildLiveIdentityIndex(data.mods);
        const adds = [];
        const dropped = [];
        for (const { mod, rules } of replaced) {
            if (!resolveLiveModId(matcher, mod.source)) continue; // the update did not happen: the ignore stays
            const stale = liveRules.filter((r) => r.ignored === true && rules.some((o) => ignoreMatch.sameSavedRule(o, r))
                && !dropped.some((d) => ignoreMatch.sameSavedRule(d.rule, r)));
            if (!stale.length) continue;
            for (const r of stale) dropped.push({ name: mod.name, rule: r });
            const hasNormal = liveRules.some((r) => (r.type === 'requires' || r.type === 'recommends') && r.ignored !== true && ignoreMatch.namesFile(r, mod.source));
            if (!hasNormal) adds.push(buildCollectionMembershipRule(mod, mod));
        }
        // A normal rule can be "the same rule" to Vortex as the old ignore (only the flag differs), so removing the
        // ignore takes both: that write adds the normal one back.
        const going = dropped.map((d) => d.rule);
        const staying = [...adds, ...liveRules.filter((r) => !going.includes(r))];
        const removals = collectionRulesAudit.removalItems(collectionModId, going, staying);
        const items = [...removals, ...adds.filter((a) => !removals.some((i) => i.add === a)).map((add) => ({ modId: collectionModId, add }))];
        if (items.length === 0) return { ok: true, count: 0, dropped: [], error: null };
        console.log(`[update-collection-v2-runner] dropReplacedIgnores: removing ${dropped.length} old ignore rule(s): ${dropped.map((d) => d.name).join(' | ')}`);
        const results = await writeRuleBatchesChunked(items, RULES_PROGRESS_UPDATED, onProgress);
        if (Array.isArray(results) && results.length === items.length && results.every((x) => x.ok === true)) {
            return { ok: true, count: dropped.length, dropped, error: null };
        }
        const fresh = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
        const gone = fresh && !dropped.some((d) => fresh.some((r) => r.ignored === true && ignoreMatch.sameSavedRule(r, d.rule)));
        if (gone) return { ok: true, count: dropped.length, dropped, error: null };
        // The mods not confirmed: those still showing an old entry, or every one written when Vortex did not answer.
        return failed(modsIn(fresh ? dropped.filter((d) => fresh.some((r) => r.ignored === true && ignoreMatch.sameSavedRule(r, d.rule))) : dropped));
    } catch (e) {
        console.error(`[update-collection-v2-runner] dropReplacedIgnores: ${e.message}`);
        return failed();
    }
}

// ---- Tidying the collection's rules against the collection.json (2026-11-24; lib/collection-rules-audit.js) ----
// On-screen words for this feature (to be run through a Gemini pass).
const RULE_TIDY_PROGRESS = "Tidying the collection's rules";
const RULE_TIDY_NOT_READ = "Couldn't read Vortex's rules, so nothing was changed.";
const RULE_TIDY_NOT_SAVED = "Vortex didn't apply all of the rule changes. Use \"Check this collection's rules\" to try again.";
const RULE_TIDY_MAX_LINES = 300;

// What goes to the page: counts and one line per change, never the raw rules.
function summarizeRuleAudit(audit) {
    const line = (kind) => (x) => ({ kind, name: x.name, version: x.version || '', mod: x.mod || null, why: x.why });
    return {
        repeated: audit.counts.repeated, old: audit.counts.old, repointed: audit.counts.repointed, kept: audit.counts.kept,
        lines: [...audit.repeats.map(line('repeat')), ...audit.old.map(line('old')), ...audit.repoints.map(line('repoint'))].slice(0, RULE_TIDY_MAX_LINES),
        keptLines: audit.kept.slice(0, RULE_TIDY_MAX_LINES).map(line('kept')),
        total: audit.counts.repeated + audit.counts.old + audit.counts.repointed,
    };
}

// Read only: what would be cleaned up, from the live mod list and the new collection.json's mods. Never throws.
function previewRuleTidy(collectionModId, liveMods, wantedMods) {
    try {
        const audit = collectionRulesAudit.auditCollectionRules({ collectionModId, mods: liveMods, wantedMods });
        return audit.ok ? summarizeRuleAudit(audit) : null;
    } catch (e) {
        console.warn(`[update-collection-v2-runner] previewRuleTidy: ${e.message}`);
        return null;
    }
}

// One rule change as text, to compare a fresh check with the one the person was shown.
const stableJson = (v) => (Array.isArray(v) ? `[${v.map(stableJson).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`
        : JSON.stringify(v === undefined ? null : v));
const ruleItemKey = (item) => stableJson([item.modId, item.remove || null, item.add || null]);

// Does Vortex's mod list show every planned change: removed rules gone, added or put-back rules there?
function ruleItemsLanded(mods, items) {
    const rulesOf = (id) => (mods[id] && Array.isArray(mods[id].rules) ? mods[id].rules : []);
    const same = collectionRulesAudit.vortexSameRule;
    return items.every(({ modId, remove, add }) => {
        const rules = rulesOf(modId);
        if (add && !rules.some((r) => same(r, add) && !!r.ignored === !!add.ignored)) return false;
        if (!remove) return true;
        if (add && same(remove, add)) return rules.filter((r) => same(r, add)).length === 1;
        return !rules.some((r) => same(r, remove));
    });
}

// Reads Vortex now, checks the collection's rules against `wantedMods`, and (apply:true) writes the changes in batches.
// `listed` (the button's own clean): the change keys of the check the person was shown. A change that was not in it means
// nothing is written and the new list comes back (`changed`). The result is only "done" when a fresh read shows it.
// Returns {ok, applied, summary, error, itemKeys}. Bridge unreachable = nothing changed and one plain line.
async function tidyCollectionRules({ collectionModId, wantedMods, supersede = [], apply, listed = null, onProgress = () => {} }) {
    let data = null;
    try { data = await withBridgeRetry(() => timedGetAllMods('ruleTidy'), END_OF_APPLY_RETRY_OPTIONS); } catch { data = null; }
    if (!data || !data.mods) return { ok: false, applied: false, summary: null, error: RULE_TIDY_NOT_READ };
    let audit;
    try { audit = collectionRulesAudit.auditCollectionRules({ collectionModId, mods: data.mods, wantedMods, supersede }); } catch (e) { return { ok: false, applied: false, summary: null, error: e.message }; }
    if (!audit.ok) return { ok: false, applied: false, summary: null, error: audit.error };
    const summary = summarizeRuleAudit(audit);
    const itemKeys = audit.items.map(ruleItemKey);
    if (!apply || audit.items.length === 0) return { ok: true, applied: false, summary, error: null, itemKeys };
    if (listed && !itemKeys.every((k) => listed.has(k))) return { ok: true, applied: false, changed: true, summary, error: null, itemKeys };
    const notSaved = { ok: false, applied: false, summary, error: RULE_TIDY_NOT_SAVED };
    try {
        const results = await writeRuleBatchesChunked(audit.items, RULE_TIDY_PROGRESS, onProgress);
        const allOk = Array.isArray(results) && results.length === audit.items.length && results.every((x) => x.ok === true);
        // A lost answer is not a lost write, and a "yes" from the Bridge only means it took the request: read once more.
        const fresh = await withBridgeRetry(() => timedGetAllMods('ruleTidy-verify'), END_OF_APPLY_RETRY_OPTIONS);
        const landed = fresh && fresh.mods ? ruleItemsLanded(fresh.mods, audit.items) : allOk;
        return landed ? { ok: true, applied: true, summary, error: null } : notSaved;
    } catch (e) {
        return notSaved;
    }
}

// What each collection's last check listed: "Clean up the rules" may only write that.
const listedRuleChecks = new Map(); // collectionModId -> { checkId, keys }
let ruleCheckCount = 0;

// The "Check this collection's rules" action: against the installed revision's collection.json (the one in staging).
// A check answers with a checkId; the clean hands it back. Without a matching one, or when Vortex now needs a change
// the check did not list, nothing is written and the new list is returned (changed: true).
async function checkCollectionRules({ collectionModId, staging, apply, checkId = null, onProgress = () => {} }) {
    let wantedMods;
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(staging, collectionModId, 'collection.json'), 'utf8'));
        wantedMods = raw.mods || [];
    } catch (e) {
        return { ok: false, applied: false, summary: null, error: "Couldn't read this collection's own list of mods." };
    }
    const shown = listedRuleChecks.get(collectionModId);
    const listed = apply ? (shown && shown.checkId === checkId ? shown.keys : new Set()) : null;
    const { itemKeys, ...out } = await tidyCollectionRules({ collectionModId, wantedMods, apply: !!apply, listed, onProgress });
    // A list is good for one clean. A failed or changed run needs the new list pressed again.
    if (apply) listedRuleChecks.delete(collectionModId);
    if (itemKeys && !out.applied) {
        ruleCheckCount += 1;
        const id = `rules-${Date.now()}-${ruleCheckCount}`;
        listedRuleChecks.set(collectionModId, { checkId: id, keys: new Set(itemKeys) });
        out.checkId = id;
    }
    return out;
}

// Advances the COLLECTION mod's own revisionNumber/version/newestVersion(/revisionId) attributes --
// shared by runApply's own real first-time run and retryCollectionAttributes below. See runApply's
// own call site (further down) for the full real-Vortex-source reasoning on why this exists at all.
// newCollectionName (2026-10-24): the collection's current Nexus name, written as customFileName in this same call
// (the one attribute Vortex's own install writes the name into). null/empty = no name write.
async function updateCollectionAttributes(collectionModId, newRevisionNumber, newRevisionId, newCollectionName = null) {
    try {
        const newRevisionStr = String(newRevisionNumber);
        // Widened to END_OF_APPLY_RETRY_OPTIONS + verify-after-retry fallback (2026-08-28) -- same
        // real gap as cleanupRemovedMembershipRules' own write just above: this runs in the exact
        // same "Vortex might still be genuinely busy" window (confirmed live -- a 28s+ unresponsive
        // /health check during this same apply's finalize stage), but was left on the short default
        // budget with no fallback. Live-confirmed false negative, director's own words: "it shows the
        // collection installed and enabled... Vortex did it's thing slowly but we show errors."
        let ok = await withBridgeRetry(() => bridgeClient.setModAttributes(collectionModId, {
            revisionNumber: newRevisionNumber,
            version: newRevisionStr,
            newestVersion: newRevisionStr,
            ...(newRevisionId != null ? { revisionId: newRevisionId } : {}),
            ...(typeof newCollectionName === 'string' && newCollectionName.trim() ? { customFileName: newCollectionName.trim() } : {}),
        }), END_OF_APPLY_RETRY_OPTIONS);
        if (!ok) {
            const data = await withBridgeRetry(() => timedGetAllMods('updateCollectionAttributes-fallback'));
            const liveAttrs = data && data.mods[collectionModId] && data.mods[collectionModId].attributes;
            ok = !!liveAttrs && String(liveAttrs.revisionNumber) === newRevisionStr;
        }
        return {
            ok,
            error: ok ? null : "Vortex didn't confirm the write -- the next Check for Updates (and Vortex's own native Update prompt) may still show this same revision as available.",
        };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

// ---- The download links, confirmed from a read (2026-11-28; lib/ucv2-archive-link.js reconcileArchiveLinks) ----
// On-screen words (approved 2026-11-29, design/mockup-download-link-words.html).
const LINK_CHECK_PHASE_TEXT = 'Checking that each mod points to its new download in Vortex…';
const LINK_UNCONFIRMED_TEXT = 'Vortex may still list this mod twice. Press Continue Update to finish it.';
const linkTiming = { pauseMs: 3000, read: null }; // an object so tests can shorten it

// What one mod should end up as. details: the attributes to confirm too, when their write was not answered.
function linkWant({ vortexModId, mod, archiveId, previous, details }) {
    const s = (mod && mod.source) || {};
    return {
        vortexModId, name: mod.name, archiveId: archiveId || null, previous: previous || null,
        md5: s.type === 'bundle' ? null : s.md5 || null, nexusModId: s.modId ?? null, fileId: s.type === 'bundle' ? null : s.fileId ?? null,
        details: details || null,
    };
}
// The pass with this file's patience: every read has a bounded number of tries and a pause between them.
function reconcileLinks(wants, downloadsDir, onProgress = () => {}) {
    if (!wants.length) return Promise.resolve([]);
    onProgress({ type: 'phase', message: LINK_CHECK_PHASE_TEXT, indeterminate: true });
    return archiveLink.reconcileArchiveLinks(bridgeClient, wants, {
        downloadsDir, pauseMs: linkTiming.pauseMs, hold: () => holdWhileBusy(onProgress),
        read: linkTiming.read || ((fn) => withBridgeRetry(fn, END_OF_APPLY_RETRY_OPTIONS)),
    });
}
// What Continue Update needs to finish one after a restart.
function linkUnfinishedItem(r) {
    const { vortexModId, md5, nexusModId, fileId, details } = r.want;
    return { kind: 'link', name: r.name, source: null, error: null, link: { vortexModId, name: r.name, archiveId: r.archiveId || r.want.archiveId || null, previous: r.previous || null, md5, nexusModId, fileId, details } };
}
// The saved links still open, as entries of the "Link its new download" group (the existing way to finish one), added
// to the ones the live read found by itself.
function withPendingLinks(groups, items, modsData) {
    const strays = (groups.strayArchives || []).slice();
    for (const item of items || []) {
        const l = item.kind === 'link' ? item.link : null;
        if (!l || !l.archiveId || !modsData.mods[l.vortexModId] || strays.some((s) => s.vortexModId === l.vortexModId)) continue;
        strays.push({
            vortexModId: l.vortexModId, name: l.name, version: (modsData.mods[l.vortexModId].attributes || {}).version ?? null,
            current: modsData.mods[l.vortexModId].archiveId || l.previous || null, target: l.archiveId,
            downloads: [{ id: l.archiveId, installedMarked: false, md5Match: true, md5: l.md5 }],
        });
    }
    return { ...groups, strayArchives: strays };
}
// A Retry's own unfinished link goes on the saved list, so Continue Update finds it after a restart too.
function saveUnfinishedLinks(collectionModId, results) {
    try {
        const record = readApplyStatus(collectionModId);
        if (!record) return;
        const ids = new Set(results.map((r) => r.vortexModId));
        const kept = (record.unfinished || []).filter((i) => !(i.kind === 'link' && i.link && ids.has(i.link.vortexModId)));
        const unfinished = [...kept, ...results.filter((r) => r.state === 'unconfirmed').map(linkUnfinishedItem)];
        const next = { ...record, unfinished, ...(results.some((r) => r.state === 'unconfirmed') ? { cleanApply: false, continueDone: false } : {}) };
        fs.writeFileSync(path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json'), JSON.stringify(next, null, 2));
    } catch (e) {
        console.error(`[update-collection-v2-runner] could not save the unfinished download link: ${e.message}`);
    }
}

// Retry #1: re-runs this revision's own author-written collection rules against a fresh live read.
async function retryModRules({ collectionModId }) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached) throw retryDataExpiredError();
    if (!cached.modRules || cached.modRules.length === 0) return { modsChanged: [], totalRulesWritten: 0, unresolvedCount: 0 };
    return applyModRulesFresh(cached.modRules, undefined, null, cached.leftAlone || []);
}

// Retry #2: re-runs the collection mod's own revisionNumber/version/newestVersion/revisionId write.
async function retryCollectionAttributes({ collectionModId }) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached) throw retryDataExpiredError();
    return updateCollectionAttributes(collectionModId, cached.newRevisionNumber, cached.newRevisionId, cached.newCollectionName);
}

// Retry #3: re-runs the removed-mods membership-rule cleanup against the ORIGINAL apply's own
// removed/removedResults (not a fresh review -- see applyRetryCache's own header comment for why a
// fresh review can't stand in for this one specifically).
async function retryMembershipCleanup({ collectionModId }) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached) throw retryDataExpiredError();
    return cleanupRemovedMembershipRules(collectionModId, cached.removed, cached.removedResults, undefined, cached.listedSources);
}

// Retry #5 (2026-08-28): re-runs the Updated-mods membership-rule refresh (refreshUpdatedMembershipRules'
// own header comment has the full real reasoning) against the ORIGINAL apply's own updated/
// updatedResults/effectiveNewByOld -- same "cached, not re-reviewed" reasoning retryMembershipCleanup
// above already documents (a fresh review's own `updated` bucket can miss a mod whose extraction
// already succeeded this apply, if something else about it changed since).
async function retryUpdatedMembershipRefresh({ collectionModId }) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached) throw retryDataExpiredError();
    const refreshed = await refreshUpdatedMembershipRules(collectionModId, cached.updated, cached.updatedResults, cached.effectiveNewByOld);
    const kept = await keepIgnoredRules(collectionModId, cached.ignoredCarry);
    const replaced = await dropReplacedIgnores(collectionModId, cached.replacedIgnores);
    return withIgnoredKept(withIgnoredKept(refreshed, kept), replaced);
}

// One result for the "collection membership" line: a failure of either part shows (and Retry runs both).
function withIgnoredKept(refreshed, kept) {
    return refreshed.ok !== false && kept.ok === false ? { ...refreshed, ok: false, error: kept.error } : refreshed;
}

// Continue Update's first step (2026-10-23): saves, by itself, every dependency warning the apply could not
// save (a busy Vortex timed the write out), then -- when none is left -- finishes the update the same way
// the after-deploy check does. The person has nothing to fix for these, so this must not be a dead end.
// Returns { pending, pendingNames, resolvedNames, finalized, reason }. `reason: 'no-cached-data'` (the server
// restarted, or an hour passed) tells the page to fall back to the normal Continue Update review.
async function finishPendingDependencyAcks(collectionModId, staging, downloads) {
    return withBridgeSession('Continue Update (dependency warnings)', async () => {
        const result = await finishPendingDependencyAcksUnpaced(collectionModId, staging, downloads);
        saveBridgeStatsToRecord(collectionModId, 'Continue Update (dependency warnings)');
        return result;
    });
}
async function finishPendingDependencyAcksUnpaced(collectionModId, staging, downloads) {
    const cached = getApplyRetryData(collectionModId);
    if (!cached || !Array.isArray(cached.dependencyBreakResults)) {
        return { pending: 0, pendingNames: [], resolvedNames: [], finalized: false, reason: 'no-cached-data' };
    }
    const wasPending = cached.dependencyBreakResults.filter((r) => r.ok === false).map((r) => r.name);
    const savedNow = new Set();
    await retryStillFailedDependencyAcknowledgements(cached.dependencyBreaks || [], cached.updatedResults || [], cached.dependencyBreakResults, () => {},
        (b) => savedNow.add(continueCheck.dependencyAckKey(b)));
    recordSavedDependencies(collectionModId, savedNow);
    const pendingNames = cached.dependencyBreakResults.filter((r) => r.ok === false).map((r) => r.name);
    const resolvedNames = wasPending.filter((n) => !pendingNames.includes(n));
    cached.otherBucketsClean = !!cached.otherBucketsCleanBase && pendingNames.length === 0;
    if (pendingNames.length > 0) return { pending: pendingNames.length, pendingNames, resolvedNames, finalized: false, reason: 'still-pending' };
    let fin;
    try {
        fin = await quickVerifyAndFinalize(collectionModId, staging, downloads);
    } catch (e) {
        // The warnings ARE saved; only the finishing check failed -- the page then runs the normal review.
        console.error(`[update-collection-v2-runner] finishPendingDependencyAcks: finishing check failed: ${e.message}`);
        fin = { ok: false, reason: 'finish-check-failed' };
    }
    return { pending: 0, pendingNames: [], resolvedNames, finalized: fin.ok === true, reason: fin.ok ? null : fin.reason };
}

// Retry #4 -- the concrete, real-world case: a single Updated/Added mod's own extraction failure
// (FAILED_EXTRACTION_NOT_TOUCHED / FAILED_EXTRACTION_NO_PRIOR_DATA / FAILED_MISMATCH_NOT_TOUCHED --
// the last one shouldn't occur anymore now that resolveMode:'all' is always passed, but this retry
// still recovers it the same way if it somehow does). The recovery is running the FULL extraction
// pipeline again -- not a shortcut, so this does not use rebuildSingleMod's own "already up to date"
// scanOneMod shortcut the main Updated loop uses. Nothing in the downloads folder is removed first: an
// archive that fails its check makes rebuildSingleMod download a fresh copy, and lib/download-place.js
// decides afterwards what may be replaced. Re-derives this mod's own current review entry
// via a fresh reviewUpdate() (see applyRetryCache's own header comment for why this one path is
// deliberately NOT cache-based) rather than the original bucket loops' own in-flight state, so a
// retry always acts on this mod's CURRENT real state, not stale data from the attempt that failed.
async function retryModExtraction({ collectionModId, staging, downloads, state, modId, fomodPicks, ignoreFomodValidationModIds }) {
    const status = (stage, extra) => retrySupport.setRetryStatus(collectionModId, modId, stage, extra);
    try {
        return await retrySupport.queueWrite(
            () => retryModExtractionNow({ collectionModId, staging, downloads, state, modId, fomodPicks, ignoreFomodValidationModIds, status }),
            () => status('queued'),
        );
    } finally {
        retrySupport.clearRetryStatus(collectionModId, modId);
    }
}

function ignoreCheckFailedError() {
    const err = new Error(IGNORE_CHECK_FAILED_MESSAGE);
    err.code = 'IGNORE_CHECK_FAILED';
    return err;
}
// Unreadable rules refuse the Retry, as they refuse an apply.
// True = the Retry must not write: the mod is ignored now, or your own copy is now to be left alone.
async function retryModIsIgnored(collectionModId, entry, data, resolve) {
    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId)).catch(() => null);
    if (!Array.isArray(rules)) throw ignoreCheckFailedError();
    const mod = entry.u ? entry.u.new : entry.m;
    const old = entry.u ? entry.u.old : null;
    const listedMods = entry.listedMods || [mod];
    const check = ignoreMatch.createIgnoreCheck({ rules, listedMods, resolve });
    const listedOld = entry.u ? (entry.u.ownCopy ? entry.u.listedOld : old) : null;
    const own = ownCopy.createOwnCopyCheck({
        liveMods: data.mods, enabledKeys: data.enabledModKeys, rules, listedMods, resolve, compareVersions: compareCopyVersions,
        collectionSources: [...(entry.collectionSources || []), ...(listedOld ? [listedOld.source] : [])],
    });
    const d = own.decide(mod, listedOld);
    // An update may only go on to the very copy this row was updating; anything else waits for a new review.
    if (d) return !(d.action === 'update' && entry.u && ownCopy.sameFile(d.copy.attributes, entry.u.old.source));
    const match = check.find(mod, old);
    return !!match && !own.listedCopyWins(mod, match);
}

// Only for a Retry with no saved entry (the tool was restarted): the file this row is about, from a fresh review.
const RETRY_WHICH_FILE_TEXT = "Couldn't identify the file for this row.\nGo back and review the collection again.";
async function retryEntryFromReview({ collectionModId, staging, state, downloads, modId, status }) {
    status('reviewing');
    // The revision the last apply put in place, and a light review: no archive listing of the unchanged mods (the slow part).
    const targetRevisionNumber = (readApplyStatus(collectionModId) || {}).revisionApplied ?? undefined;
    const { review, liveModsData } = await reviewUpdateCore({
        collectionModId, staging, state, downloads, targetRevisionNumber, light: true,
        onProgress: (e) => { if (e && e.message) status('reviewing', { message: e.message }); },
    });
    if (review.ignoreCheckFailed) throw ignoreCheckFailedError();
    // Ignored since the failed run: nothing to do for it (and never another file of the same mod page in its place).
    // The same for your own copy that is now to be left alone.
    if ((review.ignored || []).some((x) => sourceModFileKey(x.source, x.name) === String(modId))
        || (review.leftAlone || []).some((x) => sourceModFileKey(x.source, x.name) === String(modId) || x.oldKey === String(modId))) return { ignored: true };
    const u = review.updated.find((x) => sourceModFileKey(x.old.source, x.new.name) === String(modId));
    if (u) return { u, liveModsData, replacedIgnores: review.replacedIgnores };
    const exact = review.added.find((x) => sourceModFileKey(x.source, x.name) === String(modId));
    if (exact) return { m: exact, liveModsData };
    // A row of an "updated" mod is keyed by the OLD file; the Added entry carries the new one.
    const samePage = review.added.filter((x) => x.source && String(x.source.modId) === String(modId).split(':')[0]);
    if (samePage.length > 1) return { unclear: true };
    return samePage.length === 1 ? { m: samePage[0], liveModsData } : { liveModsData };
}

async function retryModExtractionNow({ collectionModId, staging, downloads, state, modId, fomodPicks, ignoreFomodValidationModIds, status }) {
    status('checking');
    const bridgeAvailable = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeAvailable) {
        const err = new Error('The Vortex Bridge extension must be reachable (Vortex genuinely open) to retry this.');
        err.code = 'BRIDGE_UNAVAILABLE';
        throw err;
    }
    await refreshPremium();
    const saved = retrySupport.failedModFor(collectionModId, modId);
    const found = saved || await retryEntryFromReview({ collectionModId, staging, state, downloads, modId, status });
    if (found.unclear) return { ok: false, name: null, error: RETRY_WHICH_FILE_TEXT };
    if (found.ignored) return { ok: true, alreadyResolved: true, name: null, error: null };
    // This retry is about to write for real -- see runApply's own identical invalidation for why.
    invalidateReviewCache(collectionModId);
    const collection = listCollections(staging).find((c) => c.modId === collectionModId);
    if (!collection) throw new Error(`Collection "${collectionModId}" isn't currently installed (or isn't a real, non-Workshop collection).`);
    status('checking');
    const data = (!saved && found.liveModsData) || await timedGetAllMods('retryModExtraction');
    if (!data) throw new Error("Couldn't read Vortex's live mod list -- try again.");
    const matcher = buildLiveIdentityIndex(data.mods);
    // With a saved entry there is no new review, so the ignore check is made here, on the rules as they are now.
    if (saved && await retryModIsIgnored(collectionModId, saved, data, (source) => resolveLiveModId(matcher, source))) {
        return { ok: true, alreadyResolved: true, name: null, error: null };
    }
    const sevenZipExe = findSevenZip();

    // modId here is whatever the failed row's own SSE frame carried -- sourceModFileKey's modId:fileId
    // shape for a mod resolved through this apply's own Updated/Added loops. Matched the same way, not
    // via a bare modId compare, or a mod belonging to one of this collection's real modId-collision
    // groups (e.g. HIMBO/CBBE 3BA file-variant pairs) would resolve to the WRONG mod here.
    let u = found.u || null;
    let m = found.m || null;
    if (!u && !m) {
        // Genuinely good news, not an error -- this mod no longer shows as needing an update/install
        // at all in a fresh review, so whatever this retry would have done is already done (or moot).
        return { ok: true, alreadyResolved: true, name: null, error: null };
    }

    const idOfPair = (pair) => (pair.ownCopy && data.mods[pair.ownCopy.vortexModId] ? pair.ownCopy.vortexModId
        : resolveLiveModId(matcher, pair.old.source) || resolveLiveModId(matcher, pair.new.source));
    if (u) {
        const vortexModId = idOfPair(u);
        if (!vortexModId) {
            m = u.new; // not installed in Vortex: install it as new below
            u = null;
        }
    }

    // A mod that needs a FOMOD choice (2026-10-24): with the person's pick (fomodPicks, keyed modId:fileId like the review step) the
    // install continues with that choice; without it the answer carries the picker's data so the result page opens the picker right there.
    const picksGiven = fomodPicks || {};
    const ignoreGiven = new Set((ignoreFomodValidationModIds || []).map(String));
    // Retry follows the same setting as the update.
    const allowAutoDownload = mayTryDownload();
    const downloadStatus = retrySupport.throttledProgress((p) => status('downloading', p));
    const rebuildPhase = (phase) => status(phase === 'downloading' ? 'downloading' : 'extracting');
    async function fomodChoiceFor(mod) {
        const key = fomodNeedKey(mod);
        const need = await detectFomodChoiceNeed(mod, downloads, sevenZipExe, allowAutoDownload, undefined, ignoreGiven.has(key), key,
            { onStart: () => status('downloading'), onProgress: downloadStatus });
        if (!need) return { mod };
        if (Object.prototype.hasOwnProperty.call(picksGiven, key) && need.parsedFomod) {
            return { mod: { ...mod, choices: buildFomodChoicesFromPicks(need.parsedFomod, picksGiven[key], ignoreGiven.has(key)) } };
        }
        return { stop: { ok: false, name: mod.name, needsFomod: true, error: FOMOD_CHOICE_NEEDED_TEXT, fomodChoiceNeeds: [{ ...need, modId: key }] } };
    }

    if (u) {
        const vortexModId = idOfPair(u);
        const fomodStepU = await fomodChoiceFor(u.new);
        if (fomodStepU.stop) return fomodStepU.stop;
        u = { ...u, new: fomodStepU.mod };
        const rebuildResult = await rebuildSingleMod({
            vortexModId, gameId: syncLib.GAME_ID, downloadsDir: downloads, stagingDir: staging,
            mod: u.new, allowAutoDownload, resolveMode: 'all', collectionModId,
            onPhase: rebuildPhase, onDownloadProgress: downloadStatus,
        });
        if (rebuildResult.status !== 'REBUILT') {
            return { ok: false, name: u.new.name, error: describeApplyFailure(rebuildResult, modFileLabel(u.new)), status: rebuildResult.status || rebuildResult.kind, code: applyFailureCode(rebuildResult) };
        }
        status('saving');
        const archiveMatch = await resolveOrRegisterArchiveId(u.new, downloads);
        const attrsOk = await bridgeClient.setModAttributes(vortexModId, {
            ...continueClassify.newestFieldsFor((data.mods[vortexModId] || {}).attributes, u.new.source && u.new.source.fileId, (archiveMatch && archiveMatch.fileVersion) || u.new.version),
            ...(isRealFomodChoices(u.new.choices) ? { installerChoices: u.new.choices } : {}),
            // Prefer the real download's own fileVersion over collection.json's recorded version --
            // see resolveDownloadIdForArchive's own header comment for the full real mismatch this
            // avoids.
            version: (archiveMatch && archiveMatch.fileVersion) || u.new.version, modName: u.new.name,
            fileMD5: u.new.source && u.new.source.md5, modId: u.new.source && u.new.source.modId,
            fileId: u.new.source && u.new.source.fileId, fileSize: u.new.source && u.new.source.fileSize,
            logicalFileName: u.new.source && u.new.source.logicalFilename,
            referenceTag: u.new.source && u.new.source.tag,
            ...(archiveMatch ? { archiveId: archiveMatch.archiveId } : {}),
            // Bundle-type mod tags (2026-08-26, Missing Masters bundle-support fix) -- these are this
            // app's own custom Vortex attributes, not native ones (Vortex's own per-mod attributes
            // are a free-form bag, confirmed via source, same pattern as enableallplugins below).
            // Recorded so a LATER single-mod repair with no collection.json in scope (Missing
            // Masters' own general scan) can recognize this mod came from a bundle and resolve its
            // parent collection package -- see build-mod-from-vortex-state.js's shapeMod() and
            // rebuild-single-mod.js's own collectionModId fallback for the read-back side.
            ...(u.new.source && u.new.source.type === 'bundle'
                ? { bundleFileExpression: u.new.source.fileExpression, bundleCollectionModId: collectionModId }
                : {}),
        });
        const previousArchiveId = (data.mods[vortexModId] || {}).archiveId;
        if (archiveMatch) {
            await archiveLink.pointAtNewArchive(bridgeClient, vortexModId, archiveMatch.archiveId, u.new.name);
            await archiveLink.linkNewArchive(bridgeClient, archiveMatch.archiveId, vortexModId);
        }
        const [link] = await reconcileLinks([linkWant({
            vortexModId, mod: u.new, archiveId: archiveMatch && archiveMatch.archiveId, previous: previousArchiveId,
            details: attrsOk ? null : { version: (archiveMatch && archiveMatch.fileVersion) || u.new.version, fileId: u.new.source && u.new.source.fileId, fileMD5: u.new.source && u.new.source.md5, modId: u.new.source && u.new.source.modId },
        })], downloads);
        saveUnfinishedLinks(collectionModId, [link]);
        const detailsOk = attrsOk || link.detailsOk;
        const linked = link.state !== 'unconfirmed';
        // The apply only moved the collection's rule for mods that worked, so this one's still names the old file.
        const membership = await refreshUpdatedMembershipRules(collectionModId, [u], [{ ok: true }], new Map([[u.old, u.new]]));
        // A mod the person has switched off is not linked back into the game.
        const stillOn = !data.enabledModKeys || data.enabledModKeys.includes(vortexModId);
        let deployOk = await bridgeClient.deployMod(vortexModId, stillOn);
        if (!deployOk && stillOn) deployOk = verifyModDeployedOnDisk(vortexModId, staging); // a late answer is not a no
        // The old ignore of a file your own copy replaced goes too, once the new file is saved.
        if (u.ownCopy && detailsOk) {
            await dropReplacedIgnores(collectionModId, (found.replacedIgnores || []).filter((x) => sourceModFileKey(x.mod.source, x.mod.name) === sourceModFileKey(u.new.source, u.new.name)));
        }
        return {
            ok: deployOk && linked, name: u.new.name, attributesRefreshed: detailsOk, deployed: deployOk && stillOn,
            membershipLinked: membership.ok, fileCount: rebuildResult.fileCount,
            error: deployOk ? (linked ? null : LINK_UNCONFIRMED_TEXT) : "Files were re-extracted but Vortex couldn't deploy them -- check Vortex's own log.",
        };
    }

    // Added-mod retry -- mirrors the main Added loop's own install sequence, minus the FOMOD-choice
    // resolution (already gated at the original Apply's own prepareApply, and re-checked fresh below
    // the same way the Updated retry above does).
    const fomodStepM = await fomodChoiceFor(m);
    if (fomodStepM.stop) return fomodStepM.stop;
    m = fomodStepM.mod;
    const rebuildResult = await rebuildSingleMod({
        vortexModId: null, gameId: syncLib.GAME_ID, downloadsDir: downloads, stagingDir: staging,
        mod: m, allowAutoDownload, resolveMode: 'all', collectionModId,
        onPhase: rebuildPhase, onDownloadProgress: downloadStatus,
    });
    if (rebuildResult.status !== 'REBUILT') {
        return { ok: false, name: m.name, error: describeApplyFailure(rebuildResult, modFileLabel(m)), status: rebuildResult.status || rebuildResult.kind, code: applyFailureCode(rebuildResult) };
    }
    status('saving');
    const newVortexModId = rebuildResult.targetFolderName;
    // Resolved BEFORE createMod, not after (2026-08-28, real root-cause fix) -- archiveId is a
    // TOP-LEVEL field on Vortex's own real IMod shape (confirmed via IMod.ts: `archiveId?: string`,
    // a sibling of `attributes`, NOT nested inside it), and setModAttributes can only ever merge
    // into `attributes` -- it has no way to reach a top-level field at all. Resolving it after
    // creation and "applying" it via setModAttributes (the old code here) silently did nothing:
    // the value landed in attributes.archiveId, a field Vortex's own Version-column grouping never
    // reads, while the real mod.archiveId stayed permanently unset. See resolveOrRegisterArchiveId's
    // own header comment for the missing-archiveId consequence this produces.
    const archiveMatch = await resolveOrRegisterArchiveId(m, downloads);
    const vortexMod = {
        id: newVortexModId, state: 'installed', type: '', installationPath: newVortexModId,
        ...(archiveMatch ? { archiveId: archiveMatch.archiveId } : {}),
        // See the main Added-mod loop's own attributes object (further below in this file) for the
        // full real reasoning -- same fix, same shape, mirrored here for this single-mod retry path.
        attributes: {
            name: m.name, installTime: new Date().toISOString(),
            ...(m.choices && m.choices.type === 'fomod' ? { installerChoices: m.choices } : {}),
        },
    };
    let createOk = await withBridgeRetry(() => bridgeClient.createMod(newVortexModId, vortexMod));
    let liveState = null;
    if (!createOk) {
        liveState = await verifyModLiveState(newVortexModId);
        createOk = liveState.registered;
    }
    if (!createOk) {
        return { ok: false, name: m.name, vortexModId: newVortexModId, error: "Files were extracted, but Vortex couldn't register this as a new mod after real retries -- check Vortex's own log." };
    }
    // The download's own side of the link (a failure never fails the install) -- without it Vortex shows the same archive as a second "Never Installed" row.
    if (archiveMatch) await bridgeClient.setDownloadInstalled(archiveMatch.archiveId, newVortexModId);
    const attrsOk = await withBridgeRetry(() => bridgeClient.setModAttributes(newVortexModId, {
        ...continueClassify.newestFieldsFor(null, m.source && m.source.fileId, (archiveMatch && archiveMatch.fileVersion) || m.version),
        // Prefer the real download's own fileVersion over collection.json's recorded version --
        // see resolveDownloadIdForArchive's own header comment.
        version: (archiveMatch && archiveMatch.fileVersion) || m.version, modName: m.name,
        fileMD5: m.source && m.source.md5, modId: m.source && m.source.modId,
        fileId: m.source && m.source.fileId, fileSize: m.source && m.source.fileSize,
        logicalFileName: m.source && m.source.logicalFilename,
        referenceTag: m.source && m.source.tag,
        ...(m.source && m.source.type === 'nexus' ? { source: 'nexus' } : {}),
        // Bundle-type mod tags (2026-08-26 fix) -- see the Updated-loop retry's own comment above
        // for the full reasoning; same custom-attribute pattern.
        ...(m.source && m.source.type === 'bundle'
            ? { bundleFileExpression: m.source.fileExpression, bundleCollectionModId: collectionModId }
            : {}),
        enableallplugins: true,
    }));
    const keepDisabled = !!(data.mods[newVortexModId] && data.enabledModKeys && !data.enabledModKeys.includes(newVortexModId));
    let enabledOk = keepDisabled || await withBridgeRetry(() => bridgeClient.setModEnabled(newVortexModId, true));
    if (!enabledOk) {
        if (!liveState) liveState = await verifyModLiveState(newVortexModId);
        enabledOk = liveState.enabled;
    }
    let deployOk = await withBridgeRetry(() => bridgeClient.deployMod(newVortexModId, !keepDisabled));
    if (!deployOk) deployOk = verifyModDeployedOnDisk(newVortexModId, staging);
    // Written whether or not the deploy answered: a late answer used to leave the mod outside the collection.
    const rulesNow = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId)).catch(() => null);
    const notPicked = (rulesNow || []).filter((r) => isNotPicked(r) && ignoreMatch.namesFile(r, m.source));
    const [mainWrite, ...extraWrites] = collectionRulesAudit.replacementItems(collectionModId, notPicked, buildCollectionMembershipRule(m, m));
    let membershipOk = await withBridgeRetry(() => bridgeClient.applyRuleChange(collectionModId, mainWrite.remove, mainWrite.add));
    for (const extra of extraWrites) await withBridgeRetry(() => bridgeClient.applyRuleChange(collectionModId, extra.remove, extra.add));
    if (!membershipOk) membershipOk = await verifyMembershipLive(collectionModId, m.source);
    const [link] = await reconcileLinks([linkWant({
        vortexModId: newVortexModId, mod: m, archiveId: archiveMatch && archiveMatch.archiveId,
        details: attrsOk ? null : { version: (archiveMatch && archiveMatch.fileVersion) || m.version, fileId: m.source && m.source.fileId, fileMD5: m.source && m.source.md5, modId: m.source && m.source.modId, modName: m.name },
    })], downloads);
    saveUnfinishedLinks(collectionModId, [link]);
    const detailsOk = attrsOk || link.detailsOk;
    const linked = link.state !== 'unconfirmed';
    const ok = deployOk && linked;
    const problems = [];
    if (!detailsOk) problems.push(ADDED_DETAILS_STALE_PROBLEM);
    if (!enabledOk) problems.push("the Mods table's Enabled checkbox may not reflect this mod");
    if (!membershipOk) problems.push("Vortex may not show this mod as part of the collection");
    if (!deployOk) problems.push("Vortex couldn't deploy it after real retries");
    return {
        ok, name: m.name, vortexModId: newVortexModId, attributesRefreshed: detailsOk, enabled: enabledOk,
        membershipLinked: membershipOk, deployed: deployOk, fileCount: rebuildResult.fileCount,
        error: !linked ? LINK_UNCONFIRMED_TEXT : (problems.length > 0 ? `${problems.join('; ')} -- check Vortex's own log.` : null),
    };
}

// The real write work -- everything that happens once prepareApply's own gates have all cleared.
// `prepared` is prepareApply's own already-resolved return value for THIS SAME apply request, never
// re-derived here. Emits real phase/progress events via onProgress as each stage actually happens,
// at minimum: the backup snapshot, each Updated mod's own extraction, removal, each Added mod's own
// install, rule application, and the final deploy -- SSE-streamed by the route (see
// web/update-collection-v2-routes.js's own POST /apply + GET /apply/events, mirroring PGPatcher's
// /build + /build/events shape directly).
// Real, live-confirmed incident (2026-08-30): the SAME Vortex crash this whole reconciliation pass
// exists to recover from can leave a genuine CYCLE in the live mod rules graph (a rule an earlier,
// interrupted write only half-applied). Retrying a real write (removeMods, applyRuleChange) against
// Vortex while a cycle is present is worse than just leaving the original failure standing --
// director's own catch, live: Vortex's own mods-changed listener re-runs its full conflict/rules
// check on ANY mod list change (add or remove alike, confirmed via Vortex's own log), and with a
// cycle present that check thrashes (repeated "Mod rules contain cycles" warnings, memory climbing
// ~600MB -> 1.5GB in under 20 seconds in the real incident) and can crash Vortex a second time. Reuses
// this project's own already-proven cycle detection wholesale -- rules-generator.js's own
// buildModIndexFromLiveData (the exact live-data adapter Cycle Helper's own worker already
// established) feeds cycle-detector.js's buildGraph/topsort (topsort returns null iff a cycle exists
// anywhere in the graph) -- no new detection logic, just wiring two already-tested pieces together.
function checkForRuleCycles(liveModsData) {
    if (!liveModsData) return false; // can't tell -- don't block the retry on an unknown, same as every other "Vortex Bridge read failed" fallback in this file
    const modIndex = rulesGen.buildModIndexFromLiveData(liveModsData.mods, liveModsData.enabledModKeys);
    const { nodes, edges } = cycleDetector.buildGraph(modIndex, liveModsData.enabledModKeys);
    return cycleDetector.topsort(nodes, edges) === null;
}

// "Retry Deploy" after a deploy that a rule cycle blocked asks this first: is the cycle still there? Same detector as
// the apply, on a fresh read, with a few tries for a busy Vortex. Read only: nothing here writes to Vortex.
// 'cycle' | 'clear' | 'unknown' (Vortex answers but its mod list could not be read) | 'unavailable' (no answer at all).
// An unreadable list is never 'clear' (checkForRuleCycles itself answers false for "can't tell").
async function checkDeployCycle({ retry = {} } = {}) {
    await holdWhileBusy();
    let answered = false;
    const data = await withBridgeRetry(async () => {
        if (!(await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID))) return null;
        answered = true;
        return timedGetAllMods('deployRetry-cycleCheck');
    }, retry);
    if (!data) return { state: answered ? 'unknown' : 'unavailable' };
    return { state: checkForRuleCycles(data) ? 'cycle' : 'clear' };
}

// Plain, un-themed fallback text (director's own exact wording) -- server-side code has no access to
// the browser's active theme, so this is what shows if the frontend's own 'cycle-detected' code check
// (ucv2RenderApplyResult, update-collection-v2-app.js) ever doesn't fire for some reason. The
// frontend's real rendering swaps "Cycle Helper" for the theme's own name via window.themedToolName
// ('cycle-helper', 'Cycle Helper') -- same "ThemedName (Cycle Helper)" display convention this
// project already establishes for cross-tool references (see app.js's own VIEW_SUFFIXES comment).
const CYCLE_RETRY_BLOCKED_MESSAGE = 'A collection update failure caused rule cycles to form. Before '
    + 'retrying the update, resolve the cycles using Cycle Helper or within Vortex. Once all cycles '
    + 'are resolved, try applying the update again.';
const CYCLE_RETRY_BLOCKED_CODE = 'cycle-detected';

// DEPLOY_BLOCKED_BY_CYCLES_MESSAGE/_CODE used to live here (Update Collection's own deploy-progress
// route) -- MOVED to the shared web/deploy-routes.js (2026-09-14, "the same Deploy step on every
// Done screen") with generalized wording, since the message now shows identically from Rebuild
// Collection's and Rebuild Missing Files' own Deploy panels too, not just this tool's. The "using
// Cycle Helper" substring (for update-collection-v2-app.js/deploy-panel.js's own themed-name
// substitution) is preserved there.

// Final-pass retry for whatever the Remove step's own already-generous verify-retry (above, in
// runApply) still couldn't confirm -- see runApply's own call-site comment for the full real
// incident this fixes. Re-derives live state completely fresh rather than trusting removedResults'
// own (now possibly stale) verdict -- a mod the EARLIER attempt actually did remove, just lost the
// response for, must read as already-gone here, not get resubmitted for removal a second time.
// Mutates `removedResults` in place (flips ok:false entries to true on success) and emits matching
// mod-complete frames so the live Apply Progress table (if still open) reflects the real outcome.
async function retryStillFailedRemovals(review, keepRemovedModIdSet, removedRowKey, removedResults, onProgress, { before, mustList, staging, sentIds }) {
    const failedByKey = new Map(removedResults.filter((r) => r.ok === false && r.modKey).map((r) => [r.modKey, r]));
    if (failedByKey.size === 0) return;
    const bridgeBackUp = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeBackUp) return; // still down -- nothing more to do here, the existing message stands
    // Vortex may only just have restarted, so a list that has not loaded must not read as "all gone".
    const expectation = removalCheck.expectationFrom(before, { chosen: sentIds.values(), mustList });
    const readList = (label) => withBridgeRetry(async () => removalCheck.trustedList(await timedGetAllMods(label), expectation));
    const freshData = await readList('runApply-finalRemovalRetry');
    if (!freshData) return;
    if (checkForRuleCycles(freshData)) {
        failedByKey.forEach((r) => { r.error = CYCLE_RETRY_BLOCKED_MESSAGE; r.code = CYCLE_RETRY_BLOCKED_CODE; });
        onProgress({ type: 'phase', message: "Vortex's mod rules contain a cycle -- skipping the removal retry until it's resolved…" });
        return;
    }
    onProgress({ type: 'phase', message: `Vortex is back — retrying ${failedByKey.size} mod${failedByKey.size === 1 ? '' : 's'} that couldn't be removed…` });
    const freshMatcher = buildLiveIdentityIndex(freshData.mods);
    const candidates = review.removed
        .filter((m) => !keepRemovedModIdSet.has(removedRowKey(m)) && failedByKey.has(removedRowKey(m)))
        .map((m) => {
            const result = failedByKey.get(removedRowKey(m));
            const sentId = sentIds.get(result.modKey) || null;
            const vortexModId = sentId && freshData.mods[sentId] ? sentId : resolveLiveModId(freshMatcher, m.source);
            return { m, result, sentId, vortexModId };
        });
    const succeed = (c) => {
        c.result.ok = true; c.result.error = undefined; c.result.action = 'removed';
        onProgress({ type: 'mod-complete', modId: c.result.modKey, name: c.result.name, ok: true, action: 'removed', kind: 'remove' });
    };
    // Already gone -- this apply's own earlier attempt genuinely succeeded, only the response was
    // lost (the exact real risk documented above, at the original removeMods call site).
    candidates.filter((c) => !c.vortexModId).forEach(succeed);
    // The same file under another id than the one sent was put there since: it is left alone.
    const stillLive = candidates.filter((c) => c.vortexModId && (!c.sentId || c.sentId === c.vortexModId));
    if (stillLive.length === 0) return;
    // A mod with no files left is only taken off Vortex's list (the real removal would raise "Mod not found").
    const hasFiles = (id) => {
        const mod = freshData.mods[id];
        return !!(mod.installationPath && stagingHasRealFiles(path.join(staging, mod.installationPath)));
    };
    const real = stillLive.filter((c) => hasFiles(c.vortexModId));
    const recordOnly = stillLive.filter((c) => !real.includes(c));
    for (const [list, send] of [[real, (ids) => bridgeClient.removeMods(ids)], [recordOnly, (ids) => bridgeClient.removeModsRecordOnly(ids)]]) {
        if (list.length === 0) continue;
        try { await send(list.map((c) => c.vortexModId)); } catch { /* the list below decides either way */ }
    }
    // Yes or no, only the list says what went. Unreadable: the original failures stand.
    const after = await readList('runApply-finalRemovalRetryVerify');
    if (!after) return;
    stillLive.filter((c) => !after.mods[c.vortexModId]).forEach(succeed);
}

// Same final-pass retry, for the dependency-break "Ignore" acknowledgment writes (applyRuleChange
// with ignored:true) -- see this file's own dependencyBreakResults construction, further up in
// runApply, for what this write actually does and why it can fail during exactly this same crash
// window. Matched back to its own `b` by the identical name string dependencyBreakResults itself was
// built from (dependencyBreakResults is not guaranteed the same length/order as dependencyBreaks --
// a break whose target update didn't succeed is skipped entirely there -- so index correlation isn't
// safe; the name string is the one thing both sides already agree on).
// This is the "quiet pass" (2026-10-24): the quick pass during the batch work only tries once and moves on; the
// ones that got no answer are checked here, after the batch work, once Vortex has stopped timing out. A warning
// the read finds already saved counts as saved. onSaved(b) is called for each one that is.
async function retryStillFailedDependencyAcknowledgements(dependencyBreaks, updatedResults, dependencyBreakResults, onProgress, onSaved = () => {}) {
    const failedByName = new Map(dependencyBreakResults.filter((r) => r.ok === false).map((r) => [r.name, r]));
    if (failedByName.size === 0) return;
    const bridgeBackUp = await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID);
    if (!bridgeBackUp) return;
    await holdWhileBusy(onProgress);
    // Same cycle guard as retryStillFailedRemovals above -- see that function's own header comment
    // for the full real incident. applyRuleChange is a real write too; the same crash risk applies.
    const freshData = await timedGetAllMods('runApply-finalDependencyAckRetry');
    if (checkForRuleCycles(freshData)) {
        failedByName.forEach((r) => { r.error = CYCLE_RETRY_BLOCKED_MESSAGE; r.code = CYCLE_RETRY_BLOCKED_CODE; });
        onProgress({ type: 'phase', message: "Vortex's mod rules contain a cycle -- skipping the dependency-acknowledgement retry until it's resolved…" });
        return;
    }
    onProgress({ type: 'phase', message: `Vortex is back — retrying ${failedByName.size} dependency acknowledgement${failedByName.size === 1 ? '' : 's'}…`, indeterminate: true });
    for (const b of dependencyBreaks) {
        if (updatedResults[b.updatedIndex]?.ok !== true) continue;
        const name = `${b.dependentName} -> ${b.updatedModName}`;
        const result = failedByName.get(name);
        if (!result) continue;
        try {
            const ok = await confirmOrSaveDependencyBreak(b);
            if (ok) { result.ok = true; result.error = undefined; result.code = undefined; result.action = 'dependency-rule-ignored'; onSaved(b); }
        } catch { /* leave the original failure result standing */ }
    }
}

// Hoisted to module scope (2026-09-01) from a nested closure inside runApply so
// remove-collection-runner.js's own applyRemoval can reuse the exact same check -- no behavior change,
// pure extraction. Confirmed real gap (2026-08-28): a plain fs.existsSync(folderPath) is true for a
// folder that exists but has been emptied out (or was only ever a shell of subdirectories), which is
// exactly the "already deleted on disk" case Vortex's own real "Mod not found" dialog exists to catch.
// A real live apply hit this: the staging FOLDER for a just-added mod still existed, existsSync said
// true, so the remove routed through the real event path, and Vortex's own undeploy still threw ENOENT
// because the actual FILES inside were gone -- popping the exact blocking dialog this whole check
// exists to avoid. Walks the tree looking for at least one real file (not just an empty directory)
// rather than trusting the folder's own existence.
function stagingHasRealFiles(dirPath) {
    let entries;
    try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
        return false;
    }
    for (const entry of entries) {
        if (entry.isFile()) return true;
        if (entry.isDirectory() && stagingHasRealFiles(path.join(dirPath, entry.name))) return true;
    }
    return false;
}

// The whole apply (every install, removal and rule write) runs with Vortex's Health Check paused; see
// lib/health-check-pause.js. One pause for the run, restored on success, failure and cancel.
async function runApply(args) {
    const wait = () => { if (args.onProgress) args.onProgress({ type: 'phase', message: APPLY_WAITS_FOR_RETRY_TEXT, indeterminate: true }); };
    return retrySupport.queueWrite(() => runApplyNow(args), wait);
}
const APPLY_WAITS_FOR_RETRY_TEXT = 'Waiting for a Retry to finish…';

async function runApplyNow(args) {
    const rawProgress = args.onProgress || (() => {});
    // The bridge counters name the step each call belongs to: the page's own phase lines.
    const onProgress = (event) => {
        if (event && (event.type === 'phase' || event.type === 'progress') && event.message && bridgeClient.noteRetryStep) bridgeClient.noteRetryStep(event.message);
        if (event && event.type === 'phase' && event.message) setBridgePhase(event.message);
        else if (event && event.type === 'progress' && /^Installing /.test(event.message || '')) setBridgePhase('Installing new mods');
        else if (event && event.type === 'progress' && event.message === ADDED_REGISTER_TEXT) setBridgePhase(ADDED_REGISTER_TEXT);
        return rawProgress(event);
    };
    return bridgeClient.withRunSummary('Update Collection apply', () => withBridgeSession('Update Collection apply', () => withHealthCheckPaused(
        () => runApplyTraced(args, onProgress),
        { onPaused: (message) => onProgress({ type: 'phase', message }), onRestoreFailed: (message) => onProgress({ type: 'phase', message }) },
    )));
}

// The detailed trace of this run (lib/update-trace.js): starts before the first write, ends in every case, and can
// never change or fail the apply (every trace call swallows its own errors).
async function runApplyTraced(args, onProgress) {
    let started = false;
    try {
        const cfg = appConfig.loadConfig();
        await updateTrace.beginRun({
            review: args.prepared && args.prepared.review, collectionModId: args.collectionModId, staging: args.staging,
            dataDir: cfg.skyrimDataDir || null, logsDir: appConfig.getWritableLogsDir('update-collection'), bridgeClient,
        });
        started = true;
    } catch { /* no trace this run */ }
    // What was installed, switched on and done to the ignored rules (logs only; neither call can fail the apply).
    const applyLog = await decisionLog.beginApply({
        prepared: args.prepared, collectionModId: args.collectionModId, bridgeClient,
        resolverFor: (mods) => { const m = buildLiveIdentityIndex(mods); return (source) => resolveLiveModId(m, source); },
    });
    try {
        const out = await runApplyUnpaused({ ...args, onProgress });
        await applyLog.finish({ out });
        if (started) {
            // The card's counts line comes from this run's own trace; no trace, a failed one or no prediction leaves it off.
            const prediction = updateTrace.endRun({ bridgeClient });
            if (prediction && out && typeof out === 'object') out.externalChangesPrediction = prediction;
        }
        return out;
    } catch (e) {
        await applyLog.finish({ error: e });
        if (started) updateTrace.endRun({ error: e, bridgeClient });
        throw e;
    }
}

// A stubbed bridge client in a test may have neither; then the job simply runs unpaced and uncounted.
function withBridgeSession(label, fn) { return bridgeClient.withBridgeSession ? bridgeClient.withBridgeSession(label, fn) : fn(); }
function setBridgePhase(name) { if (bridgeClient.setBridgePhase) bridgeClient.setBridgePhase(name); }
// The counters so far, for the apply's status record (null when there are none).
function bridgeStatsForRecord(label) {
    const s = bridgeClient.getBridgeStats ? bridgeClient.getBridgeStats() : null;
    return s ? { ...s, label: label || s.label } : null;
}

// Registers ONE group of newly extracted mods with Vortex (create, attributes, enable, membership, verify) and gives every row of
// the group its real result before returning (2026-10-24). Moved out of runApply unchanged except that it works on a group.
// `shared` holds the lazily-read fallback snapshots, shared across groups so a busy Vortex is not read again per group.
const ADDED_REGISTER_CHUNK_SIZE = 5;
const ADDED_DETAILS_STALE_PROBLEM = 'metadata (version/fileId/etc) may be stale';
const ADDED_REGISTER_TEXT = 'Registering new mods';
async function registerAddedChunk({ chunk, collectionModId, shared, onProgress = () => {} }) {
    const { getSharedModsSnapshot, getSharedCollectionRules, getVerifyTierSnapshot } = shared;
    for (const p of chunk) {
        onProgress({ type: 'mod-phase', modId: p.modId, phase: 'batch-installing' });
    }

    // 2a: create -- only for mods genuinely new to Vortex (existingVortexModId gates this exactly
    // like the old per-mod code did). createModsBatch is NOT one atomic Redux batchDispatch (each
    // item drives the real async create-mod EVENT with its own filesystem side effect) -- see its
    // own header comment -- so a per-item result here IS a genuine independent signal, not just an
    // input-validation echo.
    const unansweredBeforeRegister = unansweredSoFar();
    const toCreate = chunk.filter((p) => !p.existingVortexModId);
    const createResultsByModId = new Map();
    if (toCreate.length > 0) {
        const createItems = toCreate.map((p) => ({
            modId: p.newVortexModId,
            mod: {
                id: p.newVortexModId, state: 'installed', type: '', installationPath: p.newVortexModId,
                ...(p.archiveId ? { archiveId: p.archiveId } : {}),
                attributes: { name: p.m.name, installTime: new Date().toISOString(), ...p.attributes },
            },
        }));
        const results = await withBridgeRetry(() => bridgeClient.createModsBatch(createItems));
        if (Array.isArray(results)) {
            for (const r of results) createResultsByModId.set(r.modId, r.ok === true);
        }
        // A null response means the WHOLE request never got a usable answer -- every item in it
        // falls through to the shared live-state fallback below, same as before, just scoped per
        // item instead of inline.
    }

    const registered = [];
    for (const p of chunk) {
        let createOk = true;
        let attrsOk = true;
        if (!p.existingVortexModId) {
            createOk = createResultsByModId.get(p.newVortexModId) === true;
            if (!createOk) {
                const snap = await getSharedModsSnapshot();
                createOk = !!(snap && snap.mods[p.newVortexModId]);
                // The create call itself didn't confirm success before we fell back to this live
                // re-check -- registration may have landed but we can't be sure the attributes
                // payload specifically made it through intact, so re-send them explicitly as a
                // safety net (the one case this merge still costs a second call, same as before).
                if (createOk) {
                    attrsOk = await withBridgeRetry(() => bridgeClient.setModAttributes(p.newVortexModId, p.attributes));
                }
            }
            // Real false negative, confirmed live (2026-08-28): the shared snapshot above is fetched
            // ONCE, lazily, the first time any mod in this loop needs it -- for a mod near the END of
            // a real batch, Vortex's own real async create-mod event (a genuine filesystem side
            // effect, not an atomic dispatch) can still be finishing when that ONE shared snapshot was
            // taken, even though the mod registers moments later. Confirmed via a real live apply: a
            // mod reported "Failed" here was independently verified -- files fully extracted (107 real
            // files on disk) AND genuinely registered in Vortex's own live mod list -- at the exact
            // same moment this code was about to report it as a failure. verifyModLiveState (already
            // proven in retryModExtraction's own single-mod path, but never wired into this main batch
            // loop until now) does a FRESH, individually-retried check instead of reusing the shared
            // snapshot -- can only ever correct a false "Failed" into a true "ok" here, never mask a
            // real one, since it reads real live Vortex state rather than guessing.
            if (!createOk) {
                const liveState = liveStateFromSnapshot(await getVerifyTierSnapshot(), p.newVortexModId);
                createOk = liveState.registered;
                if (createOk) {
                    attrsOk = await withBridgeRetry(() => bridgeClient.setModAttributes(p.newVortexModId, p.attributes));
                }
            }
            // One real bounded retry, registration ONLY (2026-08-28, director's own ask, "check first"
            // -- staging is already confirmed to have real content, since only a mod that survived
            // Phase 1 extraction ever reaches this loop, so there's nothing to re-extract here). The
            // batch createModsBatch call and the shared/individual live-state checks above all failed
            // to confirm registration -- as a last resort before giving up, try the SAME single-mod
            // createMod the Retry-button path already uses, once, directly for just this one mod.
            if (!createOk) {
                const retryCreateOk = await withBridgeRetry(() => bridgeClient.createMod(p.newVortexModId, {
                    id: p.newVortexModId, state: 'installed', type: '', installationPath: p.newVortexModId,
                    ...(p.archiveId ? { archiveId: p.archiveId } : {}),
                    attributes: { name: p.m.name, installTime: new Date().toISOString(), ...p.attributes },
                }));
                createOk = retryCreateOk === true;
                if (!createOk) {
                    // The direct retry call itself may have hit the same lost-response risk every
                    // other real write in this file already accounts for -- one more live read before
                    // truly giving up.
                    const liveStateAfterRetry = await verifyModLiveState(p.newVortexModId);
                    createOk = liveStateAfterRetry.registered;
                }
                if (createOk) {
                    attrsOk = await withBridgeRetry(() => bridgeClient.setModAttributes(p.newVortexModId, p.attributes));
                }
            }
            if (!createOk) {
                sayIfGivenUp(unansweredBeforeRegister, true);
                p.finishAdded({ name: p.m.name, ok: false, error: "Files were extracted, but Vortex couldn't register this as a new mod after real retries -- check Vortex's own log.", vortexModId: p.newVortexModId });
                continue;
            }
        } else {
            // Already live-tracked by Vortex under a matching identity (existingVortexModId resolved
            // above via resolveLiveModId -- md5/tag/modId+fileId) -- createMod is skipped entirely.
            // Deliberately NO attribute write here (2026-08-29, real live-confirmed corruption): this
            // used to unconditionally overwrite the matched mod's own modName/logicalFileName/version/
            // fileMD5/modId/fileId/referenceTag with THIS collection's own m.source values. A live
            // case caught it doing real damage -- a collection.json entry with the WRONG Nexus fileId
            // (a curation mistake, confirmed via Nexus's own API: the collection meant to add a small
            // OPTIONAL file but the entry's fileId pointed at a completely different MAIN file) still
            // matched an already-installed, unrelated mod ("Pandora Behaviour Engine v4.4.0-beta",
            // legitimately a member of a DIFFERENT collection, "Body Swap updated") purely because its
            // real identity happened to satisfy the match -- and this write then relabeled that shared
            // mod as "Pandora XPMSE Behavior Patch" (the WRONG collection's own name for it), corrupting
            // how it displays for every collection/user context that shares it, not just this one.
            // A genuine identity match means these values are ALREADY correct by definition (that's
            // literally how the match was found) -- there is no legitimate reason to rewrite them, only
            // risk when the match itself turns out to be based on bad source data. Nothing else needs a
            // write here either: a matched mod already has real content on disk (Phase 1 extraction
            // above reused its own existing staging folder via classifyMod's knownVortexModId), so this
            // branch is now a pure no-op past the createMod skip. The collection MEMBERSHIP rule this
            // mod's Added-loop writes further below (2c) is unaffected -- a genuinely shared mod
            // legitimately belonging to two collections is normal, correct Vortex behavior; it's only
            // the attribute overwrite that had no valid reason to happen.
            attrsOk = true;
        }
        // The download's own side of the link, for a mod this loop just created (a failure never fails the install).
        if (!p.existingVortexModId && p.archiveId) await bridgeClient.setDownloadInstalled(p.archiveId, p.newVortexModId);
        registered.push({ ...p, attrsOk });
    }

    // 2b: enable -- every mod that made it past registration needs its own profile Enabled flip
    // (see this block's original header comment for why -- unlike an Updated mod, a brand-new mod
    // has no prior profile entry to inherit from). setModsEnabledBatch IS one atomic
    // batchDispatch across the whole array (see its own header comment) -- if the request comes
    // back null, the WHOLE dispatch is uncertain, not just individual items.
    const enableResultsByModId = new Map();
    // A copy that was already installed and switched off stays off.
    const toEnable = registered.filter((p) => !p.keepDisabled);
    if (toEnable.length > 0) {
        const enableItems = toEnable.map((p) => ({ modId: p.newVortexModId, enable: true }));
        const results = await withBridgeRetry(() => bridgeClient.setModsEnabledBatch(enableItems));
        if (Array.isArray(results)) {
            for (const r of results) enableResultsByModId.set(r.modId, r.ok === true);
        }
    }

    // 2c: collection membership -- same batching, same all-or-nothing-dispatch reasoning as enable.
    // Every item in this ONE call targets the SAME collectionModId (the rule's own subject), so
    // results are matched back by POSITION, not modId, unlike create/enable above.
    //
    // Stale bundle-mod rule cleanup (2026-08-30, director-caught real duplicate: Vortex's own
    // native collection installer can leave behind an incomplete "requires" rule for a bundle mod
    // it never actually finished installing -- confirmed live, MP_Melony.7z showed permanently
    // stuck at "Install pending"/a garbage "0.0.0" version in Vortex's own Collection page, sitting
    // ALONGSIDE the real, correct rule this apply's own registration below then added for the SAME
    // bundle, once it actually succeeded). A bundle-type mod has no modId/fileId to identify it by
    // (see buildCollectionMembershipRule's own header comment) -- its own `reference.description`
    // (the bundle's plain name, e.g. "MP_Melony.7z") is the only real identity signal, so ANY
    // existing rule sharing that description but a DIFFERENT `tag` is a stale leftover for the same
    // logical bundle slot, not a legitimate second member. Only ever removes a rule that's about to
    // be immediately superseded by a freshly-added correct one in this SAME batched dispatch --
    // never a standalone cleanup pass with no replacement.
    const staleBundleRuleRemovals = new Map(); // registered index -> rule to remove
    const bundleCandidates = registered.filter((p) => p.m.source && p.m.source.type === 'bundle');
    if (bundleCandidates.length > 0) {
        const existingRules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId));
        if (Array.isArray(existingRules)) {
            for (let i = 0; i < registered.length; i += 1) {
                const p = registered[i];
                if (!p.m.source || p.m.source.type !== 'bundle') continue;
                const newTag = p.effectiveMod.source && p.effectiveMod.source.tag;
                const stale = existingRules.find((r) => r.reference && r.reference.description === p.m.name
                    && r.reference.tag !== newTag);
                if (stale) staleBundleRuleRemovals.set(i, stale);
            }
        }
    }

    // Positions are kept via origIndex so membershipResults[i] below lines up with registered[i].
    let membershipResults = new Map(); // registered index -> {ok} | undefined (undefined = intentionally skipped)
    const membershipWrites = new Map(); // registered index -> { add, replaced }: what its write was to do
    const membershipEligible = registered
        .map((p, i) => ({ p, i }));
    if (membershipEligible.length > 0) {
        // One rule per distinct file (2026-11-23): never add a rule for a file the collection already has a rule for (same
        // fileMD5, then same Nexus modId:fileId), nor a second one inside this very batch.
        const liveRulesNow = await getSharedCollectionRules();
        const taken = new Set();
        for (const r of (Array.isArray(liveRulesNow) ? liveRulesNow : [])) for (const k of ruleTargetKeys(r)) taken.add(k);
        const toSend = [];
        membershipEligible.forEach(({ p, i }) => {
            const add = buildCollectionMembershipRule(p.m, p.effectiveMod);
            const keys = ruleTargetKeys({ reference: add.reference });
            const there = (Array.isArray(liveRulesNow) ? liveRulesNow : []).filter((r) => ruleTargetKeys(r).some((k) => keys.includes(k)));
            const plan = addedMembershipWrites({
                collectionModId, add, there, reinstalled: p.reinstalled, staleBundle: staleBundleRuleRemovals.get(i),
                taken: keys.some((k) => taken.has(k)),
            });
            keys.forEach((k) => taken.add(k));
            if (plan.skippedExisting) membershipResults.set(i, { ok: true, skippedExisting: true });
            else membershipWrites.set(i, { add, replaced: plan.items.map((item) => item.remove).filter(Boolean) });
            // Only the write that carries the new rule answers for this mod.
            plan.items.forEach((item, n) => toSend.push({ i: n === 0 && !plan.skippedExisting ? i : -1, item }));
        });
        if (toSend.length > 0) {
            const results = await withBridgeRetry(() => bridgeClient.applyRuleChangesBatch(toSend.map((t) => t.item)));
            if (Array.isArray(results) && results.length === toSend.length) {
                toSend.forEach(({ i }, pos) => { if (i >= 0) membershipResults.set(i, results[pos]); });
            }
        }
    }

    // Registering/enabling a mod does NOT make it show as "part of this collection" in Vortex's own
    // UI -- that's the separate membership rule above (see buildCollectionMembershipRule's own
    // header comment for the full trace). No per-mod deploy anywhere in this loop (2026-08-27,
    // director's own architecture call): this project never touches Data/ or creates hardlinks/
    // symlinks itself -- that's exclusively Vortex's OWN job, done ONCE via the Apply Result
    // screen's own explicit "Deploy" button (POST /deploy-all, web/update-collection-v2-routes.js)
    // after every mod in this apply is extracted/registered/ruled, matching the native "Deploy
    // Mods" button exactly.
    // For a write with no yes: the rules as they are AFTER it, read once for the group and only if needed. The read
    // above was taken before any write, so it can show neither a rule that landed nor one that should have gone.
    let rulesAfterWrite;
    async function getRulesAfterWrite() {
        if (rulesAfterWrite === undefined) {
            rulesAfterWrite = (await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS)) || null;
        }
        return rulesAfterWrite;
    }

    for (let i = 0; i < registered.length; i += 1) {
        const p = registered[i];
        try {
            let enabledOk = p.keepDisabled || enableResultsByModId.get(p.newVortexModId) === true;
            if (!enabledOk) {
                const snap = await getSharedModsSnapshot();
                enabledOk = !!(snap && snap.enabledModKeys.includes(p.newVortexModId));
            }
            let membershipOk = membershipResults.get(i)?.ok === true;
            if (!membershipOk) {
                const rules = await getRulesAfterWrite();
                membershipOk = !!(rules && rules.some((r) => showsWriteLanded(r, p.m.source, membershipWrites.get(i))));
            }

            // ok is TRUE once genuinely registered (the one real "does this mod fundamentally exist
            // as far as Vortex is concerned" gate now that deploy is deferred -- also what the
            // collection.json merge below keys on). attrsOk/enabledOk/membershipOk are surfaced
            // separately rather than silently folded away: a mod can land registered with stale/
            // missing metadata, the wrong Enabled checkbox state, or no collection association, and
            // that's real, honest information worth showing rather than a blanket "it worked" --
            // matches this project's own "never run a real action silently" standing rule for RESULT
            // reporting, not just progress (DESIGN.md, commit 4bdd307).
            const ok = true;
            const problems = [];
            if (!p.attrsOk) problems.push(ADDED_DETAILS_STALE_PROBLEM);
            if (p.archiveUnset) problems.push(ARCHIVE_UNSET_ADDED_PROBLEM);
            if (p.archiveLeftover) problems.push(ARCHIVE_LEFTOVER_ADDED_PROBLEM);
            if (!enabledOk) problems.push("the Mods table's Enabled checkbox may not reflect this mod");
            if (!membershipOk) problems.push("Vortex may not show this mod as part of the collection");
            // Real, non-blocking heads-up (2026-08-31, see extractMany's own header comment for the
            // full mechanism) -- a genuinely bad member inside an otherwise-healthy archive (confirmed
            // real: a 7-Zip "Incorrect reparse stream" bug on a specific .txt entry). This mod still
            // installed successfully with everything ELSE the archive had; only note it, never flip ok.
            if (p.rebuildResult.skippedFiles && p.rebuildResult.skippedFiles.length > 0) {
                problems.push(`${p.rebuildResult.skippedFiles.length} file(s) inside this mod's package couldn't be extracted -- you may want to let the mod author know`);
            }
            p.finishAdded({
                name: p.m.name, ok, vortexModId: p.newVortexModId, attributesRefreshed: p.attrsOk,
                enabled: enabledOk, membershipLinked: membershipOk, archiveUnset: p.archiveUnset || undefined,
                fileCount: p.rebuildResult.fileCount,
                skippedFiles: p.rebuildResult.skippedFiles || undefined,
                autoResolvedDuplicate: p.rebuildResult.autoResolvedDuplicate || undefined,
                problems: problems.length > 0 ? problems : undefined,
                error: problems.length > 0 ? `${problems.join('; ')} -- check Vortex's own log.` : null,
            });
        } catch (e) {
            p.finishAdded({ name: p.m.name, ok: false, error: e.message });
        }
    }

}

// Does this rule, read after a write that got no yes, show the write landed? It must make the file a member, and not be
// one of the rules the write was to replace (still there when it failed) unless it is exactly the new rule.
function showsWriteLanded(rule, source, write) {
    if (!linksFile(rule, source)) return false;
    if (!write) return true;
    const same = (other) => isDeepStrictEqual(rule, JSON.parse(JSON.stringify(other)));
    return same(write.add) || !write.replaced.some(same);
}

// The rule writes for one newly added mod. `there`: the collection's rules already naming its file. `taken`: this batch
// or the collection already has a rule for it. -> { items, skippedExisting }; unless skipped, items[0] adds the rule.
function addedMembershipWrites({ collectionModId, add, there, reinstalled = false, staleBundle = null, taken = there.length > 0 }) {
    const replace = (going) => ({ items: collectionRulesAudit.replacementItems(collectionModId, going, add), skippedExisting: false });
    // Reinstalled with the later choices: every rule already there for this file (it can be several) is replaced by the one new rule.
    if (reinstalled) return replace(there);
    if (staleBundle) return replace([staleBundle]);
    // Installing a mod Vortex had marked "not picked": that rule is replaced, so the installed mod is not left flagged.
    const notPicked = there.filter(isNotPicked);
    if (notPicked.length > 0) {
        if (notPicked.length === there.length) return replace(notPicked);
        // A good rule is there already and stays, also when Vortex sees it as the same rule as a flagged one.
        return { items: collectionRulesAudit.removalItems(collectionModId, notPicked, there.filter((r) => !isNotPicked(r))), skippedExisting: true };
    }
    return taken ? { items: [], skippedExisting: true } : replace([]);
}

// All newly extracted mods, one group at a time (ADDED_REGISTER_CHUNK_SIZE): "N / M — Registering new mods", each group's rows finished
// before the next group starts.
async function registerAddedInGroups({ addedPending, collectionModId, shared, onProgress = () => {} }) {
    for (let start = 0; start < addedPending.length; start += ADDED_REGISTER_CHUNK_SIZE) {
        const chunk = addedPending.slice(start, start + ADDED_REGISTER_CHUNK_SIZE);
        onProgress({ type: 'progress', current: start, total: addedPending.length, message: ADDED_REGISTER_TEXT });
        await registerAddedChunk({ chunk, collectionModId, shared, onProgress });
        onProgress({ type: 'progress', current: start + chunk.length, total: addedPending.length, message: ADDED_REGISTER_TEXT });
    }
}

async function runApplyUnpaused({ prepared, collectionModId, staging, downloads, syncBackupRoot, keepRemovedModIds, ignoreDependencyBreaks, deleteArchives, onProgress = () => {} }) {
    const { review, collection, isOwnCollection, data, keptModIds, dependencyBreaks, resolvedFomodChoices, newCollectionJsonRaw } = prepared;
    const bridgeFailuresAtStart = bridgeClient.getBridgeFailureTotals ? bridgeClient.getBridgeFailureTotals() : null;

    // Apply-start boundary marker (2026-09-01, director's own request after today's real bugs took
    // real forensic effort to trace from live API snapshots alone -- see the archiveId logging just
    // above for the concrete incident this responds to). One clear line per apply, naming the
    // collection/revision and every bucket's size, so any other log line from this same run can be
    // correlated to "which apply, which collection" without cross-referencing timestamps against
    // screenshots. collectionModId doubles as this apply's own correlation id for every log line
    // below that also names it.
    console.log(`[update-collection-v2-runner] APPLY START collectionModId="${collectionModId}" name="${review.collectionName}" rev ${review.installedRevision ?? '?'} -> ${review.newRevisionNumber ?? '?'} `
        + `updated=${review.updated.length} added=${review.added.length} removed=${review.removed.length} keepInstalled=${(keptModIds || []).length} deleteArchives=${!!deleteArchives}`);
    const t_applyStart = Date.now();

    // The review this apply is built on is about to become stale the moment real writes start below
    // -- see reviewUpdateCore's own cache header comment. Invalidated here, not at prepareApply's own
    // read, so a retry (dependency-break/FOMOD gate resolved, apply re-called) still gets the cheap
    // cache hit right up until an actual write genuinely begins.
    invalidateReviewCache(collectionModId);

    onProgress({ type: 'phase', message: 'Taking a backup snapshot…' });
    const backupSnapshot = await captureLiveBackupSnapshot({
        collectionModId, collectionName: review.collectionName, staging, data,
    });
    let backupPath = null;
    let backupError = null;
    if (backupSnapshot && syncBackupRoot) {
        try {
            backupPath = syncLib.saveBackup(backupSnapshot, syncBackupRoot);
        } catch (e) {
            backupError = e.message;
        }
    } else if (!syncBackupRoot) {
        backupError = 'No backups folder is configured under Settings -- set one before applying a real update.';
    } else {
        backupError = "Couldn't read this collection's live rules to build a backup snapshot.";
    }
    if (!backupPath) {
        // No backup, no apply -- this is the first operation in this whole effort that can change
        // files Skyrim itself loads; skipping the backup step is never acceptable here.
        const err = new Error(`Cannot proceed without a safety backup. ${backupError || ''}`.trim());
        err.code = 'BACKUP_FAILED';
        throw err;
    }

    const matcher = buildLiveIdentityIndex(data.mods);
    // Fetched ONCE for the whole apply (2026-08-27, director-caught excess-call-count issue) --
    // every resolveDownloadIdForArchive() call below used to re-fetch the ENTIRE downloads list
    // fresh per mod (23 separate GET /downloads round trips on a 23-new-mod apply, on top of the
    // Updated loop's own). Downloads don't change mid-apply, so one snapshot here, threaded through
    // as an optional param, matches the same "fetch once, reuse" pattern data.mods/matcher already
    // established just above.
    const downloadsSnapshot = await withBridgeRetry(() => bridgeClient.getAllDownloads());
    if (downloadsSnapshot) downloadsSnapshot.__readAt = Date.now(); // resolveOrRegisterArchiveId re-reads only when this gets old

    // Phase 2b (2026-08-18): Ignored/Disabled preservation -- the one thing Update Collection
    // (Classic) already does well that Phase 2 shipped without. Classic's own applyIgnores/
    // applyDisables (vortex-sync/lib.js) are built around a fundamentally different flow (they run
    // either side of a full native Vortex reinstall, requiring Vortex closed) and don't fit this
    // phase's in-place-re-extraction mechanism at all -- see TECHNICAL.md's "Phase 2b" section for
    // the full reasoning. What DOES carry over directly: captureLiveBackupSnapshot above already
    // captures this collection's ignored/disabled state in the exact shape needed (backupSnapshot.
    // ignored: rule refs; backupSnapshot.disabled: live mods, including their own vortexModId, not
    // currently in data.enabledModKeys) -- Phase 2b's whole job is USING that already-captured data,
    // not re-deriving it.
    //
    // Ignored: a mod flagged ignored:true on the collection's own rules may never have actually been
    // installed by Vortex in the first place (that's what "ignored" means to Vortex's own install
    // flow) -- if such a mod also shows up in this diff's Updated/Removed buckets (collection.json's
    // raw mods[] is a separate concept from the rules' ignored flag), attempting extraction/removal
    // on it would either fail confusingly or act on a mod that was never really present. Skipped
    // cleanly instead, `ok: null` (the SAME convention addedResults already uses for Phase-3-deferred
    // Added mods) so the collectionJsonUpdated merge below leaves its existing local entry untouched.
    //
    // Disabled: a REAL bug in Phase 2's own shipped code, found while researching this -- the Updated
    // loop's `deployMod(vortexModId, true)` below is hardcoded, which force-enables a mod the user
    // had deliberately disabled as an unintended side effect of redeploying its updated files. Fixed
    // by tracking which live mod ids this apply's Updated loop actually force-enabled
    // (touchedVortexModIds), then -- ONLY after the whole update finishes -- re-disabling whichever of
    // THOSE were captured as disabled beforehand. Deliberately scoped to touched mods only, not every
    // disabled member of the collection: an untouched mod's enabled state was never disturbed by this
    // apply (Phase 2 never redeploys a mod it didn't re-extract), so re-issuing a disable call on it
    // would be a redundant, wasted round-trip -- a real collection here can have 100+ disabled mods.
    const ignoredMatcher = syncLib.makeIdentityMatcher(backupSnapshot.ignored);
    const touchedVortexModIds = new Set();

    const updatedResults = [];
    // Tracks the effective NEW mod entry actually used for each Updated-bucket item -- for a mod
    // the FOMOD gate resolved a fresh real pick for, this is `u.new` with `choices` overridden, so
    // the collection.json merge below persists what was ACTUALLY extracted, not the stale/absent
    // recorded choices. A future Rebuild This Mod on this same mod then replays the real pick that
    // was just made, instead of re-hitting the same "needs a choice" gate every time.
    const effectiveNewByOld = new Map();
    // Same reasoning as effectiveNewByOld above, for the Added-mod install loop below -- keyed by
    // the ORIGINAL review.added entry (object identity, same convention) rather than modId, since
    // that's what the collection.json merge iterates to decide which Added mods actually succeeded.
    const effectiveAddedByOriginal = new Map();
    // Every mod this apply updates or adds, for the one pass that confirms its download link (and, when a write was not
    // answered, its saved details). key = 'updated' | 'added', index = its place in that result list.
    const linkWants = [];
    // What each plugin of the mods about to be updated reads as now, so "Review and clean up" can put it back.
    const pluginsBefore = await ucv2CleanUp.capturePluginStates(bridgeClient, review.updated
        .map((u) => (u.ownCopy && data.mods[u.ownCopy.vortexModId] ? u.ownCopy.vortexModId : resolveLiveModId(matcher, u.old.source)))
        .filter(Boolean)
        .map((id) => ({ vortexModId: id, dir: path.join(staging, (data.mods[id] || {}).installationPath || id) })));
    for (let updatedI = 0; updatedI < review.updated.length; updatedI += 1) {
        const u = review.updated[updatedI];
        // Keyed by u.old.source (not u.new) so it's byte-identical to the frontend's own
        // ucv2UpdatedModId(u) lookup -- both describe the same live mod, but matching the EXACT
        // helper the review table already uses to key its rows avoids any chance of drift between
        // the two call sites ever silently breaking the mod-start/mod-complete row lookup. See
        // sourceModFileKey's own header comment for why this is modId:fileId, not modId alone.
        const modId = sourceModFileKey(u.old.source, u.new.name);
        onProgress({ type: 'progress', message: `Extracting ${u.new.name}…`, current: updatedI + 1, total: review.updated.length });
        onProgress({ type: 'mod-start', modId, name: u.new.name });
        const finishUpdated = (result) => {
            // modId (2026-08-23) -- carried onto the pushed result too, not just the SSE frame, so
            // Apply Result's own per-problem Retry button knows which mod to re-run (POST
            // /apply/retry-mod's own real target identifier).
            updatedResults.push({ ...result, modId, newSource: u.new.source });
            onProgress({
                type: 'mod-complete', modId, name: u.new.name, ok: result.ok,
                error: result.error || null, action: result.action || null, status: result.status || null,
            });
        };
        // Your own copy (or a listed file you already have) is updated even though an older file is ignored.
        if (!u.ownCopy && !u.ignoreReplaced && ignoredMatcher(u.old.source)) {
            finishUpdated({ name: u.new.name, ok: null, action: 'ignored-skipped' });
            continue;
        }
        // Keep-installed-version choice -- checked before ignored-skipped's own resolution attempt
        // so the user's explicit choice is never overridden. Deliberately NOT touched at all (no
        // extraction, no deploy, no attribute refresh) -- the whole point is leaving this mod's
        // files/version exactly as they are. ok: null (same convention as ignored-skipped/added
        // mods) so the collection.json merge below leaves this mod's existing (still-accurate) local
        // entry untouched -- replacing it with the new revision's data would misdescribe what's
        // actually installed. Accepted, deliberate trade-off, same one ignored-skipped already
        // carries: this mod keeps showing as "needs update" on every future Check for Updates,
        // harmlessly, since this same check will keep skipping it every time.
        if (keptModIds.has(sourceModFileKey(u.old.source, u.new.name))) {
            finishUpdated({ name: u.new.name, ok: null, action: 'kept-installed-version' });
            continue;
        }
        // Your own copy is named by its Vortex id: its saved tag may also be another rule's.
        let vortexModId = u.ownCopy && data.mods[u.ownCopy.vortexModId] ? u.ownCopy.vortexModId : resolveLiveModId(matcher, u.old.source);
        if (!vortexModId) {
            // Real case, not theoretical -- caught live during this task's own verification: an
            // EARLIER apply attempt (this same collection, a retry after a partial failure) already
            // genuinely succeeded on this exact mod, so its live identity has already moved past the
            // OLD (review's own `u.old`) fileId/md5 -- resolving against the old identity correctly
            // fails to find it anymore, but that's success, not absence. Check the NEW identity
            // before giving up -- if IT resolves, this mod is already correctly up to date...
            const alreadyUpdatedModId = resolveLiveModId(matcher, u.new.source);
            if (alreadyUpdatedModId) {
                // ...but identity alone isn't proof the mod is actually intact -- the director's own
                // real catch: this used to trust the identity match and skip re-extraction outright,
                // even though a mod's staging folder can go missing files (a failed prior extraction,
                // a manual delete, damage from removing a shared mod) while Vortex's live record still
                // matches. Same missing-files-scan.js engine Rebuild Missing Files already uses for
                // exactly this question, reused as-is (not rebuilt) -- its own existingStagingFolder
                // check inside classifyMod is already a cheap "does staging even have anything in it"
                // first pass before the costlier archive-list-and-diff, so this only pays full price
                // for a folder that's genuinely there but wrong, not for one that's obviously empty.
                let stagingComplete = false;
                try {
                    const scan = await scanOneMod(u.new, {
                        downloadsDir: downloads, stagingDir: staging, sevenZipExe,
                        knownVortexModId: alreadyUpdatedModId, collectionModId,
                    });
                    stagingComplete = scan.bucket === 'ok';
                } catch {
                    // Couldn't tell either way -- don't trust the shortcut, re-extract for real below.
                    stagingComplete = false;
                }
                if (stagingComplete) {
                    // Done by an earlier try: its link may be the half that try never wrote.
                    linkWants.push({ key: 'updated', index: updatedResults.length, want: linkWant({ vortexModId: alreadyUpdatedModId, mod: u.new, previous: (data.mods[alreadyUpdatedModId] || {}).archiveId }) });
                    finishUpdated({ name: u.new.name, ok: true, action: 'already-up-to-date' });
                    continue;
                }
                // Staging is genuinely incomplete despite the identity match -- fall through into the
                // SAME re-extraction path used below, using this already-resolved live mod id (this
                // mod's real, existing slot) rather than treating it as absent from Vortex entirely.
                vortexModId = alreadyUpdatedModId;
            } else {
                finishUpdated({ name: u.new.name, ok: false, error: "Couldn't find this mod in Vortex's current live state -- it may have been removed since Review ran." });
                continue;
            }
        }
        try {
            // Same "Download missing archives automatically" Settings toggle Missing Masters/
            // Rebuild Collection already follow (2026-08-18, director's own explicit call after a
            // real archive-mismatch case during this task's own verification: "if no archive or the
            // current archive doesn't fully match all the metadata, we download the archive like
            // Vortex would do") -- read fresh per apply, not baked into config at server startup.
            const allowAutoDownload = mayTryDownload();
            // A mod the FOMOD-choice gate above resolved a fresh real pick for gets THAT choices
            // block instead of the new revision's own (stale-or-absent) recorded one -- everything
            // else about the mod (source/version/name) is unchanged, only `choices` is overridden.
            const freshFomodChoices = resolvedFomodChoices.get(fomodNeedKey(u.new));
            const effectiveNewMod = freshFomodChoices ? { ...u.new, choices: freshFomodChoices } : u.new;
            effectiveNewByOld.set(u.old, effectiveNewMod);
            // knownVortexModId is always passed to classifyMod for this bucket (an existing,
            // already-registered slot, never a fresh install), so its own targetFolderName ===
            // vortexModId every time (rebuild-mod.js: `targetFolderName = knownVortexModId ||
            // archiveBaseName`) -- safe to build this mod's real staging path before rebuilding.
            const traceState = updateTrace.modBefore({ u, vortexModId, stagingModDir: path.join(staging, vortexModId), bridgeClient });
            const rebuildResult = await rebuildSingleMod({
                vortexModId, gameId: syncLib.GAME_ID, downloadsDir: downloads, stagingDir: staging,
                mod: effectiveNewMod, allowAutoDownload, collectionModId,
                // 'all' (2026-08-22, the real fix): Update Collection v2's whole job is moving this
                // mod to the new revision's own content -- unlike Rebuild Collection (verifying an
                // EXISTING install against its own recorded archive, where a mismatch is a genuine
                // "did something change locally?" question worth pausing on), there is no scenario
                // here where preserving what's currently on disk over the new revision is correct.
                // Makes FAILED_MISMATCH_NOT_TOUCHED unreachable from this call site -- see
                // rebuild-mod.js's own resolveMode header comment for the full real behavior.
                resolveMode: 'all',
                onPhase: (phase) => onProgress({ type: 'mod-phase', modId, phase }),
                onDownloadProgress: retrySupport.downloadFrames(onProgress, modId, u.new.name).onProgress,
            });
            updateTrace.modAfter({ state: traceState, result: rebuildResult });
            if (rebuildResult.status !== 'REBUILT') {
                // classifyMod couldn't extract (no archive, open FOMOD, excepted) or rebuildMod
                // found a real content mismatch / a mid-swap failure -- either way, staging was NOT
                // changed to the new content (or, for CRITICAL_MANUAL_RESTORE_NEEDED, needs a human
                // -- see rebuild-mod.js's own comment), so this mod is deliberately NOT deployed.
                // See describeApplyFailure's own header comment for the priority order and the real
                // plain-language replacements for the known statuses that would otherwise leak a raw
                // internal string straight to the user.
                finishUpdated({
                    name: u.new.name, ok: false, error: describeApplyFailure(rebuildResult, modFileLabel(u.new)),
                    status: rebuildResult.status || rebuildResult.kind, code: applyFailureCode(rebuildResult),
                });
                continue;
            }
            // Metadata refresh -- Vortex's own UI would have set these via InstallManager; this
            // project's own faster extraction bypasses InstallManager entirely, so this is the
            // explicit follow-up step the director asked for instead. archiveId resolved by matching
            // the NEW archive's own real download record (localPath) against the live downloads
            // list, same identity signal Clean Up's own buildDownloadLookup already established.
            // Reuses the ONE downloads snapshot fetched at the top of runApply (see downloadsSnapshot's
            // own header comment) instead of a fresh GET /downloads per mod.
            await holdWhileBusy(onProgress);
            const archiveOutcome = {};
            const archiveMatch = await resolveOrRegisterArchiveId(u.new, downloads, downloadsSnapshot, archiveOutcome);
            // Confirmed via real source (mod_management/reducers/mods.ts): setModAttributes MERGES
            // into the mod's existing attributes, it does not replace them wholesale -- any field
            // NOT included here (customFileName in particular -- the user's own local rename, if
            // they made one) is left completely untouched, deliberately.
            const attributes = {
                // The "newest" fields too, so Vortex does not show an update arrow for the file just installed.
                ...continueClassify.newestFieldsFor((data.mods[vortexModId] || {}).attributes, u.new.source && u.new.source.fileId, (archiveMatch && archiveMatch.fileVersion) || u.new.version),
                // The install picks this extraction used, so the next review sees them as applied.
                ...(isRealFomodChoices(effectiveNewMod.choices) ? { installerChoices: effectiveNewMod.choices } : {}),
                // Prefer the real download's own fileVersion over collection.json's recorded
                // version -- see resolveDownloadIdForArchive's own header comment for the full real
                // mismatch this avoids (confirmed live: a "1.2"-vs-"1.2.0" split in Vortex's own
                // Version dropdown, only one of which had a working "Open Archive").
                version: (archiveMatch && archiveMatch.fileVersion) || u.new.version, modName: u.new.name,
                fileMD5: u.new.source && u.new.source.md5, modId: u.new.source && u.new.source.modId,
                fileId: u.new.source && u.new.source.fileId, fileSize: u.new.source && u.new.source.fileSize,
                logicalFileName: u.new.source && u.new.source.logicalFilename,
                referenceTag: u.new.source && u.new.source.tag,
                ...(archiveMatch ? { archiveId: archiveMatch.archiveId } : {}),
                // The name of the NEW archive file (2026-11-21): the update used to leave the old archive's name here
                // ("H.O.A." kept naming its old .7z). customFileName, the person's own rename, is left alone.
                ...(archiveMatch && archiveMatch.fileName ? { fileName: archiveMatch.fileName } : {}),
                // Bundle-type mod tags (2026-08-26, Missing Masters bundle-support fix) -- this
                // app's own custom Vortex attributes (Vortex's per-mod attributes are a free-form
                // bag, confirmed via source), recorded so a later single-mod repair with no
                // collection.json in scope (Missing Masters' own general scan) can recognize this
                // mod came from a bundle and resolve its parent collection package -- see
                // build-mod-from-vortex-state.js's shapeMod() and rebuild-single-mod.js's own
                // collectionModId fallback for the read-back side.
                ...(u.new.source && u.new.source.type === 'bundle'
                    ? { bundleFileExpression: u.new.source.fileExpression, bundleCollectionModId: collectionModId }
                    : {}),
            };
            const attrsOk = await bridgeClient.setModAttributes(vortexModId, attributes);
            touchedVortexModIds.add(vortexModId);
            // Both halves of the link, after the details are saved. Neither waits for the other's answer (a busy Vortex
            // answers late after doing the work); the pass after these loops reads Vortex and confirms them.
            const previousArchiveId = (data.mods[vortexModId] || {}).archiveId;
            if (archiveMatch) {
                await archiveLink.pointAtNewArchive(bridgeClient, vortexModId, archiveMatch.archiveId, u.new.name);
                await archiveLink.linkNewArchive(bridgeClient, archiveMatch.archiveId, vortexModId, downloadsSnapshot && downloadsSnapshot.files);
            }
            linkWants.push({ key: 'updated', index: updatedResults.length, saved: attributes, want: linkWant({ vortexModId, mod: u.new, archiveId: archiveMatch && archiveMatch.archiveId, previous: previousArchiveId, details: attrsOk ? null : attributes }) });
            // No per-mod deploy here anymore (2026-08-27, director's own architecture call): this
            // project never touches Data/ or creates hardlinks/symlinks itself -- that's exclusively
            // Vortex's OWN job. Every mod in this apply gets extracted/registered/ruled first; the
            // Apply Result screen's own explicit "Deploy" button (POST /deploy-all, web/update-
            // collection-v2-routes.js) triggers the real, single deployAllMods() afterward, matching
            // the native "Deploy Mods" button and Vortex's own real install/update flow exactly.
            finishUpdated({
                name: u.new.name, ok: true, attributesRefreshed: attrsOk,
                fileCount: rebuildResult.fileCount,
                skippedFiles: rebuildResult.skippedFiles || undefined,
                autoResolvedDuplicate: rebuildResult.autoResolvedDuplicate || undefined,
                archiveUnset: archiveOutcome.unset || undefined,
                error: attrsOk
                    ? (archiveOutcome.unset ? ARCHIVE_UNSET_UPDATED_MESSAGE : (archiveOutcome.leftover ? ARCHIVE_LEFTOVER_NOTE : null))
                    : "Files were re-extracted, but Vortex's metadata refresh didn't confirm -- check Vortex's own log.",
            });
        } catch (e) {
            updateTrace.modFailed({ state: null, error: e });
            finishUpdated({ name: u.new.name, ok: false, error: e.message });
        }
    }
    // Per-mod keep/remove (2026-08-26, replacing the old all-or-nothing removedChoice) -- checkbox
    // semantics on the review screen are "checked = keep" (checked by DEFAULT, since the safer
    // default is protecting a mod something else might still need, e.g. one flagged "required by
    // another installed collection" -- director's own call). keepRemovedModIds is the set of
    // review.removed[] row keys the user left checked; everything else in review.removed gets
    // removed for real, same as the old 'remove' branch did unconditionally.
    //
    // Key is modId:fileId, NOT modId alone -- confirmed real, 2026-08-26: a single Nexus mod page can
    // ship several separate optional files that all end up in review.removed independently (e.g.
    // three different fileIds under the same modId 98945). modId alone would silently collapse their
    // keep/remove choice into one. Must match the frontend's own ucv2RemovedModId exactly (see that
    // function's header comment) -- keep both in sync if this key ever changes again.
    // stagingHasRealFiles is now a module-level function (hoisted 2026-09-01, see its own header
    // comment above runApply's declaration) -- the check below is unchanged, just no longer a nested
    // closure.
    const removedRowKey = (m) => {
        const modId = m.source && m.source.modId;
        const fileId = m.source && m.source.fileId;
        return modId != null && fileId != null ? `${modId}:${fileId}` : String(modId ?? m.name);
    };
    const keepRemovedModIdSet = new Set((keepRemovedModIds || []).map(String));
    const removedResults = [];
    const unansweredBeforeRemovals = unansweredSoFar();
    const sentIds = new Map(); // row key -> the Vortex id asked to be removed
    const reinstallIds = new Set(); // installed copies removed to be installed again
    // The collection being updated is never removed, so a list without it has not loaded.
    const removalExpectation = () => removalCheck.expectationFrom(data, { chosen: [...sentIds.values(), ...reinstallIds], mustList: [collectionModId] });
    const readListAfterRemoval = (label) => withBridgeRetry(
        async () => removalCheck.trustedList(await timedGetAllMods(label), removalExpectation()), END_OF_APPLY_RETRY_OPTIONS,
    );
    if (review.removed.length > 0) {
        const toActuallyRemove = review.removed.filter((m) => !keepRemovedModIdSet.has(removedRowKey(m)));
        review.removed.filter((m) => keepRemovedModIdSet.has(removedRowKey(m)))
            .forEach((m) => removedResults.push({ name: m.name, ok: true, action: 'kept' }));
        if (toActuallyRemove.length > 0) {
            onProgress({ type: 'phase', message: 'Removing mods…' });
            const toRemove = [];
            // Mods with no real staging content/archive left (2026-08-28, director's own catch) --
            // routed through removeModRecordOnly instead of Vortex's real remove-mods, see the check
            // just below for the full real reasoning.
            const toRemoveRecordOnly = [];
            // Real, live progress for this pre-check pass (2026-08-30, director's own catch: "needs to
            // say Deleting 3/23" -- this loop had zero phase-level current/total before, only the
            // per-row mod-start/mod-complete pills below). This IS the real per-mod work happening here
            // (staging/archive existence checks); the actual batched Vortex removal call right after
            // has no further per-mod granularity to report (bridgeClient.removeMods is one real call).
            let removeCheckedCount = 0;
            for (const m of toActuallyRemove) {
                removeCheckedCount += 1;
                onProgress({ type: 'progress', current: removeCheckedCount, total: toActuallyRemove.length, message: `Checking ${m.name}` });
                // Live per-mod "Removing…" status (2026-08-28, director's own build-out -- Remove rows
                // had ZERO live-progress wiring before this, a real gap the mockup itself flagged:
                // bridgeClient.removeMods is one real batch Vortex Bridge call with no per-mod granularity, so
                // every mod actually being removed gets its own mod-start right here (before the batch
                // call fires) and its own mod-complete once the batch's real outcome is known below --
                // same modId key convention (removedRowKey, matching the frontend's own
                // ucv2RemovedModId exactly) every other bucket's live rows already use.
                const modKey = removedRowKey(m);
                if (ignoredMatcher(m.source)) {
                    removedResults.push({ name: m.name, ok: null, action: 'ignored-skipped', modKey });
                    onProgress({ type: 'mod-complete', modId: modKey, name: m.name, ok: null, action: 'ignored-skipped', kind: 'remove' });
                    continue;
                }
                const vortexModId = resolveLiveModId(matcher, m.source);
                if (vortexModId) {
                    // Real fix (2026-08-28, director's own catch, confirmed live against a real
                    // apply): check staging + archive BEFORE asking Vortex to remove. Confirmed by
                    // reading Vortex's own source directly (mod_management/eventHandlers.ts's
                    // undeployMods) -- when a mod's staging folder is already gone on disk, the real
                    // undeploy attempt throws ENOENT, and VORTEX'S OWN CODE (not this project's)
                    // catches that by showing a real, BLOCKING "Mod not found" dialog requiring a
                    // person to click Ignore/Deploy in the Vortex window itself. There is no option on
                    // the real remove-mods event that suppresses this -- confirmed by reading the
                    // handler directly, not guessed. A mod with no real staging content (or whose
                    // downloaded archive is also gone) has nothing genuine for Vortex to undeploy
                    // anyway, so it's routed through removeModRecordOnly instead (deletes just the
                    // tracked record, no undeploy attempt, no dialog risk) -- any stale symlink left in
                    // Data/ gets cleaned up by the Deploy step this app already prompts for after every
                    // apply, same as the dialog's own "Deploy" option would have done regardless.
                    const liveMod = data.mods[vortexModId];
                    const stagingExists = !!(liveMod && liveMod.installationPath
                        && stagingHasRealFiles(path.join(staging, liveMod.installationPath)));
                    let archiveExists = false;
                    try {
                        await locateArchive(downloads, m.source);
                        archiveExists = true;
                    } catch {
                        archiveExists = false;
                    }
                    if (stagingExists && archiveExists) {
                        toRemove.push({ name: m.name, vortexModId, modKey });
                        onProgress({ type: 'mod-start', modId: modKey, name: m.name, kind: 'remove' });
                    } else {
                        toRemoveRecordOnly.push({ name: m.name, vortexModId, modKey });
                        onProgress({ type: 'mod-start', modId: modKey, name: m.name, kind: 'remove' });
                    }
                } else if (!data.mods[collectionModId]) {
                    // A list without this collection has not loaded: a mod missing from it proves nothing.
                    const errorMsg = "Couldn't confirm whether this mod was removed -- check Vortex's own log.";
                    removedResults.push({ name: m.name, ok: false, error: errorMsg, modKey });
                    onProgress({ type: 'mod-complete', modId: modKey, name: m.name, ok: false, error: errorMsg, kind: 'remove' });
                } else {
                    // Real case, not theoretical -- same reasoning as the Updated bucket's own
                    // "already-up-to-date" check above: an EARLIER apply attempt on this same
                    // collection already genuinely removed this mod, so it's correctly absent from
                    // Vortex's live state now -- that's success, not a problem. Unlike an update, a
                    // removed mod has no "new identity" to double-check against; `review.removed` itself
                    // is fresh from THIS call's own reviewUpdate (moments ago), so "still locally
                    // tracked, but genuinely absent live" reliably means "already achieved" in practice
                    // -- treated as success so the collection.json merge below correctly stops tracking
                    // it, rather than showing this same phantom "needs removing" forever.
                    removedResults.push({ name: m.name, ok: true, action: 'already-removed', modKey });
                    onProgress({ type: 'mod-complete', modId: modKey, name: m.name, ok: true, action: 'already-removed', kind: 'remove' });
                }
            }
            // Re-verify staging fresh, immediately before the real batched call (2026-08-28,
            // director-caught live gap): the per-mod check above runs early in this same loop, but
            // toRemove's own real removeMods dispatch only fires once the WHOLE loop (every mod in
            // this apply's Removed bucket) has finished -- on a heavily-churned test setup, staging
            // for an earlier-checked mod can genuinely go empty in that window (e.g. another
            // apply/revert on the SAME collection finishing its own cleanup concurrently). A mod
            // that's since gone empty is rerouted to toRemoveRecordOnly instead of being dispatched
            // through Vortex's real undeploy anyway -- exactly the same real "nothing genuine to
            // undeploy" case the original check exists to catch, just re-asked right before it
            // matters instead of trusting a possibly-stale answer from earlier in the loop.
            for (let i = toRemove.length - 1; i >= 0; i--) {
                const m = toRemove[i];
                const liveMod = data.mods[m.vortexModId];
                const stillHasStaging = !!(liveMod && liveMod.installationPath
                    && stagingHasRealFiles(path.join(staging, liveMod.installationPath)));
                if (!stillHasStaging) {
                    toRemove.splice(i, 1);
                    toRemoveRecordOnly.push(m);
                }
            }
            for (const m of [...toRemove, ...toRemoveRecordOnly]) sentIds.set(m.modKey, m.vortexModId);
            if (toRemove.length > 0) {
                try {
                    // removeModsVerifiedRetry (2026-09-01) -- NOT withBridgeRetry. See that function's
                    // own header comment for the real, live-reproduced "Mod not found" incident this
                    // replaces it for: a blind retry can re-dispatch removeMods against a mod an EARLIER,
                    // timed-out attempt already genuinely removed, which is exactly what trips Vortex's
                    // own blocking modal. This re-checks live state before every retry and only ever
                    // shrinks the batch, never blindly resends it.
                    const { removed, stillRemaining, blockedReason } = await removeModsVerifiedRetry(toRemove, staging, { before: data, mustList: [collectionModId] });
                    removed.forEach((m) => {
                        removedResults.push({ name: m.name, ok: true, action: 'removed', modKey: m.modKey });
                        onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: true, action: 'removed', kind: 'remove' });
                    });
                    if (stillRemaining.length > 0 && blockedReason) {
                        // Vortex is confirmed CURRENTLY showing a blocking dialog (see
                        // removeModsVerifiedRetry's own header comment) -- a getAllMods verify call
                        // right now would almost certainly hit the same wall, so report the real,
                        // actionable reason directly instead of spending more time on a doomed check.
                        stillRemaining.forEach((m) => {
                            removedResults.push({ name: m.name, ok: false, error: blockedReason, modKey: m.modKey });
                            onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: false, error: blockedReason, kind: 'remove' });
                        });
                    } else if (stillRemaining.length > 0) {
                        // Verify-after-retry (2026-08-27, real live false-negative found this same
                        // session): Vortex's own real dispatch runs synchronously and completes
                        // BEFORE the HTTP response is sent (same risk already documented/handled for
                        // every other write in this file) -- a lost response here can report a whole
                        // removal batch as "Failed" even though every mod was genuinely removed.
                        // Confirmed live: a real 19-mod removal reported "Failed" for all 19 while a
                        // direct live-state check, moments later, showed every one of them genuinely
                        // gone. Widened retry budget -- this runs right after the apply's own remove
                        // step, the same "Vortex might still be catching up" race END_OF_APPLY_RETRY_
                        // OPTIONS already covers elsewhere. Scoped to stillRemaining only now -- removed
                        // was already confirmed above, by removeModsVerifiedRetry's own live re-checks.
                        const snap = await readListAfterRemoval('runApply-removeVerify');
                        if (snap) {
                            stillRemaining.forEach((m) => {
                                const stillPresent = !!snap.mods[m.vortexModId];
                                const errorMsg = stillPresent ? "Vortex couldn't confirm this mod was removed after real retries -- check Vortex's own log." : undefined;
                                removedResults.push({
                                    name: m.name, ok: !stillPresent, action: stillPresent ? undefined : 'removed',
                                    error: errorMsg, modKey: m.modKey,
                                });
                                onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: !stillPresent, error: errorMsg || null, action: stillPresent ? null : 'removed', kind: 'remove' });
                            });
                        } else {
                            // Couldn't even verify -- genuinely unknown, report honestly as failed
                            // rather than silently assume success.
                            stillRemaining.forEach((m) => {
                                const errorMsg = "Couldn't confirm whether this mod was removed -- check Vortex's own log.";
                                removedResults.push({ name: m.name, ok: false, error: errorMsg, modKey: m.modKey });
                                onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: false, error: errorMsg, kind: 'remove' });
                            });
                        }
                    }
                } catch (e) {
                    toRemove.forEach((m) => {
                        removedResults.push({ name: m.name, ok: false, error: e.message, modKey: m.modKey });
                        onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: false, error: e.message, kind: 'remove' });
                    });
                }
            }
            // Record-only removes (2026-08-28) -- see the staging/archive check above for the full
            // real reasoning. Same verify-after-retry shape as the real removeMods batch above (a lost
            // response is the same documented risk every write in this file already accounts for),
            // just against a plain, real live-state read since this call has no "Mod not found"
            // dialog risk to race against.
            if (toRemoveRecordOnly.length > 0) {
                try {
                    await withBridgeRetry(() => bridgeClient.removeModsRecordOnly(toRemoveRecordOnly.map((m) => m.vortexModId)));
                    // Yes or no, only the list says what went.
                    const snap = await readListAfterRemoval('runApply-removeRecordOnlyVerify');
                    if (snap) {
                        toRemoveRecordOnly.forEach((m) => {
                            const stillPresent = !!snap.mods[m.vortexModId];
                            const errorMsg = stillPresent ? "Vortex couldn't confirm this mod's record was removed after real retries -- check Vortex's own log." : undefined;
                            removedResults.push({
                                name: m.name, ok: !stillPresent, action: stillPresent ? undefined : 'removed',
                                error: errorMsg, modKey: m.modKey,
                            });
                            onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: !stillPresent, error: errorMsg || null, action: stillPresent ? null : 'removed', kind: 'remove' });
                        });
                    } else {
                        toRemoveRecordOnly.forEach((m) => {
                            const errorMsg = "Couldn't confirm whether this mod's record was removed -- check Vortex's own log.";
                            removedResults.push({ name: m.name, ok: false, error: errorMsg, modKey: m.modKey });
                            onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: false, error: errorMsg, kind: 'remove' });
                        });
                    }
                } catch (e) {
                    toRemoveRecordOnly.forEach((m) => {
                        removedResults.push({ name: m.name, ok: false, error: e.message, modKey: m.modKey });
                        onProgress({ type: 'mod-complete', modId: m.modKey, name: m.name, ok: false, error: e.message, kind: 'remove' });
                    });
                }
            }
        }
    }

    // Added mods (2026-08-18, Phase 3) -- installed for real now, not just shown as information.
    // Reuses Rebuild Collection's own real fresh-install branch: rebuildSingleMod's own
    // `vortexModId` param is only ever used to build classifyMod's `knownVortexModId` (and, when a
    // `mod` object is supplied directly as it is here, the vortexModId-based Vortex lookup is
    // skipped entirely) -- passing it as null here is EXACTLY the same "never tracked before"
    // fallback collection-runner.js's own retryMissingArchiveDownload/reclassifyMod/
    // forceExtractOffSiteMod/extractImportedOffSiteMod already use for a mod Vortex has never seen:
    // classifyMod's own `targetFolderName = knownVortexModId || archiveBaseName` takes over, so
    // extraction lands in a brand-new, archive-named staging folder -- confirmed by reading
    // rebuild-mod.js directly, not assumed.
    //
    // What Rebuild Collection's own engine does NOT do (confirmed by reading collection-runner.js's
    // runRebuild end to end -- it only ever calls rebuildMod, a pure filesystem operation, never a
    // Vortex API call) is register the new folder with Vortex's own live state -- a mod Vortex has
    // never heard of doesn't show up in its Mods table or get deployed just because files exist on
    // disk in its staging folder. That registration is a real, in-process Vortex action (confirmed
    // via real source, mod_management/index.ts: `api.events.on('create-mod', (gameMode, mod,
    // callback) => onAddMod(...))`, which dispatches `addMod(gameId, mod)` into Vortex's own Redux
    // store and ensures the folder exists) -- it can only be triggered from INSIDE Vortex's own
    // process, exactly like deploy-single-mod/remove-mods/set-attributes already are, so it's a new
    // Vortex Bridge route (`POST /mods/create`, vortex-bridge's own createMod), not
    // something this project can dispatch directly. Deliberately registered AFTER a verified-
    // successful extraction, not before (Vortex's own real "Add Mods" drag-and-drop flow registers
    // FIRST, empty folder, then copies files in) -- this project's own classify/extract/verify engine
    // means we KNOW the real content is good before Vortex's database ever hears about this mod,
    // never risking a registered-but-broken entry the way a naive port of Vortex's own order would.
    const addedResults = [];
    // Phase 1: extraction. Bucketed into a strictly-sequential pass and a concurrent worker pool
    // (2026-08-28, director's own build spec) -- downloads must stay strictly sequential (this
    // project's own established Nexus rate-limit rule, unchanged), but extraction itself is real
    // independent per-mod file I/O touching no shared mutable state between mods, exactly what
    // collection-runner.js's own runRebuild() already proves is safe to run concurrently (each mod
    // spawns its own extract-mod.js child process and touches only its own uniquely-named staging
    // path). classifyMod() is called once per mod, up front, purely to answer "would THIS mod's
    // real rebuildSingleMod() call trigger a network download?" -- the exact same condition
    // rebuildSingleMod() checks internally (SKIP_NO_ARCHIVE + a nexus source + auto-download on),
    // confirmed by reading rebuild-single-mod.js directly -- so a mod needing a real download stays
    // in the sequential bucket below, and everything else (archive already present, or a
    // bundle/off-site source that never downloads through this path) is handed to the worker pool.
    // This does mean a mod gets classified twice (rebuildSingleMod() classifies again internally) --
    // a deliberate, low-cost tradeoff: classifyMod() is a cheap, read-only filesystem check, and this
    // avoids touching rebuild-single-mod.js/rebuild-mod.js at all, which are also shared by Rebuild
    // Collection, Missing Masters, and this file's own Updated-mod loop -- zero regression risk to
    // any of those from this change.
    //
    // What used to ALSO live in this loop -- create/set-attributes/set-enabled/rules-apply, up to 4
    // separate Vortex Bridge round trips PER mod -- is deferred to Phase 2/3 below, batched across every mod
    // that made it through extraction. See this block's original header comment (further above,
    // unedited) for why registration only happens after a verified-successful extraction.
    const addedSevenZipExe = findSevenZip();
    const addedAllowAutoDownload = mayTryDownload();
    const addedItems = review.added.map((m, addedI) => {
        // modId:fileId, NOT just m.source.modId -- see sourceModFileKey's own header comment. This is
        // purely the SSE row-key; attributes.modId below still reads m.source.modId directly (the
        // real Nexus id), unaffected by this key's shape.
        const modId = sourceModFileKey(m.source, m.name);
        const freshFomodChoices = resolvedFomodChoices.get(fomodNeedKey(m));
        const effectiveMod = freshFomodChoices ? { ...m, choices: freshFomodChoices } : m;
        effectiveAddedByOriginal.set(m, effectiveMod);
        const existingVortexModId = resolveLiveModId(matcher, m.source);
        return { m, addedI, modId, effectiveMod, existingVortexModId };
    });
    // Bucketing reads are independent, read-only filesystem checks -- same reasoning as the real
    // extraction pass below, so they run concurrently too rather than adding a serial pre-pass.
    const bucketedAddedItems = await Promise.all(addedItems.map(async (item) => {
        let willDownload = false;
        try {
            const action = await classifyMod(item.effectiveMod, {
                downloadsDir: downloads, stagingDir: staging, knownVortexModId: item.existingVortexModId || null,
                collectionModId, sevenZipExe: addedSevenZipExe,
            });
            willDownload = action.kind === 'SKIP_NO_ARCHIVE' && item.effectiveMod.source
                && item.effectiveMod.source.type === 'nexus' && addedAllowAutoDownload;
        } catch {
            // Classification itself failed here -- rebuildSingleMod() below will hit and surface the
            // same failure for real. Nothing here would trigger a download either way, so this mod is
            // safe to run in the parallel batch rather than blocking on it.
        }
        return { ...item, willDownload };
    }));

    // The phase-text counter ("N / total -- Installing X...") now counts mods as they each BEGIN
    // their own real processing via a shared counter, not each item's original review.added
    // position -- the two buckets below no longer necessarily start in that order.
    let addedStartedCount = 0;
    const reinstalledForChoices = new Set();
    const addedPending = [];
    const processOneAdded = async (item) => {
        const { m, addedI, modId, effectiveMod } = item;
        let { existingVortexModId } = item;
        const keepDisabled = !!(existingVortexModId && data.enabledModKeys && !data.enabledModKeys.includes(existingVortexModId));
        addedStartedCount += 1;
        onProgress({ type: 'progress', message: `Installing ${m.name}…`, current: addedStartedCount, total: review.added.length });
        onProgress({ type: 'mod-start', modId, name: m.name });
        // Index-written (2026-08-27), NOT pushed -- mergeSucceededResultsIntoMods below reads
        // addedResults[i] positionally against review.added[i] (`review.added.forEach((m, i) => {
        // if (addedResults[i] && addedResults[i].ok === true) ... })`). Mods now routinely finish OUT
        // of their original review.added order (sequential-download mods, concurrent-extraction mods,
        // and Phase 2/3 registration below can all reorder which mod's result lands first) -- push()
        // would silently misalign every result after the first out-of-order finish. Writing directly
        // to this mod's own captured index keeps the array correctly aligned regardless of finish
        // order.
        const finishAdded = (result) => {
            addedResults[addedI] = { ...result, modId, newSource: m.source };
            onProgress({
                type: 'mod-complete', modId, name: m.name, ok: result.ok,
                error: result.error || null, action: result.action || null, status: result.status || null,
            });
        };
        try {
            // Listed twice with different choices, installed with other ones: remove the installed copy the way a Removed mod is
            // removed (Bridge: undeploy, remove, staging folder deleted, archive kept), then install it once with the last choices.
            if (m.reinstallForChoices && existingVortexModId) {
                reinstallIds.add(existingVortexModId);
                const { stillRemaining } = await removeModsVerifiedRetry([{ vortexModId: existingVortexModId, name: m.name, modKey: modId }], staging,
                    { before: data, mustList: [collectionModId], alsoRemoving: [...sentIds.values(), ...reinstallIds] });
                if (stillRemaining.length > 0) {
                    finishAdded({ name: m.name, ok: false, error: "Vortex couldn't remove the installed copy to install it again with the later choices — check Vortex's own log." });
                    return;
                }
                reinstalledForChoices.add(m);
                existingVortexModId = null;
            }
            const attemptRebuild = () => rebuildSingleMod({
                vortexModId: existingVortexModId || null, gameId: syncLib.GAME_ID, downloadsDir: downloads, stagingDir: staging,
                mod: effectiveMod, allowAutoDownload: addedAllowAutoDownload, collectionModId,
                resolveMode: 'all',
                onPhase: (phase) => onProgress({ type: 'mod-phase', modId, phase }),
                onDownloadProgress: retrySupport.downloadFrames(onProgress, modId, m.name).onProgress,
            });
            let rebuildResult = await attemptRebuild();
            // Real bounded auto-retry (2026-08-28, director's own ask: "check first" rather than
            // retry blindly into the same wall). SKIP_NO_ARCHIVE with auto-download off, or a
            // confirmed not-Premium download skip, will fail IDENTICALLY every time -- retrying either
            // just wastes a second real attempt for a deterministic outcome, same "don't suggest
            // retrying a deterministic failure" rule this project's own error copy already follows
            // elsewhere (APPLY_FAILURE_MESSAGES/describeApplyFailure). Everything else (a plausible
            // transient network hiccup, or Vortex's own thread being busy with unrelated work, as
            // confirmed live this session) gets exactly ONE real retry -- rebuildSingleMod already
            // attempts auto-download internally when allowAutoDownload is on, so this naturally covers
            // "try to redownload it" without a separate download step.
            if (rebuildResult.status !== 'REBUILT') {
                const deterministic = rebuildResult.downloadSkipped === 'not-premium'
                    || (rebuildResult.status === 'SKIP_NO_ARCHIVE' && !addedAllowAutoDownload);
                if (!deterministic) {
                    rebuildResult = await attemptRebuild();
                }
            }
            if (rebuildResult.status !== 'REBUILT') {
                finishAdded({
                    name: m.name, ok: false, error: describeApplyFailure(rebuildResult, modFileLabel(m)),
                    status: rebuildResult.status || rebuildResult.kind, code: applyFailureCode(rebuildResult),
                });
                return;
            }

            const newVortexModId = rebuildResult.targetFolderName; // === existingVortexModId when one was found above
            await holdWhileBusy(onProgress);
            const archiveOutcome = {};
            const archiveMatch = await resolveOrRegisterArchiveId(effectiveMod, downloads, downloadsSnapshot, archiveOutcome);
            const attributes = {
                ...continueClassify.newestFieldsFor(existingVortexModId ? (data.mods[existingVortexModId] || {}).attributes : null, m.source && m.source.fileId, (archiveMatch && archiveMatch.fileVersion) || m.version),
                // Prefer the real download's own fileVersion over collection.json's recorded
                // version -- see resolveDownloadIdForArchive's own header comment for the full real
                // mismatch this avoids (confirmed live: a "1.2"-vs-"1.2.0" split in Vortex's own
                // Version dropdown, only one of which had a working "Open Archive").
                version: (archiveMatch && archiveMatch.fileVersion) || m.version, modName: m.name,
                fileMD5: m.source && m.source.md5, modId: m.source && m.source.modId,
                fileId: m.source && m.source.fileId, fileSize: m.source && m.source.fileSize,
                logicalFileName: m.source && m.source.logicalFilename,
                referenceTag: m.source && m.source.tag,
                ...(m.source && m.source.type === 'nexus' ? { source: 'nexus' } : {}),
                // Real, director-caught gap (2026-08-18) -- see this block's original header comment
                // for the full "enableallplugins" trace.
                enableallplugins: true,
                ...(m.source && m.source.type === 'bundle'
                    ? { bundleFileExpression: m.source.fileExpression, bundleCollectionModId: collectionModId }
                    : {}),
                // Root-cause fix (2026-08-29, live catch): the real FOMOD selection genuinely was
                // applied to the extracted files (resolveChoices/extract-mod.js -- confirmed live,
                // resolved file counts matched what's actually on disk exactly, for every one of 3
                // real mods checked) -- but Vortex itself never learns that a choice was ever made,
                // because this whole pipeline deliberately extracts the archive itself and only
                // REGISTERS the result (createMod), never running Vortex's own real FOMOD wizard. Real
                // Vortex's own InstallManager writes the resolved selections to attributes.
                // installerChoices on every FOMOD-driven install (confirmed via its own real source,
                // mod_management/types/IMod.ts's IMod.installerChoices?: IChoiceType, and
                // installer_fomod_shared/types/interface.ts's IChoiceType = {type, options} -- the
                // EXACT same shape collection.json's own recorded `choices` field already uses, byte
                // for byte, confirmed by direct comparison). Without this, Vortex's own UI (its
                // Workshop tab's "+Add"/Fresh-Install marking, and any FOMOD-choices inspector) reads
                // this mod as if no installer choice was ever made at all, even though the right files
                // are genuinely sitting in staging -- confirmed live: reinstalling the SAME mod through
                // Vortex's own wizard is what would set this attribute and clear that mismatch.
                ...(effectiveMod.choices && effectiveMod.choices.type === 'fomod' ? { installerChoices: effectiveMod.choices } : {}),
            };
            // Kept OUT of `attributes` deliberately (2026-08-28, real root-cause fix) -- archiveId is
            // a TOP-LEVEL field on Vortex's own real IMod shape (confirmed via IMod.ts:
            // `archiveId?: string`, a sibling of `attributes`, not nested inside it). Threaded through
            // separately here so the createItems/create-retry construction below can place it
            // correctly instead of burying it where Vortex's own Version-column grouping never reads.
            const archiveId = archiveMatch ? archiveMatch.archiveId : undefined;

            // This mod's own extraction is fully done and verified -- it now sits behind the batch
            // registration call below (Phase 2/3), not a per-mod Vortex write of its own. "Pending
            // install" makes that real wait honest instead of leaving the row frozen on "Extracting…"
            // after the extraction itself has actually finished.
            onProgress({ type: 'mod-phase', modId, phase: 'pending-install' });

            addedPending.push({
                addedI, m, effectiveMod, modId, newVortexModId, existingVortexModId, attributes, archiveId,
                reinstalled: reinstalledForChoices.has(m), archiveUnset: !!archiveOutcome.unset, archiveLeftover: !!archiveOutcome.leftover, rebuildResult, finishAdded, keepDisabled,
            });
        } catch (e) {
            finishAdded({ name: m.name, ok: false, error: e.message });
        }
    };

    // Downloads must stay strictly sequential (Nexus rate-limit risk) -- unchanged behavior from
    // before this restructure, just narrowed to only the mods that actually need one.
    const sequentialAddedItems = bucketedAddedItems.filter((it) => it.willDownload);
    for (const item of sequentialAddedItems) {
        await processOneAdded(item);
    }

    // Everything else: archive already on disk, or a source that never downloads through this path
    // (bundle/off-site) -- safe to extract concurrently. Same worker-pool shape as
    // collection-runner.js's own runRebuild() (an index cursor + a fixed-size batch of workers
    // pulling from it), capped by the same user-configurable concurrentExtractions setting already
    // wired end to end for Rebuild Collection (lib/app-config.js, Settings).
    const parallelAddedItems = bucketedAddedItems.filter((it) => !it.willDownload);
    if (parallelAddedItems.length > 0) {
        const concurrency = Math.max(1, Math.min(
            appConfig.loadConfig().concurrentExtractions || 1, parallelAddedItems.length,
        ));
        let nextParallelIndex = 0;
        const addedWorker = async () => {
            for (;;) {
                const myIndex = nextParallelIndex++;
                if (myIndex >= parallelAddedItems.length) return;
                await processOneAdded(parallelAddedItems[myIndex]);
            }
        };
        await Promise.all(Array.from({ length: concurrency }, () => addedWorker()));
    }

    // Phase 2/3 (2026-08-27, director-caught excess-call-count fix): register every mod that
    // survived extraction in as FEW Vortex Bridge round trips as possible, batched across the whole set
    // instead of one call per mod. Matches real Vortex's own native collection-install code exactly
    // -- confirmed via source (collections/index.ts, collectionCreate.ts, InstallDriver.ts): every
    // real call site that adds collection membership rules dispatches ONE `batchDispatch(store,
    // rules.map(addModRule))` for the whole set, never one dispatch per mod. See
    // vortex-bridge's own applyRuleChangesBatch/setModsEnabledBatch/createModsBatch
    // header comments for the server-side half of this.
    //
    // Shared fallback reads (below): verifyModLiveState/verifyMembershipLive each fetch a WHOLE
    // snapshot (every live mod / one collection's whole rules list) per call -- calling either once
    // PER mod needing fallback would silently reintroduce the exact per-mod-call problem this
    // restructure exists to fix, and fallback is most likely to trigger during exactly the kind of
    // Vortex Bridge disruption where minimizing calls matters most. So these are fetched ONCE, lazily, only
    // if at least one mod actually needs one, and shared across every mod that does.
    let sharedModsSnapshot; // undefined = not yet fetched; null = fetch failed; object = real snapshot
    async function getSharedModsSnapshot() {
        if (sharedModsSnapshot === undefined) {
            sharedModsSnapshot = (await withBridgeRetry(() => timedGetAllMods('runApply-addedLoopFallback'), END_OF_APPLY_RETRY_OPTIONS)) || null;
        }
        return sharedModsSnapshot;
    }
    let sharedCollectionRules; // same undefined/null/array convention as above
    async function getSharedCollectionRules() {
        if (sharedCollectionRules === undefined) {
            sharedCollectionRules = (await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS)) || null;
        }
        return sharedCollectionRules;
    }

    // Second shared snapshot, fetched fresh and separately from getSharedModsSnapshot above
    // (2026-09-28, follow-up to the "rows stay Download pending" fix, commit 49c46cb) -- the tier-1
    // fallback right below used to call verifyModLiveState(p.newVortexModId) directly, which does its
    // OWN independent getAllMods call, once per mod that reaches it. On the real 2026-09-27 run
    // (Body Swap Updated for GTS, added=45ok/0fail) that put a getAllMods call in a tight loop for
    // several minutes while Vortex was already struggling -- confirmed in the log, 05:22-05:25.
    // This keeps the SAME real-live-check the tier exists for (see that comment below for the
    // genuine false-negative it fixes: a mod that finishes registering after the FIRST shared
    // snapshot was taken but before its own turn in this loop) -- it just takes ONE fresh snapshot
    // for the whole batch of mods that reach this tier, not one per mod. It only narrows the window
    // that catches a late registration to "between this snapshot and the first shared one" instead of
    // "between this snapshot and this exact mod's turn" -- the same accepted trade-off
    // getSharedModsSnapshot itself already makes for the tier before it.
    let verifyTierSnapshot; // undefined = not yet fetched; null = fetch failed; object = real snapshot
    async function getVerifyTierSnapshot() {
        if (verifyTierSnapshot === undefined) {
            verifyTierSnapshot = (await withBridgeRetry(() => timedGetAllMods('runApply-addedLoopVerifyTier'), END_OF_APPLY_RETRY_OPTIONS)) || null;
        }
        return verifyTierSnapshot;
    }

    // Registration runs in small groups (2026-10-24): "Installing…" and the real result are per group of ADDED_REGISTER_CHUNK_SIZE
    // mods, never one call for the whole set. The page used to sit for minutes with every row on "Installing…" while one
    // createModsBatch (and the enable / membership / verify steps after it) covered all of them on a busy Vortex; one group at a
    // time, each group's rows reach their real result before the next group starts. See registerAddedChunk.
    const sharedFallbacks = { getSharedModsSnapshot, getSharedCollectionRules, getVerifyTierSnapshot };
    updateTrace.setStep('adding new mods to the collection');
    await registerAddedInGroups({ addedPending, collectionModId, shared: sharedFallbacks, onProgress });

    // Every per-mod step (Updated, Removed, Added) has now finished, one way or another -- tell the page so it can
    // put EVERY row it's still showing into its real final state from these results (2026-09-28). Real run,
    // 2026-09-27: added=45ok/0fail, yet several rows on the Apply Progress screen still read "Download pending"
    // through the whole long tail below (collection rules, membership cleanup, ...) because a row only ever
    // changed when a live frame for exactly its key arrived. The results are small (a few fields per mod).
    onProgress({ type: 'mods-settled', updatedResults, removedResults, addedResults });

    // Optional "also delete the archive" choice for Remove All (2026-08-18) -- default OFF,
    // deliberately: removing a mod from the collection shouldn't silently delete a downloaded
    // archive the user might reuse, and this project's own Clean Up/Mod Scrub report already exists
    // specifically to handle orphaned-archive cleanup as its own deliberate, reviewed step (an
    // archive left behind here surfaces there naturally on a later scan). Reuses the exact same
    // delete primitive Mod Scrub's own bulk-delete already uses (cleanupScan.deleteEntries -- a
    // plain fs.rmSync per path), not a new deletion mechanism. Eligible for BOTH `removed` and
    // `already-removed` outcomes (an earlier attempt already having removed the mod from Vortex
    // doesn't change the user's current "also delete the archive" choice for it) -- matched back to
    // review.removed by NAME, not array position, since removedResults' own order interleaves
    // ignored/already-removed entries (pushed inline) with real `removed` entries (pushed after the
    // batch removeMods call finishes), so it is NOT index-aligned with review.removed.
    updateTrace.setStep(null);
    const deletedArchiveResults = [];
    const keptArchiveResults = []; // downloads left in place, and why: shown on the result screen
    // No more removedChoice gate -- `eligible` below already only ever contains mods that were
    // actually removed (action 'removed'/'already-removed'), never 'kept' ones, so this naturally
    // does the right thing per-mod without needing an outer all-or-nothing check.
    if (deleteArchives) {
        const eligible = removedResults.filter((r) => r.ok === true && (r.action === 'removed' || r.action === 'already-removed'));
        if (eligible.length > 0) {
            // A mod with no download found is never reported (2026-09-01): there is nothing to act on. A
            // REAL delete failure (the file was found and is the mod's, but locked or in use) still is.
            await holdWhileBusy(onProgress);
            const out = await deleteRemovedModDownloads({
                eligible, removed: review.removed, matcher, expectation: removalExpectation(), newRaw: prepared.newCollectionJsonRaw,
                downloads, staging, collectionModId,
            });
            deletedArchiveResults.push(...out.deleted);
            keptArchiveResults.push(...out.kept);
        }
    }

    // Strip this collection's own stale membership rule for every real removal (2026-08-22, real
    // confirmed gap) -- the Added-mod loop above already keeps this SAME array's ADD side in sync
    // (bridgeClient.applyRuleChange(collectionModId, undefined, buildCollectionMembershipRule(...)));
    // this is the missing REMOVE side. Real Vortex's own source confirms `rules` on the collection
    // mod's own live entry -- not this tool's on-disk collection.json, and not the collection's own
    // revisionNumber/version attributes handled below -- is the authoritative "who's a member" record
    // its Workshop editor, health checks, and dependency gathering all read (InstallDriver.ts's
    // repeated `this.mCollection.rules`/`collection.rules` reads, e.g. ~line 311/333/538/905/997).
    // Left unfixed, a removed mod keeps showing as a collection member in Vortex's own UI forever,
    // even after this same apply correctly uninstalls it. Extracted into cleanupRemovedMembershipRules
    // (2026-08-23) so Apply Result's own per-problem Retry can re-run exactly this same real operation
    // standalone -- see that function's own header comment.
    // No removedChoice gate -- cleanupRemovedMembershipRules already filters removedResults down to
    // real 'removed'/'already-removed' entries itself (see its own header comment), so calling it
    // unconditionally here correctly does nothing when every removed mod was kept.
    //
    // Settle pause (2026-08-28, director-requested) -- a plain delay before this function's own read
    // AND write, on top of the widened END_OF_APPLY_RETRY_OPTIONS budget already inside it. This is
    // the single call site structurally guaranteed to run immediately after the heaviest real work in
    // the whole apply (the Removed/Added loops just above), so giving Vortex's own background
    // processing a real head start here -- rather than only reacting to it via retries once the race
    // is already lost -- cuts down how often "Applied with some problems: Collection membership"
    // shows up at all.
    //
    // Gated on there being anything real to clean up (2026-08-28, live catch: a rules-only apply with
    // zero removed mods this run still paid the full pause for nothing) -- same eligibility check
    // cleanupRemovedMembershipRules itself already applies internally, so this never skips a case that
    // function would have actually acted on. Also covers refreshUpdatedMembershipRules below now
    // (2026-08-28) -- same settle-pause reasoning applies to it equally, so one shared gate/pause
    // covers both rather than paying it twice. Trimmed 15s -> 10s (2026-08-29, director's own ask
    // after a live run) -- the widened END_OF_APPLY_RETRY_OPTIONS budget on the reads/writes right
    // Resolve acknowledged dependency breaks -- only runs when the caller already passed
    // ignoreDependencyBreaks (the gate above would have refused otherwise). Mirrors Vortex's own
    // real "Ignore" action exactly (InstallManager.ts's queryIgnoreDependent, confirmed via real
    // source): removes the dependent's own rule and re-adds the SAME rule with `ignored: true` set --
    // NOT a deletion, so the dependency relationship itself stays on record, just marked as
    // acknowledged/no-longer-warn-worthy, exactly matching what "you'll continually get warnings
    // about it" in Vortex's own real modal copy implies would otherwise happen. Only resolved for a
    // break whose target mod's update actually SUCCEEDED this apply (`ok === true`) -- if the real
    // extraction failed, the mod's version never actually changed, so marking the dependency broken
    // would be premature and wrong.
    const dependencyBreakResults = [];
    // Warnings confirmed saved, remembered in the apply status (see recordSavedDependencies). One already on the
    // list, or already ignored in Vortex's own rules, is not asked about again and not reported again.
    const savedDependencyKeys = readSavedDependencyKeys(collectionModId);
    const rememberSavedDependency = (b) => { savedDependencyKeys.add(continueCheck.dependencyAckKey(b)); };
    updateTrace.setStep('dependency warnings');
    if (ignoreDependencyBreaks || prepared.dependencyBreaksAcknowledged) {
        dependencyBreakResults.push(...await quickAcknowledgeDependencyBreaks(dependencyBreaks, updatedResults, savedDependencyKeys, onProgress));
    }

    // Final reconciliation pass (2026-08-30, director's own spec after a real live Vortex crash
    // mid-apply: "we should attempt to remove them again before we give the collection updated
    // successfully screen... just fix everything at the end then show collection updated - only show
    // the warning if you really cannot correct it the second attempt"). Runs ONCE, here, after every
    // other real-write step above has already had its full chance -- including the Remove step's own
    // already-generous END_OF_APPLY_RETRY_OPTIONS verify-retry (2 minutes). This is specifically for
    // a real crash that takes LONGER than that to recover from (confirmed live, 2026-08-30: Vortex was
    // still unreachable 17+ minutes later) -- rather than making the director manually finish the job
    // in Vortex's own UI, make one more real attempt now that Vortex has had the maximum possible time
    // to come back. Deliberately just ONE more attempt, not another open-ended retry loop -- see this
    // same header reasoning on END_OF_APPLY_RETRY_OPTIONS for why an ever-longer automatic wait is the
    // wrong fallback for a genuine outlier.
    //
    // MUST run here, before the collection.json merge below -- not after it (a real ordering bug
    // caught by the director's own follow-up question, "shouldn't re-running just correct itself,
    // that's what Vortex would do?": mergeSucceededResultsIntoMods only drops a mod from local
    // tracking when removedResults already reads ok:true, so if this retry ran AFTER that merge, a
    // mod this retry successfully removes would still show up as "needs removing" in local tracking
    // forever, and a genuinely still-failed one would incorrectly already be dropped -- either way,
    // the exact self-correcting behavior a fresh re-run is supposed to give you would never happen).
    await retryStillFailedRemovals(review, keepRemovedModIdSet, removedRowKey, removedResults, onProgress,
        { before: data, mustList: [collectionModId], staging, sentIds });
    sayIfGivenUp(unansweredBeforeRemovals, removedResults.some((r) => r.ok === false));
    // (The dependency warnings that got no answer during the batch work are checked in the quiet pass after the
    // collection rules, below.)

    // Collection membership-rule cleanup/refresh -- MUST run here, AFTER the retry pass above, not
    // before it (2026-08-31, real ordering bug found live: diagnostics/2026-08-30-real-apply-
    // marathon-findings.md finding #6). This used to run right after the main Removed/Updated loops,
    // before retryStillFailedRemovals/retryStillFailedDependencyAcknowledgements had a chance to flip
    // a mod's removedResults/updatedResults entry from ok:false to ok:true. Both cleanupRemoved-
    // MembershipRules and refreshUpdatedMembershipRules only ever act on entries already showing
    // ok:true (`action:'removed'`/`'already-removed'` or a real update) -- so a mod that only
    // succeeded on the LATER retry was never eligible when cleanup ran too early, leaving its OLD
    // `requires` rule (fileId/version pinned to the file that's no longer installed) sitting
    // alongside -- or in place of -- the correct current one. Vortex's own native "View Collection"
    // page reads these `requires` rules directly for its Download-pending/Install state, so a stale
    // one kept re-prompting for a file already replaced or removed. Live-confirmed real case: "Cloud
    // Shadows" initially failed removal (blocked by the "Mod not found" dialog earlier this same
    // session), succeeded only via the retry pass below the OLD call site -- and its stale rule was
    // still sitting there afterward, exactly matching this mechanism. Same "MUST run after the retry
    // pass" reasoning mergeSucceededResultsIntoMods below already documents for the exact same class
    // of bug -- this is the other place that same fix needed to land and didn't, until now.
    const hasEligibleMembershipCleanup = removedResults.some((r) => r.ok === true && (r.action === 'removed' || r.action === 'already-removed'));
    const hasEligibleMembershipRefresh = updatedResults.some((r) => r && r.ok === true);
    if (hasEligibleMembershipCleanup || hasEligibleMembershipRefresh) {
        // indeterminate (2026-10-23): a pause has no count, so the bar uses the app's "mostly full" look
        // instead of sitting empty.
        onProgress({ type: 'phase', message: 'Updating large collections in Vortex can take some time. Please be patient while the process completes.', indeterminate: true });
        await sleep(10_000);
    }
    // Every updated and added mod is confirmed from a read: its link to the download of the file it now holds, and its
    // saved details when that write was not answered. Before the rule steps below, which read those details.
    updateTrace.setStep('download links');
    for (const p of addedPending) {
        if (!addedResults[p.addedI] || addedResults[p.addedI].ok !== true) continue;
        const previous = p.existingVortexModId ? (data.mods[p.existingVortexModId] || {}).archiveId : null;
        linkWants.push({ key: 'added', index: p.addedI, saved: p.attributes, want: linkWant({ vortexModId: p.newVortexModId, mod: p.effectiveMod, archiveId: p.archiveId, previous, details: addedResults[p.addedI].attributesRefreshed === false ? p.attributes : null }) });
    }
    // A mod whose details a late answer left unconfirmed is cleared on its result row once the read shows them.
    const applyLinkOutcome = (entry, r) => {
        const list = entry.key === 'updated' ? updatedResults : addedResults;
        const row = list[entry.index];
        if (!row || !entry.want.details || !r.detailsOk) return;
        row.attributesRefreshed = true;
        if (entry.key === 'updated') row.error = row.archiveUnset ? ARCHIVE_UNSET_UPDATED_MESSAGE : null;
        else {
            row.problems = (row.problems || []).filter((x) => x !== ADDED_DETAILS_STALE_PROBLEM);
            row.error = row.problems.length > 0 ? `${row.problems.join('; ')} -- check Vortex's own log.` : null;
        }
    };
    const unconfirmedLink = (list) => list.some((r) => r.state === 'unconfirmed');
    let linkResults = await listedOnResult(() => reconcileLinks(linkWants.map((x) => x.want), downloads, onProgress), unconfirmedLink);
    linkResults.forEach((r, i) => applyLinkOutcome(linkWants[i], r));

    updateTrace.setStep('membership cleanup for removed mods');
    const listedSources = (JSON.parse(newCollectionJsonRaw).mods || []).map((m) => m.source).filter(Boolean);
    const failedStep = (r) => !!r && r.ok === false;
    const removedMembershipCleanup = await listedOnResult(() => cleanupRemovedMembershipRules(collectionModId, review.removed, removedResults, onProgress, listedSources), failedStep);
    updateTrace.setStep('membership refresh for updated mods');
    const membershipRefresh = await listedOnResult(() => refreshUpdatedMembershipRules(collectionModId, review.updated, updatedResults, effectiveNewByOld, onProgress), failedStep);
    // Before the tidy below, so the ignored mods' rules already name the new files.
    updateTrace.setStep('ignored mods stay ignored');
    const ignoredKept = await listedOnResult(() => keepIgnoredRules(collectionModId, review.ignoredCarry, onProgress), failedStep);
    updateTrace.setStep('old ignore rules of your own copies');
    const ignoresReplaced = await listedOnResult(() => dropReplacedIgnores(collectionModId, review.replacedIgnores, onProgress), failedStep);
    const updatedMembershipRefresh = withIgnoredKept(withIgnoredKept(membershipRefresh, ignoredKept), ignoresReplaced);

    // Finalize: apply the new revision's own author-written collection rules -- the "applying
    // collection rules" half of Vortex's own real finalize status line ("Finalizing installation -
    // deploying mods and applying collection rules...", confirmed from a real screenshot). The
    // "deploying mods" half is already covered: each Updated mod above already got a real
    // deploy-single-mod call (Phase 2's own narrower-than-deploy-mods choice, unchanged here).
    //
    // A FRESH live mods read is required here, not the pre-apply `matcher` built above -- several
    // mods' own fileMD5/fileId attributes just changed via setModAttributes in the Updated loop, and
    // modRules resolution needs the POST-update identity (this revision's real content), not the
    // stale pre-apply one. Skipped entirely (no re-fetch) when this revision has no modRules at all,
    // to avoid the real cost of a second ~46MB /mods read for nothing.
    // Extracted into applyModRulesFresh (2026-08-23) so Apply Result's own per-problem Retry can
    // re-run exactly this same real operation standalone -- see that function's own header comment.
    // Cycle-safe rules skip (2026-09-01, director's own explicit safeguard, live-caught mid-test:
    // "if we pop up a cycle warning, the user then fixes the cycles and hits retry deploy or deploy
    // again, we need to make sure we are not running the rules again, otherwise it will put the
    // cycles right back in place... we need to track too if a cycle is generated by the rules and
    // if so, not to re-do them." The in-screen "Retry Deploy" button was already safe (it only ever
    // calls deploy-all, never re-enters runApply at all) -- this closes the OTHER path: a later
    // "Continue update" pass, which unconditionally re-applies review.modRules every time by design.
    // Re-writing the IDENTICAL rules a second time would recreate the exact cycle the director (or
    // Cycle Helper) just manually resolved in Vortex, trapping "fix cycle -> retry -> rules
    // reapplied -> same cycle back" in a loop. Scoped to this EXACT revision (rulesCycleRevision) --
    // a future real revision bump gets a genuinely fresh attempt, never permanently locked out.
    updateTrace.setStep('collection load-order rules');
    let rulesCycleDetected = false;
    let rulesCycleRevision = null;
    let skipRulesReapply = false;
    try {
        const priorStatusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
        if (fs.existsSync(priorStatusPath)) {
            const prior = JSON.parse(fs.readFileSync(priorStatusPath, 'utf8'));
            if (prior && prior.rulesCycleDetected === true && String(prior.rulesCycleRevision) === String(review.newRevisionNumber)) {
                skipRulesReapply = true;
                rulesCycleDetected = true;
                rulesCycleRevision = prior.rulesCycleRevision;
            }
        }
    } catch { /* can't tell -- don't skip on an unreadable record, same "fail open to the real work" convention as everything else here */ }

    let modRulesResult = { modsChanged: [], totalRulesWritten: 0, unresolvedCount: 0 };
    if (skipRulesReapply) {
        onProgress({ type: 'phase', message: 'Skipping collection rules (already applied -- a rule cycle was resolved manually since)…', indeterminate: true });
    } else if (review.modRules && review.modRules.length > 0) {
        onProgress({ type: 'phase', message: 'Applying collection rules…', indeterminate: true });
        modRulesResult = await listedOnResult(() => applyModRulesFresh(review.modRules, onProgress, {
            leftAlone: review.leftAlone,
            previousRuleKeys: new Set(review.previousModRuleKeys || []),
            touchedSources: [
                ...review.updated.flatMap((u) => [u.old.source, u.new.source]),
                ...review.added.map((m) => m.source), ...review.removed.map((m) => m.source),
            ].filter(Boolean),
        }), (r) => !!r.error || (r.modsChanged || []).some((m) => m.ok === false));
        // Real, live-confirmed check (2026-09-01): did applying THESE rules leave the full live rule
        // graph with a cycle in it? Same detection this file already trusts elsewhere
        // (retryStillFailedRemovals's own pre-retry gate) -- a whole-graph check, not scoped to only
        // this collection's own rules, since a cycle blocks deploy regardless of which rules formed
        // it. Recorded below in the SAME final status write as revisionApplied/cleanApply (not a
        // separate write here) so an earlier write in this function can never clobber a later one.
        if (review.modRules.length > 0) {
            const postRulesData = await timedGetAllMods('runApply-postRulesCycleCheck');
            if (checkForRuleCycles(postRulesData)) {
                rulesCycleDetected = true;
                rulesCycleRevision = review.newRevisionNumber;
            }
        }
    }

    // The quiet pass for dependency warnings (2026-10-24): the batch work (installs, removals, membership lists,
    // collection rules) is done, so Vortex should answer again. Waits while it is still busy, reads each waiting
    // warning's rules, saves what is not saved with the normal retries. Only one that still cannot be confirmed
    // stays "Still waiting to be saved in Vortex".
    updateTrace.setStep('dependency warnings');
    await listedOnResult(() => retryStillFailedDependencyAcknowledgements(dependencyBreaks, updatedResults, dependencyBreakResults, onProgress, rememberSavedDependency),
        () => dependencyBreakResults.some((r) => r.ok === false));
    updateTrace.setStep('putting disabled mods back to disabled');

    // Disabled restoration -- run ONLY after every Updated/Removed mod has finished, mirroring
    // Classic's own "fix up enabled state after the real install work is done" ordering (its own
    // applyDisables step runs after Vortex's native Resume finishes, for the same reason: correcting
    // state makes sense once the thing that could have disturbed it is done, not mid-flight). Only
    // touchedVortexModIds (mods this apply's Updated loop actually force-enabled via deployMod(...,
    // true) above) are candidates -- see the header comment above the Updated loop for why untouched
    // mods are deliberately left alone.
    //
    // setModEnabled alone is enough now (2026-08-27) -- deployMod(false) used to be needed too (a
    // real, live finding, 2026-08-18: deploy-single-mod's own `enable` flag only controls file-
    // linking, never a mod's PROFILE-level Disabled flag), but with no per-mod deploy happening
    // anywhere in this apply anymore, there's no stray file-link left over to un-link here -- the
    // final, explicit Deploy step (the Apply Result screen's own button, POST /deploy-all) links
    // whatever the profile currently marks enabled, which by the time THAT runs already correctly
    // excludes this mod.
    const disabledResults = [];
    for (const d of backupSnapshot.disabled) {
        if (!d.vortexModId || !touchedVortexModIds.has(d.vortexModId)) continue;
        try {
            const enabledOk = await listedOnResult(() => setModDisabledPatiently(d.vortexModId), (ok) => !ok);
            disabledResults.push({ name: d.name, ok: enabledOk, action: 'disabled-restored', vortexModId: d.vortexModId });
        } catch (e) {
            disabledResults.push({ name: d.name, ok: false, action: 'disabled-restored', vortexModId: d.vortexModId, error: e.message });
        }
    }

    // Advance the COLLECTION mod's own revisionNumber/version (2026-08-22, real confirmed gap) --
    // every write above only ever touches MEMBER mods; this is the one write that touches the
    // collection mod's own record. Real Vortex source confirms both readers of this exact attribute
    // pair: this tool's own resolveNexusInfoViaBridge (reads attrs.revisionNumber for its "installed
    // revision" check) and real Vortex's own native CollectionTile "Update available" condition
    // (parseInt(attributes.newestVersion) > parseInt(attributes.version) -- confirmed via real
    // source, collections/views/CollectionTile/index.tsx). updateMeta (collections/index.ts) only
    // ever refreshes newestVersion/newestFileId/description/etc from a re-fetch of the CURRENTLY
    // -tracked revision -- it never advances `version` itself, so nothing else was ever going to fix
    // this without this explicit write. newestVersion is set to the SAME new revision number here
    // (not left stale) so this reads correctly immediately, without waiting on Vortex's own next
    // updateMeta pass to reconcile it -- same "don't leave a known-stale value sitting around"
    // reasoning as the collection.json replace further below.
    onProgress({ type: 'phase', message: "Updating the collection's own Vortex record…", indeterminate: true });
    // Extracted into updateCollectionAttributes (2026-08-23) so Apply Result's own per-problem Retry
    // can re-run exactly this same real write standalone -- see that function's own header comment.
    const { ok: collectionAttributesUpdated, error: collectionAttributesError } = await listedOnResult(() => updateCollectionAttributes(
        collectionModId, review.newRevisionNumber, review.newRevisionId, review.nameToWrite,
    ), failedStep);

    // Tidy the collection's own rules against the new collection.json (2026-11-24): repeated rules, old-version rules that
    // point at nothing installed, and mods' own rules still pointing at the old version of a mod this run updated.
    // Reported on the result page; never counted as a failed update (the update itself is done, the next
    // "Check this collection's rules" can run it again).
    let ruleTidy = null;
    updateTrace.setStep('rules tidy');
    try {
        const wantedMods = JSON.parse(newCollectionJsonRaw).mods || [];
        const supersede = review.updated
            .map((u, i) => ({ u, ok: updatedResults[i] && updatedResults[i].ok === true }))
            .filter((x) => x.ok && x.u.old && x.u.old.source)
            .map(({ u }) => ({ oldSource: u.old.source, newSource: (effectiveNewByOld.get(u.old) || u.new).source, name: u.new.name, oldVersion: u.old.version }));
        ruleTidy = await listedOnResult(() => tidyCollectionRules({ collectionModId, wantedMods, supersede, apply: true, onProgress }), failedStep);
    } catch (e) {
        ruleTidy = { ok: false, applied: false, summary: null, error: e.message };
    }

    // One more look at the very end, when Vortex has had the longest to calm down, only for what is still unconfirmed.
    const stillOpenLinks = linkResults.map((r, i) => (r.state === 'unconfirmed' ? i : -1)).filter((i) => i >= 0);
    if (stillOpenLinks.length > 0) {
        updateTrace.setStep('download links');
        const again = await listedOnResult(() => reconcileLinks(stillOpenLinks.map((i) => ({ ...linkWants[i].want, archiveId: linkResults[i].archiveId || linkWants[i].want.archiveId, previous: linkResults[i].previous })), downloads, onProgress), unconfirmedLink);
        again.forEach((r, k) => { const i = stillOpenLinks[k]; linkResults[i] = r; applyLinkOutcome(linkWants[i], r); });
    }
    const unconfirmedLinks = linkResults.filter((r) => r.state === 'unconfirmed');
    const linksConfirmed = unconfirmedLinks.length === 0;

    // Apply Result's own per-problem Retry buttons (2026-08-23) need a few fields from THIS review
    // that aren't persisted anywhere else once this request completes -- see cacheApplyRetryData's
    // own header comment for why a fresh reviewUpdate() can't stand in for all of them.
    // Everything "Review and clean up" needs (lib/ucv2-clean-up.js), straight after this apply.
    const beforeEnabled = Array.isArray(data.enabledModKeys) ? new Set(data.enabledModKeys) : null;
    const touched = linkWants.map((x) => ({
        vortexModId: x.want.vortexModId, name: x.want.name, kind: x.key,
        want: x.saved ? { ...x.want, details: x.saved } : x.want, // everything the apply saved is checked, answered or not
        enabled: x.key === 'updated' ? (beforeEnabled ? beforeEnabled.has(x.want.vortexModId) : null) : null,
    }));
    for (const t of touched.filter((x) => x.kind === 'added')) {
        const p = addedPending.find((a) => a.newVortexModId === t.vortexModId);
        t.enabled = !(p && p.keepDisabled);
    }
    let disabledByCollection = new Set();
    try {
        disabledByCollection = new Set((JSON.parse(newCollectionJsonRaw).plugins || []).filter((x) => x && x.enabled === false).map((x) => String(x.name).toLowerCase()));
    } catch { /* no plugin list: new plugins are switched on */ }
    const cleanUpPlan = {
        touched, pluginsBefore, disabledByCollection, review, removedRowKey, keepRemovedModIdSet, sentIds, before: data,
        deleteArchives: !!deleteArchives, matcher, newCollectionJsonRaw, reinstallIds,
        modRules: review.modRules, leftAlone: review.leftAlone || [], skipRules: rulesCycleDetected,
        newRevisionNumber: review.newRevisionNumber, newRevisionId: review.newRevisionId, newCollectionName: review.nameToWrite,
        dependencyBreaks,
    };
    cacheApplyRetryData(collectionModId, {
        cleanUpPlan,
        modRules: review.modRules, newRevisionNumber: review.newRevisionNumber, newRevisionId: review.newRevisionId,
        newCollectionName: review.nameToWrite,
        removed: review.removed, removedResults, listedSources,
        updated: review.updated, updatedResults, effectiveNewByOld,
        ignoredCarry: review.ignoredCarry, replacedIgnores: review.replacedIgnores, leftAlone: review.leftAlone,
        // otherBucketsClean (2026-09-01) -- everything THIS apply touched EXCEPT removed/updated,
        // snapshotted so quickVerifyAndFinalize below can cheaply re-derive coreApplyClean later
        // without needing to redo any of these checks itself -- only removed/updated ever need a
        // fresh live re-check (those are the buckets a real Vortex-side timeout can leave in a
        // stale "failed" state after the underlying work actually finished). deletedArchiveResults
        // deliberately excluded -- see coreApplyClean's own header comment just below for why.
        // Dependency warnings are kept apart (2026-10-23): finishPendingDependencyAcks saves the ones still
        // waiting, then re-derives otherBucketsClean from the base plus their new state.
        dependencyBreaks, dependencyBreakResults,
        otherBucketsCleanBase: linksConfirmed && addedResults.every((r) => r.ok !== false) && disabledResults.every((r) => r.ok !== false)
            && collectionAttributesUpdated && !modRulesResult.error
            && removedMembershipCleanup.ok !== false && updatedMembershipRefresh.ok !== false,
        otherBucketsClean: linksConfirmed && addedResults.every((r) => r.ok !== false) && disabledResults.every((r) => r.ok !== false)
            && dependencyBreakResults.every((r) => r.ok !== false)
            && collectionAttributesUpdated && !modRulesResult.error
            && removedMembershipCleanup.ok !== false && updatedMembershipRefresh.ok !== false,
    });

    // What each failed mod was going to get, so its Retry installs exactly that and does not review the collection again
    // (this apply also replaces the local collection.json below, so a new review can no longer see a failed update as one).
    let listedMods = null; // the new revision's own list: the ignore check needs it
    try { listedMods = JSON.parse(newCollectionJsonRaw).mods || null; } catch { /* the check falls back to the one mod */ }
    const ownFacts = { listedMods, collectionSources: review.collectionSources || [], replacedIgnores: review.replacedIgnores || [] };
    retrySupport.rememberFailedMods(collectionModId, review.newRevisionNumber, [
        ...review.updated.map((u, i) => (updatedResults[i] && updatedResults[i].ok === false
            ? [updatedResults[i].modId, { u: { ...u, new: effectiveNewByOld.get(u.old) || u.new }, ...ownFacts }] : null)),
        ...review.added.map((m, i) => (addedResults[i] && addedResults[i].ok === false
            ? [addedResults[i].modId, { m: effectiveAddedByOriginal.get(m) || m, ...ownFacts }] : null)),
    ].filter(Boolean));

    // Tracked apply outcome (2026-09-01, "Re-check on an already-clean collection is confusing" fix,
    // Tier 1) -- persisted next to collection.json, so the Pick-a-collection screen can trust THIS
    // TOOL's own record of "did the apply we just ran genuinely finish clean" instead of re-deriving
    // it from live Vortex state every time. Named plainly (no slug prefix -- every collection already
    // has its own unique staging folder, so nothing else could collide here). Checks EVERY real result
    // bucket this apply touched, not just the obvious ones -- a Re-check button silently hidden on a
    // genuinely-incomplete apply would be a real regression, worse than showing one unnecessarily.
    // collectionJsonUpdated is folded in below, AFTER the replace attempt just underneath -- see that
    // block's own header comment.
    //
    // deletedArchiveResults deliberately excluded from "clean" (2026-09-01, director's own explicit
    // correction, live-caught): a failed archive delete is never something a real re-apply -- i.e.
    // "Continue update" -- could actually fix. Confirmed live: "no archive among 51 same-size
    // candidates matches this mod's own md5" is a permanent, genuine ambiguity this tool correctly
    // refuses to guess through -- re-running the exact same apply hits the exact same ambiguity
    // every time, forever. Blocking cleanApply/collection.json finalization on it meant a
    // collection that was otherwise 100% correctly installed kept showing "Continue update" with
    // literally nothing left that a re-apply could accomplish -- director's own words: "we have to
    // check that a Continue update is absolutely needed - if nothing needs to be done, it's done."
    // Still surfaced to the director as a real, if minor, problem (deletedArchiveResults is
    // unchanged in the return value below and Apply Result's own summary still lists it) -- just no
    // longer treated as blocking the collection's own overall completeness.
    //
    // modRulesResult.unresolvedCount also deliberately excluded (2026-09-01, real bug caught live:
    // a fully successful GTS Legacy Lite apply -- 3 updated, 2 added, 6 rules set, nothing else
    // wrong -- still reported "didn't finish completely" with NO problem ever shown, because
    // nothing on the frontend even checks this field). applyCollectionModRules's own header comment
    // is explicit that a nonzero unresolvedCount is normal, not a failure: "a rule whose source or
    // target mod isn't currently installed... is silently skipped -- expected, not an error;
    // counted in unresolvedCount for transparency." Gating cleanliness on it being zero contradicted
    // that function's own documented design. A GENUINE rules failure (modRulesResult.error -- e.g.
    // couldn't re-read Vortex's live mod list) still blocks cleanliness; only the informational
    // skip-count no longer does.
    const applyResultBuckets = [
        ...updatedResults, ...removedResults, ...addedResults, ...disabledResults,
        ...dependencyBreakResults,
    ];
    const coreApplyClean = linksConfirmed && applyResultBuckets.every((r) => r.ok !== false)
        && collectionAttributesUpdated && !modRulesResult.error
        && removedMembershipCleanup.ok !== false && updatedMembershipRefresh.ok !== false;

    // Replace local collection.json with the pristine new revision -- ONLY once everything else above
    // has genuinely finished clean, and as a straight byte-for-byte copy of what was downloaded from
    // Nexus (newCollectionJsonRaw, captured back in reviewUpdateCoreUncached), never a hand-rebuilt
    // merge (2026-09-01, director's own explicit correction, replacing the ORIGINAL 2026-08-18 design
    // this whole area used to have -- see git history for mergeSucceededResultsIntoMods if ever
    // needed): "we NEVER change the collection.json file - never, it's read only... it belongs to the
    // mod author and it's our tool to refer to see how the collection should be set up", "Vortex uses
    // it too" (a native Vortex re-download of this same collection must see exactly what IT would have
    // written, never a patched copy this tool invented), and "if we update a collection, at the end of
    // the day, the collection.json should be 100% identical to the original". A companion/add-on
    // collection layering on top later (changing FOMOD picks or rules for a shared mod), or a manual
    // Vortex change, is expected to make this file read stale over time -- that's fine, not something
    // this tool ever tries to correct (see computeNeedsRecheck's own header comment for the fuller
    // design writeup); it's ONLY this tool's own local collection.json write that must never diverge
    // from the real, downloaded original.
    //
    // Replaced whenever the run reached its end, errors or not (director, 2026-11-23: "The collection.json
    // file HAS to be replaced once the update is done, regardless of any errors"; GTS - PBR Visual Overhaul
    // ended with every mod applied and one rule still unsaved, kept the old Rev 65 file while Vortex's own
    // record already said Rev 66). Until then it was gated on coreApplyClean, because a Continue Update
    // re-review diffed the OLD file to find leftovers. Continue Update no longer needs it: /continue-check
    // (continueCheckRunUnpaced) works from the saved `unfinished` list below plus live Vortex reads, never
    // from the old collection.json. A run that was cut off or cancelled never gets here (it throws or the
    // process ends), so nothing about its revision is settled and the old file stays. "Clean" and "replaced"
    // stay two facts: cleanApply below still needs coreApplyClean.
    const unfinishedList = continueCheck.buildUnfinishedList({
        review, updatedResults, addedResults, removedResults, dependencyBreakResults, modRulesResult,
        dependencyBreaks, newRevisionNumber: review.newRevisionNumber, newRevisionId: review.newRevisionId,
        newCollectionName: review.nameToWrite, collectionAttributesUpdated, removedMembershipCleanup, updatedMembershipRefresh,
    });
    unfinishedList.push(...unconfirmedLinks.map(linkUnfinishedItem));
    const collectionJsonUpdated = replaceLocalCollectionJson({ collectionJsonPath: collection.collectionJsonPath, trackingDir: () => getUcv2TrackingDir(collectionModId), newRaw: newCollectionJsonRaw });
    const cleanApply = coreApplyClean && collectionJsonUpdated;
    try {
        const statusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
        const record = {
            revisionApplied: review.newRevisionNumber, cleanApply, collectionJsonReplaced: collectionJsonUpdated, appliedAt: new Date().toISOString(),
            // The Nexus name as of this apply: the next review tells a name the person chose from this one.
            nexusName: review.nexusName ?? (readApplyStatus(collectionModId) || {}).nexusName ?? null,
            previousRevision: (review.continuing ? review.previousRevision : review.installedRevision) ?? null,
            // rulesCycleDetected/rulesCycleRevision (2026-09-01) -- see the modRules block's own
            // header comment above for the full "why". Written here, in the SAME final record, so an
            // earlier partial write inside this same run can never get clobbered by this one.
            rulesCycleDetected, rulesCycleRevision,
            // What this apply did not finish, so Continue Update can start from it (lib/ucv2-continue-check.js).
            unfinished: unfinishedList,
            // What this apply removed, updated and added, and whether each removal finished (lib/ucv2-change-records.js).
            changeRecords: (() => {
                const prior = (readApplyStatus(collectionModId) || {}).changeRecords;
                try {
                    return changeRecords.appendChangeRecord(prior, changeRecords.buildChangeRecord({
                        collection: { id: collectionModId, name: review.collectionName },
                        fromRevision: (review.continuing ? review.previousRevision : review.installedRevision) ?? null,
                        toRevision: review.newRevisionNumber ?? null, review, removedResults,
                    }));
                } catch (e) { // never lose the apply record over its change list
                    console.error(`[update-collection-v2-runner] couldn't build the change record: ${e.message}`);
                    return prior || [];
                }
            })(),
            // Dependency warnings confirmed saved (this run and earlier ones): never asked about again.
            acknowledgedDependencies: [...savedDependencyKeys],
            // Your own copies this apply left as they are: the repair before Deploy writes load-order rules for them too.
            leftAlone: review.leftAlone || [],
            // Installed and switched off before this apply: the repair run before Deploy never switches these on.
            keptDisabled: data.enabledModKeys ? Object.keys(data.mods).filter((id) => !data.enabledModKeys.includes(id)) : [],
            // Every Bridge call of this apply, by route and by phase (lib/bridge-limiter.js).
            ...(bridgeStatsForRecord('Update Collection apply') ? { bridgeStats: bridgeStatsForRecord('Update Collection apply') } : {}),
        };
        // A finished apply is closed the same way every other finishing path closes it; its deploy is still to do.
        if (cleanApply && record.unfinished.length === 0) Object.assign(record, closedRecordFields(true));
        fs.writeFileSync(statusPath, JSON.stringify(record, null, 2));
    } catch (e) {
        // Non-fatal -- same "the real work already happened" reasoning the collectionJsonUpdated
        // write above already uses. A failed write here just means computeNeedsRecheck finds no
        // record next time and reads as "never touched" -- not a false alarm.
        console.error(`[update-collection-v2-runner] failed to write apply-status record: ${e.message}`);
    }

    // APPLY END -- pairs with the APPLY START marker above (same collectionModId), one line
    // summarizing per-bucket ok/failed counts so a skim of the log answers "did this apply actually
    // finish clean" without opening the frontend or replaying every SSE event.
    const countFails = (arr) => (arr || []).filter((r) => r.ok === false).length;
    console.log(`[update-collection-v2-runner] APPLY END collectionModId="${collectionModId}" (${Date.now() - t_applyStart}ms) `
        + `updated=${(updatedResults || []).length - countFails(updatedResults)}ok/${countFails(updatedResults)}fail `
        + `added=${(addedResults || []).length - countFails(addedResults)}ok/${countFails(addedResults)}fail `
        + `removed=${(removedResults || []).length - countFails(removedResults)}ok/${countFails(removedResults)}fail `
        + `membershipCleanup=${removedMembershipCleanup && removedMembershipCleanup.ok !== false} membershipRefresh=${updatedMembershipRefresh && updatedMembershipRefresh.ok !== false} `
        + `collectionJsonUpdated=${collectionJsonUpdated} coreApplyClean=${coreApplyClean}`);
    // Names every real failure (not just the count above) -- the actual per-mod push sites for
    // updated/added/removed are scattered across many branches in this file, too many to instrument
    // individually without a lot of churn; naming failures here in one place, right where every
    // bucket's final array already exists, gets the same debugging value with a single, low-risk
    // addition instead of dozens of scattered ones.
    for (const [label, arr] of [['updated', updatedResults], ['added', addedResults], ['removed', removedResults]]) {
        (arr || []).filter((r) => r.ok === false).forEach((r) => {
            console.warn(`[update-collection-v2-runner] APPLY FAILURE (${label}) collectionModId="${collectionModId}" mod="${r.name}": ${String(r.error || r.status || '(no error detail recorded)').replace(/\n/g, ' ')}`);
        });
    }

    // Files the new revision lists more than once with different choices: a notice on the result page, never an error.
    const choiceNotes = review.added
        .map((m) => ({ m, rec: (review.addedRepeats || {})[sourceModFileKey(m.source, m.name)] }))
        .filter((x) => x.rec && x.rec.choicesDiffer)
        .map(({ m, rec }) => ({ name: m.name, labels: rec.labels || [], count: rec.count, reinstalled: reinstalledForChoices.has(m) }));

    return {
        // The name Vortex shows after this apply: the new one once the write was confirmed.
        collectionName: displayName({ vortexName: review.collectionName, newName: review.nameToWrite, written: !!collectionAttributesUpdated }), newRevisionNumber: review.newRevisionNumber,
        backupPath, updatedResults, removedResults, disabledResults, deletedArchiveResults, keptArchiveResults,
        dependencyBreakResults, modRulesResult, addedResults, collectionJsonUpdated, choiceNotes, ruleTidy,
        // Exposed separately (2026-09-01, director's own catch: "how can we have an error writing to
        // our own file?" -- a fair question, since collectionJsonUpdated alone can't tell the
        // frontend WHY it's false. The common case isn't a write error at all -- it's this apply
        // genuinely not finishing clean, so the replace was correctly never attempted (see the
        // "Replace local collection.json" comment above). A GENUINE write failure is coreApplyClean
        // true but collectionJsonUpdated still false -- see ucv2RenderApplyResult's own use of this.
        coreApplyClean,
        // Mods whose link to their new download Vortex never confirmed: never a clean success.
        unconfirmedLinks: unconfirmedLinks.map((r) => ({ name: r.name, vortexModId: r.vortexModId })),
        // What is still open after this run (names only on screen); the file is replaced either way.
        unfinished: unfinishedList.map((u) => ({ kind: u.kind, name: u.name })),
        // True only if this run really saw Vortex refuse a connection or time out several times
        // (the result screen then says so once, above the problems).
        vortexWentQuiet: vortexWentQuietSince(bridgeFailuresAtStart),
        removedMembershipCleanup, updatedMembershipRefresh, collectionAttributesUpdated, collectionAttributesError,
        ignoredKept: ignoredKept.moved,
        ignoresDropped: ignoresReplaced.dropped,
        isOwnCollection,
    };
}

// The downloads of removed mods, for "also delete the archive". Only a file that can be shown to be the removed mod's
// own, with nothing else using it, is deleted (lib/removed-mod-downloads.js). That needs Vortex's lists, read once for
// the whole batch. If they cannot be read or believed, every file is kept and the result says so.
async function deleteRemovedModDownloads({ eligible, removed, matcher, expectation, newRaw, downloads, staging, collectionModId }) {
    const removedByName = new Map(removed.map((m) => [m.name, m]));
    const readLists = await readRemovalLists(bridgeClient, { attempt: withBridgeRetry });
    const lists = readLists && removalCheck.trustedList(readLists.modsData, expectation) ? readLists : null;
    // "Going" means really out of Vortex now: one that is still listed counts as a user of its file.
    const goingModIds = eligible.map((r) => {
        const m = removedByName.get(r.name);
        return m && m.source ? resolveLiveModId(matcher, m.source) : null;
    }).filter((id) => id && lists && !lists.modsData.mods[id]);
    let newList = [];
    try { newList = JSON.parse(newRaw).mods || []; } catch { newList = null; }
    const plan = await planRemovedDownloads({
        mods: eligible.map((r) => removedByName.get(r.name)).filter((m) => m && m.source),
        downloadsDir: downloads, stagingDir: staging, lists: newList ? lists : null,
        // This collection's saved list and rules still name what it is dropping, so the NEW list
        // speaks for it instead.
        goingModIds, goingCollectionIds: [collectionModId], alsoWanted: newList || [],
    });
    const rmResults = plan.toDelete.length > 0 ? cleanupScan.deleteEntries(plan.toDelete.map((t) => t.path)) : [];
    return {
        // A real failure gets just the file name, no raw OS error text.
        deleted: plan.toDelete.map((t, i) => ({ name: t.name, ok: rmResults[i].ok, path: t.path })),
        kept: plan.kept.map((k) => ({ name: k.name, reason: k.reason })),
    };
}

// Replaces the local collection.json with the downloaded revision, byte for byte, after the old one is saved
// in this tool's own tracking folder (not next to the file in staging). Called by runApply once the run has
// reached its end, errors or not. Never throws: false means the write failed (non-fatal, the Vortex-side work
// already happened; a stale file only makes the next Check for Updates show an old diff).
function replaceLocalCollectionJson({ collectionJsonPath, trackingDir, newRaw }) {
    try {
        const currentRaw = fs.readFileSync(collectionJsonPath, 'utf8');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(trackingDir(), `pre-update-${stamp}.json`), currentRaw);
        fs.writeFileSync(collectionJsonPath, newRaw);
        return true;
    } catch (e) {
        console.error(`[update-collection-v2-runner] failed to replace local collection.json after apply: ${e.message}`);
        return false;
    }
}

// "You curated this collection" (2026-08-18) -- matches the real Nexus-authenticated user's own
// display name (the same GET /v1/users/validate.json this project already calls for Premium-status
// gating) against the collection's own real `info.author`. Purely informational -- any failure here
// (no API key configured, a Nexus API hiccup) must never block or fail the real apply, so this
// always resolves to a boolean and never throws.
async function checkIsOwnCollection(collectionAuthor) {
    if (!collectionAuthor) return false;
    try {
        const apiKey = nexusCollectionDownload.resolveApiKey();
        if (!apiKey) return false;
        const status = await checkPremiumStatus(apiKey);
        if (!status || !status.name) return false;
        return status.name.trim().toLowerCase() === String(collectionAuthor).trim().toLowerCase();
    } catch (e) {
        console.error(`[update-collection-v2-runner] checkIsOwnCollection failed (non-fatal): ${e.message}`);
        return false;
    }
}

// Did Vortex stop answering during this run? One refused connection (it restarted or was closed) or
// three timeouts since `before` counts. Null totals (a stubbed client) = no claim.
function vortexWentQuietSince(before) {
    if (!before || !bridgeClient.getBridgeFailureTotals) return false;
    const now = bridgeClient.getBridgeFailureTotals();
    return (now.refused - before.refused) >= 1 || (now.timeouts - before.timeouts) >= 3;
}

// A mod whose download could not be registered keeps no archiveId this pass; the result list says so.
const ARCHIVE_UNSET_UPDATED_MESSAGE = "Files were re-extracted, but this mod's download couldn't be linked in Vortex yet -- run this update again to finish it.";
const ARCHIVE_LEFTOVER_NOTE = "Vortex also downloaded this file itself, so it now shows up twice in Vortex's Downloads list. It's harmless, and you can leave it.";
const ARCHIVE_LEFTOVER_ADDED_PROBLEM = "Vortex also downloaded this file itself, so it shows up twice in its Downloads list (harmless; you can leave it)";
const ARCHIVE_UNSET_ADDED_PROBLEM = "its download couldn't be linked in Vortex yet (run this update again to finish it)";

// Called before each mod's Bridge steps: when Vortex has timed out on the last few calls, wait a few
// seconds first. What the screen says about waiting comes from the Bridge client (lib/bridge-retry-watch.js).
async function holdWhileBusy() {
    await bridgeClient.holdWhileVortexBusy();
}

// A step of the apply that carries on when it fails, and whose failure the result page lists. When it did fail and
// Vortex left something unanswered during it, the screen says the update is continuing. Only such steps are wrapped:
// elsewhere the result page would not show what was missed, so nothing is promised.
const unansweredSoFar = () => (bridgeClient.unansweredCount ? bridgeClient.unansweredCount() : 0);
function sayIfGivenUp(before, failed) {
    if (failed && unansweredSoFar() > before && bridgeClient.reportStepGivenUp) bridgeClient.reportStepGivenUp();
}
async function listedOnResult(run, failed) {
    const before = unansweredSoFar();
    const result = await run();
    sayIfGivenUp(before, failed(result));
    return result;
}

function sleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Bounded-concurrency map -- same proven shape as archive-finder-scanner.js's own local `pool()`
// helper (identical "bulk listArchive calls" use case there), reimplemented here rather than
// imported to avoid a cross-feature module dependency for a single 10-line utility. Runs `worker`
// over `items` with at most `concurrency` in flight at once, preserving `items`' own order in the
// returned array (unlike a raw Promise.all over a `.map`, which fires every call simultaneously --
// see this function's own call site for the real hang that caused).
async function poolMap(items, concurrency, worker) {
    const results = new Array(items.length);
    let idx = 0;
    async function runNext() {
        while (idx < items.length) {
            const i = idx++;
            results[i] = await worker(items[i]);
        }
    }
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, runNext);
    await Promise.all(workers);
    return results;
}

// Bounded retry-with-real-delay for a single Added-mod Vortex Bridge call (2026-08-18, Phase 3 resilience
// follow-up -- director-reported live: 5 of 10 real Added mods succeeded, the other 5 registered but
// didn't finish under the load of installing many mods in one apply). Vortex's own real deploy
// machinery is CONFIRMED (TECHNICAL.md's "A DIFFERENT, now CONFIRMED case", root-caused via real
// source to activationStore.ts's synchronous saveActivation) to have real, brief blocking windows --
// observed live as short as ~3.6s-6s during ordinary per-mod-type deploy activity, not just the ~83s
// full-deploy case -- comfortably longer than this project's own short per-call budgets (2s for a
// plain dispatch like createMod/setModAttributes/setModEnabled). A single call landing during one of
// these brief windows shouldn't sink an otherwise-healthy mod outright. All four Added-mod Vortex Bridge
// calls (createMod/setModAttributes/setModEnabled/deployMod) are already independently documented as
// idempotent -- re-registering the same modId, re-merging the same attributes, re-setting the same
// enabled flag, and re-linking the same files are all harmless to repeat -- so retrying here carries
// no double-dispatch risk beyond what bridgeFetch's own existing single immediate network-failure
// retry already accepts.
//
// Deliberately a REAL delay between attempts, unlike bridgeFetch's own immediate network-failure
// retry -- an instant retry would very plausibly re-hit the exact same still-ongoing multi-second
// block; waiting gives it a real chance to actually clear first. Bounded at 3 total attempts (2
// retries), not infinite -- a genuinely broken mod, or a real sustained ~83s-class block (the
// SEPARATE, NOT-yet-mitigated concurrent-native-deploy risk already documented in
// vortex-bridge-client.js's own header comment), should still fail and be reported honestly rather
// than hang the whole apply indefinitely; this bounded retry only ever protects against the SHORTER,
// already-confirmed brief disruptions, not that larger one.
// Timing wrapper (2026-08-29, director's own ask -- "how many times are we calling getAllMods, and
// how long does each one take") -- this project's own code already documented the real cost of this
// call (a ~46MB /mods payload, see this function's own callers' comments), but never actually
// MEASURED it live. Every call site below that reads the whole live mod list now goes through this,
// labeled per call site, so the real per-call latency (and how it changes as the install's own total
// mod count grows) is visible in the server log instead of just inferred. Logs to console (this
// project's own real app log, not a separate file) so it shows up in the same place every other
// [update-collection-v2-runner] log line already does.
async function timedGetAllMods(label) {
    const startedAt = Date.now();
    console.log(`[update-collection-v2-runner] getAllMods(${label}) -- started ${new Date(startedAt).toISOString()}`);
    const result = await bridgeClient.getAllMods();
    const ms = Date.now() - startedAt;
    console.log(`[update-collection-v2-runner] getAllMods(${label}) -- ${result ? 'finished' : 'failed (null)'} ${new Date().toISOString()} (${ms}ms)`);
    return result;
}

async function withBridgeRetry(fn, { attempts = 3, delayMs = 3000 } = {}) {
    let result;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        result = await fn();
        if (result) return result;
        if (attempt < attempts) {
            if (bridgeClient.announceRetryWait) bridgeClient.announceRetryWait();
            await sleep(delayMs);
        }
    }
    if (bridgeClient.endRetryAction) bridgeClient.endRetryAction();
    return result;
}

// Real, live-confirmed incident (2026-09-01, director-caught, live-reproduced): a plain
// `withBridgeRetry(() => bridgeClient.removeMods(ids))` blindly re-dispatches the EXACT same batch on
// every retry, with nothing checked in between. removeMods's own header comment already flagged this
// as a real, open risk ("the one bounded network-failure retry could in principle re-issue this call
// after the FIRST attempt actually already succeeded server-side but the response was lost") --
// confirmed for real this session: a real apply against GTS Community Edition sat in sustained Vortex Bridge
// timeouts (every single call failing for 2+ minutes straight, main-thread congestion, not a brief
// blip), during which THREE separate top-level removeMods dispatches went out roughly 30s apart (the
// app log shows it plainly). Vortex's own dispatch runs synchronously before it ever writes a
// response, so an EARLIER attempt can genuinely finish the real removal server-side while our client
// is still timing out waiting on it -- a LATER blind retry then hits a mod whose staging is already
// gone, and Vortex's own code throws its real, blocking "Mod not found" modal (reproduced live,
// screenshot confirmed: "The mod you're removing has already been deleted on disk").
//
// The fix: re-check LIVE state before every retry, and DROP any modId that's already gone (not live,
// or live but with no real staging content left) from the next dispatch instead of blindly resending
// it -- a dropped id is folded into the success list, since "already gone" is exactly what a genuine
// removal produces. Only ever shrinks the retry batch, never grows it. Scoped to the real removeMods
// path specifically (not removeModsRecordOnly, which never attempts a real undeploy and so was never
// the one that could trigger this dialog in the first place -- see that call site's own comment).
//
// (2026-10-23: the pre-attempt "is a blocking dialog up" read of GET /mods/deploy-all/progress described in the
// next paragraph is gone -- nothing asks Vortex about a deploy unless this tool is deploying.)
// Worst-case backup, same director-caught incident: BEFORE every attempt (including the first),
// check whether Vortex is CURRENTLY showing a blocking dialog at all -- getDeployAllProgress's own
// externalChangesPending/blockingDialogs fields, a real, already-proven-live signal (see
// diagnostics/2026-08-28-helper-live-vortex-events-spec.md's own "Result" section -- confirmed to
// answer correctly even DURING a real blocking dialog, and independent of whether an actual deploy is
// running; the read itself always carries these signals). If one is up, dispatching another removeMods
// call is pointless (Vortex's main thread can't act on it) and risks queuing a second conflicting
// operation behind whatever's already stuck -- stop immediately with a clear, actionable reason
// instead of burning the whole retry budget against a wall Vortex has already put up.
//
// A yes is never proof (2026-11-30): Vortex's own removal skips a mod that fails and still answers yes. After every
// answer, yes or no, a mod counts as removed only when a list that can be believed (lib/removal-check.js) no longer
// has it. One still listed whose files are gone is not sent through the real removal again, and is not counted as
// removed either. `before`: a mod list read before the removal ({ gameId, mods }); read here when not given.
// `mustList`: ids that are not being removed. `alsoRemoving`: ids the same job removed since `before`.
// Returns { removed, stillRemaining }.
async function removeModsVerifiedRetry(idsWithMeta, staging, { before = null, mustList = [], alsoRemoving = [], attempts = 3, delayMs = 3000 } = {}) {
    const snapshot = before || await timedGetAllMods('runApply-removeBefore');
    if (!snapshot || !snapshot.mods) return { removed: [], stillRemaining: idsWithMeta.slice() }; // nothing could be checked
    const expectation = removalCheck.expectationFrom(snapshot, { chosen: [...alsoRemoving, ...idsWithMeta.map((m) => m.vortexModId)], mustList });
    const readList = async () => removalCheck.trustedList(await timedGetAllMods('runApply-removeCheck'), expectation);
    let remaining = idsWithMeta.slice();
    const confirmedRemoved = [];
    const emptied = [];
    for (let attempt = 1; attempt <= attempts && remaining.length > 0; attempt += 1) {
        const ok = await bridgeClient.removeMods(remaining.map((m) => m.vortexModId));
        if (!ok && attempt < attempts) {
            if (bridgeClient.announceRetryWait) bridgeClient.announceRetryWait();
            await sleep(delayMs);
        }
        const fresh = ok ? await withBridgeRetry(readList, { attempts, delayMs }) : await readList();
        if (!fresh) {
            if (ok) break; // asked and answered: sending it again would not make the list readable
            continue; // couldn't read live state -- don't guess, just retry the same set next round
        }
        const stillNeeded = [];
        for (const m of remaining) {
            const liveMod = fresh.mods[m.vortexModId];
            if (!liveMod) { confirmedRemoved.push(m); continue; }
            const stillHasStaging = !!(liveMod.installationPath && stagingHasRealFiles(path.join(staging, liveMod.installationPath)));
            (stillHasStaging ? stillNeeded : emptied).push(m);
        }
        remaining = stillNeeded;
        if (ok) break; // Vortex finished and left these in place
    }
    const stillRemaining = [...remaining, ...emptied];
    if (stillRemaining.length > 0 && bridgeClient.endRetryAction) bridgeClient.endRetryAction();
    return { removed: confirmedRemoved, stillRemaining };
}

// Widened retry budget for END-OF-APPLY verification reads specifically (2026-08-27, director-
// requested breathing room, after a real live failure): applyModRulesFresh's own getAllMods() call,
// applyCollectionModRules' per-mod getLiveRulesForMod() call, and cleanupRemovedMembershipRules'
// getLiveRulesForMod(collectionModId) call all run AFTER the Updated/Removed/Added loops have
// already fired off a large batch of real work (undeploy, extraction, dozens of Redux dispatches).
// Vortex's own real background processing of all that can keep running well past the moment OUR
// call sequence reaches this step -- confirmed live: a real apply's membership-cleanup AND
// conflict-rules reads both failed under the STANDARD withBridgeRetry budget (3 attempts, 3s delay,
// ~20s total) while Vortex was still genuinely catching up MINUTES later (a real ~10-minute
// main-thread block was observed the same session). Widening this to ~2 minutes of real patience
// covers the common case without silently hanging forever -- a stall longer than this still needs
// the Apply Result screen's own per-problem Retry button, which is the correct place for a true
// outlier, not an ever-longer automatic wait.
//
// Deliberately NOT the new global default for withBridgeRetry -- every OTHER call in this file runs
// mid-loop, where a real, permanent failure should still surface in a reasonable ~20s, not be
// mistaken for "Vortex is just catching up" for two full minutes. This widened budget is scoped
// specifically to the three read call sites named above, the only ones structurally guaranteed to
// run right after Vortex's heaviest real work in the whole apply.
const END_OF_APPLY_RETRY_OPTIONS = { attempts: 8, delayMs: 15_000 };

// ---- "Applying collection rules" stage helpers (2026-10-23) ----
// What the stage's calls to Vortex are (12 updated + 3 removed mods, GTS rev 118): 1 live rules read of
// the collection per sub-step (2), 1 write per chunk of 5 (1 removed + 3 updated = 4), 1 read of the mod list,
// 1 rules read + 1 write per mod that has authored rules, 1 more mod-list read for the cycle check, and one
// write per dependency warning. Vortex answers on one busy thread, so the calls are what pile up -- the
// writes are now small chunks with room per item, and every write that fails is retried after a pause.
const RULE_WRITE_CHUNK = 5;
const RULE_BATCH_MS_PER_ITEM = 2500; // a chunk of 5 gets 12.5 s (the old fixed limit was 8 s for the whole list)
// Is each failure on the result screen still true? (2026-10-24) The card was drawn from what the apply saw while Vortex
// was slow: a mod it could not "set back to Disabled" was disabled a minute later, a rule it could not write was there.
// One read of Vortex's mods answers every item. items: [{ id, kind: 'disabled', vortexModId } | { id, kind: 'mod', source }
// | { id, kind: 'rules', vortexModId }]. Returns { checked: false } when Vortex does not answer (nothing is asserted), else
// { checked: true, results: { id: 'resolved' | 'open' } }. Read only.
async function recheckApplyProblems({ collectionModId, items }) {
    const list = Array.isArray(items) ? items.filter((i) => i && i.id != null) : [];
    if (list.length === 0) return { checked: true, results: {} };
    const data = await withBridgeRetry(() => timedGetAllMods('recheckApplyProblems'), END_OF_APPLY_RETRY_OPTIONS);
    if (!data) return { checked: false, results: {} };
    const matcher = buildLiveIdentityIndex(data.mods);
    const rulesMatcher = buildRulesMatcher(data.mods, (getApplyRetryData(collectionModId) || {}).leftAlone);
    const enabled = new Set(data.enabledModKeys || []);
    let rulesDiffer = null; // Set of source mod keys whose wanted rules are not all there; null = cannot tell
    if (list.some((i) => i.kind === 'rules')) {
        const cached = getApplyRetryData(collectionModId);
        if (cached && Array.isArray(cached.modRules)) rulesDiffer = rulesNotSaved(data, cached.modRules, cached.leftAlone);
    }
    const results = {};
    for (const i of list) {
        if (i.kind === 'disabled') {
            results[i.id] = (!data.mods[i.vortexModId] || !enabled.has(i.vortexModId)) ? 'resolved' : 'open';
        } else if (i.kind === 'mod') {
            results[i.id] = i.source && resolveLiveModId(matcher, i.source) ? 'resolved' : 'open';
        } else if (i.kind === 'rules') {
            results[i.id] = rulesDiffer !== null && !rulesDiffer.has(i.vortexModId) ? 'resolved' : 'open';
        }
    }
    return { checked: true, results };
}

// The load-order rules of a revision that Vortex's mod list does not show: a Set of the source mods' ids. Read only.
function rulesNotSaved(data, modRules, leftAlone) {
    const matcher = buildRulesMatcher(data.mods, leftAlone);
    const resolveRef = savedRuleResolver(data.mods);
    const byMod = new Map();
    for (const rule of modRules) {
        if (!rulesGen.CONFLICT_RULE_TYPES.includes(rule.type)) continue;
        const s = resolveLiveModId(matcher, rule.source);
        const t = resolveLiveModId(matcher, rule.reference);
        if (!s || !t) continue;
        if (!byMod.has(s)) byMod.set(s, []);
        byMod.get(s).push({ type: rule.type, targetVortexModId: t });
    }
    const differ = new Set();
    for (const [s, wanted] of byMod) {
        const have = data.mods[s] && data.mods[s].rules;
        let working = Array.isArray(have) ? have : [];
        for (const w of wanted) {
            const r = rulesGen.computeUpsertOp(working, w.type, w.targetVortexModId, resolveRef);
            working = r.workingRules;
            if (r.ops.length > 0) { differ.add(s); break; }
        }
    }
    return differ;
}

// ---- "Review and clean up", the step after Apply (lib/ucv2-clean-up.js) ----
// result: the apply's own result object, corrected in place as things are confirmed fixed. null = nothing to review
// (no apply data, e.g. after a restart: Continue Update covers that).
async function runCleanUp({ collectionModId, result, staging, downloads, onProgress = () => {}, skipped = () => false, timing = {} }) {
    const cached = getApplyRetryData(collectionModId);
    const plan = cached && cached.cleanUpPlan;
    if (!plan) return null;
    return withBridgeSession('Update Collection review and clean up', async () => {
        const deps = {
            bridge: bridgeClient, stagingHasRealFiles, pauseMs: linkTiming.pauseMs, ...timing,
            retryRemovals: (results, emit) => retryStillFailedRemovals(plan.review, plan.keepRemovedModIdSet, plan.removedRowKey, results, emit,
                { before: plan.before, mustList: [collectionModId], staging, sentIds: plan.sentIds }),
            markRemovalsFinished: (names) => {
                const record = readApplyStatus(collectionModId);
                if (record) writeApplyStatus(collectionModId, { ...record, changeRecords: changeRecords.markRemovalsFinished(record.changeRecords, names) });
            },
            deleteRemovedDownloads: (eligible) => deleteRemovedModDownloads({
                eligible, removed: plan.review.removed, matcher: plan.matcher, newRaw: plan.newCollectionJsonRaw,
                expectation: removalCheck.expectationFrom(plan.before, { chosen: [...plan.sentIds.values(), ...plan.reinstallIds], mustList: [collectionModId] }),
                downloads, staging, collectionModId,
            }),
            confirmOrSaveDependencyBreak, ruleOpAlreadyApplied, rulesNotSaved, updateCollectionAttributes,
            cleanupRemovedMembership: () => retryMembershipCleanup({ collectionModId }),
            retryUpdatedMembership: () => retryUpdatedMembershipRefresh({ collectionModId }),
            rulesOfSources: (data, modRules, leftAlone, sources) => {
                const matcher = buildRulesMatcher(data.mods, leftAlone);
                return modRules.filter((r) => sources.has(resolveLiveModId(matcher, r.source)));
            },
            writeRules: (rules) => applyModRulesFresh(rules, () => {}, null, plan.leftAlone),
        };
        const outcome = await ucv2CleanUp.runCleanUp({ collectionModId, plan, result, staging, downloads, deps, onProgress, skipped });
        recordCleanUp(collectionModId, result, outcome);
        const { facts, ...shown } = outcome;
        return shown;
    });
}

function writeApplyStatus(collectionModId, record) {
    try {
        fs.writeFileSync(path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json'), JSON.stringify(record, null, 2));
    } catch (e) {
        console.error(`[update-collection-v2-runner] could not save the apply status: ${e.message}`);
    }
}

// What the clean-up changed about "is this update finished", written to the result and the collection's record. What was
// skipped or could not be confirmed stays on the record's list, so Continue Update finds it.
function recordCleanUp(collectionModId, result, outcome) {
    const { facts } = outcome;
    const cached = getApplyRetryData(collectionModId);
    const plan = cached.cleanUpPlan;
    const finishedAll = !outcome.skipped && outcome.wrong.length === 0;
    if (facts.checked.includes('links')) result.unconfirmedLinks = (result.unconfirmedLinks || []).filter((l) => !facts.linked.has(l.vortexModId));
    const modsOk = [...(result.updatedResults || []), ...(result.addedResults || []), ...(result.removedResults || [])].every((r) => r.ok !== false);
    const restOk = finishedAll && (result.unconfirmedLinks || []).length === 0
        && (result.disabledResults || []).every((r) => r.ok !== false) && result.collectionAttributesUpdated !== false
        && !(result.modRulesResult && result.modRulesResult.error)
        && (!result.removedMembershipCleanup || result.removedMembershipCleanup.ok !== false)
        && (!result.updatedMembershipRefresh || result.updatedMembershipRefresh.ok !== false);
    const dependenciesOk = (result.dependencyBreakResults || []).every((r) => r.ok !== false);
    recordSavedDependencies(collectionModId, facts.dependencyKeys);
    cached.otherBucketsClean = restOk && dependenciesOk && (result.addedResults || []).every((r) => r.ok !== false);
    result.coreApplyClean = restOk && dependenciesOk && modsOk;

    const record = readApplyStatus(collectionModId);
    if (!record) return;
    const removedOk = new Set((result.removedResults || []).filter((r) => r.ok !== false).map((r) => r.name));
    let unfinished = (record.unfinished || []).filter((item) => {
        if (item.kind === 'onoff') return false; // listed again below when still true
        if (item.kind === 'link' && item.link) return !facts.linked.has(item.link.vortexModId);
        if (item.kind === 'remove') return !removedOk.has(item.name);
        if (item.kind === 'collection') return result.collectionAttributesUpdated === false;
        if (item.kind === 'rule' && item.dependency) return !facts.dependencyKeys.has(item.dependency.ackKey);
        if (item.kind === 'rule') return !facts.rulesOk.has(item.name);
        return true;
    });
    const listed = new Set(unfinished.map((i) => (i.kind === 'link' && i.link ? i.link.vortexModId : null)).filter(Boolean));
    // Skipped: every link and on/off not yet confirmed goes on the list. Continue Update closes the ones already right.
    for (const t of plan.touched) {
        if (outcome.skipped && t.want && !facts.checked.includes('links') && !listed.has(t.vortexModId)) {
            unfinished.push(linkUnfinishedItem({ name: t.name, vortexModId: t.vortexModId, want: t.want, archiveId: t.want.archiveId, previous: t.want.previous }));
        }
        if (outcome.skipped && t.enabled !== null && !facts.checked.includes('onOff')) facts.onOff.push({ name: t.name, vortexModId: t.vortexModId, enabled: t.enabled });
    }
    unfinished.push(...facts.onOff.map(({ name, ...onoff }) => ({ kind: 'onoff', name, source: null, error: null, onoff })));
    if (finishedAll && unfinished.length === 0 && modsOk) {
        closeUpdateRecord(collectionModId, { deployPending: true });
    } else {
        writeApplyStatus(collectionModId, { ...readApplyStatus(collectionModId), unfinished, cleanApply: false, continueDone: false });
    }
    result.unfinished = unfinished.map((u) => ({ kind: u.kind, name: u.name }));
}

// Turns one mod back to Disabled and makes sure it stayed that way. A write that returns false, or a read that still says
// Enabled, is tried again after a pause (Vortex is slow right after a big apply); a read that says Disabled is the answer.
async function setModDisabledPatiently(vortexModId) {
    for (let attempt = 1; attempt <= RULE_WRITE_ATTEMPTS; attempt += 1) {
        let wrote = false;
        try { wrote = await bridgeClient.setModEnabled(vortexModId, false); } catch { wrote = false; }
        const data = await withBridgeRetry(() => timedGetAllMods('setModDisabledPatiently'), END_OF_APPLY_RETRY_OPTIONS);
        if (data && data.mods && !data.mods[vortexModId]) return true; // the mod is gone: nothing to keep disabled
        if (data && data.mods && !(data.enabledModKeys || []).includes(vortexModId)) return true;
        if (!data && wrote && attempt === RULE_WRITE_ATTEMPTS) return true; // could not read back, the write said yes
        if (attempt < RULE_WRITE_ATTEMPTS) await sleep(rulesRetryPauseMs);
    }
    return false;
}

const RULE_WRITE_ATTEMPTS = 4;
let rulesRetryPauseMs = 8000; // pause between tries of a rule write; a test shortens it
function setRulesRetryPauseForTest(ms) { rulesRetryPauseMs = ms; }

// On-screen words for this stage (to be run through a Gemini pass).
const RULES_PROGRESS_REMOVED = "Updating the collection's list of removed mods";
const RULES_PROGRESS_UPDATED = "Refreshing the collection's list of updated mods";
const RULES_PROGRESS_MODS = 'Applying collection rules';
const RULES_PROGRESS_DEPENDENCIES = 'Saving dependency warnings';
const RULES_READING_TEXT = "Reading Vortex's mod list…";

// Does Vortex show every change of this chunk? false when a rule list cannot be read.
async function ruleChunkLanded(chunk) {
    const byMod = new Map();
    for (const modId of new Set(chunk.map((c) => c.modId))) {
        let rules = null;
        try { rules = await bridgeClient.getLiveRulesForMod(modId); } catch { rules = null; }
        if (!Array.isArray(rules)) return false;
        byMod.set(modId, rules);
    }
    const exact = (a, b) => sameRuleReference(a, b) && !!a.ignored === !!b.ignored;
    return chunk.every(({ modId, remove, add }) => {
        const rules = byMod.get(modId);
        if (add && !rules.some((r) => exact(r, add))) return false;
        // "Remove every copy, add one back": the kept rule is there before the write too, so only a single copy proves it.
        if (remove && add && collectionRulesAudit.vortexSameRule(remove, add)) {
            return rules.filter((r) => collectionRulesAudit.vortexSameRule(r, add)).length === 1;
        }
        return !remove || (!!add && exact(remove, add)) || !rules.some((r) => exact(r, remove));
    });
}

// Writes the items in chunks of RULE_WRITE_CHUNK. Each chunk is retried with a pause (withBridgeRetry), and
// the chunk's limit grows with its size. Says "N of M" after every chunk. Returns the combined per-item
// results, or null when any chunk never answered (the callers' own read-back check then decides).
async function writeRuleBatchesChunked(items, message, onProgress = () => {}) {
    const results = [];
    onProgress({ type: 'progress', current: 0, total: items.length, message });
    for (let i = 0; i < items.length; i += RULE_WRITE_CHUNK) {
        const chunk = items.slice(i, i + RULE_WRITE_CHUNK);
        const timeoutMs = Math.max(8000, chunk.length * RULE_BATCH_MS_PER_ITEM);
        // No answer is not a no: before a chunk is sent again, Vortex's rules are read. A chunk that did land counts, and
        // the chunks after it are still sent (they used to be skipped, and a landed one was sent again blind).
        let sent = false;
        const chunkResults = await withBridgeRetry(async () => {
            if (sent && await ruleChunkLanded(chunk)) return chunk.map((c) => ({ modId: c.modId, ok: true }));
            sent = true;
            const answer = await bridgeClient.applyRuleChangesBatch(chunk, { timeoutMs });
            if (answer) return answer;
            return (await ruleChunkLanded(chunk)) ? chunk.map((c) => ({ modId: c.modId, ok: true })) : null;
        }, END_OF_APPLY_RETRY_OPTIONS);
        if (!Array.isArray(chunkResults) || chunkResults.length !== chunk.length) return null;
        results.push(...chunkResults);
        onProgress({ type: 'progress', current: Math.min(i + chunk.length, items.length), total: items.length, message });
    }
    return results;
}

// Same rule = same type and same target: by mod id when both name one (a conflict rule), else by the whole reference.
const sameRuleReference = (a, b) => !!a && !!b && a.type === b.type
    && ((a.reference && b.reference && a.reference.id && b.reference.id)
        ? a.reference.id === b.reference.id
        : JSON.stringify(a.reference) === JSON.stringify(b.reference));
// Did a rule write that looked like it failed actually land? (add is there, and the rule it replaces is gone)
function ruleOpAlreadyApplied(liveRules, remove, add) {
    const addThere = !add || liveRules.some((r) => sameRuleReference(r, add) && !!r.ignored === !!add.ignored);
    const removeGone = !remove || !liveRules.some((r) => sameRuleReference(r, remove) && !!r.ignored === !!remove.ignored);
    return addThere && removeGone;
}

// Saves ONE dependency warning ("ignore" the dependent's rule): tries up to RULE_WRITE_ATTEMPTS times with a
// pause, reading the mod's rules back between tries so a write whose answer was lost counts as saved.
async function acknowledgeDependencyBreak(b) {
    const ignored = { ...b.rule, ignored: true };
    for (let attempt = 1; attempt <= RULE_WRITE_ATTEMPTS; attempt += 1) {
        let ok = false;
        try { ok = await bridgeClient.applyRuleChange(b.dependentVortexModId, b.rule, ignored); } catch { /* read back below */ }
        if (ok) return true;
        const live = await bridgeClient.getLiveRulesForMod(b.dependentVortexModId);
        if (live && ruleOpAlreadyApplied(live, b.rule, ignored)) return true;
        if (attempt < RULE_WRITE_ATTEMPTS) {
            if (bridgeClient.announceRetryWait) bridgeClient.announceRetryWait();
            await sleep(rulesRetryPauseMs);
        }
    }
    return false;
}
const DEPENDENCY_PENDING_MESSAGE = 'Still waiting to be saved in Vortex.';

// Reads the rules first (cheap, and a warning already saved needs no write), then saves with the normal retries.
// Used once Vortex is quiet, and by Continue Update.
async function confirmOrSaveDependencyBreak(b) {
    const ignored = { ...b.rule, ignored: true };
    let live = null;
    try { live = await bridgeClient.getLiveRulesForMod(b.dependentVortexModId); } catch { /* the write below decides */ }
    if (live && ruleOpAlreadyApplied(live, b.rule, ignored)) return true;
    return acknowledgeDependencyBreak(b);
}

// QUICK pass (2026-10-24), during the batch work: one try per warning, no pauses, no reads. A warning on the saved
// list (or already ignored in the rules the apply read) is skipped and never reported. The first write that gets no
// answer means Vortex is busy re-extracting, so the rest are not tried now; each of those comes back as
// "Still waiting" and the quiet pass (retryStillFailedDependencyAcknowledgements, after the batch work) checks
// them. The page's "N / M" therefore never sits on timeouts. `savedKeys` (a Set) gets every key confirmed saved.
async function quickAcknowledgeDependencyBreaks(dependencyBreaks, updatedResults, savedKeys, onProgress) {
    const toAcknowledge = [];
    for (const b of dependencyBreaks) {
        if (updatedResults[b.updatedIndex]?.ok !== true) continue;
        const key = continueCheck.dependencyAckKey(b);
        if (savedKeys.has(key)) continue;
        if (b.rule && b.rule.ignored === true) { savedKeys.add(key); continue; }
        toAcknowledge.push(b);
    }
    const results = [];
    let vortexBusy = false;
    for (const b of toAcknowledge) {
        onProgress({ type: 'progress', current: results.length, total: toAcknowledge.length, message: RULES_PROGRESS_DEPENDENCIES });
        const name = `${b.dependentName} -> ${b.updatedModName}`;
        let ok = false;
        if (!vortexBusy) {
            try { ok = await bridgeClient.applyRuleChange(b.dependentVortexModId, b.rule, { ...b.rule, ignored: true }); } catch { ok = false; }
            if (!ok) vortexBusy = true;
        }
        if (ok) savedKeys.add(continueCheck.dependencyAckKey(b));
        results.push({ name, ok, action: 'dependency-rule-ignored', ...(ok ? {} : { error: DEPENDENCY_PENDING_MESSAGE }) });
        onProgress({ type: 'progress', current: results.length, total: toAcknowledge.length, message: RULES_PROGRESS_DEPENDENCIES });
    }
    return results;
}

// ---- Remembered dependency warnings (2026-10-24) ----
// Every warning an apply or Continue Update confirmed saved is kept in the collection's apply status
// (ucv2-apply-status.json, "acknowledgedDependencies": a list of dependencyAckKey strings: dependent mod + the
// dependency's name, versions, required range + its file ids before and after). A later apply or Continue Update
// does not ask Vortex about a warning on that list; a changed file id makes a different key, so it is asked again.
function readApplyStatus(collectionModId) {
    try { return JSON.parse(fs.readFileSync(path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json'), 'utf8')); } catch { return null; }
}

// ---- A finished update, written one way (2026-10-24) ----
// Every path that ends an update (the apply, the finishing check, Continue Update finding nothing left, the
// repair of an older record) closes the collection's record through these two, so the card cannot be left
// saying "Continue update" by a path that forgot a field. deployPending: true while the update is not
// deployed yet (one Deploy for all collections, on the list page); 'keep' leaves the saved value as it is.
// The "not deployed yet" banner lasts only for the run of the tools that finished the update (director,
// 2026-11-28): a set flag is saved with this run's stamp (deployPendingRun), and a flag with another stamp, or
// none, is not shown. Vortex's own "needs a deploy" answer can stay true after a restart, so it cannot decide.
const TOOL_RUN_ID = require('crypto').randomUUID();
function closedRecordFields(deployPending) {
    return {
        cleanApply: true, unfinished: [], continueDone: true, deployPending: deployPending === true,
        ...(deployPending === true ? { deployPendingRun: TOOL_RUN_ID } : {}),
    };
}
function closeUpdateRecord(collectionModId, { deployPending = 'keep', extra = {} } = {}) {
    const statusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
    const prior = readApplyStatus(collectionModId) || {};
    const keep = deployPending === 'keep';
    const next = { ...prior, ...extra, ...closedRecordFields(keep ? prior.deployPending === true : deployPending) };
    if (keep) next.deployPendingRun = prior.deployPendingRun; // a kept flag still belongs to the run that set it
    fs.writeFileSync(statusPath, JSON.stringify(next, null, 2));
    return next;
}

// What each apply did to a collection, newest first (for other tools): the mods the revision removed, updated and
// added, and for each removal `finished`, `not finished` (reason `timeout` or `error`) or `kept`. An apply made before
// this existed has none. See lib/ucv2-change-records.js.
function readChangeRecords(collection) {
    const id = collection && typeof collection === 'object' ? collection.modId ?? collection.id : collection;
    if (id == null) return [];
    try { return changeRecords.sortNewestFirst((readApplyStatus(id) || {}).changeRecords); } catch { return []; }
}

// What a collection card needs from its record: whether to say "Continue update", and whether the finished update
// still waits for the deploy. Read fresh on every list load (the list cache is only refreshed on Refresh).
function readCardFlags(collectionModId) {
    const record = readApplyStatus(collectionModId);
    return {
        needsRecheck: !!(record && record.cleanApply === false && record.continueDone !== true),
        deployPending: !!(record && record.cleanApply === true && record.deployPending === true && record.deployPendingRun === TOOL_RUN_ID),
    };
}
function withFreshCardFlags(collections) {
    return (collections || []).map((c) => ({ ...c, ...readCardFlags(c.modId) }));
}

// Turns every saved "deploy still to do" off, once a deploy has finished (a deploy covers every collection).
// onlyClosed: leave any record whose update is not closed (cleanApply not true) alone.
function clearAllDeployPending(staging, { list = listCollections, onlyClosed = false } = {}) {
    let cleared = 0;
    for (const c of list(staging)) {
        const record = readApplyStatus(c.modId);
        if (!record || record.deployPending !== true) continue;
        if (onlyClosed && record.cleanApply !== true) continue;
        try {
            fs.writeFileSync(path.join(getUcv2TrackingDir(c.modId), 'ucv2-apply-status.json'), JSON.stringify({ ...record, deployPending: false }, null, 2));
            cleared++;
        } catch (e) {
            console.error('[update-collection-v2-runner] could not clear the deploy flag for ' + c.modId + ': ' + e.message);
        }
    }
    return cleared;
}

// A deploy done in Vortex's own window never reaches this tool, so a saved "deploy still to do" can be out of date.
// Asks Vortex (GET /mods/deploy-all/progress). Clears the saved flags ONLY when Vortex answers needToDeploy === false
// with no deploy running and no outside changes pending. Unknown (null, Vortex closed, Bridge missing, any error)
// clears nothing. Only closed updates are touched; an update still running is never cleared.
// Returns { asked, cleared }.
async function syncDeployPendingWithVortex(staging, { list = listCollections, bridge = null } = {}) {
    const any = list(staging).some((c) => readCardFlags(c.modId).deployPending);
    if (!any) return { asked: false, cleared: 0 };
    try {
        const client = bridge || require('./vortex-bridge-client');
        const p = await client.getDeployAllProgress();
        if (!p || typeof p !== 'object' || p.active === true) return { asked: true, cleared: 0 };
        if (p.needToDeploy !== false || p.externalChangesPending === true) return { asked: true, cleared: 0 };
        return { asked: true, cleared: clearAllDeployPending(staging, { list, onlyClosed: true }) };
    } catch {
        return { asked: true, cleared: 0 };
    }
}

// The older record shape: the last apply was marked unclean but nothing is listed as open (or the list was never
// written). Closes it when Vortex now shows nothing open. Throttled per collection because the check reads the whole
// mod list; only a record that stays open is looked at again, and not more than once in ten minutes.
const repairLastLookedAt = new Map();
const REPAIR_RELOOK_MS = 10 * 60 * 1000;
let repairInFlight = null;
function repairStaleRecords(staging, { list = listCollections } = {}) {
    if (repairInFlight) return repairInFlight;
    repairInFlight = (async () => {
        const candidates = [];
        for (const c of list(staging)) {
            const record = readApplyStatus(c.modId);
            if (!record || record.cleanApply !== false || record.continueDone === true) continue;
            if (Array.isArray(record.unfinished) && record.unfinished.length > 0) continue;
            if (Date.now() - (repairLastLookedAt.get(c.modId) || 0) < REPAIR_RELOOK_MS) continue;
            candidates.push({ modId: c.modId, record });
        }
        if (candidates.length === 0) return 0;
        if (!(await bridgeClient.checkBridgeAvailable(syncLib.GAME_ID))) return 0;
        let closed = 0;
        for (const { modId, record } of candidates) {
            repairLastLookedAt.set(modId, Date.now());
            try {
                const { modsData, groups, checksIncomplete } = await readLiveForGroups(modId, staging);
                const groupsEmpty = !groups.strayArchives.length && !groups.oldDownloads.length && !groups.staleArrows.length && !groups.duplicateCopies.length;
                // With no saved list there is nothing to check it against: also require Vortex to show the applied revision.
                const attrs = (modsData.mods[modId] || {}).attributes || {};
                const revisionOk = Array.isArray(record.unfinished) || (record.revisionApplied != null && String(attrs.revisionNumber) === String(record.revisionApplied));
                if (groupsEmpty && checksIncomplete.length === 0 && revisionOk) {
                    closeUpdateRecord(modId);
                    closed++;
                }
            } catch (e) {
                console.error('[update-collection-v2-runner] could not check an older record: ' + e.message);
            }
        }
        return closed;
    })().finally(() => { repairInFlight = null; });
    return repairInFlight;
}
function readSavedDependencyKeys(collectionModId) {
    const status = readApplyStatus(collectionModId);
    return new Set(status && Array.isArray(status.acknowledgedDependencies) ? status.acknowledgedDependencies : []);
}
// Adds keys to the saved status in place and drops the unfinished items they close. No record yet = nothing to add to.
function recordSavedDependencies(collectionModId, keys) {
    if (!keys || keys.size === 0) return;
    try {
        const statusPath = path.join(getUcv2TrackingDir(collectionModId), 'ucv2-apply-status.json');
        const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        const all = new Set([...(status.acknowledgedDependencies || []), ...keys]);
        const next = { ...status, acknowledgedDependencies: [...all] };
        if (Array.isArray(status.unfinished)) next.unfinished = status.unfinished.filter((i) => !(i.dependency && keys.has(i.dependency.ackKey)));
        fs.writeFileSync(statusPath, JSON.stringify(next, null, 2));
    } catch (e) {
        console.error('[update-collection-v2-runner] could not remember the saved dependency warnings: ' + e.message);
    }
}

// Verify-after-retry fallback (2026-08-18) -- a real, deeper gap found via live testing on top of
// withBridgeRetry above: retries alone aren't always enough, because Vortex's own real dispatch runs
// SYNCHRONOUSLY inside the Vortex Bridge's request handler BEFORE it writes an HTTP response back (already
// documented, vortex-bridge-client.js's own applyRuleChange comment) -- a call whose LAST retry
// attempt still times out client-side can still have genuinely succeeded server-side; retrying again
// just risks repeating the exact same lost-response outcome. Confirmed live, unambiguously: a real
// apply run's own JSON result reported createMod as "failed after 3 real retries" for 4 mods, while a
// direct live-state check taken independently, moments earlier, already showed all 4 correctly
// registered in Vortex's own state.
//
// Rather than retry forever (which would just repeat the same risk), this reads the REAL, current
// live state directly once retries are exhausted. This is a reliable check, not a racy one: because
// the dispatch is synchronous, if it happened, `state.persistent.mods` already reflects it by the
// time ANY subsequent read runs, whether that's a moment later or much later.
//
// The verify read is ITSELF wrapped in withBridgeRetry -- a real, second-order bug found and fixed
// live in the SAME testing session: a single bare getAllMods() call is exposed to the exact same
// disruption that just caused the original 3 retries to fail, and firing it immediately afterward can
// simply re-hit the SAME still-ongoing block, producing a false "not registered" from the verify step
// too. Confirmed live: 3 mods in one real run still showed ok:false after this fallback was first
// added, and a direct live-state check moments later showed all 3 genuinely registered all along --
// the verify call had failed for the identical reason the original calls did.
// Pulled out of verifyModLiveState below (2026-09-28) so the tier-1 batch fallback above can run the
// exact same registered/enabled check against a SHARED snapshot instead of verifyModLiveState's own
// always-fresh, one-getAllMods-per-call fetch.
function liveStateFromSnapshot(data, modId) {
    if (!data) return { registered: false, enabled: false };
    return { registered: !!data.mods[modId], enabled: data.enabledModKeys.includes(modId) };
}
async function verifyModLiveState(modId) {
    const data = await withBridgeRetry(() => timedGetAllMods('verifyModLiveState'));
    return liveStateFromSnapshot(data, modId);
}

// Only still needed by verifyModDeployedOnDisk below (2026-08-27: every OTHER per-mod deploy in
// runApply's own main loops was removed -- deploy is now the explicit, standalone step the Apply
// Result screen's own button triggers (POST /deploy-all) -- but retryModExtraction's own single-mod
// recovery path still deploys that ONE mod directly, out of scope for this change).
const PLUGIN_EXTENSIONS = new Set(['.esp', '.esm', '.esl']);
// Same verify-after-retry idea as verifyModLiveState above, for deployMod specifically -- but a plain
// LOCAL filesystem check instead of a real Vortex Bridge call (deploy's own real effect, file-linking, is
// directly observable on disk, no network round trip needed, and this is the exact same ground-truth
// signal already confirmed live this session to be the most reliable one available: a mod's own
// plugin file existing in the real Data folder IS what "genuinely deployed" means in real terms).
// Checks a real plugin file specifically when the mod has one (the strongest, most meaningful
// signal an installed mod is genuinely active) -- falls back to any file at all for a mod with no
// plugins, so a pure asset/texture mod isn't wrongly treated as "unverifiable."
function verifyModDeployedOnDisk(newVortexModId, stagingDir) {
    try {
        const dataDir = appConfig.loadConfig().skyrimDataDir;
        if (!dataDir) return false;
        const files = fs.readdirSync(path.join(stagingDir, newVortexModId));
        const plugins = files.filter((f) => PLUGIN_EXTENSIONS.has(path.extname(f).toLowerCase()));
        const toCheck = plugins.length > 0 ? plugins : files;
        return toCheck.some((f) => fs.existsSync(path.join(dataDir, f)));
    } catch {
        return false;
    }
}

// Same idea again, for the collection-membership rule -- reads the collection's own real live rules
// fresh and checks whether one now references this mod's identity (repo.modId/fileId, the same
// identity buildCollectionMembershipRule's own reference.repo already carries), rather than trusting
// applyRuleChange's own possibly-lost HTTP response.
async function verifyMembershipLive(collectionModId, source) {
    // Same withBridgeRetry wrapping as verifyModLiveState's own getAllMods call, and for the exact
    // same real reason -- a bare single read is exposed to the same disruption that just caused the
    // original applyRuleChange retries to fail. A real, valid empty array (genuinely no matching rule
    // yet) is still truthy in JS, so this only ever retries on getLiveRulesForMod's own null (real
    // failure), never on a legitimate "not found yet" result.
    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId));
    if (!rules) return false;
    return rules.some((r) => linksFile(r, source));
}

// A rule that makes this file a member. A flagged rule does not count: after a write that failed, the "not picked" rule it
// was meant to replace is still there.
function linksFile(rule, source) {
    return !!rule && (rule.type === 'requires' || rule.type === 'recommends') && rule.ignored !== true && isRuleOfFile(rule, source);
}

// Could this collection rule be about this installed mod? Deliberately wide: it only decides that NO second rule is
// written. Vortex's own link by id, the rule's file or tag, anything that resolves to the same installed mod, and, for a
// rule naming no Nexus file, the same file name (an unfinished bundle rule carries only the bundle's name).
function ruleCoversMod(rule, mod, vortexModId, matcher) {
    const ref = rule && rule.reference;
    if (!ref) return false;
    if (ref.id === vortexModId || ref.idHint === vortexModId) return true;
    const { source } = mod;
    if (ignoreMatch.namesFile(rule, source) || (!!source.tag && ref.tag === source.tag)) return true;
    if (resolveLiveModId(matcher, syncLib.ruleReferenceIdentity(rule)) === vortexModId) return true;
    if (ref.md5Hint && resolveLiveModId(matcher, { md5: ref.md5Hint }) === vortexModId) return true;
    if (ref.repo) return false;
    const mine = [mod.name, source.fileExpression, source.logicalFilename].filter(Boolean).map((n) => String(n).toLowerCase());
    return [ref.description, ref.fileExpression, ref.logicalFileName].some((n) => !!n && mine.includes(String(n).toLowerCase()));
}

// General collection-membership health check + fix (2026-08-27, director-requested, wired into the
// Deploy button) -- checks EVERY mod this collection's OWN current on-disk collection.json says
// should be a member against Vortex's real live state, and fixes any that are registered but not
// Enabled and/or not linked as a collection member. General, not scoped to "whatever the last apply
// just added" -- re-derives from the collection's own current record every time it's called, so it
// also catches drift from an EARLIER interrupted apply this session, not just the most recent one.
// Real motivating case: the 2026-08-27 batchDispatch bug (see vortex-bridge's own
// applyRuleChangesBatch/setModsEnabledBatch header comments) left a whole apply's worth of newly-
// Added mods registered but silently missing both writes -- this is the general-purpose recovery for
// exactly that class of gap, offered as a pre-Deploy check instead of requiring N individual per-mod
// Retry clicks (which, for an Added mod, would route through retryModExtraction and RE-EXTRACT/
// RE-REGISTER it from scratch -- overkill and a real duplicate-registration risk for a mod that's
// already correctly installed and just needs these two flags fixed).
//
// Deliberately NEVER calls createMod, NEVER re-extracts, NEVER touches staging/Data -- a mod that
// doesn't resolve to a live Vortex modId at all is skipped outright (that's a genuine registration
// failure, a different problem this function doesn't attempt to solve). Two Vortex Bridge reads up front
// (GET /mods, GET /rules/:collectionModId), then at most one batched write each for whatever's
// actually wrong -- cheap regardless of collection size, and a true no-op (zero writes) when
// everything's already correct.
async function fixCollectionMembershipGaps({ collectionModId, staging }) {
    let mods;
    let modRules;
    try {
        const collectionJsonPath = path.join(staging, collectionModId, 'collection.json');
        const raw = JSON.parse(fs.readFileSync(collectionJsonPath, 'utf8'));
        mods = raw.mods || [];
        modRules = raw.modRules || [];
    } catch (e) {
        return { ok: false, checked: 0, fixedEnabled: 0, fixedMembership: 0, error: `Couldn't read this collection's own record: ${e.message}` };
    }

    const data = await withBridgeRetry(() => timedGetAllMods('fixCollectionMembershipGaps'), END_OF_APPLY_RETRY_OPTIONS);
    if (!data) return { ok: false, checked: 0, fixedEnabled: 0, fixedMembership: 0, error: "Couldn't read Vortex's live mod list." };
    const matcher = buildLiveIdentityIndex(data.mods);
    const enabledSet = new Set(data.enabledModKeys);

    const rules = await withBridgeRetry(() => bridgeClient.getLiveRulesForMod(collectionModId), END_OF_APPLY_RETRY_OPTIONS);
    // Without the rules an ignored mod cannot be told apart, so nothing is switched on or linked.
    if (!rules) return { ok: false, checked: 0, fixedEnabled: 0, fixedMembership: 0, fixedMembershipIdentities: [], error: IGNORE_CHECK_FAILED_MESSAGE };
    const ignoreCheck = ignoreMatch.createIgnoreCheck({ rules, listedMods: mods, resolve: (source) => resolveLiveModId(matcher, source) });
    const applyStatus = readApplyStatus(collectionModId) || {};
    const keptDisabled = new Set(applyStatus.keptDisabled || []);
    const own = ownCopy.createOwnCopyCheck({
        liveMods: data.mods, enabledKeys: data.enabledModKeys, rules, listedMods: mods,
        resolve: (source) => resolveLiveModId(matcher, source), compareVersions: compareCopyVersions,
    });
    const memberIdentities = new Set(
        (rules || [])
            .filter((r) => r.reference && r.reference.repo)
            .map((r) => `${r.reference.repo.modId}:${r.reference.repo.fileId}`),
    );

    const needsEnable = [];
    const needsMembership = [];
    // Real identities (modId:fileId), not just a count (2026-08-30, director-caught real gap): the
    // frontend's Optional Mods Gate reads a review snapshot taken BEFORE this call ever ran, so an
    // optional mod this call just associated (Skyshards Framework/DLCs -- already installed, just
    // needed the membership rule this function's own needsMembership push already handles) still
    // showed up as "available" in that stale snapshot's optionalMods, offering to install something
    // already done. Returned here so the frontend can subtract exactly these from that stale list
    // before rendering the gate, rather than re-deriving membership itself.
    const fixedMembershipIdentities = [];
    let checked = 0;
    for (const m of mods) {
        const vortexModId = resolveLiveModId(matcher, m.source);
        if (!vortexModId) continue; // not actually registered -- a real Retry (per-mod) covers this, not this function
        const ignore = ignoreCheck.find(m);
        if (ignore && !own.listedCopyWins(m, ignore)) continue; // ignored: never switched on, never given a rule
        checked += 1;
        // A switched-off optional mod that still carries Vortex's "not picked" flag was not installed by an apply here (an
        // install replaces that rule), so it stays switched off.
        const leftOff = rules.some((r) => isNotPicked(r) && ignoreMatch.namesFile(r, m.source));
        if (!enabledSet.has(vortexModId) && !keptDisabled.has(vortexModId) && !leftOff) needsEnable.push({ modId: vortexModId, enable: true });
        const onNexus = !!(m.source && m.source.modId && m.source.fileId);
        // A bundled or other non-Nexus mod has no such numbers: it needs a rule only when none of the collection's rules,
        // those about to be written included, is about it in any way.
        const lacksRule = onNexus ? !memberIdentities.has(`${m.source.modId}:${m.source.fileId}`)
            : !!(m.source && (m.source.md5 || m.source.tag))
                && ![...rules, ...needsMembership.map((n) => n.add)].some((r) => ruleCoversMod(r, m, vortexModId, matcher));
        if (lacksRule) {
            // An installed mod this collection has no rule for (most often installed on its own). The rule is not flagged:
            // buildCollectionMembershipRule writes ignored: false for an optional one.
            needsMembership.push({ modId: collectionModId, add: buildCollectionMembershipRule(m, m) });
            if (onNexus) fixedMembershipIdentities.push({ modId: m.source.modId, fileId: m.source.fileId });
        }
    }

    let enableOk = true;
    if (needsEnable.length > 0) {
        const results = await withBridgeRetry(() => bridgeClient.setModsEnabledBatch(needsEnable), END_OF_APPLY_RETRY_OPTIONS);
        enableOk = Array.isArray(results) && results.every((r) => r.ok === true);
    }
    let membershipOk = true;
    if (needsMembership.length > 0) {
        const results = await withBridgeRetry(() => bridgeClient.applyRuleChangesBatch(needsMembership), END_OF_APPLY_RETRY_OPTIONS);
        membershipOk = Array.isArray(results) && results.every((r) => r.ok === true);
    }

    // Per-mod conflict/load-order rules too (2026-08-27, director-requested: "if any of the 11 mods
    // have rules set - check they are correct") -- this collection's own author-written modRules
    // (before/after ordering between specific mods, separate from the membership rules above), the
    // SAME real operation runApply's own main flow already runs via applyModRulesFresh, reused here
    // unchanged rather than re-implemented. Idempotent by construction (computeUpsertOp only writes
    // what's actually missing/different from each mod's CURRENT rules), so calling this on a
    // collection that's already fully correct is a real no-op, not a redundant write. Reuses the
    // SAME matcher/data.mods already fetched above -- no extra GET /mods call.
    let modRulesResult = { modsChanged: [], totalRulesWritten: 0, unresolvedCount: 0 };
    if (modRules.length > 0) {
        modRulesResult = await applyCollectionModRules(modRules, buildRulesMatcher(data.mods, applyStatus.leftAlone), data.mods);
    }
    // applyCollectionModRules never sets a top-level error -- a failure always shows up as an
    // individual modsChanged[i].ok === false entry instead (see its own return above).
    const modRulesOk = modRulesResult.modsChanged.every((r) => r.ok !== false);

    return {
        ok: enableOk && membershipOk && modRulesOk,
        checked, fixedEnabled: needsEnable.length, fixedMembership: needsMembership.length,
        // Only the ones that genuinely succeeded -- a failed membershipOk write means these mods are
        // NOT actually associated yet, so the frontend must keep offering them in the Gate rather than
        // silently dropping them because a write it never confirmed happened.
        fixedMembershipIdentities: membershipOk ? fixedMembershipIdentities : [],
        modRulesResult,
        error: (!enableOk || !membershipOk)
            ? "Some mods still couldn't be enabled or linked to the collection -- check Vortex's own log."
            : (!modRulesOk ? "Some mods' own load-order rules couldn't be confirmed -- check Vortex's own log." : null),
    };
}

// Resolves a NEW collection.json mod entry's own archive to its real, live download record id
// (state.persistent.downloads.files key) so the metadata refresh above can correctly update
// archiveId -- otherwise Clean Up's own orphan-detection (buildModLookup's usedArchiveIds) would
// keep pointing this mod at its OLD, no-longer-current archive. Matches by localPath against the
// archive filename classifyMod/locateArchive already resolved during extraction, reusing the exact
// same identity philosophy Clean Up's own buildDownloadLookup established (this project's own data,
// not a new concept). Returns null (best-effort) if no matching download record is found or the
// Vortex Bridge read fails -- the metadata refresh still proceeds for every OTHER field either way.
// Returns { archiveId, fileVersion } | null (2026-08-27, widened from a bare archiveId string --
// real, director-caught gap: this project used to write `attributes.version` straight from
// collection.json's own recorded version string, which can genuinely differ from the actual
// downloaded archive's own real Nexus file metadata (confirmed live: collection.json recorded
// "1.2" for a mod whose real download record's own modInfo.meta.fileVersion is "1.2.0"). Real
// Vortex's own InstallManager never has this mismatch because it always derives a mod's
// attributes.version from the SAME download metadata it uses everywhere else -- never a second,
// independent source. Vortex's own Mods table Version dropdown lists BOTH strings as if they were
// two different available versions once they disagree, and only the one matching the download
// record's own real fileVersion gets a working "Open Archive" -- confirmed live, the "1.2" entry
// had no Open Archive option, "1.2.0" did. Callers should prefer fileVersion over their own
// collection.json-sourced version string whenever a real download match is found (see the Updated/
// Added loops' own attrs.version below); fall back to the collection's own recorded version only
// when no match exists at all (an off-Nexus/bundle mod, or a genuinely missing archive).
// Return contract (2026-08-29, real root-cause fix -- see diagnostics/2026-08-29-orphaned-download-
// duplicates-investigation.md for the full live investigation this closes): a match returns
// {archiveId, fileVersion}; a CONFIRMED no-match (the downloads list was read successfully and
// genuinely has nothing with this md5) returns null; a read that FAILED (Vortex Bridge timeout/error --
// the same real Vortex-congestion pattern documented throughout this session's own server logs)
// returns undefined. Callers MUST NOT treat undefined the same as null -- doing so is exactly how
// this bug produced real, duplicate download registrations for the same file across separate
// applies: a fetch that failed under load looked identical to "no existing download," so the caller
// minted a brand-new one every time, orphaning the one it had already registered earlier. Confirmed
// live: two "You Got Caught for OStim SA" downloads (and 4 other test-collection mods), same file
// (byte-identical fileMD5/fileId/localPath), registered under different ids on separate apply runs.
async function resolveDownloadIdForArchive(newMod, prefetchedDownloads) {
    // A bundle-type mod deliberately has no real md5 to match by (newMod.source.md5 is undefined --
    // see the Added-mod loop's own fileMD5 comment, ~line 1024). Real Vortex downloads lists can ALSO
    // genuinely contain entries with no computed fileMD5 of their own. Without this guard,
    // `file.fileMD5 === (newMod.source && newMod.source.md5)` compares `undefined === undefined` and
    // false-matches the FIRST such entry the loop happens to hit -- confirmed live, 2026-08-30:
    // MP_Melony.7z (bundle) picked up a completely unrelated download's own archiveId AND
    // fileVersion ("2.0.0", collection.json's own recorded version for it is ""). Same
    // undefined-equals-undefined false-match class the archiveId-collision fix above (this
    // function's own SECOND root-cause fix comment) already fixed for checkModVariantsExist's
    // comparison -- this is a THIRD instance, just missed here. See
    // diagnostics/2026-08-30-duplicate-version-cleanup-utility-scoping.md for the full investigation.
    const wantedMd5 = newMod.source && newMod.source.md5;
    if (!wantedMd5) return null; // nothing real to match by -- confirmed no match, not undetermined
    try {
        const data = prefetchedDownloads || await bridgeClient.getAllDownloads();
        if (!data) return undefined; // read failed -- NOT the same as "confirmed no match"
        for (const [downloadId, file] of Object.entries(data.files)) {
            if (file.fileMD5 === wantedMd5) {
                const fileVersion = file.modInfo && file.modInfo.meta && file.modInfo.meta.fileVersion;
                return { archiveId: downloadId, fileVersion: fileVersion || undefined, fileName: file.localPath || undefined };
            }
        }
        return null; // confirmed: read succeeded, genuinely nothing matches
    } catch {
        return undefined; // read failed -- NOT the same as "confirmed no match"
    }
}

// Root-cause fix (2026-08-28, live catch) -- resolveDownloadIdForArchive above can only match an
// archive VORTEX ITSELF already knows about (it only ever looks at Vortex's own real
// state.persistent.downloads.files). Every archive THIS tool downloads itself (allowAutoDownload's
// own direct Nexus API call, bypassing Vortex's download manager entirely) is therefore invisible
// to it -- resolveDownloadIdForArchive returns null, and the caller's own
// `...(archiveMatch ? {archiveId: archiveMatch.archiveId} : {})` spread OMITS archiveId from the
// new mod's attributes entirely. Confirmed live: a real apply that needed 11 fresh self-downloads
// (archives had just been wiped) produced 10 mods with no archiveId at all, and Vortex's own real
// Version-column grouping (InstallManager.ts's checkModVariantsExist: `mod.archiveId === archiveId`)
// then grouped ALL of them together as if they were "variants" of one another purely because
// `undefined === undefined` -- 10 completely unrelated real mods, spuriously shown as duplicate
// versions of each other. The one mod that DIDN'T show this already had a live record (reused via
// existingVortexModId, never touched this archiveId-resolution path at all).
//
// Fix: when resolveDownloadIdForArchive can't find it, register the archive we ourselves just
// downloaded into Vortex's own real downloads database (registerLocalDownload -- Vortex's own real
// "a file was found on disk that we weren't involved in downloading" mechanism, ADD_LOCAL_DOWNLOAD),
// giving it a genuine, unique, Vortex-recognized archiveId instead of leaving the field empty.
//
// SECOND root-cause fix (2026-08-29) -- see resolveDownloadIdForArchive's own header comment for the
// undefined/null distinction this relies on, and diagnostics/2026-08-29-orphaned-download-
// duplicates-investigation.md for the full live investigation. A `prefetchedDownloads` read that
// FAILED (undefined) now gets exactly one more fresh, non-cached attempt -- same "one more live read
// before giving up" resilience pattern this file already uses elsewhere (verifyModLiveState, the
// Added-mod batch registration retry) -- before this function will register anything. If it's STILL
// undetermined after that, this deliberately returns null WITHOUT registering a new download: doing
// so blind, on the mere assumption "must not exist yet," is exactly the bug that produced real
// duplicate registrations for the same file across separate applies (confirmed live: 5 of 9 real
// test-collection mods checked had at least one orphaned "finished" download nothing pointed to
// anymore, each byte-identical -- same md5/fileId/localPath -- to the one actually in use). Leaving
// archiveId unset for this one pass is a far cheaper, fully recoverable cost (a later apply, or a
// genuinely idle Vortex, gets another chance to resolve it) than minting a permanent duplicate.
// THIRD root-cause fix (2026-09-01, director-caught live, same session as the Bittercup membership-
// rule fix -- fresh, reproducible evidence, not historical debt): the two "one more fresh read"
// resolveDownloadIdForArchive calls above only ever match by fileMD5. Confirmed live: Vortex's OWN
// native downloader can independently register the SAME archive (e.g. the director's own concurrent
// interaction with Vortex's UI, or a background update check) moments before this function's own
// fallback runs -- a freshly-finished native download record can genuinely have no fileMD5 computed
// on it YET (Vortex hashes it slightly after registering, not atomically with it), so the md5-only
// check finds nothing, and this function proceeds to mint a SECOND, redundant registration
// (registerLocalDownload) for a file that already has a real, Vortex-native download entry -- caught
// red-handed: "GTS - Specific Patches" ended up with a Vortex-native download (real fileMD5,
// Vortex's own short-id format) AND our own UUID-format registration (fileMD5 undefined), 52 seconds
// apart, during the same apply. A filename match is immune to this -- the archive's own basename on
// disk doesn't depend on whether Vortex has finished hashing it yet.
async function resolveDownloadIdByLocalPath(archiveBasename, prefetchedDownloads) {
    try {
        const data = prefetchedDownloads || await bridgeClient.getAllDownloads();
        if (!data) return null;
        for (const [downloadId, file] of Object.entries(data.files)) {
            if (file.localPath === archiveBasename) return downloadId;
        }
        return null;
    } catch {
        return null;
    }
}

// One downloads list per batch (2026-10-23, director's run: a busy Vortex timed out "GET /downloads"
// over and over). The list is read ONCE for the whole apply (runApply's downloadsSnapshot) and every
// mod is matched against it in memory -- md5 first, then the file name. The list is read again only:
//   - after this code registered something itself (it adds the new record to the same list instead),
//   - when the list is older than DOWNLOADS_FINAL_CHECK_MAX_AGE_MS right before registering (the guard
//     against Vortex's own downloader having registered the same file moments ago; checked by md5 AND
//     by file name -- 2026-11-09: the old 2-minute limit let a 40 s old list through while Vortex's own
//     downloader had created its record in between, and a second record was registered),
//   - once after every registration, to see whether Vortex's downloader landed the same file in the same
//     moment (then Vortex's record is used and ours is reported as a leftover; nothing is removed here),
//   - after a register call timed out, to see whether it landed before anything is sent again.
// A caller with no list gets one read per call, shared by the md5 and the name check. A failed read is
// "unknown" (never "none"): no second read for the same mod, and for DOWNLOADS_READ_COOLDOWN_MS no read at
// all for the next mods, so a busy Vortex is not asked again straight away; nothing is registered blind.
// Shorter than any gap seen in a real run (40 s); a read answers in about 0.1 s, so 5 s costs ~one small read per
// registration on a big add, and the post-registration read of the previous mod keeps the next one fresh.
const DOWNLOADS_FINAL_CHECK_MAX_AGE_MS = 5 * 1000;
const DOWNLOADS_READ_COOLDOWN_MS = 20 * 1000;
let lastDownloadsReadFailedAt = 0;

async function readDownloadsList() {
    if (Date.now() - lastDownloadsReadFailedAt < DOWNLOADS_READ_COOLDOWN_MS) return null;
    const data = await bridgeClient.getAllDownloads();
    if (!data || !data.files) { lastDownloadsReadFailedAt = Date.now(); return null; }
    data.__readAt = Date.now();
    return data;
}

// Replaces the contents of a held list with a fresh read (so every holder of the snapshot sees it).
async function refreshDownloadsList(data) {
    const fresh = await readDownloadsList();
    if (!fresh) return false;
    data.files = fresh.files;
    data.__readAt = fresh.__readAt;
    return true;
}

// `outcome` (optional): set to { unset: true } when the mod ends up with no archiveId this pass, so the
// caller can say so in the run's result list.
async function resolveOrRegisterArchiveId(newMod, downloadsDir, prefetchedDownloads, outcome) {
    const markUnset = () => { if (outcome) outcome.unset = true; };
    const data = prefetchedDownloads || await readDownloadsList();
    const existing = data ? await resolveDownloadIdForArchive(newMod, data) : undefined;
    if (existing) {
        console.log(`[update-collection-v2-runner] archiveId resolved by md5 for "${newMod.name}": ${existing.archiveId}`);
        return existing;
    }
    if (existing === undefined) {
        console.warn(`[update-collection-v2-runner] archiveId resolution undetermined for "${newMod.name}" (downloads read kept failing) -- leaving archiveId unset this pass.`);
        markUnset();
        return null; // still undetermined -- do NOT register blind
    }
    try {
        const archivePath = await locateArchive(downloadsDir, newMod.source);
        const archiveBasename = path.basename(archivePath);
        // Final guard, filename-based, immediately before registering -- see the third root-cause note in
        // git history (2026-09-01) for the live incident. Uses the held list; reads it again only when
        // it is old, since Vortex's own downloader may have registered this file since.
        if (!data.__readAt || Date.now() - data.__readAt > DOWNLOADS_FINAL_CHECK_MAX_AGE_MS) {
            if (!(await refreshDownloadsList(data))) {
                console.warn(`[update-collection-v2-runner] downloads list could not be re-read before registering "${newMod.name}" -- leaving archiveId unset this pass.`);
                markUnset();
                return null;
            }
            // The fresh list may now hold Vortex's own record, with its md5 -- look by md5 again too.
            const byMd5Now = await resolveDownloadIdForArchive(newMod, data);
            if (byMd5Now) {
                console.log(`[update-collection-v2-runner] archiveId resolved by md5 after re-reading the list for "${newMod.name}": ${byMd5Now.archiveId} -- avoided a duplicate registration.`);
                return byMd5Now;
            }
        }
        const byName = await resolveDownloadIdByLocalPath(archiveBasename, data);
        if (byName) {
            console.log(`[update-collection-v2-runner] archiveId resolved by filename (md5 not yet computed) for "${newMod.name}": ${byName} -- avoided a duplicate registration.`);
            return { archiveId: byName, fileVersion: undefined };
        }
        const stat = fs.statSync(archivePath);
        const id = crypto.randomUUID();
        // register-local has its own long wait and is never re-sent by the client after a timeout
        // (Vortex may still be hashing the file). If it fails, read the list: the record may have
        // landed. Only if it is still absent, one more send (same id, so it cannot make a duplicate).
        let registeredId = await bridgeClient.registerLocalDownload(id, archiveBasename, stat.size);
        if (!registeredId) {
            await bridgeClient.holdWhileVortexBusy();
            await sleep(archiveStepTiming.recheckPauseMs);
            if (await refreshDownloadsList(data)) {
                const landed = await resolveDownloadIdByLocalPath(archiveBasename, data);
                if (landed) registeredId = landed;
                else registeredId = await bridgeClient.registerLocalDownload(id, archiveBasename, stat.size);
            }
        }
        if (registeredId) {
            console.log(`[update-collection-v2-runner] registered a new local download for "${newMod.name}": ${registeredId} (${archiveBasename})`);
            // Keep the held list true to what Vortex now has, so the next mod needs no new read.
            if (data.files) data.files[registeredId] = { localPath: archiveBasename, fileMD5: newMod.source && newMod.source.md5 };
            // Look once more: Vortex's own downloader may have landed the same file while ours was registering.
            // If so, use Vortex's record (the one with the md5) and report ours as a leftover. Nothing is removed.
            if (await refreshDownloadsList(data)) {
                // Our own record may not show in the read yet (Vortex is still hashing): keep it in the held list.
                if (!data.files[registeredId]) data.files[registeredId] = { localPath: archiveBasename, fileMD5: newMod.source && newMod.source.md5 };
                const others = Object.entries(data.files).filter(([id, file]) => id !== registeredId && file && file.localPath === archiveBasename);
                if (others.length > 0) {
                    const pick = others.find(([, file]) => file.fileMD5) || others[0];
                    console.warn(`[update-collection-v2-runner] Vortex also registered "${archiveBasename}" itself (${pick[0]}) while "${newMod.name}" was being registered -- using Vortex's record; the one registered here (${registeredId}) is a leftover and was not removed.`);
                    if (outcome) outcome.leftover = { id: registeredId, name: archiveBasename };
                    return { archiveId: pick[0], fileVersion: (pick[1].modInfo && pick[1].modInfo.meta && pick[1].modInfo.meta.fileVersion) || undefined, fileName: pick[1].localPath || archiveBasename };
                }
            }
        } else {
            console.warn(`[update-collection-v2-runner] registerLocalDownload failed for "${newMod.name}" (${archiveBasename}) -- archiveId left unset this pass.`);
            markUnset();
        }
        return registeredId ? { archiveId: registeredId, fileVersion: undefined, fileName: archiveBasename } : null;
    } catch (e) {
        console.warn(`[update-collection-v2-runner] couldn't resolve/register an archiveId for "${newMod.name}": ${e.message}`);
        markUnset();
        return null; // no archive found on disk, or registration failed -- same "no match" outcome the caller already handles
    }
}
const archiveStepTiming = { recheckPauseMs: 3000 }; // an object so tests can shorten it

// Same lazy-once-fetch shape as getVerifyTierSnapshot/getSharedModsSnapshot above, factored out only
// so scripts/test-ucv2-verify-tier-snapshot.js can prove the "one fetch, however many mods ask"
// behavior directly against a mocked bridgeClient.getAllMods, without driving a full runApply().
function createLazySnapshotGetter(label, retryOptions) {
    let snapshot; // undefined = not yet fetched; null = fetch failed; object = real snapshot
    return async function getSnapshot() {
        if (snapshot === undefined) {
            snapshot = (await withBridgeRetry(() => timedGetAllMods(label), retryOptions)) || null;
        }
        return snapshot;
    };
}

module.exports = {
    markSharedRemoved, fomodNeedKey, describeApplyFailure, registerAddedChunk, registerAddedInGroups, ADDED_REGISTER_CHUNK_SIZE, recheckApplyProblems, setModDisabledPatiently, updateCollectionAttributes,
    listCollections, checkForUpdates, reviewUpdate, prepareApply, prepareApplyOptional, runApply,
    buildLiveIdentityIndex, resolveLiveModId, applyCollectionModRules, resolveReviewRevisions, compareCopyVersions,
    liveStateFromSnapshot, createLazySnapshotGetter,
    findBrokenDependencies, archiveStepTiming, dependencyBreakKey, unacknowledgedDependencyBreaks, stagingHasRealFiles, versionSatisfiesRequirement, isIdOnlyRef, isInstalledVersionNewer, isInstalledVersionOlder,
    buildNexusIdIndex, resolveLiveVersionForUpdatedMod,
    detectFomodChoiceNeed, detectFomodChoiceNeeds, buildFomodChoicesFromPicks, serveFomodImage,
    getCollectionsCache, refreshCollectionsCache, patchCollectionCacheRevision, setCollectionsCacheForTest,
    buildCollectionMembershipRule, ruleTargetKeys, addedMembershipWrites, tidyCollectionRules, checkCollectionRules, previewRuleTidy, keepIgnoredRules, END_OF_APPLY_RETRY_OPTIONS,
    retryModRules, retryCollectionAttributes, retryMembershipCleanup, retryUpdatedMembershipRefresh, retryModExtraction,
    fixCollectionMembershipGaps, quickVerifyAndFinalize, checkDeployCycle,
    closedRecordFields, closeUpdateRecord, readCardFlags, withFreshCardFlags, clearAllDeployPending, syncDeployPendingWithVortex, repairStaleRecords,
    finishPendingDependencyAcks, cleanupRemovedMembershipRules, refreshUpdatedMembershipRules, applyModRulesFresh,
    acknowledgeDependencyBreak, setRulesRetryPauseForTest, cacheApplyRetryData,
    quickAcknowledgeDependencyBreaks, retryStillFailedDependencyAcknowledgements, settleUnfinishedRuleItems,
    readSavedDependencyKeys, recordSavedDependencies,
    checkGameVersionMismatch, getInstalledGameVersion, resolveInstallInstructions,
    // Exported for Duplicate Version Cleanup (lib/duplicate-version-cleanup.js, 2026-09-01) -- its
    // own reinstall step needs the SAME archiveId resolution/registration logic the Added-mod loop
    // above already uses (md5 match first, filename-fallback guard against a not-yet-hashed race),
    // not a forked copy of it.
    resolveOrRegisterArchiveId,
    removeModsVerifiedRetry, readChangeRecords,
    // Exported for the removed-from-main tool (lib/removed-from-main.js): the same live backup, taken once before it deletes.
    captureLiveBackupSnapshot,
    finishSavingDetails,
    IGNORED_OTHER_FILE_NOTE, ignoredUncertainNote, IGNORE_CHECK_FAILED_MESSAGE, IGNORE_NOT_SAVED_MESSAGE, replacedIgnoreNotSavedMessage, dropReplacedIgnores,
    releaseReview, hasCachedReview, reviewUpdateCore, __reviewCacheForTest: reviewCache, REVIEW_CACHE_TTL_MS,
    linkStrayArchives, removeOldDownloadsRepair, clearUpdateArrows, continueCheckRun, confirmNewOptions,
    saveBridgeStatsToRecord, replaceLocalCollectionJson,
    describeApplyFailure, applyFailureCode, missingFileSetup, sayIfGivenUp, RETRY_WHICH_FILE_TEXT,
    runCleanUp, linkTiming, writeRuleBatchesChunked, LINK_UNCONFIRMED_TEXT, LINK_CHECK_PHASE_TEXT,
};
