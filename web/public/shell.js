'use strict';
// Minimal top-level nav shared by every tool area in this project -- deliberately dumb (a flat
// list of registered areas) so adding a future 3rd/4th Vortex tool area later is "register one
// more entry", not a redesign. Each area is a plain <section class="tool-area"> already present in
// index.html; this only toggles which one is visible. app.js and sync-app.js each own their own
// internal view-state exactly as before -- this file knows nothing about either.

const TOOL_AREAS = ['home', 'rebuild', 'sync', 'settings', 'reports', 'rules-generator', 'utilities', 'merge', 'book', 'update-collection-v2', 'remove-collection', 'removed-from-main', 'armor-clothing-cleaner', 'pgpatcher', 'save-cleaner'];
let currentArea = null;

// "What page am I on" was genuinely hard to tell across several of this app's pages -- confirmed
// live, a real screenshot with no on-page label besides an inferrable heading + which back-button
// text happened to show. #headerMeta already existed in the header markup but was never actually
// used for anything -- repurposed here as a persistent, always-visible label, and mirrored into the
// browser tab title too, so either a screenshot OR just hovering the tab answers the question.
// Exposed on window so app.js (view-picker/plan/progress/summary/logs, all within area-rebuild) and
// stats-app.js (the Reports sub-tabs) can refine it further once their own navigation runs -- each
// area's showToolArea() call here sets a reasonable default first, then gets overridden with
// something more specific a moment later by whichever script owns that area's own view-state.
let lastPageLabel = '';
function setPageLabel(label) {
  lastPageLabel = label;
  const el = document.getElementById('headerMeta');
  if (el) el.textContent = label;
  // appName is theme data (theme.js/DESIGN.md's "Brand theming framework") -- read live off
  // window.activeTheme rather than baked in here, so re-theming updates the tab title too. Falls
  // back to today's literal name until the theme fetch resolves (or if it never does).
  const appName = (window.activeTheme && window.activeTheme.appName) || 'Vortex Collection Tools';
  document.title = label ? `${appName} — ${label}` : appName;
}
window.setPageLabel = setPageLabel;
// Lets theme.js re-derive document.title once the theme finishes loading, using whatever page
// label is currently showing (it has no way to know that itself).
window.refreshPageTitle = () => setPageLabel(lastPageLabel);

// A fetch() that can't even connect (the server process is fully down, nothing listening at all)
// rejects with a plain TypeError -- no HTTP status, unlike a normal 4xx/5xx response, which every
// page's own api() helper already turns into an Error with .status set before it ever reaches a
// caller. Each page checks this itself (own api() helper, own try/catch shape) rather than this file
// wrapping fetch for them -- same "each area owns its own state" convention as everything else here.
//
// A TypeError is ALSO what every ordinary page bug looks like ("Cannot read properties of undefined"), so
// the window below is only shown after a ping proves the server really is unreachable (2026-10-23: it
// kept appearing on a healthy server). The error is remembered here so showServerUnreachableError, which
// callers invoke right after this check without passing the error, can log and judge it.
const pageLoadedAt = Date.now();
let lastCandidateError = null;
function isServerUnreachableError(e) {
  if (!(e instanceof TypeError)) return false;
  lastCandidateError = e;
  return true;
}
window.isServerUnreachableError = isServerUnreachableError;

// What really threw: to the browser console and (one short masked line) to the app log.
function reportClientError(e) {
  try {
    const rec = {
      name: e && e.name, message: e && e.message,
      stack: String((e && e.stack) || '').split('\n').slice(0, 3),
      url: (e && e.vctUrl) || '', page: location.pathname,
      seconds: Math.round((Date.now() - pageLoadedAt) / 1000),
    };
    console.error('[client-error]', rec);
    fetch('/api/client-error', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rec), vctNoRetry: true,
    }).catch(() => {});
  } catch { /* reporting must never throw */ }
}
window.reportClientError = reportClientError;

// Does the local server answer at all? Any HTTP answer counts; only "no answer in 3 s" does not.
async function pingServer() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 3000);
  try {
    await fetch('/api/settings', { signal: ctl.signal, vctNoRetry: true });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
window.pingServer = pingServer;

// retryFn: what "Try Again" should re-run -- same pattern as app.js's own pendingVortexRetry, just
// one level up so every page can share it instead of each reimplementing this exact modal.
let pendingServerUnreachableRetry = null;
async function showServerUnreachableError(retryFn) {
  pendingServerUnreachableRetry = retryFn || null;
  const err = lastCandidateError;
  lastCandidateError = null;
  if (err) reportClientError(err);
  let up = await pingServer();
  if (!up) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    up = await pingServer();
  }
  if (up) {
    // The server is fine, so this was a bug in the page: say that, never "restart the server".
    document.getElementById('pageErrorModal').classList.remove('hidden');
    return;
  }
  document.getElementById('serverUnreachableModal').classList.remove('hidden');
}
window.showServerUnreachableError = showServerUnreachableError;
document.getElementById('serverUnreachableCloseBtn').addEventListener('click', () => {
  document.getElementById('serverUnreachableModal').classList.add('hidden');
});
document.getElementById('pageErrorCloseBtn').addEventListener('click', () => {
  document.getElementById('pageErrorModal').classList.add('hidden');
});
document.getElementById('pageErrorRetryBtn').addEventListener('click', () => {
  document.getElementById('pageErrorModal').classList.add('hidden');
  if (pendingServerUnreachableRetry) pendingServerUnreachableRetry();
});
document.getElementById('serverUnreachableRetryBtn').addEventListener('click', () => {
  document.getElementById('serverUnreachableModal').classList.add('hidden');
  if (pendingServerUnreachableRetry) pendingServerUnreachableRetry();
});

// Replaces the old #vortexBanner (Rebuild Collection) / #syncVortexBanner (Update Collection) --
// each was scroll-to-top-on-show since neither was fixed/sticky, meaning triggering it moved the
// user away from wherever they were. A shared centered modal (same shape as
// showServerUnreachableError above) never depends on scroll position at all, so the user keeps
// their place on the page. hideVortexRunningModal is exported too -- callers that already know an
// action just succeeded (so any earlier "Vortex is running" modal from a prior failed attempt is
// now stale) can dismiss it without waiting for the user to click Close themselves.
let pendingVortexRunningRetry = null;
// Default title/body -- the genuine "we need a real write, Vortex must be fully closed" case (every
// existing caller of this function, unchanged). override (2026-08-30, director-caught real false
// alarm) lets a caller show a DIFFERENT, more accurate pair for the read-only-fallback case: Vortex
// IS running, but the reason the Vortex Bridge didn't answer is usually that Vortex is busy on its own main
// thread (mid-deploy, still starting up -- see vortex-bridge-client.js's own header comment), not
// that anything needs closing. Optional and additive -- every caller that doesn't pass it keeps
// showing exactly the same text as before this change.
const VORTEX_RUNNING_DEFAULT_TITLE = '⚠️ Vortex is currently running';
const VORTEX_RUNNING_DEFAULT_BODY = 'Close Vortex completely, then try again.';
function showVortexRunningModal(retryFn, override) {
  pendingVortexRunningRetry = retryFn || null;
  document.getElementById('vortexRunningTitle').textContent = (override && override.title) || VORTEX_RUNNING_DEFAULT_TITLE;
  document.getElementById('vortexRunningBody').textContent = (override && override.body) || VORTEX_RUNNING_DEFAULT_BODY;
  document.getElementById('vortexRunningModal').classList.remove('hidden');
}
function hideVortexRunningModal() {
  document.getElementById('vortexRunningModal').classList.add('hidden');
}
window.showVortexRunningModal = showVortexRunningModal;
window.hideVortexRunningModal = hideVortexRunningModal;
document.getElementById('vortexRunningCloseBtn').addEventListener('click', hideVortexRunningModal);
document.getElementById('vortexRunningRetryBtn').addEventListener('click', () => {
  hideVortexRunningModal();
  if (pendingVortexRunningRetry) pendingVortexRunningRetry();
});

// Update Collection's "Vortex isn't open" question. Same shared-modal shape as showVortexRunningModal.
// opts: { title, body, primaryLabel (null hides the solid button), onPrimary, onClassic, helpLabel, onHelp }.
// Every button closes the modal first, then runs its callback.
let vortexClosedHandlers = {};
function showVortexClosedModal(opts) {
  vortexClosedHandlers = opts || {};
  document.getElementById('vortexClosedTitle').textContent = vortexClosedHandlers.title || "Vortex isn't open";
  // Text in backticks (a file name) is shown as code. Built as text nodes, never as HTML.
  const body = document.getElementById('vortexClosedBody');
  body.textContent = '';
  (vortexClosedHandlers.body || '').split('`').forEach((part, i) => {
    if (i % 2 === 0) { body.append(part); return; }
    const code = document.createElement('code');
    code.textContent = part;
    body.append(code);
  });
  const start = document.getElementById('vortexClosedStartBtn');
  start.textContent = vortexClosedHandlers.primaryLabel || 'Start Vortex';
  start.classList.toggle('hidden', vortexClosedHandlers.primaryLabel === null);
  const help = document.getElementById('vortexClosedHelpBtn');
  help.textContent = vortexClosedHandlers.helpLabel || '';
  help.classList.toggle('hidden', !vortexClosedHandlers.helpLabel);
  document.getElementById('vortexClosedModal').classList.remove('hidden');
}
function hideVortexClosedModal() {
  document.getElementById('vortexClosedModal').classList.add('hidden');
}
window.showVortexClosedModal = showVortexClosedModal;
window.hideVortexClosedModal = hideVortexClosedModal;
function vortexClosedClick(key) {
  const fn = vortexClosedHandlers[key];
  hideVortexClosedModal();
  if (fn) fn();
}
document.getElementById('vortexClosedStartBtn').addEventListener('click', () => vortexClosedClick('onPrimary'));
document.getElementById('vortexClosedClassicBtn').addEventListener('click', () => vortexClosedClick('onClassic'));
document.getElementById('vortexClosedHelpBtn').addEventListener('click', () => vortexClosedClick('onHelp'));

// Canonical showConfirmModal -- moved here from app.js (its only actually-reachable definition;
// work-through-app.js has an identical-looking copy but it's private inside that file's own IIFE and
// was never exported to `window`, confirmed by checking its own exports list -- it was never the
// active one, despite loading later). The real, live bug this fixes: app.js's own single definition
// never guarded against a STALE, still-open confirm from an earlier, abandoned action. Calling
// showConfirmModal again while one was already pending just rewired the SAME OK/Cancel buttons to the
// NEW promise -- so an old, forgotten confirm (left open from an earlier "enable and deploy?" prompt
// nobody explicitly answered) could end up resolving a LATER, unrelated action's promise instead,
// whenever it finally got clicked. Confirmed live, 2026-08-21: a PGPatcher output-mod deploy ran
// without the director ever consciously confirming THAT run's own prompt. Now tracks the current
// pending resolver and auto-resolves any previous one as `false` (the safe, non-destructive default)
// before opening a new confirm, so a stale prompt can never silently attach itself to a later,
// different action. Moved to shell.js (loads first) rather than left in app.js, matching the same
// shared-modal pattern showVortexRunningModal already establishes just above.
let pendingConfirmModalResolve = null;
function showConfirmModal(message) {
  if (pendingConfirmModalResolve) {
    const stale = pendingConfirmModalResolve;
    pendingConfirmModalResolve = null;
    stale(false);
  }
  const overlay = document.getElementById('wtConfirmModal');
  document.getElementById('wtConfirmModalText').textContent = message;
  overlay.classList.remove('hidden');
  return new Promise((resolve) => {
    pendingConfirmModalResolve = resolve;
    const cleanup = (result) => {
      pendingConfirmModalResolve = null;
      overlay.classList.add('hidden');
      resolve(result);
    };
    document.getElementById('wtConfirmModalOk').onclick = () => cleanup(true);
    document.getElementById('wtConfirmModalCancel').onclick = () => cleanup(false);
  });
}
window.showConfirmModal = showConfirmModal;

// A real, distinct case from Update Collection's own upfront Vortex Bridge check above (which silently
// routes to Classic before v2 ever opens) -- this is for the Vortex Bridge genuinely dying PARTWAY through
// an already-open v2 flow (Vortex closed, or the extension crashed). Same shared-modal shape as
// showVortexRunningModal, plus one more action: "Switch to Classic instead" always navigates
// straight there, since Classic needs no Vortex Bridge at all and someone hitting this mid-v2 shouldn't be
// stuck with only "try again" as an option.
let pendingBridgeUnavailableRetry = null;
function showBridgeUnavailableModal(retryFn) {
  pendingBridgeUnavailableRetry = retryFn || null;
  document.getElementById('bridgeUnavailableModal').classList.remove('hidden');
}
function hideBridgeUnavailableModal() {
  document.getElementById('bridgeUnavailableModal').classList.add('hidden');
}
window.showBridgeUnavailableModal = showBridgeUnavailableModal;
window.hideBridgeUnavailableModal = hideBridgeUnavailableModal;
document.getElementById('bridgeUnavailableCloseBtn').addEventListener('click', hideBridgeUnavailableModal);
document.getElementById('bridgeUnavailableRetryBtn').addEventListener('click', () => {
  hideBridgeUnavailableModal();
  if (pendingBridgeUnavailableRetry) pendingBridgeUnavailableRetry();
});
document.getElementById('bridgeUnavailableClassicBtn').addEventListener('click', () => {
  hideBridgeUnavailableModal();
  navigateToArea('sync');
});

// Startup-only "is your installed Vortex one this tool has actually been tested against" warning --
// decoupled from Apply Ignores' Preview flow (where this used to live) since it's a whole-app
// question, not specific to any one step. Runs on EVERY load, not just the default-landing routing
// branch further below (a deep link via ?area=/?reports= is still an app startup). Vortex running at
// startup, or the settings fetch itself failing, both just quietly skip -- re-checked next launch,
// never blocks the page over this.
function showVortexVersionWarning(vortexVersion) {
  const text = document.getElementById('vortexVersionWarningText');
  text.textContent = vortexVersion
    ? `This tool has been tested through Vortex 2.5.0 -- you're running Vortex ${vortexVersion}.`
    : "This tool has been tested through Vortex 2.5.0 -- your installed version could not be detected.";
  document.getElementById('vortexVersionWarningModal').classList.remove('hidden');
}
document.getElementById('vortexVersionWarningCloseBtn').addEventListener('click', () => {
  document.getElementById('vortexVersionWarningModal').classList.add('hidden');
  if (document.getElementById('vortexVersionWarningDontShowInput').checked) {
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hideVortexVersionWarning: true }),
    }).catch(() => {});
  }
});
fetch('/api/settings')
  .then((r) => r.json())
  .then((cfg) => {
    if (cfg.hideVortexVersionWarning) return;
    return fetch('/api/sync/vortex-version-check')
      .then((r) => r.json())
      .then((check) => {
        if (check.vortexRunning || check.versionTested) return;
        showVortexVersionWarning(check.vortexVersion);
      });
  })
  .catch(() => {});

// "reports"/"utilities" are section GROUPS, not a real stable tool id (no themes/*.json entry for
// them), so they stay a plain literal here even under a themed brand -- see DESIGN.md, group-level
// naming is a known gap, not yet part of the schema.
const AREA_LABELS = { home: 'Home', rebuild: 'Rebuild Collection', sync: 'Update Collection (Classic)', settings: 'Settings', reports: 'Reports', 'rules-generator': 'Align Collections', utilities: 'Utilities', merge: 'Merge Plugins', book: 'Get Started', 'update-collection-v2': 'Update Collection', 'remove-collection': 'Safe Collection Removal', 'removed-from-main': 'Removed From Main', 'armor-clothing-cleaner': 'Armor & Clothing Cleaner', 'save-cleaner': 'Save Cleaner' };

function showToolArea(id) {
  currentArea = id;
  for (const a of TOOL_AREAS) {
    document.getElementById(`area-${a}`).classList.toggle('hidden', a !== id);
    // Home replaced the old five-tab .app-nav -- only Settings still has a real nav-* element
    // (the gear button), so every other area's lookup here is expected to come back null now.
    const navBtn = document.getElementById(`nav-${a}`);
    if (navBtn) navBtn.classList.toggle('nav-tab--active', a === id);
  }
  // themedToolName (theme.js) swaps in the active theme's name for a real stable tool id --
  // AREA_LABELS' own value is the English fallback for "no theme loaded yet" or a group id like
  // "reports"/"utilities" that has no per-tool entry.
  const fallback = AREA_LABELS[id] || '';
  setPageLabel(window.themedToolName ? window.themedToolName(id, fallback) : fallback);
  // Every area shares the same page-level scroll (no per-area scroll container -- see styles.css),
  // so switching areas otherwise leaves you at whatever scrollY the PREVIOUS area was at instead of
  // landing at the top of the new one. Confirmed live 2026-07-27: clicking the Settings nav icon
  // while scrolled partway down another page dropped you mid-Settings instead of at its top.
  window.scrollTo(0, 0);

  // Keep the URL in sync with client-side navigation -- confirmed real gap 2026-07-27: this function
  // never touched the URL before, so clicking between nav tabs left the address bar (and thus any
  // browser refresh) pointing at whatever ?area= the page happened to first load with -- e.g. a
  // refresh always landing back on Update Collection just because that was the last DEEP LINK ever
  // visited, regardless of which tab was actually showing. history.replaceState (not pushState) --
  // this should update the CURRENT entry, not pile up a new Back-button stop for every tab click.
  // ?reports=/?utilities= are cleared here when navigating to a DIFFERENT area; showReportsSubTab/
  // showUtilitiesSubTab set their own right back afterward, when id IS that area (both of those run
  // via their own listener on the same nav-tab click, immediately after this one).
  const url = new URL(location.href);
  url.searchParams.set('area', id);
  if (id !== 'reports') url.searchParams.delete('reports');
  if (id !== 'utilities') url.searchParams.delete('utilities');
  history.replaceState(null, '', url);
}

// Resolves 'save' or 'discard' -- shown only when navigating away from Settings with unsaved
// changes (window.settingsIsDirty/window.settingsSave, the deliberate seam settings-app.js exposes
// for exactly this; shell.js otherwise knows nothing about that file's internals). Both buttons
// navigate to the chosen destination -- there's no third "stay here" option, matching the exact
// two-button design requested (Save-then-go vs. discard-and-go).
function showUnsavedChangesModal() {
  const modal = document.getElementById('unsavedChangesModal');
  modal.classList.remove('hidden');
  return new Promise((resolve) => {
    document.getElementById('unsavedChangesDiscardBtn').onclick = () => { modal.classList.add('hidden'); resolve('discard'); };
    document.getElementById('unsavedChangesSaveBtn').onclick = () => { modal.classList.add('hidden'); resolve('save'); };
  });
}

// Persists "this install has opened the book at least once" (any of its 4 entry points: the header
// icon, Settings' first-run banner button, or Home's own banner image/title) so Settings' "New here?"
// callout never shows again after that -- it's a one-time nudge, not a permanent fixture (confirmed
// 2026-08-15: showing "New here?" to someone who's already been there reads as broken, not helpful).
function markBookOpened() {
  localStorage.setItem('vct-book-opened', '1');
  const banner = document.getElementById('settingsFirstRunBookBanner');
  if (banner) banner.classList.add('hidden');
}

// The single entry point for every LIVE (already-loaded-page) navigation -- home cards, the
// header logo/title, and the Settings gear button all funnel through this, replacing the old
// per-nav-tab loop that used to wire all six areas (only Settings still has a real nav-* element
// since Home replaced the rest). Reproduces the same per-area "just arrived" side effects the
// deep-link (?area=) branch further below already does on page load: Update Collection needs its
// profile dropdown loaded, Reports/Utilities cards land on a specific sub-tab rather than whatever
// was last shown.
// One "Update Collection" entry point, not two (2026-08-18) -- collapses the old separate "Update
// Collection (Classic)"/"Update Collection (Preview)" home cards into a single button. Checked LIVE
// on every click (never cached from page load -- Vortex/the Vortex Bridge's own running state can
// genuinely change between visits), same real checkBridgeAvailable() every *-routes.js file already
// uses internally, now exposed directly via GET /api/bridge-status. Defaults to Classic (false) on
// ANY failure to reach that route -- Classic needs no Vortex Bridge at all, so degrading toward the option
// that always works is the safe direction, never toward the one that might dead-end.
async function checkBridgeAvailableLive() {
  try {
    const res = await fetch('/api/bridge-status');
    if (!res.ok) return false;
    const data = await res.json();
    return !!(data && data.available);
  } catch {
    return false;
  }
}
window.checkBridgeAvailableLive = checkBridgeAvailableLive;

async function navigateToArea(id, subTab) {
  if (currentArea === 'settings' && id !== 'settings' && window.settingsIsDirty && window.settingsIsDirty()) {
    const choice = await showUnsavedChangesModal();
    if (choice === 'save') {
      const ok = await window.settingsSave();
      if (!ok) return; // save failed -- stay on Settings so the error is visible and can be retried
    }
  }
  // The single "Update Collection" home card routes through here -- resolve to the real area (v2 if
  // the Vortex Bridge's reachable right now, Classic otherwise) and recurse once with that real id. The
  // user never sees or picks between the two.
  // 2026-10-24: no Vortex check BEFORE the click does anything. The tile goes to the Update Collection page at once; that
  // page shows "Checking Vortex…", waits patiently for a slow Vortex, and switches to Classic itself only when Vortex is
  // closed or the Bridge is not there (ucv2EnterAfterVortexCheck).
  if (id === 'update-collection') {
    return navigateToArea('update-collection-v2', subTab);
  }
  // Captured BEFORE showToolArea reassigns currentArea -- lets a per-area hook below tell "did I
  // just arrive here from somewhere ELSE" apart from "was I already here" (2026-08-24,
  // merge-step0-refresh's own auto-refresh-once-per-visit needs exactly this).
  const previousArea = currentArea;
  showToolArea(id);
  if (id === 'book') markBookOpened();
  if (id === 'reports' && subTab && window.showReportsSubTab) window.showReportsSubTab(subTab);
  // Clears cleanup-app.js's own currentUtilitiesSubTab tracking when arriving from a DIFFERENT
  // top-level area (previousArea check, same convention as every other area's reset hook below), so
  // re-entering the SAME Utilities sub-tab after a Home round-trip still re-fires its reset-on-entry
  // hook instead of looking like "no change" (2026-09-01, utilities-reentry-reset-bugfix).
  //
  // "coming back from another tool starts clean" (2026-09-17): the line below this comment used to
  // read `if (id === 'utilities' && subTab && ...)` -- ONLY calling showUtilitiesSubTab (and thus
  // firing a sub-tab's own reset-on-entry hook) when a caller happened to pass an explicit subTab.
  // Every CURRENT live caller does (every Home card into Utilities carries its own data-sub), which
  // is exactly why this went unnoticed -- but any path that arrives at Utilities from elsewhere
  // WITHOUT naming a specific tool (a bare `?area=utilities` link/reload, or any future nav element
  // that doesn't specify one) left whichever sub-area was already showing on screen untouched and
  // never re-ran its reset hook -- a finished Rebuild Missing Files Done screen (or any other stale
  // state) just sat there. Falls back to whichever sub-tab was ALREADY visible (captured via
  // getCurrentUtilitiesSubTab BEFORE the clear below wipes it) so that hook still fires even with no
  // explicit subTab -- an explicit one (still the common case) always wins outright.
  if (id === 'utilities' && previousArea !== 'utilities') {
    if (!subTab && window.getCurrentUtilitiesSubTab) subTab = window.getCurrentUtilitiesSubTab();
    if (window.utilitiesClearSubTabTracking) window.utilitiesClearSubTabTracking();
  }
  if (id === 'utilities' && subTab && window.showUtilitiesSubTab) window.showUtilitiesSubTab(subTab);
  // Same "don't fetch what nobody's looking at yet" convention -- update-collection-v2-app.js's own
  // ucv2LoadCollections() only ever fires once this area is actually visited. Arriving fresh from a
  // DIFFERENT area (previousArea check, same convention as Merge Plugins' own entry-refresh below)
  // does a full reset back to "Pick a collection" first -- confirmed real, 2026-08-26: without this,
  // leaving mid-review for the home menu and coming back left the tool sitting on whatever
  // screen/review was left behind instead of starting fresh.
  if (id === 'update-collection-v2') {
    if (previousArea !== 'update-collection-v2' && window.ucv2ResetOnEntry) window.ucv2ResetOnEntry();
    else if (window.ucv2LoadCollections) window.ucv2LoadCollections();
  }
  // Merge Plugins' own full reset-to-Step-0 + collections refresh (2026-08-27, merge-entry-reset;
  // originally just a collections refresh, 2026-08-24 merge-step0-refresh) -- fires once each time
  // the user actually arrives at 'merge' from a DIFFERENT area (previousArea check above), never
  // again from switching BROWSER tabs and back (no visibilitychange listener exists) or from
  // internal step navigation within Merge Plugins itself (Back/Merge another call mergeGoToStep
  // directly, never through here). Also covers Vortex having changed while the user was already
  // sitting on some other page before opening this one -- the loadMergeOnBoot() eager prefetch at
  // script load covers a direct ?area=merge deep link the same way it always has.
  if (id === 'merge' && previousArea !== 'merge' && window.mergeResetOnEntry) window.mergeResetOnEntry();
  // PGPatcher's own full reset to the Idle screen when arriving from a DIFFERENT area (same
  // previousArea guard pattern as Merge Plugins). Discards any unsaved changes in the in-progress
  // editor state (pgpDirty, pgpModsByName, pgpSelected, etc.) same as Merge Plugins already does
  // unconditionally on entry.
  if (id === 'pgpatcher' && previousArea !== 'pgpatcher' && window.pgpResetToIdle) window.pgpResetToIdle();
  // Book has no Vortex-gated data to worry about (it's static lore content), but still only loads
  // its own JSON the first time this area is actually visited, not eagerly on page load -- same
  // "don't fetch what nobody's looking at yet" convention as every other area's own lazy-load hook.
  // subTab here is a chapter's toolId (e.g. Home's own banner/title link straight to the "home"
  // chapter instead of the table of contents -- same subTab convention as reports/utilities above).
  if (id === 'book' && window.bookLoadOnce) window.bookLoadOnce(subTab);
  // Rebuild Collection's own full reset to picker (2026-08-27, merge-entry-reset) -- fires once
  // each time the user arrives at 'rebuild' from a DIFFERENT area (previousArea check above), never
  // from switching BROWSER tabs or internal Cancel clicks.
  if (id === 'rebuild' && previousArea !== 'rebuild' && window.rebuildResetOnEntry) window.rebuildResetOnEntry();
  // Update Collection (Classic)'s own full reset to Step 0 (2026-08-27, merge-entry-reset) -- fires
  // once each time arriving from a DIFFERENT area. Replaces the old line-296 loadSyncProfiles-only
  // call for arriving visits, same "load-on-every-visit" pattern but now with full state reset included.
  if (id === 'sync' && previousArea !== 'sync' && window.syncResetOnEntry) window.syncResetOnEntry();
  // Rules Generator's own full reset to Step 0 (2026-08-27, merge-entry-reset) -- replaces the
  // old line-303 rgLoadPickers-only call, now with state reset included. Fires only when arriving
  // from a DIFFERENT area.
  if (id === 'rules-generator' && previousArea !== 'rules-generator' && window.rgResetOnEntry) window.rgResetOnEntry();
  // Safe Collection Removal's own reset to Screen 1 (2026-08-27, merge-entry-reset) -- replaces
  // the old line-316 rcLoadCollections-only call, now with full review state reset included. Fires
  // only when arriving from a DIFFERENT area.
  if (id === 'remove-collection' && previousArea !== 'remove-collection' && window.rcResetOnEntry) window.rcResetOnEntry();
  // Removed From Main starts clean on each arrival from a different area, and reloads its two pickers.
  if (id === 'removed-from-main' && previousArea !== 'removed-from-main' && window.rfmResetOnEntry) window.rfmResetOnEntry();
  // Armor & Clothing Cleaner reads the mods again on each arrival from a different area.
  if (id === 'armor-clothing-cleaner' && previousArea !== 'armor-clothing-cleaner' && window.accResetOnEntry) window.accResetOnEntry();
  // Save Cleaner's own reset to Step 1 (2026-08-27, merge-entry-reset) -- replaces the old line-339
  // scLoadSaves-only call, now with full step state reset included. Fires only when arriving from a
  // DIFFERENT area.
  if (id === 'save-cleaner' && previousArea !== 'save-cleaner' && window.scResetOnEntry) window.scResetOnEntry();
}
window.navigateToArea = navigateToArea;

document.getElementById('appHeaderTitle').addEventListener('click', () => navigateToArea('home'));
document.getElementById('nav-settings').addEventListener('click', () => navigateToArea('settings'));
document.getElementById('nav-book').addEventListener('click', () => navigateToArea('book'));
document.getElementById('settingsFirstRunBookBtn').addEventListener('click', () => navigateToArea('book'));

// Home page's own banner image + title are ALSO a way into the book (besides the header icon) --
// only for a theme that HAS a book, matching #nav-book's own visibility (styles.css hides the
// pointer/hover styling without one, so this is a harmless no-op click rather than a dead-looking
// one). Checks [data-has-book] -- the signal theme.js sets from the theme's own hasBook flag -- not
// a hardcoded brand id (2026-08-20; was `=== 'skyrim'`, one of three places that assumed Skyrim was
// the only theme that would ever have a book).
// Jumps straight to the book's own "home" chapter (The Arcaneum) instead of the table of contents --
// clicking a specific tool's own name/art should land you on that tool's own page, not one click
// short of it.
const homeHeroBanner = document.querySelector('#area-home .tool-hero[data-tool-id="home"]');
if (homeHeroBanner) {
  const homeBannerImg = homeHeroBanner.querySelector('[data-brand-slot="bannerImage"]');
  const homeHeroTitle = homeHeroBanner.querySelector('[data-brand-slot="heroTitle"]');
  [homeBannerImg, homeHeroTitle].forEach((el) => {
    if (el) el.addEventListener('click', () => { if (document.documentElement.hasAttribute('data-has-book')) navigateToArea('book', 'home'); });
  });
}

// Home's "don't use this toolkit and Vortex at the same time" caution -- dismissible with a real
// "don't show this again", same localStorage-preference convention settings-app.js already uses
// (own dedicated key, checked before first paint so a returning user who already dismissed it never
// sees a flash of the warning). This is a standing risk caution, not a one-time tip, so dismissal is
// a deliberate "I understand" choice, not an auto-expiring nag -- no undo affordance is offered
// (matches this app's other permanent localStorage preferences, e.g. the theme/font pickers).
const HOME_CONCURRENT_USE_WARNING_KEY = 'vct-hide-concurrent-use-warning';
const homeConcurrentUseWarningEl = document.getElementById('homeConcurrentUseWarning');
if (homeConcurrentUseWarningEl) {
  if (localStorage.getItem(HOME_CONCURRENT_USE_WARNING_KEY) === '1') {
    homeConcurrentUseWarningEl.remove();
  } else {
    const dismissBtn = document.getElementById('homeConcurrentUseWarningDismiss');
    if (dismissBtn) {
      dismissBtn.addEventListener('click', () => {
        localStorage.setItem(HOME_CONCURRENT_USE_WARNING_KEY, '1');
        homeConcurrentUseWarningEl.remove();
      });
    }
  }
}

// Tool page breadcrumb eyebrow's "Home" link (DESIGN.md's "Tool page breadcrumb" section) -- one
// delegated listener covers every .tool-eyebrow__home across every tool page's own tool-hero,
// same destination as the header logo/title. preventDefault since these are real <a href="#">
// elements (matching design/vortex-tool-eyebrow-mockup.html) purely for their link-like appearance,
// not real navigation.
document.addEventListener('click', (e) => {
  const home = e.target.closest('.tool-eyebrow__home');
  if (home) {
    e.preventDefault();
    navigateToArea('home');
  }
});

// Pinning (DESIGN.md's "Pinning" section) -- a star per Home card. Pinning MOVES a card's own real
// DOM node into a dedicated Pinned row above the category sections -- it does NOT duplicate it
// (confirmed 2026-07-28: the earlier additive/clone version read as clutter). A section that loses
// every one of its cards to pinning hides entirely. Persisted to localStorage (same mechanism as
// the theme preference above) -- purely a personal display preference, no server round-trip needed.
const PINNED_TOOLS_STORAGE_KEY = 'pinnedTools';
function loadPinnedTools() {
  try {
    const raw = JSON.parse(localStorage.getItem(PINNED_TOOLS_STORAGE_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}
const pinnedTools = loadPinnedTools();
function savePinnedTools() {
  localStorage.setItem(PINNED_TOOLS_STORAGE_KEY, JSON.stringify(Array.from(pinnedTools)));
}

function setStarVisual(star, on) {
  star.classList.toggle('on', on);
  star.textContent = on ? '★' : '☆';
  star.title = on ? 'Unpin' : 'Pin to top';
}

// The one fixed order every grid (a section's own, or the Pinned row's) is kept in -- pinning/
// unpinning only ever LIFTS a card out or drops it back in; it never reorders whichever cards stay
// put. Reused for both directions (into Pinned, back into a section) since a section's own order is
// already just a sub-sequence of this same list.
const HOME_CANONICAL_ORDER = [
  'merge', 'rebuild', 'sync', 'rules-generator', 'removecollection', 'removedfrommain', 'armorclothingcleaner',
  'missingmasters', 'scrub', 'archivefinder', 'fileretriever', 'missingfiles', 'cyclehelper', 'clearflags', 'duplicateversions', 'addmodstocollections', 'pgpatcher',
  'stats', 'workthrough', 'updatecompare', 'rulesgen', 'workshopreport', 'mergehistory', 'modexceptions',
];
function pinKeyOf(wrap) {
  return wrap.querySelector('.home-card__star').dataset.pinKey;
}
function insertInCanonicalOrder(grid, wrap) {
  const myIndex = HOME_CANONICAL_ORDER.indexOf(pinKeyOf(wrap));
  const nextSibling = Array.from(grid.children).find(
    (sib) => HOME_CANONICAL_ORDER.indexOf(pinKeyOf(sib)) > myIndex
  );
  // appendChild/insertBefore on a node already in the document MOVES it -- this is what actually
  // makes pinning "move, not duplicate": no cloneNode, no re-wiring, the exact same node (and its
  // listeners) just changes parent.
  if (nextSibling) grid.insertBefore(wrap, nextSibling);
  else grid.appendChild(wrap);
}

function pinnedRowGrid() {
  return document.querySelector('#homePinnedRow .home-grid');
}
// Creates the "📌 Pinned" title + grid the first time something gets pinned; returns the (possibly
// just-created) grid to insert into.
function ensurePinnedRowGrid() {
  let grid = pinnedRowGrid();
  if (grid) return grid;
  const row = document.getElementById('homePinnedRow');
  const title = document.createElement('div');
  title.className = 'home-section-title';
  title.textContent = '📌 Pinned';
  grid = document.createElement('div');
  grid.className = 'home-grid';
  row.appendChild(title);
  row.appendChild(grid);
  return grid;
}
// Tears the Pinned row back down to nothing once the last pinned card leaves it -- keeps "hide the
// Pinned zone entirely when nothing is pinned" true without a leftover empty title+grid in the DOM.
function clearPinnedRowIfEmpty() {
  const grid = pinnedRowGrid();
  if (grid && grid.children.length === 0) document.getElementById('homePinnedRow').innerHTML = '';
}

function homeSectionElFor(wrap) {
  return document.getElementById(wrap.dataset.section);
}
// A section hides entirely once every one of its cards has been pinned away, and un-hides the
// moment any card returns to it -- checked fresh off the grid's own child count each time, not a
// separately-tracked counter that could drift.
function refreshSectionVisibility(sectionEl) {
  const grid = sectionEl.querySelector('.home-grid');
  sectionEl.classList.toggle('hidden', grid.children.length === 0);
}

// Moves ONE card to reflect `pinned` -- used both for a live star click and for applying persisted
// pins at load. Touches only the Pinned row and the one section this card belongs to, never any
// other section and never the whole page (DESIGN.md's explicit no-flicker rule).
function applyPinState(key, pinned) {
  const star = document.querySelector(`.home-card__star[data-pin-key="${CSS.escape(key)}"]`);
  if (!star) return;
  const wrap = star.closest('.home-card-wrap');
  const sectionEl = homeSectionElFor(wrap);
  setStarVisual(star, pinned);
  if (pinned) {
    insertInCanonicalOrder(ensurePinnedRowGrid(), wrap);
  } else {
    insertInCanonicalOrder(sectionEl.querySelector('.home-grid'), wrap);
  }
  refreshSectionVisibility(sectionEl);
  clearPinnedRowIfEmpty();
}

function toggleFavTool(key) {
  const pinning = !pinnedTools.has(key);
  if (pinning) pinnedTools.add(key); else pinnedTools.delete(key);
  savePinnedTools();
  applyPinState(key, pinning);
}

// Each real card only ever needs wiring ONCE, here at load -- pinning now MOVES this same node
// around rather than cloning it, so there's never a second copy that would need its own listeners.
document.querySelectorAll('#homeCategorySections .home-card-wrap').forEach((wrap) => {
  const card = wrap.querySelector('.home-card');
  const star = wrap.querySelector('.home-card__star');
  card.addEventListener('click', () => navigateToArea(card.dataset.area, card.dataset.sub));
  star.addEventListener('click', (e) => {
    e.stopPropagation(); // don't also trigger the card's own navigate-away click underneath it
    toggleFavTool(star.dataset.pinKey);
  });
});
// Apply any pins already persisted from a previous visit -- moves each one into the Pinned row and
// hides its section if that empties it out, all before the very first paint.
for (const key of pinnedTools) applyPinState(key, true);

// Maps the URL's own ?reports= spelling to stats-app.js's internal sub-tab id (REPORTS_SUB_TABS) --
// 'work-through' (hyphenated, readable in a URL) becomes 'workthrough' (no separator, matching this
// project's own div-id/element-id convention throughout); every other id already matches its
// internal id as-is, so it's listed here identity-mapped rather than omitted -- omitting an id
// silently falls through to the 'stats' default below, which is exactly the bug found live
// 2026-08-15 (queue: rebuild-missing-hand-pick-exceptions verification): 'rulesgen' was ALSO
// missing from this map already, pre-existing and unrelated to that feature, caught incidentally
// while confirming a direct-URL-reload lands on the right sub-tab for the new 'exceptions' entry.
const REPORTS_SUB_TAB_URL_MAP = { 'work-through': 'workthrough', updatecompare: 'updatecompare', workshop: 'workshop', rulesgen: 'rulesgen', mergehistory: 'mergehistory', mergeupdatereport: 'mergeupdatereport', exceptions: 'exceptions' };

// Lets any OTHER page (the standalone log-view page's own header nav, in particular) link straight
// into a specific area/sub-tab via ?area=rebuild|sync|settings|reports or
// ?reports=work-through|updatecompare|stats -- same mechanism as the "Back to Reports" case below,
// just generalized to all four areas instead of Reports only. showToolArea/showReportsSubTab calls
// are deferred to DOMContentLoaded:
// showReportsSubTab is defined in stats-app.js, loaded AFTER this file -- calling it here directly
// (synchronously, at this script's own top-level execution time) was confirmed live to silently
// no-op, since that script's <script> tag hasn't run yet at this point (the tab area switched with
// no data ever loaded -- Stats Report showed blank until manually clicking another sub-tab and
// back). DOMContentLoaded fires only once EVERY <script> tag on the page has finished executing --
// unlike the fetch().then() callback further below, which really is naturally async and was never
// affected by this.
const params = new URLSearchParams(location.search);
const reportsSubTab = params.get('reports');
const jumpArea = params.get('area');
if (reportsSubTab) {
  document.addEventListener('DOMContentLoaded', () => {
    showToolArea('reports');
    showReportsSubTab(REPORTS_SUB_TAB_URL_MAP[reportsSubTab] || 'stats');
  });
} else if (jumpArea && TOOL_AREAS.includes(jumpArea)) {
  document.addEventListener('DOMContentLoaded', () => {
    showToolArea(jumpArea);
    // Update Collection's own profile data needs a live Vortex-state check (vortexRunningGate) --
    // never fire it for any other area, and never unconditionally at load (see sync-app.js's boot()
    // for the full reasoning: that used to run on every page load regardless of the active area,
    // popping the shared Vortex-running modal on totally unrelated pages). window.loadSyncProfiles
    // is defined by sync-app.js, which loads BEFORE this DOMContentLoaded callback ever fires (same
    // "call a later-loaded script's function" technique already used for showReportsSubTab above).
    // Skipped when a real profileId is already in the URL -- that's the Ignored/Disabled report's
    // own Back link, and sync-app.js's boot() already awaits loadSyncProfiles() itself in that exact
    // case, so calling it again here would just be a redundant, wasteful second fetch.
    if (jumpArea === 'sync' && !params.get('profileId')) window.loadSyncProfiles?.();
    // Restores the Utilities sub-tab (Missing Masters/Mod Scrub) the same way the ?reports=
    // branch above restores a Reports sub-tab -- showUtilitiesSubTab is defined in cleanup-app.js,
    // which also loads before this callback ever fires, same deferred-to-DOMContentLoaded technique.
    if (jumpArea === 'utilities') {
      const utilitiesSubTab = params.get('utilities');
      if (utilitiesSubTab) window.showUtilitiesSubTab?.(utilitiesSubTab);
    }
    // Same reasoning as the 'sync' case above -- a direct "?area=rules-generator" link/refresh needs
    // this too, not just the live-navigation path through navigateToArea.
    if (jumpArea === 'rules-generator') window.rgLoadPickers?.();
    // Same reasoning as the 'sync'/'rules-generator' cases above -- a direct
    // "?area=update-collection-v2" link/refresh needs this too.
    if (jumpArea === 'update-collection-v2') window.ucv2LoadCollections?.();
    // Same reasoning as the cases above -- a direct "?area=remove-collection" link/refresh needs
    // this too.
    if (jumpArea === 'remove-collection') window.rcLoadCollections?.();
    // Same reasoning -- a direct "?area=removed-from-main" link/refresh needs its pickers loaded too.
    if (jumpArea === 'removed-from-main') window.rfmLoadPickers?.();
    // Same reasoning -- a direct "?area=armor-clothing-cleaner" link/refresh starts its read too.
    if (jumpArea === 'armor-clothing-cleaner') window.accResetOnEntry?.();
    // Same reasoning as the cases above -- a direct "?area=save-cleaner" link/refresh needs this too.
    if (jumpArea === 'save-cleaner') window.scLoadSaves?.();
    // ?area=book&chapter=<toolId> jumps straight to one chapter instead of the table of contents --
    // book-app.js's own bookLoadOnce() reads params.get('chapter') itself once its data is ready.
    if (jumpArea === 'book') { markBookOpened(); window.bookLoadOnce?.(); }
  });
} else {
  // First-run check: land on Settings automatically when staging/downloads aren't configured yet,
  // with a banner explaining why -- this can only ever fire before the very first setup, since it
  // never triggers again once those two paths are saved. Falls back to the normal default (Home)
  // if this check itself fails for any reason, rather than getting stuck on a blank load.
  fetch('/api/settings')
    .then((r) => r.json())
    .then((cfg) => {
      if (!cfg.staging || !cfg.downloads) {
        const banner = document.getElementById('settingsFirstRunBanner');
        if (banner) banner.classList.remove('hidden');
        const premiumBanner = document.getElementById('settingsFirstRunPremiumBanner');
        if (premiumBanner) premiumBanner.classList.remove('hidden');
        const bookBanner = document.getElementById('settingsFirstRunBookBanner');
        if (bookBanner && !localStorage.getItem('vct-book-opened')) bookBanner.classList.remove('hidden');
        // The Vortex Bridge hand-off (2026-08-23) -- first-run is only HALF its condition, so this hands
        // off to settings-app.js rather than unhiding the banner directly. Whether "Optional: add
        // the Vortex Bridge" is genuinely right to show also depends on a real /bridge-info check that
        // lives over there: someone can perfectly well install the Vortex Bridge into Vortex BEFORE ever
        // opening this app, and telling them to add something they already have reads as broken.
        // That same check also decides whether the separate "out of date" warning shows instead.
        window.markSettingsFirstRun?.();
        showToolArea('settings');
        // Force the Paths & Backups rail category open regardless of whatever category
        // localStorage last remembered (e.g. from browsing Settings before this specific install
        // was ever configured) -- confirmed real 2026-08-16: the banner above says "fill in the
        // paths below," but without this the rail could land on any other category entirely,
        // making that claim false. settings-app.js loads before this callback ever fires (same
        // deferred-to-DOMContentLoaded technique used elsewhere in this file), so the export is
        // already there to call.
        window.showSettingsCategory?.('paths');
      } else {
        showToolArea('home');
      }
    })
    .catch(() => showToolArea('home'));
}
