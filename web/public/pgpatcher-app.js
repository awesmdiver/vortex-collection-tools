'use strict';
// PGPatcher Load Order Editor -- frontend for docs/plans/2026-08-19-pgpatcher-load-order-tool.md.
// Talks to /api/pgpatcher (web/pgpatcher-routes.js), which shells out to the real pgtools.exe --
// nothing here reimplements PGPatcher's own conflict/priority logic. Skips the approved mockup's
// own Import screen entirely (director's own correction, 2026-08-19): there's no file to pick, the
// backend already merges modrules.json + the live Vortex mod list. Reuses the global `el`/`$g`
// helpers from cleanup-app.js (loaded earlier in index.html) -- no framework, same convention as
// every other *-app.js here.
//
// Built to design/load-order-editor-mockup.html's own EDITOR SCREEN interaction design (drag-and-
// drop reorder, shift/ctrl-click multi-select, Sort A-Z, search-that-highlights-not-hides, a
// distinct "New mods" panel) -- this is the first drag-and-drop list in this project (confirmed no
// existing precedent to crib from), built fresh rather than adapted from another tool's own list UI.
//
// Deliberate deviation from a literal "auto-load on open" reading of the plan: the first landing
// state is an explicit "Read mod data from PGPatcher" button (#pgpatcherIdle), not an automatic
// fetch the instant this tool-area becomes visible. The plan's own "skip straight to the editor
// screen" was about removing the file-picker Import screen, not mandating a silent multi-minute
// fetch with no way to back out first -- and every other genuinely expensive action in this project
// (Cycle Helper's Snapshot/Scan, Rebuild Collection's own run) is an explicit click, never
// auto-fired on navigation. Flagged in this item's own handoff.

async function pgpatcherApi(method, path, body, signal) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

// ---------- State ----------
let pgpModsByName = new Map(); // name -> full mod object from /load (isNew, priority, conflicts, shaders, enabled, ...)
let pgpRanked = [];    // mod names, top -> bottom = highest -> lowest priority
let pgpUnranked = [];  // mod names still at priority -1
// "Show mods that only hold BodySlide shape data" switch (off by default) and whether the current load
// was a first-time setup -- both read by pgpDeriveRankedUnranked / pgpApplyShapeDataSwitch.
let pgpShowShapeDataOnly = false;
let pgpFreshSetup = false;
let pgpOriginalRankedOrder = []; // snapshot of pgpRanked exactly as loaded, before any Sort A-Z/drag
                                  // -- lets "Priority order" restore the real priority order after
                                  // sorting A-Z to find a mod (director's own real workflow).
// Revert Changes' own full-state snapshots (queue: pgpatcher-revert-changes) -- pgpOriginalRankedOrder
// above only ever covered ranked order (Priority order's own narrower need). Revert has to put the
// WHOLE panel back to exactly how it looked right after this session's own load -- enabled toggles,
// which mods are New vs. Ranked, and the mod data itself -- so these three snapshot everything else
// that can mutate, taken at the exact same moment (pgpHandleLoadEvent's 'done' branch), deep-copied so
// later mutation of the live Maps/arrays can never reach back into the snapshot.
let pgpOriginalModsByName = new Map();
let pgpOriginalUnranked = [];
let pgpOriginalEnabled = new Map();
let pgpSelected = new Set(); // keys are `${panel}:${name}`
let pgpLastClicked = null;   // { panel, name } -- shift-click anchor
let pgpDragging = null;      // { names, fromPanel }
let pgpDirty = false;

// ---------- PGPatcher or PGLite ----------
// 'pglite' sorts and saves only: no build, and the order goes to the PGLite folder. The choice is on the idle screen,
// so it can't change under an open list.
let pgpMode = 'pgpatcher';
let pgpModeClicked = false;
const pgpIsPglite = () => pgpMode === 'pglite';
// Added to /load and /save only in PGLite mode, so PGPatcher mode sends exactly what it always has.
const pgpModeBody = () => (pgpIsPglite() ? { mode: 'pglite' } : {});

function pgpApplyMode() {
  const lite = pgpIsPglite();
  $g('pgpatcherModePgpatcherBtn').setAttribute('aria-pressed', String(!lite));
  $g('pgpatcherModePgliteBtn').setAttribute('aria-pressed', String(lite));
  for (const id of ['pgpatcherConsiderAllMeshesInput', 'pgpatcherRelaxWeightValidationInput']) {
    $g(id).closest('label').classList.toggle('hidden', lite);
  }
  $g('pgpatcherBuildBtn').classList.toggle('hidden', lite);
  $g('pgpatcherNotConfiguredFolder').textContent = lite ? 'PGLite folder' : 'PGPatcher cfg folder';
}

function pgpChooseMode(mode) {
  pgpModeClicked = true;
  pgpMode = mode;
  pgpApplyMode();
  pgpHideError();
  $g('pgpatcherNotConfigured').classList.add('hidden');
  // Not being able to remember the pick is no reason to stop: this session already uses it.
  pgpatcherApi('POST', '/api/pgpatcher/mode', { mode }).catch(() => {});
}

async function pgpRestoreMode() {
  try {
    const saved = await pgpatcherApi('GET', '/api/pgpatcher/mode');
    if (pgpModeClicked || saved.mode !== 'pglite') return;
    pgpMode = 'pglite';
    pgpApplyMode();
  } catch (e) {
    // PGPatcher, the default, stays selected.
  }
}

// The footer's status line. A warning uses that same line, so nothing on the page moves.
function pgpSetStatus(text, warning) {
  const status = $g('pgpatcherDirtyStatus');
  status.textContent = text;
  status.title = warning || '';
  status.className = warning ? 'pgp-status-warning' : '';
}

// Search-click scroll fix (queue: pgpatcher-search-click-autoscroll) -- pgpRenderList's own
// scroll-to-first-match has to fire only when the search text ITSELF just changed, not on every
// re-render (a plain row click re-renders too, via pgpRenderAll). Tracked per panel, since the two
// search boxes are already independent (pgpRenderList's own per-panel filter read, above).
let pgpLastSearchValue = { ranked: null, unranked: null };

// Drag auto-scroll near a panel's own top/bottom edge (queue: pgpatcher-drag-autoscroll) -- a single,
// always-running rAF loop rather than a setInterval started fresh from inside dragover: pgpRenderList
// re-adds each container's own dragover/drop listeners on every re-render (an existing, unrelated
// pattern -- container.innerHTML is cleared but the container element itself, and therefore its
// listeners, are never replaced), so a per-listener interval would multiply every time the panel
// re-renders mid-drag. This stays immune to that: dragover just updates the two variables below
// (idempotent -- harmless if a duplicate listener sets them redundantly), and one loop, started once
// at load, does the actual scrolling.
const PGP_AUTOSCROLL_EDGE_PX = 50;   // how close to the edge (in px) before auto-scroll kicks in
const PGP_AUTOSCROLL_SPEED_PX = 14;  // px scrolled per animation frame while inside that zone
let pgpAutoScrollContainer = null;
let pgpAutoScrollDirection = 0; // -1 = scrolling up, 0 = not scrolling, 1 = scrolling down
function pgpAutoScrollTick() {
  if (pgpAutoScrollDirection !== 0 && pgpAutoScrollContainer) {
    pgpAutoScrollContainer.scrollTop += pgpAutoScrollDirection * PGP_AUTOSCROLL_SPEED_PX;
  }
  requestAnimationFrame(pgpAutoScrollTick);
}
requestAnimationFrame(pgpAutoScrollTick);
// Called from a panel container's own dragover (bubbled up from whichever row is under the cursor,
// since row-level dragover only ever calls preventDefault -- it never stops propagation). Decides
// whether THIS container should be auto-scrolling right now, and in which direction.
function pgpHandleDragOverAutoScroll(e, container) {
  const rect = container.getBoundingClientRect();
  if (e.clientY < rect.top + PGP_AUTOSCROLL_EDGE_PX) {
    pgpAutoScrollContainer = container;
    pgpAutoScrollDirection = -1;
  } else if (e.clientY > rect.bottom - PGP_AUTOSCROLL_EDGE_PX) {
    pgpAutoScrollContainer = container;
    pgpAutoScrollDirection = 1;
  } else if (pgpAutoScrollContainer === container) {
    pgpAutoScrollDirection = 0;
  }
}
function pgpStopAutoScroll(container) {
  if (!container || pgpAutoScrollContainer === container) {
    pgpAutoScrollContainer = null;
    pgpAutoScrollDirection = 0;
  }
}
// Safety net: `dragend` fires on the drag SOURCE after every drop or cancelled drag, no matter where
// (or whether) it landed -- catches drops onto a specific row (their own drop handler never touches
// auto-scroll) and a drag released outside the window entirely, either of which would otherwise leave
// the panel scrolling forever with no drag actually in progress.
document.addEventListener('dragend', () => pgpStopAutoScroll(null));
let pgpEnabled = new Map();  // mod name -> boolean, "will this mod actually get patched" (director's
                              // own real-PGPatcher-checkbox request, color-highlighted instead of a
                              // literal checkbox per his own call). Keyed by name only (not panel) --
                              // a mod's enabled state travels with it when dragged between panels.

// Real shader-type labels for whichever patchers /load's own settings.json read says are actually
// ACTIVE right now (frame.patchers, from readPgpatcherSettings on the backend) -- confirmed real bug,
// 2026-08-19: pgtools' own texture-classification pass (PGDirectory.cpp's addToTextureMaps) tags a
// mod's `shaders` set by what TYPE each texture file looks like, unconditionally -- it does NOT check
// whether that shader's own patcher was actually requested/registered for this run. Verified live: a
// direct `pgtools conflicts truepbr` call (complexmaterial never passed) still returned
// `"shaders": ["Default", "Complex Material"]` for real mods. So `mod.shaders` alone is NOT "will
// this actually get patched" -- it has to be intersected with the patchers this run was actually
// asked to consider. Matches PGEnums::getStrFromShader's own string table (pgpatcher-fork,
// PGEnums.hpp): truepbr -> "PBR", complexmaterial -> "Complex Material", parallax -> "Parallax".
const PGP_PATCHER_ID_TO_SHADER_LABEL = { truepbr: 'PBR', complexmaterial: 'Complex Material', parallax: 'Parallax' };
let pgpActiveShaderLabels = new Set();

// Cut/Paste for the Ranked panel -- director's own real workflow: a mod sitting far down a long
// list needs to move somewhere far away, and dragging across a long scrolled list (especially after
// a Search filter) is awkward. Cut removes the selected mod(s) from pgpRanked and holds their names
// here (in their existing relative order); Paste inserts them immediately before whatever single
// mod is currently selected -- so the real move is: select, Cut, search for the destination, select
// it, Paste. Names only, never a duplicate -- there's no real "Copy" here, only "Cut" (moving a mod
// twice would just be nonsensical, a mod can't rank in two places at once).
let pgpClipboard = [];

// Real PGPatcher's own initial checkbox state for a mod PGPatcher has never seen before (isNew),
// confirmed by reading PGModManager::updateStateFromModlist directly (pgpatcher-fork,
// PGModManager.cpp ~556-566): a brand-new mod with a genuine patchable shader match starts checked.
// Deliberately NOT calling that real function from our own `pgtools conflicts` dry run to get this --
// confirmed by reading its FULL body that it does far more than set isEnabled: it also reassigns
// priority for every currently-enabled mod as a side effect of a GUI-session "sync from mod list"
// step (main.cpp:595, GUI-only, never called by any PGTools subcommand). Calling it here would
// silently re-rank the whole list on every /load and, since Save writes whatever priority the editor
// currently holds, could get written into the real modrules.json -- corrupting the exact manual
// ordering this tool exists to let the user control by hand. So only the isEnabled half is
// replicated, purely to seed this display-only toggle -- priority is never touched by this.
function pgpInitialEnabled(mod) {
  if (mod.enabled) return true; // already explicitly enabled in modrules.json -- respect it as-is
  // Real bug found live (2026-09-06), SECOND pass -- the FIRST pass (2026-09-05) gated this on
  // pgpActiveShaderLabels, reasoning a Parallax-only mod shouldn't auto-check with Parallax turned
  // off. That reasoning was wrong: confirmed directly against PGModManager::updateStateFromModlist
  // (pgpatcher-fork) and a real from-scratch PGPatcher save, real auto-enable has NO active-patcher
  // gate at all -- a mod auto-checks the instant it has ANY detected shader (Parallax, Complex
  // Material, or PBR), regardless of which patchers settings.json currently has on.
  // pgpHasAnyRealShader is the ungated version of that same idea -- see its own comment.
  return !!mod.isNew && pgpHasAnyRealShader(mod);
}

// Clicking a toggle while it's part of a multi-selection flips every selected mod to the SAME new
// state (the opposite of the clicked row's current state) rather than flipping each one
// independently -- a mixed "some now on, some now off" result from one click would be confusing.
// Clicking a toggle NOT in the current selection only affects that one row, same as a plain click
// would reset the selection to just that row. Discoverable via the toggle's own tooltip (see
// pgpRenderList) rather than a separate control.
function pgpToggleEnabled(panel, name) {
  const key = pgpKey(panel, name);
  const bulk = pgpSelected.has(key) && pgpSelected.size > 1;
  const newState = !pgpEnabled.get(name);
  if (bulk) {
    for (const k of pgpSelected) pgpEnabled.set(k.slice(k.indexOf(':') + 1), newState);
  } else {
    pgpEnabled.set(name, newState);
  }
  pgpSetDirty();
  pgpRenderAll();
}

function pgpKey(panel, name) { return `${panel}:${name}`; }

// Panel-prefixed element id, e.g. pgpPanelId('ranked', 'SearchInput') -> 'pgpatcherRankedSearchInput'.
// Every per-panel toolbar control follows this exact convention (index.html) so pgpWireToolbar()
// below can wire up a panel generically instead of a hand-duplicated block per panel -- keeps adding
// a possible future third panel (director's own note) a matching markup block + one more call, not a
// third copy-pasted listener set.
function pgpPanelId(panel, suffix) {
  const cap = panel.charAt(0).toUpperCase() + panel.slice(1);
  return `pgpatcher${cap}${suffix}`;
}
function pgpPanelList(panel) { return panel === 'ranked' ? pgpRanked : pgpUnranked; }

function pgpSetDirty() {
  pgpDirty = true;
  pgpSetStatus('unsaved changes');
}

// Error text from the server: line breaks kept (.pgp-message), `paths and file names` as code,
// **button names** in bold. Built from text nodes only, never HTML.
function pgpMessageNodes(text) {
  return String(text).split(/(`[^`]+`|\*\*[^*]+\*\*)/).filter(Boolean).map((part) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return el('code', {}, part.slice(1, -1));
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return el('strong', {}, part.slice(2, -2));
    return document.createTextNode(part);
  });
}

function pgpShowError(e) {
  const box = $g('pgpatcherError');
  box.textContent = '';
  const body = e && e.body;
  if (body && Array.isArray(body.downloadLinks) && body.downloadLinks.length) {
    box.appendChild(document.createTextNode(body.message || (e && e.message) || String(e)));
    const list = el('ul');
    for (const link of body.downloadLinks) {
      list.appendChild(el('li', {}, el('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer' }, link.label)));
    }
    box.appendChild(list);
  } else {
    box.innerHTML = '';
    box.appendChild(el('div', { class: 'callout__title' }, '🛑 Couldn\'t complete that'));
    const text = el('p', { class: 'pgp-message' });
    text.append(...pgpMessageNodes(e && e.message ? e.message : String(e)));
    box.appendChild(text);
  }
  box.classList.remove('hidden');
}
function pgpHideError() {
  $g('pgpatcherError').classList.add('hidden');
}

// The standardized "never available from the start" Vortex Bridge message (DESIGN.md, "Bridge-unavailable
// messaging -- two real scenarios, two different messages"). Deliberately case 1 of the two, not
// case 2's shared showBridgeUnavailableModal: the check that produces this runs at the very START
// of Deploy All, before anything has been re-enabled or deployed, so nothing is half-done and
// nothing is at risk -- a flat refusal, not "it died on you partway through."
//
// Renders into #pgpatcherError, the page's own existing error box -- already a
// `callout callout--critical`, the exact element DESIGN.md's section calls for, and already used
// for structured content by pgpShowError above (its downloadLinks branch appends a real list), so
// there was no need to invent a second element.
//
// Kept separate from pgpShowError rather than folded into it: this needs the caller's own retry
// action, which pgpShowError has no way to know. Takes retryFn so a future PGPatcher endpoint that
// hard-requires the Vortex Bridge can reuse it with its own action.
function pgpShowBridgeUnavailable(retryFn) {
  const box = $g('pgpatcherError');
  box.textContent = '';
  box.appendChild(el('div', { class: 'callout__title' }, '🛑 Vortex Connection Required'));
  box.appendChild(el('p', {}, 'This tool requires a live connection to the Vortex Bridge extension to run.'));
  box.appendChild(el('ul', {}, [
    el('li', {}, [el('strong', {}, 'If you already have the extension installed:'), ' Make sure Vortex is actively running.']),
    el('li', {}, [el('strong', {}, "If you haven't installed it yet:"), ' Install the Vortex Bridge extension into Vortex, restart Vortex, and then launch this tool again.']),
  ]));
  // Its own right-justified row below the text, never inline with the prose -- DESIGN.md records
  // that as a real finding rather than a preference: inline, it gets lost in the copy.
  const retryBtn = el('button', { class: 'btn btn--ghost btn--small' }, 'Retry');
  retryBtn.addEventListener('click', () => retryFn());
  box.appendChild(el('div', { style: 'display:flex; justify-content:flex-end; margin-top:10px;' }, [retryBtn]));
  box.classList.remove('hidden');
}

// Is this the Vortex Bridge being unreachable, as opposed to any other failure? Matches on BOTH the status
// and the error code, the same pair cufHandleError checks -- the code alone would also match a
// different route that happened to reuse the string, and the status alone is just "conflict"
// (this route already returns a 409 for a deploy that's genuinely already running).
function pgpIsBridgeUnavailable(e) {
  return e && e.status === 409 && e.body && e.body.error === 'bridge-unavailable';
}

// ---------- Loading (step 1: read the data) ----------
// pgtools' own conflict/shader scan is genuinely slow (minutes, on a large install) with no single
// percent-complete signal for the whole run -- but it DOES log real phase names as each stage
// starts, and real "N/M [P%]" counts for the two heaviest stages (NIF loading, conflict-matching),
// via its own spdlog output. pgpatcher-routes.js parses those real lines and streams them here as
// SSE events (same POST-then-EventSource pattern as this project's own archive-finder-app.js) --
// this is real "where am I in the list" feedback, not a generic spinner standing in for it. A
// ticking elapsed-time counter stays alongside it for the stretches with no count at all.
let pgpLoadEventSource = null;
let pgpLoadTimerInterval = null;
let pgpLoadStartedAt = null;

function pgpStartLoadingTimer() {
  pgpLoadStartedAt = Date.now();
  $g('pgpatcherLoadingElapsed').textContent = '0:00';
  pgpLoadTimerInterval = setInterval(() => {
    const secs = Math.floor((Date.now() - pgpLoadStartedAt) / 1000);
    const m = Math.floor(secs / 60);
    const s = String(secs % 60).padStart(2, '0');
    $g('pgpatcherLoadingElapsed').textContent = `${m}:${s}`;
  }, 1000);
}
function pgpStopLoadingTimer() {
  if (pgpLoadTimerInterval) {
    clearInterval(pgpLoadTimerInterval);
    pgpLoadTimerInterval = null;
  }
}

// The callout's own title/intro used to be a fixed "Reading your mod list…" the whole time this
// screen is up -- misleading during the gate-driven deploy phases (output-mod gate, DynDoLOD's own
// wait), which can genuinely run for minutes before the real mod-list read ever starts. Swapping
// both lines to describe a deploy specifically while one's actually running, and back once it's
// past, so the header always matches what's really happening (director's own real report, 2026-08-21
// -- a screenshot showing "Deploying…" progress under a "Reading your mod list…" title).
function pgpApplyPhaseHeader(titleId, introId, message) {
  const isDeploying = /deploy/i.test(message);
  $g(titleId).textContent = isDeploying ? 'Deploying in Vortex…' : 'Reading your mod list…';
  $g(introId).textContent = isDeploying
    ? 'Vortex is relinking files for this change — this can take a few minutes.'
    : 'Reading data — this can take a few minutes on a large mod list.';
}

function pgpSetLoadingPhase(message, current, total) {
  pgpApplyPhaseHeader('pgpatcherLoadingTitle', 'pgpatcherLoadingIntro', message);
  $g('pgpatcherLoadingPhase').textContent = current && total
    ? `${current} / ${total} — ${message}`
    : message;
  const bar = $g('pgpatcherLoadingBar');
  if (current && total) {
    bar.style.width = `${Math.round((current / total) * 100)}%`;
  }
}

function pgpFinishLoading() {
  pgpStopLoadingTimer();
  if (pgpLoadEventSource) { pgpLoadEventSource.close(); pgpLoadEventSource = null; }
  $g('pgpatcherLoading').classList.add('hidden');
  pgpResetCancelBtn('pgpatcherCancelLoadBtn');
}

// The real cancel request can resolve instantly or take a genuine while depending on what pgtools is
// mid-doing when it's asked to stop -- confirmed inconsistent live (director's own report, 2026-08-21).
// Swapping the label to "Cancelling…" the moment it's clicked (and disabling it, so a second click
// can't fire a redundant request) is the only honest way to cover that gap without either lying about
// instant completion or adding a fake minimum delay. Reset back to "Cancel" happens in
// pgpFinishLoading/pgpFinishBuildingStream, the same place that already handles every real exit path
// (done/error/cancelled) for each stream, so this never needs its own separate reset logic.
function pgpSetCancelling(btnId) {
  const btn = $g(btnId);
  btn.textContent = 'Cancelling…';
  btn.disabled = true;
}
function pgpResetCancelBtn(btnId) {
  const btn = $g(btnId);
  btn.textContent = 'Cancel';
  btn.disabled = false;
}

// Generic confirm-then-retry loop for PGPatcher's own pre-flight gates (2026-08-21 -- was a single
// hardcoded dyndolod-active retry; generalized now that PGPatcher's own previous-output-mod gate can
// ALSO independently 409). Either gate can fire on any attempt, including after the other one was
// just confirmed -- keeps retrying with accumulated confirm flags until the call succeeds, or the
// user declines one of the prompts (returns null -- caller should stay put, same outcome as the old
// hard block). Any OTHER error (not-configured, a real 4xx/5xx) is re-thrown for the caller's own
// catch to handle, same as before this was pulled out into a shared helper.
async function pgpTryWithGateConfirms(method, path, baseBody) {
  const confirmFlags = {};
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await pgpatcherApi(method, path, { ...baseBody, ...confirmFlags });
    } catch (e) {
      if (e.status === 409 && e.body && e.body.error === 'dyndolod-active') {
        if (!(await showConfirmModal(e.message))) return null;
        confirmFlags.confirmDisableDyndolod = true;
        continue;
      }
      if (e.status === 409 && e.body && e.body.error === 'output-mod-active') {
        if (!(await showConfirmModal(e.message))) return null;
        confirmFlags.confirmDisableOutputMod = true;
        continue;
      }
      throw e;
    }
  }
  throw new Error('Too many confirmation retries.');
}

// DynDoLOD.esp / PGPatcher's own previous-output-mod gates each get a real confirm modal via
// pgpTryWithGateConfirms above. Stays on whatever screen we're already on until a real load is
// genuinely about to start, only THEN transitions to the Loading screen.
async function pgpatcherLoad() {
  pgpHideError();
  // Disabled the instant this runs, not just while the network call is in flight -- real bug found
  // live (2026-09-06): a fast double-click sent a second /load request before the first one's own
  // 202 even landed, and the backend's own "A load is already in progress" 409 surfaced as a raw
  // technical error. Re-enabled on every path that stays on THIS screen (every catch branch, and a
  // declined confirm) -- never re-enabled on the success path below, since that hides Idle entirely
  // and switches to the Loading screen; pgpResetToIdle re-enables it defensively when Idle comes
  // back (Start Over, or after a build's own "Start Over").
  const loadBtn = $g('pgpatcherLoadBtn');
  loadBtn.disabled = true;

  let result;
  try {
    result = await pgpTryWithGateConfirms('POST', '/api/pgpatcher/load', pgpModeBody());
  } catch (e) {
    if (e.body && e.body.error === 'not-configured') {
      if (!pgpIsPglite()) $g('pgpatcherIdle').classList.add('hidden');
      $g('pgpatcherNotConfigured').classList.remove('hidden');
    } else if (pgpIsBridgeUnavailable(e)) {
      // Vortex isn't running, so the DynDoLOD/output-mod gates never even ran -- say THAT, rather
      // than letting their own "couldn't disable it automatically" message stand in for it.
      // pgpTryWithGateConfirms deliberately rethrows this rather than branching on it: it is not a
      // confirmable gate, there is nothing to say yes to.
      //
      // Retrying re-enters pgpatcherLoad from the very top, so once Vortex is open it runs the whole
      // preflight afresh and walks straight into the real DynDoLOD/output-mod confirms exactly as it
      // would have if the Vortex Bridge had been reachable first time.
      pgpShowBridgeUnavailable(pgpatcherLoad);
    } else {
      pgpShowError(e);
    }
    loadBtn.disabled = false;
    return;
  }
  if (result === null) {
    loadBtn.disabled = false;
    return; // user declined a confirm -- stay put, same outcome as the old hard block
  }

  // A real load is now genuinely running server-side -- only now switch to the Loading screen.
  $g('pgpatcherNotConfigured').classList.add('hidden');
  $g('pgpatcherIdle').classList.add('hidden');
  $g('pgpatcherEditor').classList.add('hidden');
  $g('pgpatcherLoading').classList.remove('hidden');
  $g('pgpatcherLoadingPhase').textContent = 'Starting…';
  $g('pgpatcherLoadingBar').style.width = '0%';
  // Disabled until the backend's own 'cancellable' event confirms pgtools has actually spawned --
  // cancel is a real no-op during the preflight output-mod disable+deploy step before that (real bug
  // found live, 2026-08-21: clicking it there 404s silently, but the button stayed stuck showing
  // "Cancelling…" for the rest of the run since nothing else ever reset it mid-stream). See
  // pgpHandleLoadEvent's own 'cancellable' handling below.
  $g('pgpatcherCancelLoadBtn').disabled = true;
  pgpStartLoadingTimer();

  if (pgpLoadEventSource) pgpLoadEventSource.close();
  const es = new EventSource('/api/pgpatcher/load/events');
  pgpLoadEventSource = es;
  es.onmessage = (msg) => pgpHandleLoadEvent(JSON.parse(msg.data));
}

// Shared by pgpHandleLoadEvent's/pgpHandleBuildEvent's own 'done' AND 'error' branches -- director's
// own 4-case spec (2026-08-21): DynDoLOD only ever gets offered here when the backend decided IT never
// touched it this session (still off, untouched -- see finalizeDyndolodAndOutputMod's own header
// comment in pgpatcher-routes.js); the output mod is ALWAYS offered when disabled, regardless of who
// disabled it, since its own reenable+deploy must NEVER run automatically on any exit path (a real,
// potentially multi-minute Vortex deploy the user never asked for). Sequential, never concurrent --
// showConfirmModal is a single shared modal (see shell.js's own header comment), so awaiting the first
// before opening the second avoids one silently auto-declining the other. `oneMoreStepEl` (optional)
// mirrors the build-success screen's own "one more step" reminder banner, shown once at the end if
// EITHER one is still off (declined, or the enable attempt itself failed) -- omitted for /load's own
// idle/error screens, which have no equivalent element.
async function pgpHandleReenableOffers(frame, outputModMessage, oneMoreStepEl) {
  let stillNeedsAttention = false;
  if (frame.dyndolodOfferEnable) {
    const confirmed = await showConfirmModal('DynDoLOD.esp is currently disabled. Would you like to enable it now?');
    if (confirmed) {
      try {
        await pgpatcherApi('POST', '/api/pgpatcher/enable-dyndolod', {});
      } catch (e) {
        stillNeedsAttention = true;
        pgpShowError(e);
      }
    } else {
      stillNeedsAttention = true;
    }
  }
  if (frame.outputModPendingReenable) {
    const confirmed = await showConfirmModal(outputModMessage);
    if (confirmed) pgpDeployAll(); // fire-and-forget -- its own progress UI takes over immediately
    else stillNeedsAttention = true;
  }
  if (oneMoreStepEl && stillNeedsAttention) oneMoreStepEl.classList.remove('hidden');
}

// Shared by the initial /load and a ModruleSync import (pgpApplyImportedModrules below) -- both
// need to re-derive which mods are Ranked vs. New from the SAME set of per-mod fields, so this is
// the ONE place that filter logic lives rather than two copies that could silently drift apart.
// `mods`: an array of the full per-mod objects (same shape /load's own `data.mods` and
// `pgpModsByName`'s own values already carry). `freshSetup` (default false): true only when /load's
// own backend check found NO existing modrules.json at all -- see the /load route's own comment.
// BodySlide ShapeData (pgtools 2.3.1+): `onlyShapeData` is true for a mod whose every mesh is ShapeData
// (fork's `conflicts` JSON, additive field -- absent from older pgtools, which counts as false). The game
// never loads those meshes, so such a mod has nothing to rank; it behaves as 2.1.1 did (as if it had no
// meshes) unless the "Show mods that only hold BodySlide shape data" switch is on. A real shader still
// lists it, same as a meshless mod with PBR textures.
function pgpHasListableMeshes(mod, showShapeDataOnly) {
  return mod.hasMeshes === true && (!!showShapeDataOnly || mod.onlyShapeData !== true);
}

function pgpDeriveRankedUnranked(mods, freshSetup, showShapeDataOnly) {
  // Real first-time-collection-install case (director's own spec, 2026-09-05): a brand-new
  // modrules.json doesn't exist yet, so real PGPatcher's own GUI has no "new mods" concept to fall
  // back to at all -- every scanned mod just lands in its one list, alphabetically (its own last-
  // resort tiebreaker, PGModManager::compareMods), all checked. Mirror that here: every includable
  // mod goes straight into Ranked in alphabetical order, nothing into New Mods -- matches what real
  // PGPatcher would actually save if you hit Okay without touching anything, and avoids the "No
  // ranked order was provided" Save error a truly empty Ranked panel used to produce. Once this gets
  // saved, a REAL modrules.json exists and every future /load falls through to the normal logic below
  // (which is exactly the ModruleSync re-prioritization use case: the author's own file gets applied
  // on top of this real, if arbitrary, starting order).
  if (freshSetup) {
    // Real bug found live (2026-09-06): plain alphabetical was wrong -- confirmed by reading
    // PGModManager::updateStateFromModlist directly, the auto-enabled group's own base order is
    // "best detected shader first (PBR > Complex Material > Parallax), alphabetical on a tie", NOT
    // plain alphabetical. Sorting the whole fresh list this way reproduces the exact relative order
    // /save's own enabled-first repartition needs to hand out the SAME priority numbers a real
    // from-scratch PGPatcher save would -- verified directly against one. A disabled mod's exact
    // position here doesn't affect its saved priority (always -1), so sorting everything by this one
    // rule, not just the enabled subset, is safe and simpler.
    // Real bug found live (2026-09-06), SECOND pass on this same filter -- ModSortDialog's own
    // inclusion check (`if (shaders.empty() && !hasMeshes) continue;`) skips a mod only when its
    // shaders SET IS LITERALLY EMPTY, not merely "no real shader detected" -- a mod whose only entry
    // is "Default" (scanned, found to be a no-op) still has a non-empty set and still counts toward
    // the total, even though it never auto-enables (that's the separate, STRICTER >NONE check
    // pgpHasAnyRealShader/pgpInitialEnabled correctly still use). Using the stricter check here undercounted
    // itemCount by exactly the number of Default-only mods -- confirmed live: every enabled mod's
    // priority was off from a real PGPatcher save by the exact same constant (243), meaning the
    // RELATIVE order was already right and only the total was short.
    const ranked = mods
      .filter((m) => pgpHasListableMeshes(m, showShapeDataOnly) || (Array.isArray(m.shaders) && m.shaders.length > 0))
      .sort((a, b) => {
        const rankDiff = pgpMaxShaderRank(b) - pgpMaxShaderRank(a);
        if (rankDiff !== 0) return rankDiff;
        // Real bug found live (2026-09-06): localeCompare sorts case-insensitively/locale-aware, but
        // real PGPatcher's own tiebreak (`a->name < b->name`, a plain std::wstring comparison) is
        // ordinal -- every uppercase letter sorts entirely before every lowercase one. localeCompare
        // put "aMidianBorn Armors PBR 4k" and "apple-pbr" up near the other A's; real PGPatcher pushes
        // them down after every Z-starting name. Plain `<`/`>` on strings is ordinal in JS (UTF-16
        // code unit order), matching C++'s wstring comparison exactly -- confirmed directly against a
        // real from-scratch PGPatcher save.
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      })
      .map((m) => m.name);
    return { ranked, unranked: [] };
  }

  // Ranked panel: SECOND real correction on this same filter, 2026-08-19 -- the first pass used
  // `enabled === true` as the "keep it even without a shader match" exception, reasoning that a
  // real, manually-set checkbox state should never be silently dropped. Confirmed live this was
  // wrong for a real case: "Tomato's Riften PBR - 2k" showed here (enabled: true, a stale leftover
  // from before another mod, "...4k", started overriding it in Vortex) even though it no longer
  // contributes ANY real files and does NOT appear in real PGPatcher's own list at all. Real
  // PGPatcher's actual inclusion rule (ModSortDialog.cpp: `if (shaders.empty() && !hasMeshes)
  // continue;`) was never about `enabled` -- it's about `hasMeshes`, confirmed against real
  // captured data: the false-positive mod has `hasMeshes: false` despite `enabled: true`, while
  // "Tomato's PBR Solitude" (manually UNCHECKED, correctly still shown) has `hasMeshes: true`.
  // `hasMeshes` -- not `enabled` -- is what real PGPatcher actually keys this on. priority !== -1
  // means PGPatcher has explicitly ordered this mod before (pgpatcher-fork, PGModManager.hpp's own
  // isNew doc comment). Sorted descending by priority -- highest first at the top, matching
  // PGModManager's own getModsByPriority() and the real GUI's own ranked-list convention.
  const ranked = mods
    .filter((m) => m.priority !== -1 && (pgpHasListableMeshes(m, showShapeDataOnly) || pgpHasPatchableShader(m)))
    .sort((a, b) => b.priority - a.priority)
    .map((m) => m.name);
  // Only show a GENUINELY NEW, patchable mod in "New mods" -- confirmed real bug, 2026-08-19:
  // `priority === -1` is NOT the same thing as `isNew`. PGModManager::loadJSON (pgpatcher-fork)
  // sets `isNew = false` for ANY mod already recorded in modrules.json, even one whose stored
  // priority is -1 (a mod PGPatcher has seen before and left explicitly unranked -- our own
  // /save route writes exactly this shape for a dragged-out mod, and a real modrules.json can
  // already carry such entries from past PGPatcher sessions). `priority === -1` alone was
  // wrongly including every one of those already-known-but-unranked mods -- confirmed live
  // against the real GUI's own count (36 shown here vs. 2 actually pink/new in PGPatcher itself).
  // `isNew` is the real, authoritative field for this -- use it directly, not the priority proxy.
  // `priority === -1` is ALSO required here (2026-10-25): `isNew` is fixed at /load time, but a
  // ModruleSync import gives a new mod a real priority afterwards -- without this check it stayed
  // "new" AND became ranked, so it showed in both lists. A mod with a real rank is Ranked only.
  const unranked = mods
    .filter((m) => m.isNew === true && m.priority === -1 && pgpHasPatchableShader(m))
    .map((m) => m.name);
  return { ranked, unranked };
}

function pgpHandleLoadEvent(frame) {
  if (frame.type === 'cancellable') {
    $g('pgpatcherCancelLoadBtn').disabled = false;
  } else if (frame.type === 'phase') {
    pgpSetLoadingPhase(frame.message);
  } else if (frame.type === 'progress') {
    pgpSetLoadingPhase(frame.message, frame.current, frame.total);
  } else if (frame.type === 'done') {
    const data = frame;
    pgpModsByName = new Map(data.mods.map((m) => [m.name, m]));
    // `patchers` = this run's own active patcher ids (readPgpatcherSettings, backend) -- must be set
    // BEFORE the filters below, since pgpHasPatchableShader/pgpShaderLabel both gate on it.
    pgpActiveShaderLabels = new Set(
      (Array.isArray(data.patchers) ? data.patchers : []).map((id) => PGP_PATCHER_ID_TO_SHADER_LABEL[id]).filter(Boolean)
    );
    pgpFreshSetup = data.modrulesExisted === false;
    const derived = pgpDeriveRankedUnranked(data.mods, pgpFreshSetup, pgpShowShapeDataOnly);
    pgpRanked = derived.ranked;
    pgpUnranked = derived.unranked;
    pgpOriginalRankedOrder = [...pgpRanked]; // snapshot BEFORE anything (Sort A-Z, drag) can mutate it
    pgpEnabled = new Map(data.mods.map((m) => [m.name, pgpInitialEnabled(m)]));
    // Revert Changes' own full-state snapshots (queue: pgpatcher-revert-changes), taken at this same
    // "just loaded, nothing has mutated yet" moment. structuredClone deep-copies a Map (including its
    // object values) natively -- no hand-rolled recursive copy needed for pgpModsByName/pgpEnabled.
    // pgpUnranked is a plain array of name strings (immutable primitives), so a shallow copy is enough.
    pgpOriginalModsByName = structuredClone(pgpModsByName);
    pgpOriginalUnranked = [...pgpUnranked];
    pgpOriginalEnabled = structuredClone(pgpEnabled);
    pgpSelected.clear();
    pgpLastClicked = null;
    pgpDirty = false;
    $g('pgpatcherImportToast').classList.add('hidden'); // stale from a PRIOR session's import, if any
    pgpFinishLoading();
    $g('pgpatcherEditor').classList.remove('hidden');
    $g('pgpatcherModeLabel').classList.toggle('hidden', !pgpIsPglite());
    $g('pgpatcherLoadedCount').textContent = String(data.mods.length);
    pgpSetStatus('no changes yet');
    pgpRenderAll();
    // A successful load can still have a failed DynDoLOD / output-mod re-enable underneath it -- a
    // non-fatal warning shown alongside the editor (not a blocking error, the load itself genuinely
    // succeeded).
    if (data.reenableFailedMessage) pgpShowError(new Error(data.reenableFailedMessage));
  } else if (frame.type === 'error') {
    pgpFinishLoading();
    $g('pgpatcherIdle').classList.remove('hidden');
    // Real bug found live (2026-09-06): Cancel resolves through THIS branch, not pgpatcherLoad's own
    // catch/decline paths -- Load stayed disabled forever after a cancel, since nothing on this path
    // ever flipped it back. Idle is back on screen either way (cancelled or a genuine failure), so
    // Load must be clickable again regardless of which one it was.
    $g('pgpatcherLoadBtn').disabled = false;
    if (!frame.cancelled) pgpShowError(new Error(frame.message || 'The load failed.'));
    pgpHandleReenableOffers(frame, 'PGPatcher’s previous output is still disabled from this run. Would you like to enable it and deploy the changes now?');
  }
}

async function pgpatcherCancelLoad() {
  pgpSetCancelling('pgpatcherCancelLoadBtn');
  try {
    await pgpatcherApi('POST', '/api/pgpatcher/load/cancel', {});
  } catch (e) {
    // Already finished or already gone -- the 'done'/'error' event (if any) will resolve the UI
    // on its own; nothing more to do here.
  }
}

// ---------- Building (step 4: the real output) ----------
// Same real-progress SSE treatment as Loading above, mirrored precisely (director's own explicit
// call, 2026-08-20: a real ~9-minute build with the sort page just sitting there read as frozen in
// real live testing) -- POST kicks off the real work, GET /build/events streams it, this tool-area
// navigates AWAY from the editor to a dedicated view for the whole thing rather than staying on the
// sort page. pgpHandleBuildEvent reuses the exact same frame shapes (phase/progress/done/error)
// pgpHandleLoadEvent already handles, just routed to the Building view's own elements and with a
// genuinely different 'done'/'error' outcome (a big success state here, vs. re-showing the editor
// with mods rendered for /load).
let pgpBuildEventSource = null;
let pgpBuildTimerInterval = null;
let pgpBuildStartedAt = null;

function pgpStartBuildingTimer() {
  pgpBuildStartedAt = Date.now();
  $g('pgpatcherBuildingElapsed').textContent = '0:00';
  pgpBuildTimerInterval = setInterval(() => {
    const secs = Math.floor((Date.now() - pgpBuildStartedAt) / 1000);
    const m = Math.floor(secs / 60);
    const s = String(secs % 60).padStart(2, '0');
    $g('pgpatcherBuildingElapsed').textContent = `${m}:${s}`;
  }, 1000);
}
function pgpStopBuildingTimer() {
  if (pgpBuildTimerInterval) {
    clearInterval(pgpBuildTimerInterval);
    pgpBuildTimerInterval = null;
  }
}

// Same dynamic-header treatment as pgpApplyPhaseHeader above, own default text since this screen's
// own "at rest" state is a real build, not a mod-list read.
function pgpApplyBuildingPhaseHeader(message) {
  const isDeploying = /deploy/i.test(message);
  $g('pgpatcherBuildingTitle').textContent = isDeploying ? 'Deploying in Vortex…' : 'Building your real output…';
  $g('pgpatcherBuildingIntro').textContent = isDeploying
    ? 'Vortex is relinking files for this change — this can take a few minutes.'
    : 'This runs the real PGPatcher build — mesh and texture patching — so it can take a while on a large mod list.';
}

function pgpSetBuildingPhase(message, current, total) {
  pgpApplyBuildingPhaseHeader(message);
  $g('pgpatcherBuildingPhase').textContent = current && total
    ? `${current} / ${total} — ${message}`
    : message;
  const bar = $g('pgpatcherBuildingBar');
  if (current && total) {
    bar.style.width = `${Math.round((current / total) * 100)}%`;
  }
}

function pgpFinishBuildingStream() {
  pgpStopBuildingTimer();
  if (pgpBuildEventSource) { pgpBuildEventSource.close(); pgpBuildEventSource = null; }
  pgpResetCancelBtn('pgpatcherCancelBuildBtn');
}

// pgpatcherApi's own body-collector, reused across the initial attempt and any confirmed retries
// (pgpTryWithGateConfirms above sends the exact same checkbox state on every retry).
function pgpBuildRequestBody() {
  return {
    considerAllMeshes: $g('pgpatcherConsiderAllMeshesInput').checked,
    relaxWeightValidation: $g('pgpatcherRelaxWeightValidationInput').checked,
  };
}

async function pgpatcherBuild() {
  pgpHideError();

  // Stays on the editor screen for this check (a real build isn't actually starting yet, so
  // switching to the Building screen just to immediately cover it with a confirm modal would be the
  // wrong sequence).
  let result;
  try {
    result = await pgpTryWithGateConfirms('POST', '/api/pgpatcher/build', pgpBuildRequestBody());
  } catch (e) {
    // The build twin of pgpatcherLoad's own branch just above -- same reasoning, same retry shape.
    if (pgpIsBridgeUnavailable(e)) {
      pgpShowBridgeUnavailable(pgpatcherBuild);
      return;
    }
    pgpShowError(e);
    return;
  }
  if (result === null) return; // user declined a confirm -- stay on the editor, same outcome as the old hard block

  // A real build is now genuinely running server-side -- only now switch to the Building screen and
  // start streaming its progress.
  $g('pgpatcherEditor').classList.add('hidden');
  $g('pgpatcherBuilding').classList.remove('hidden');
  $g('pgpatcherBuildingProgress').classList.remove('hidden');
  $g('pgpatcherBuildingSuccess').classList.add('hidden');
  $g('pgpatcherBuildingFailure').classList.add('hidden');
  $g('pgpatcherBuildingPhase').textContent = 'Starting…';
  $g('pgpatcherBuildingBar').style.width = '0%';
  // See pgpatcherLoad's own identical disable + comment -- same preflight-deploy bug, same fix.
  $g('pgpatcherCancelBuildBtn').disabled = true;
  pgpStartBuildingTimer();

  if (pgpBuildEventSource) pgpBuildEventSource.close();
  const es = new EventSource('/api/pgpatcher/build/events');
  pgpBuildEventSource = es;
  es.onmessage = (msg) => pgpHandleBuildEvent(JSON.parse(msg.data));
}

function pgpHandleBuildEvent(frame) {
  if (frame.type === 'cancellable') {
    $g('pgpatcherCancelBuildBtn').disabled = false;
  } else if (frame.type === 'phase') {
    pgpSetBuildingPhase(frame.message);
  } else if (frame.type === 'progress') {
    pgpSetBuildingPhase(frame.message, frame.current, frame.total);
  } else if (frame.type === 'done') {
    pgpFinishBuildingStream();
    $g('pgpatcherBuildingProgress').classList.add('hidden');
    $g('pgpatcherBuildingSuccess').classList.remove('hidden');
    $g('pgpatcherOneMoreStep').classList.add('hidden'); // reset -- only a declined enable+deploy offer below shows this again
    // Reset both "complete" banners for a genuinely fresh build -- a prior deploy earlier THIS
    // session may have hidden Patch Complete and shown Deployment Complete; a brand-new build means
    // neither is true yet again.
    $g('pgpatcherPatchCompleteBanner').classList.remove('hidden');
    $g('pgpatcherDeployAllDone').classList.add('hidden');
    $g('pgpatcherDirtyStatus').textContent = 'no changes yet';
    // DynDoLOD.esp's own re-enable is automatic and immediate WHEN this session itself disabled it
    // (free, no deploy needed) -- but per the director's own 4-case spec (2026-08-21), if it was
    // already off before this tool ever touched it, it's offered as a confirm instead (frame.
    // dyndolodOfferEnable) rather than silently flipped, handled below by pgpHandleReenableOffers. A
    // successful build can still have a failed DynDoLOD AUTO-reenable underneath it -- a non-fatal
    // warning shown alongside the success screen, not a blocking error.
    if (frame.reenableFailedMessage) pgpShowError(new Error(frame.reenableFailedMessage));
    // The output mod is ALWAYS "pending" here when disabled, regardless of who disabled it -- see
    // web/pgpatcher-routes.js's own comment on why ITS re-enable stays gated behind this confirm
    // (it genuinely needs a real full deploy to relink its files). Fired AFTER the success screen
    // itself is already showing, not blocking it. pgpDeployAll() -> POST /api/pgpatcher/deploy-all is
    // what actually re-enables it AND runs the real full deploy, in that order, as one combined
    // action -- accepting this prompt IS the re-enable, not a separate step after one already happened.
    // Sequential with any DynDoLOD offer above -- see pgpHandleReenableOffers's own header comment.
    pgpHandleReenableOffers(frame, 'The build is complete. Would you like to enable PGPatcher’s new output and deploy the changes?', $g('pgpatcherOneMoreStep'));
    // Proactive Deploy prompt (2026-09-06) -- covers the case the confirm above never could: a
    // genuinely first-ever build, where the output folder was never a registered Vortex mod at all.
    // Real bug found live: outputModPendingReenable only ever fires for a mod that ALREADY existed
    // and got disabled this session -- a brand-new build silently had no path to going live short of
    // the director manually creating the mod in Vortex himself. The backend's own
    // ensureOutputModRegisteredAndEnabled already registered/enabled it by the time this event
    // arrives (null only when the confirm above is already handling it instead, so this never shows
    // both prompts at once for the same mod).
    if (frame.outputModStatus) {
      if (frame.outputModStatus.error) {
        pgpShowError(new Error(`⚠️ ${frame.outputModStatus.error} You can still try Deploy below.`));
      }
      $g('pgpatcherDeployPending').classList.remove('hidden');
    }
  } else if (frame.type === 'error') {
    pgpFinishBuildingStream();
    if (frame.cancelled) {
      // A deliberate Cancel has nothing to show -- straight back to the editor, same as before
      // (director never asked for this path to change, only the real-failure one below).
      $g('pgpatcherBuilding').classList.add('hidden');
      $g('pgpatcherEditor').classList.remove('hidden');
      // ...unless the cancelled run had already changed the output folder: that has to be said.
      if (frame.outputIncomplete) pgpShowError(new Error(`⚠️ You cancelled the build.\n${frame.outputNote}`));
    } else {
      // queue: pgpatcher-build-error-placement -- a genuine failure used to silently bounce back to
      // the editor screen, so the shared #pgpatcherError banner rendered ABOVE the sort page instead
      // of this "final page" (director's own catch, live: "that critical warning should be on the
      // final page, not the sort page"). Stay on pgpatcherBuilding; show its own failure state
      // instead of Progress. The existing Ranked/New Mods state is untouched by a failed build, so
      // there's no need to force the full pgpResetToIdle() a genuine SUCCESS uses -- see
      // pgpatcherBuildingFailureBackBtn's own handler below.
      $g('pgpatcherBuildingProgress').classList.add('hidden');
      $g('pgpatcherBuildingFailure').classList.remove('hidden');
      // The server looks at the folder after a run that didn't finish. Without a note the engine never ran.
      $g('pgpatcherBuildingFailureNote').replaceChildren(...pgpMessageNodes(frame.outputNote || 'Your output folder was not changed.'));
      pgpShowError(new Error(frame.message || 'The build failed.'));
    }
    pgpHandleReenableOffers(frame, 'PGPatcher’s previous output is still disabled from this run. Would you like to enable it and deploy the changes now?');
  }
}

// Real, full Vortex "Deploy Mods" pipeline (POST /api/pgpatcher/deploy-all), offered only right after
// a build that itself disabled PGPatcher's own previous-output mod and hasn't re-enabled it yet --
// see pgpHandleBuildEvent's own outputModPendingReenable check above (DynDoLOD.esp's own re-enable no
// longer goes through this at all -- it's immediate server-side, see that check's own comment). This
// IS the re-enable (the backend flips the flag first, then deploys), not a separate step after one
// already happened. Poll-driven, not SSE -- the
// backend's own deployAllMods()/getDeployAllProgress() pair is itself poll-shaped
// (lib/vortex-bridge-client.js), so this reuses that same shape rather than wrapping it in an SSE
// session the underlying primitive doesn't have. Reuses the SAME progress-bar/phase-text visual
// pattern the build's own progress view already established (pgpSetBuildingPhase), just against the
// deploy-specific elements.
let pgpDeployAllPollInterval = null;

function pgpStopDeployAllPolling() {
  if (pgpDeployAllPollInterval) {
    clearInterval(pgpDeployAllPollInterval);
    pgpDeployAllPollInterval = null;
  }
}

async function pgpDeployAll() {
  $g('pgpatcherDeployPending').classList.add('hidden'); // hides the proactive "one step left" prompt while its own action runs
  $g('pgpatcherDeployAllDone').classList.add('hidden');
  $g('pgpatcherDeployAllProgress').classList.remove('hidden');
  $g('pgpatcherDeployAllPhase').textContent = 'Starting…';
  $g('pgpatcherDeployAllBar').style.width = '0%';
  // Restarting mid-deploy would abandon a real, still-running Vortex write -- disabled for the whole
  // deploy, re-enabled once it's actually done (success or error), same guard shape as the Cancel
  // buttons' own "Cancelling…" disable elsewhere in this file.
  $g('pgpatcherBuildingBackToEditorBtn').disabled = true;

  try {
    await pgpatcherApi('POST', '/api/pgpatcher/deploy-all', {});
  } catch (e) {
    $g('pgpatcherDeployAllProgress').classList.add('hidden');
    $g('pgpatcherBuildingBackToEditorBtn').disabled = false;
    // Real gap found live (2026-09-06): a failed deploy used to leave NO visible way back to Deploy
    // on this screen at all (the proactive prompt was already hidden at the top of this function,
    // and nothing ever re-showed it). Bringing it back gives a real retry path regardless of which
    // caller triggered this deploy -- the copy ("one step left, Deploy to finish") is still accurate
    // either way, since a build genuinely did complete and deploying genuinely is what's left.
    $g('pgpatcherDeployPending').classList.remove('hidden');
    // Deploy All is the one PGPatcher action that genuinely cannot work without the Vortex Bridge -- it
    // runs Vortex's own real deploy through it, with no read-only fallback. That earns the
    // standardized callout and a Retry rather than a bare error dump, since "start Vortex and try
    // again" is a real, achievable fix the user can act on right there.
    if (pgpIsBridgeUnavailable(e)) {
      pgpShowBridgeUnavailable(pgpDeployAll);
      return;
    }
    pgpShowError(e);
    return;
  }

  pgpStopDeployAllPolling();
  pgpDeployAllPollInterval = setInterval(async () => {
    let progress;
    try {
      progress = await pgpatcherApi('GET', '/api/pgpatcher/deploy-all/progress');
    } catch (e) {
      return; // A single failed poll isn't evidence the real deploy failed -- just try again next tick.
    }
    if (progress && typeof progress.percent === 'number') {
      $g('pgpatcherDeployAllBar').style.width = `${Math.round(progress.percent)}%`;
    }
    if (progress && progress.text) {
      $g('pgpatcherDeployAllPhase').textContent = progress.text;
    }
    if (progress && progress.done) {
      pgpStopDeployAllPolling();
      $g('pgpatcherDeployAllProgress').classList.add('hidden');
      $g('pgpatcherBuildingBackToEditorBtn').disabled = false;
      if (progress.error) {
        $g('pgpatcherDeployPending').classList.remove('hidden'); // real retry path -- see the catch block above's own comment
        pgpShowError(new Error(progress.error));
      } else {
        // Director's own explicit call: Deployment Complete REPLACES Patch Complete rather than
        // stacking two different "complete" banners on the same screen -- once deploy has actually
        // succeeded, "the patch is built" is no longer the headline, "you're live in-game" is.
        $g('pgpatcherPatchCompleteBanner').classList.add('hidden');
        $g('pgpatcherDeployAllDone').classList.remove('hidden');
      }
    }
  }, 1000);
}

async function pgpatcherCancelBuild() {
  pgpSetCancelling('pgpatcherCancelBuildBtn');
  try {
    await pgpatcherApi('POST', '/api/pgpatcher/build/cancel', {});
  } catch (e) {
    // Already finished or already gone -- the 'done'/'error' event (if any) will resolve the UI
    // on its own; nothing more to do here.
  }
}

// ---------- Row rendering ----------
function pgpModNames(list) { return list; } // list is already plain names -- kept for readability at call sites

// Shared by the Ranked and New Mods filters (pgpHandleLoadEvent) -- "does this mod have a real,
// currently-ACTIVE shader match". Two gates, both required: not "Default" (pgtools' own no-op
// placeholder), AND in `pgpActiveShaderLabels` (this run's own active patchers -- pgtools' texture
// classification tags a shader type regardless of whether that patcher was actually requested, see
// this file's own top-of-file comment on PGP_PATCHER_ID_TO_SHADER_LABEL).
function pgpHasPatchableShader(mod) {
  return Array.isArray(mod.shaders) && mod.shaders.some((s) => s !== 'Default' && pgpActiveShaderLabels.has(s));
}

// Real bug found live (2026-09-06): confirmed by reading PGModManager::updateStateFromModlist
// directly (pgpatcher-fork) -- real PGPatcher's own "does this mod get auto-enabled / counted at
// all" rule (`hasPatchableShader = !shaders.empty() && *shaders.rbegin() > ShapeShader::NONE`) has
// NO active-patcher gate whatsoever. A mod with a detected Parallax shader auto-enables with a real
// priority in a fresh PGPatcher save even when only TruePBR is active in settings -- confirmed
// directly against a real from-scratch save. `pgpHasPatchableShader` above is for a DIFFERENT,
// legitimately gated purpose (the Shader column / toggle tooltip, which should only ever name a
// patcher that's actually going to run); this is for "is this mod real enough to include/auto-enable
// at all", which real PGPatcher decides independent of settings.json entirely.
function pgpHasAnyRealShader(mod) {
  return Array.isArray(mod.shaders) && mod.shaders.some((s) => s !== 'Default' && s !== 'Unknown');
}

// Rank matching PGEnums::ShapeShader's own declared order (pgpatcher-fork) -- higher value sorts
// first in compareMods (`*maxElemAIt > *maxElemBIt`). Used to reproduce the exact order real
// PGPatcher assigns auto-enabled mods their priority in: best-shader-first, alphabetical on a tie.
const PGP_SHADER_RANK = { PBR: 4, 'Complex Material': 3, Parallax: 2, Default: 1, Unknown: 0 };
function pgpMaxShaderRank(mod) {
  if (!Array.isArray(mod.shaders) || mod.shaders.length === 0) return 0;
  let max = 0;
  for (const s of mod.shaders) {
    const r = PGP_SHADER_RANK[s] != null ? PGP_SHADER_RANK[s] : 0;
    if (r > max) max = r;
  }
  return max;
}

// Real PGPatcher's own Shader column (ModSortDialog.cpp's constructShaderString): every non-Default,
// currently-ACTIVE shader value on the mod, joined with ", " -- same active-patcher gate as
// pgpHasPatchableShader above, so this never shows a shader type that isn't actually enabled right
// now. pgtools already sends `shaders` pre-sorted worst-to-best (the same order the real GUI's own
// std::set<ShapeShader> iterates in), so this doesn't need to re-derive that ordering.
function pgpShaderLabel(name) {
  const mod = pgpModsByName.get(name);
  if (!mod || !Array.isArray(mod.shaders)) return '';
  return mod.shaders.filter((s) => s !== 'Default' && pgpActiveShaderLabels.has(s)).join(', ');
}

// Ranked panel display order (director-confirmed, 2026-08-19, matches real PGPatcher's own Set Mods
// list): checked mods first, unchecked ones grouped at the bottom -- DISPLAY ONLY. A stable partition
// of `names` (each group keeps its existing relative order), never touching `pgpRanked` itself --
// the real array Save/Sort A-Z/Priority order/drag-drop all still use. So an unchecked mod's actual
// saved priority is untouched by this regrouping; only where it RENDERS moves. Confirmed director's
// own call: re-checking a mod later should NOT require dragging it back into place.
function pgpRankedDisplayOrder(names) {
  const checked = [];
  const unchecked = [];
  for (const name of names) (pgpEnabled.get(name) ? checked : unchecked).push(name);
  return [...checked, ...unchecked];
}

function pgpRenderList(panel, names, containerId) {
  const container = $g(containerId);
  // Reads THIS panel's own search box, not a single shared one -- confirmed live bug: one global
  // search input filtered/highlighted matches in both panels at once from the same keystroke.
  const filter = $g(pgpPanelId(panel, 'SearchInput')).value.trim().toLowerCase();
  // Search-click scroll fix (queue: pgpatcher-search-click-autoscroll) -- only a REAL search-text
  // change earns the scroll-to-first-match jump below; a click-driven re-render (e.g. selecting a
  // highlighted match) leaves this panel's search box untouched, so searchChanged stays false and
  // the panel is left exactly where the user was looking.
  const searchChanged = pgpLastSearchValue[panel] !== filter;
  pgpLastSearchValue[panel] = filter;
  container.innerHTML = '';
  let firstMatchRow = null;
  const displayNames = panel === 'ranked' ? pgpRankedDisplayOrder(names) : names;
  displayNames.forEach((name, idx) => {
    // Real PGPatcher's own pain point (director-confirmed via the approved mockup): searching used
    // to filter the list down to just the match, hiding everything around it -- losing all context
    // for where a mod sits relative to its neighbors, which matters when you're about to drag a new
    // mod in next to it. Every row stays visible here; a match just gets highlighted (and the FIRST
    // match auto-scrolls into view), non-matches dim instead of disappearing.
    // Vortex's own "common name" overlay (prompts/handoff-latest.md's own scoping writeup) -- `name`
    // itself (pgtools' own raw, modrules.json-matching key) is what selection/drag/drop/search-range
    // and the /save payload all still key off, completely unchanged; `friendlyName` is purely what
    // gets DISPLAYED, with the raw name moved to a mouse-over tooltip instead of disappearing (open
    // question #1 in that doc, now answered) so anyone cross-referencing modrules.json can still find
    // it. Search matches against either name, since the whole point is being able to find a mod
    // whichever name you actually remember it by.
    const mod = pgpModsByName.get(name);
    const friendlyName = mod && mod.friendlyName;
    const isMatch = filter && (name.toLowerCase().includes(filter) || (!!friendlyName && friendlyName.toLowerCase().includes(filter)));
    const k = pgpKey(panel, name);
    const row = el('div', {
      class: 'pgp-row' + (pgpSelected.has(k) ? ' selected' : '') + (isMatch ? ' search-match' : ''),
      draggable: 'true',
      'data-panel': panel,
      'data-name': name,
    });
    if (isMatch && !firstMatchRow) firstMatchRow = row;
    row.appendChild(el('span', { class: 'pgp-row__handle' }, '::'));

    // Real PGPatcher's own "will this mod actually be patched" checkbox (Set Mods dialog) -- color
    // highlight here per the director's own call, not a literal checkbox glyph. Ranked panel ONLY
    // (director's own explicit correction): every New Mods row is already known-patchable by
    // construction (that's the whole point of the New Mods filter -- pgpatcher-new-mods-filter-and-
    // dyndolod-gate), so a toggle there would always read as checked and add nothing. Its own click
    // target, deliberately separate from the row's click-to-select handler below (stopPropagation) so
    // toggling it doesn't also change the selection.
    if (panel === 'ranked') {
      const modEnabled = pgpEnabled.get(name);
      const isBulkTarget = pgpSelected.has(k) && pgpSelected.size > 1;
      const toggle = el('span', {
        class: 'pgp-row__toggle' + (modEnabled ? ' enabled' : ''),
        title: (modEnabled ? 'Will be patched' : "Won't be patched")
          + (isBulkTarget ? ` — click to toggle all ${pgpSelected.size} selected mods` : ' — click to toggle'),
      });
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        pgpToggleEnabled(panel, name);
      });
      row.appendChild(toggle);
    }

    if (panel === 'ranked') row.appendChild(el('span', { class: 'pgp-row__rank' }, String(idx + 1)));
    const nameEl = el('span', { class: 'pgp-row__name' }, friendlyName || name);
    // `friendlyName` is now always set whenever Vortex has a name for this mod at all (even when it's
    // identical to the raw name -- see /load's own comment) -- only worth a tooltip here when it
    // actually tells you something the visible text doesn't already.
    if (friendlyName && friendlyName !== name) nameEl.title = name;
    row.appendChild(nameEl);
    const shaderLabel = pgpShaderLabel(name);
    if (shaderLabel) row.appendChild(el('span', { class: 'pgp-row__shader' }, shaderLabel));

    row.addEventListener('click', (e) => {
      // KNOWN GAP, flagged rather than silently accepted: shift-click range-select still spans the
      // REAL pgpRanked order, not the checked-first DISPLAY order above -- so a shift-click between
      // two rows that are visually adjacent (both in the checked group) but far apart in real
      // priority will select everything real-priority-between them, not just what's visually
      // between them. Matches this app's existing "range = underlying list order" behavior; revisit
      // if it reads wrong in practice.
      if (e.shiftKey && pgpLastClicked && pgpLastClicked.panel === panel) {
        const list = panel === 'ranked' ? pgpRanked : pgpUnranked;
        const a = list.indexOf(pgpLastClicked.name);
        const b = list.indexOf(name);
        const [lo, hi] = a < b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) pgpSelected.add(pgpKey(panel, list[i]));
      } else if (e.ctrlKey || e.metaKey) {
        if (pgpSelected.has(k)) pgpSelected.delete(k); else pgpSelected.add(k);
      } else {
        pgpSelected.clear();
        pgpSelected.add(k);
      }
      pgpLastClicked = { panel, name };
      pgpRenderAll();
    });

    row.addEventListener('dragstart', () => {
      // Deliberately does NOT call pgpRenderAll() here even if this row wasn't already selected --
      // that would rebuild the DOM mid-drag and destroy the element the browser is currently
      // dragging, silently breaking the drop (same reasoning the approved mockup's own JS documents).
      if (!pgpSelected.has(k)) { pgpSelected.clear(); pgpSelected.add(k); }
      const draggedNames = [...pgpSelected].filter((s) => s.startsWith(panel + ':')).map((s) => s.slice(panel.length + 1));
      pgpDragging = { names: draggedNames, fromPanel: panel };
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      if (pgpDragging) pgpHandleDrop(panel, name);
    });

    container.appendChild(row);
  });
  if (searchChanged && firstMatchRow) firstMatchRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
  container.addEventListener('dragover', (e) => {
    e.preventDefault();
    pgpHandleDragOverAutoScroll(e, container);
  });
  container.addEventListener('dragleave', (e) => {
    // Only when the pointer genuinely left the container (not just moved from one child row to
    // another -- both fire dragleave/dragover on every row boundary crossing), so a drag still
    // hovering over rows near the edge doesn't get its auto-scroll cancelled mid-scroll.
    if (!container.contains(e.relatedTarget)) pgpStopAutoScroll(container);
  });
  container.addEventListener('drop', (e) => {
    e.preventDefault();
    pgpStopAutoScroll(container);
    if (pgpDragging && e.target === container) pgpHandleDrop(panel, null); // drop at end of list
  });
}

function pgpHandleDrop(targetPanel, beforeName) {
  if (!pgpDragging) return;
  const { names, fromPanel } = pgpDragging;
  const fromList = fromPanel === 'ranked' ? pgpRanked : pgpUnranked;
  for (let i = fromList.length - 1; i >= 0; i--) {
    if (names.includes(fromList[i])) fromList.splice(i, 1);
  }
  const toList = targetPanel === 'ranked' ? pgpRanked : pgpUnranked;
  let insertAt = toList.length;
  if (beforeName) {
    const foundAt = toList.indexOf(beforeName);
    if (foundAt !== -1) insertAt = foundAt;
  }
  toList.splice(insertAt, 0, ...names);
  pgpDragging = null;
  pgpSetDirty();
  pgpRenderAll();
}

// Win/lose highlight against whichever mod(s) are currently selected. Confirmed from PGPatcher's
// own real source (pgpatcher-fork, PGPatcher/src/GUI/ModSortDialog.cpp, highlightConflictingItems):
// "The mod you have selected wins over mods that are green, and loses over mods that are red" --
// and mechanically, a conflicting mod at a list index BELOW the selected mod's index is winning
// (green), ABOVE is losing (red). This is pure list-position + conflict-adjacency (from each mod's
// own `conflicts` list, already in the /load response) -- never asks PGPatcher to compute it.
// Only meaningful within the Ranked panel: a conflict against an unranked (-1 priority) mod has no
// resolved winner/loser yet, so those are left unhighlighted.
function pgpApplyConflictHighlights() {
  document.querySelectorAll('.pgp-row.conflict-winning, .pgp-row.conflict-losing').forEach((r) => {
    r.classList.remove('conflict-winning', 'conflict-losing');
  });
  // Director's own ask, 2026-08-19: a real toggle, since this isn't something the native PGPatcher
  // GUI exposes on its own -- easy to click past without meaning to.
  if (!$g('pgpatcherConflictHighlightToggle').checked) return;
  if (pgpSelected.size === 0) return;
  const selectedNames = new Set([...pgpSelected].map((k) => k.slice(k.indexOf(':') + 1)));
  for (const selName of selectedNames) {
    const selIdx = pgpRanked.indexOf(selName);
    if (selIdx === -1) continue; // the selected mod itself isn't ranked -- nothing to compare against
    const mod = pgpModsByName.get(selName);
    if (!mod) continue;
    // A conflict that only arises on BodySlide ShapeData meshes (`shapeDataConflicts`, a subset of
    // `conflicts`) is not marked: the game never loads those meshes. It stays in the data.
    const shapeDataOnly = new Set(Array.isArray(mod.shapeDataConflicts) ? mod.shapeDataConflicts : []);
    for (const conflictName of mod.conflicts) {
      if (selectedNames.has(conflictName)) continue; // don't highlight another selected row
      if (shapeDataOnly.has(conflictName)) continue;
      const idx = pgpRanked.indexOf(conflictName);
      if (idx === -1) continue; // conflicting mod isn't ranked either -- no resolved winner yet
      const row = document.querySelector(`.pgp-row[data-panel="ranked"][data-name="${CSS.escape(conflictName)}"]`);
      if (!row) continue;
      row.classList.add(idx < selIdx ? 'conflict-losing' : 'conflict-winning');
    }
  }
}

function pgpRenderAll() {
  pgpRenderList('ranked', pgpModNames(pgpRanked), 'pgpatcherRankedList');
  pgpRenderList('unranked', pgpModNames(pgpUnranked), 'pgpatcherUnrankedList');
  $g('pgpatcherRankedCount').textContent = `${pgpRanked.length} mods`;
  $g('pgpatcherUnrankedCount').textContent = `${pgpUnranked.length} mods`;
  // Two separate selection counts, one per panel toolbar -- not one combined total. Select
  // all/Invert/Clear are now panel-scoped (only touch that panel's own keys), so a count next to
  // that toolbar should answer "how many rows in THIS panel are selected", matching what its own
  // buttons actually act on. A cross-panel selection (ctrl-click spanning both) is still possible --
  // it just shows up as a nonzero count in both panels' own readouts rather than one merged number.
  for (const panel of ['ranked', 'unranked']) {
    const n = [...pgpSelected].filter((sk) => sk.startsWith(panel + ':')).length;
    $g(pgpPanelId(panel, 'SelectionCount')).textContent = n > 0 ? `${n} selected` : '';
  }
  // At-a-glance unchecked count -- real complaint, live (2026-09-06, ported from the same fix on
  // ModruleSync's own sort screen): no bulk check/clear/invert for the enabled toggle and no way to
  // filter to just unchecked rows, so one buried mid-list is easy to miss without scrolling the whole
  // panel. Ranked-only: New Mods has no per-row checkbox at all.
  const uncheckedCount = pgpRanked.filter((name) => !pgpEnabled.get(name)).length;
  const uncheckedWarning = $g('pgpatcherRankedUncheckedWarning');
  uncheckedWarning.textContent = uncheckedCount > 0 ? `⚠ ${uncheckedCount} unchecked` : '';
  uncheckedWarning.classList.toggle('hidden', uncheckedCount === 0);
  pgpApplyConflictHighlights();
  pgpUpdateCutPasteButtons();
}

// ---------- Toolbar actions ----------
// One toolbar per panel, each scoped to only that panel's own list/selection (see index.html's own
// comment on the split) -- wired generically by panel name via pgpPanelId() rather than a hand-
// duplicated listener block per panel, so a possible future third panel only needs one more call
// here plus a matching markup block.
function pgpWireToolbar(panel) {
  $g(pgpPanelId(panel, 'SearchInput')).addEventListener('input', pgpRenderAll);
  $g(pgpPanelId(panel, 'SortAzBtn')).addEventListener('click', () => {
    pgpPanelList(panel).sort((a, b) => a.localeCompare(b));
    pgpSetDirty();
    pgpRenderAll();
  });
  $g(pgpPanelId(panel, 'SelectAllBtn')).addEventListener('click', () => {
    pgpPanelList(panel).forEach((name) => pgpSelected.add(pgpKey(panel, name)));
    pgpRenderAll();
  });
  $g(pgpPanelId(panel, 'ClearSelBtn')).addEventListener('click', () => {
    for (const sk of [...pgpSelected]) if (sk.startsWith(panel + ':')) pgpSelected.delete(sk);
    pgpRenderAll();
  });
  $g(pgpPanelId(panel, 'InvertBtn')).addEventListener('click', () => {
    pgpPanelList(panel).forEach((name) => {
      const k = pgpKey(panel, name);
      if (pgpSelected.has(k)) pgpSelected.delete(k); else pgpSelected.add(k);
    });
    pgpRenderAll();
  });
}
pgpWireToolbar('ranked');
pgpWireToolbar('unranked');
$g('pgpatcherConflictHighlightToggle').addEventListener('change', pgpApplyConflictHighlights);

// "Show mods that only hold BodySlide shape data": adds to / removes from the two lists exactly the mods
// that switch decides, without re-deriving them -- a re-derive would throw away drags, cuts and imports
// done since the load. Hidden mods are simply not in `pgpRanked`/`pgpUnranked`, so /save leaves their
// modrules.json entries as they are (same as before 2.3.1, when pgtools did not list them at all). The
// load-time snapshots (Priority order, Revert Changes) are kept in step so they never resurrect a mod the
// switch has hidden or forget one it has shown.
function pgpInsertByReference(list, names, referenceOrder) {
  // Lands right after the closest mod that precedes it in the reference order and is in `list` (so a
  // list the user has re-ordered since the load keeps its order), else before the closest follower.
  for (const name of names) {
    if (list.includes(name)) continue;
    const at = referenceOrder.indexOf(name);
    let insertAt = list.length;
    let found = false;
    for (let i = at - 1; i >= 0 && !found; i--) {
      const pos = list.indexOf(referenceOrder[i]);
      if (pos !== -1) { insertAt = pos + 1; found = true; }
    }
    for (let i = at + 1; i < referenceOrder.length && !found; i++) {
      const pos = list.indexOf(referenceOrder[i]);
      if (pos !== -1) { insertAt = pos; found = true; }
    }
    list.splice(insertAt, 0, name);
  }
}

function pgpApplyShapeDataSwitch() {
  const mods = [...pgpModsByName.values()];
  const withIt = pgpDeriveRankedUnranked(mods, pgpFreshSetup, true);
  const without = pgpDeriveRankedUnranked(mods, pgpFreshSetup, false);
  const keptRanked = new Set(without.ranked);
  const keptUnranked = new Set(without.unranked);
  const extraRanked = withIt.ranked.filter((n) => !keptRanked.has(n));
  const extraUnranked = withIt.unranked.filter((n) => !keptUnranked.has(n));
  const extra = new Set([...extraRanked, ...extraUnranked]);
  if (extra.size === 0) return;

  if (pgpShowShapeDataOnly) {
    const placed = new Set([...pgpRanked, ...pgpUnranked]);
    pgpInsertByReference(pgpRanked, extraRanked.filter((n) => !placed.has(n)), withIt.ranked);
    pgpInsertByReference(pgpOriginalRankedOrder, extraRanked, withIt.ranked);
    pgpInsertByReference(pgpUnranked, extraUnranked.filter((n) => !placed.has(n)), withIt.unranked);
    pgpInsertByReference(pgpOriginalUnranked, extraUnranked, withIt.unranked);
  } else {
    pgpRanked = pgpRanked.filter((n) => !extra.has(n));
    pgpUnranked = pgpUnranked.filter((n) => !extra.has(n));
    pgpOriginalRankedOrder = pgpOriginalRankedOrder.filter((n) => !extra.has(n));
    pgpOriginalUnranked = pgpOriginalUnranked.filter((n) => !extra.has(n));
    for (const key of [...pgpSelected]) if (extra.has(key.slice(key.indexOf(':') + 1))) pgpSelected.delete(key);
    pgpClipboard = pgpClipboard.filter((n) => !extra.has(n));
  }
  pgpRenderAll();
}

$g('pgpatcherShowShapeDataToggle').addEventListener('change', () => {
  pgpShowShapeDataOnly = $g('pgpatcherShowShapeDataToggle').checked;
  pgpApplyShapeDataSwitch();
});

// Ranked panel only -- director's own real workflow: Sort A-Z to FIND a mod, then need a way back to
// the real priority order without reloading from PGPatcher. Restores pgpOriginalRankedOrder's own
// relative order for every mod still ranked; anything dragged INTO ranked since load (not in that
// snapshot) is appended at the end, preserving its current relative order among itself -- never
// silently drops a mod the director dragged in. A mod dragged OUT to New Mods since load is simply
// no longer in pgpRanked at all, so it's correctly left alone (still in New Mods, not resurrected).
$g('pgpatcherRankedPriorityOrderBtn').addEventListener('click', () => {
  const snapshotSet = new Set(pgpOriginalRankedOrder);
  const stillPresent = pgpOriginalRankedOrder.filter((name) => pgpRanked.includes(name));
  const draggedInSince = pgpRanked.filter((name) => !snapshotSet.has(name));
  pgpRanked = [...stillPresent, ...draggedInSince];
  pgpSetDirty();
  pgpRenderAll();
});

// Cut/Paste (Ranked panel only) -- see pgpClipboard's own top-of-file comment for the real
// workflow this solves. Cut needs at least one ranked mod selected; Paste needs the clipboard
// non-empty AND exactly one ranked mod selected (the destination anchor) -- both buttons' own
// enabled state is kept current by pgpUpdateCutPasteButtons(), called from pgpRenderAll.
$g('pgpatcherRankedCutBtn').addEventListener('click', () => {
  const cutNames = pgpRanked.filter((name) => pgpSelected.has(pgpKey('ranked', name)));
  if (cutNames.length === 0) return;
  pgpClipboard = cutNames;
  pgpRanked = pgpRanked.filter((name) => !pgpSelected.has(pgpKey('ranked', name)));
  for (const name of cutNames) pgpSelected.delete(pgpKey('ranked', name));
  pgpSetDirty();
  pgpRenderAll();
});
$g('pgpatcherRankedPasteBtn').addEventListener('click', () => {
  const selectedRanked = pgpRanked.filter((name) => pgpSelected.has(pgpKey('ranked', name)));
  if (pgpClipboard.length === 0 || selectedRanked.length !== 1) return;
  const anchor = selectedRanked[0];
  const anchorIdx = pgpRanked.indexOf(anchor);
  pgpRanked.splice(anchorIdx, 0, ...pgpClipboard);
  // Select what was just pasted, not the anchor -- confirms at a glance where it actually landed.
  pgpSelected.clear();
  for (const name of pgpClipboard) pgpSelected.add(pgpKey('ranked', name));
  pgpLastClicked = { panel: 'ranked', name: pgpClipboard[pgpClipboard.length - 1] };
  pgpClipboard = [];
  pgpSetDirty();
  pgpRenderAll();
});
function pgpUpdateCutPasteButtons() {
  const selectedRankedCount = pgpRanked.filter((name) => pgpSelected.has(pgpKey('ranked', name))).length;
  const cutBtn = $g('pgpatcherRankedCutBtn');
  const pasteBtn = $g('pgpatcherRankedPasteBtn');
  // Only one of the two is ever relevant at a time (queue: pgpatcher-cut-paste-toggle): once
  // something's cut, Cut has nothing left to do until it's pasted somewhere, and showing it next to
  // Paste is just noise -- the whole rest of the workflow from here is "pick a destination, Paste."
  // Toggled by clipboard state alone, not selection -- Cut stays the visible slot the whole time
  // nothing's cut, Paste stays the visible slot the whole time something is, regardless of what's
  // currently selected (that only ever affects each button's OWN disabled state below).
  const hasClipboard = pgpClipboard.length > 0;
  cutBtn.classList.toggle('hidden', hasClipboard);
  pasteBtn.classList.toggle('hidden', !hasClipboard);
  cutBtn.disabled = selectedRankedCount === 0;
  pasteBtn.disabled = pgpClipboard.length === 0 || selectedRankedCount !== 1;
  // U+2398 (Unicode's own "PASTE SYMBOL") rather than the clipboard emoji -- confirmed live
  // (queue: pgpatcher-cut-paste-toggle) the emoji renders as a bold, full-color glyph next to Cut's
  // thin monochrome scissors, reading as a mismatched pair; this one matches Cut's weight and style.
  // Static label, no dynamic mod count (director's own correction, live) -- just "Paste".
  pasteBtn.innerHTML = '&#9112; Paste';
}

// CSV export -- director's own ask: people compare load orders with each other, so a plain rank/
// name/shader dump is genuinely useful outside the app, not just a nice-to-have. Same rank numbers
// and order the panel is CURRENTLY showing (checked-first, per pgpRankedDisplayOrder) -- exporting
// what's on screen, not the raw save order underneath it, is what actually matches what someone is
// looking at when they hit the button.
function pgpCsvField(value) {
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
$g('pgpatcherRankedExportBtn').addEventListener('click', () => {
  const displayNames = pgpRankedDisplayOrder(pgpRanked);
  const rows = [['Rank', 'Mod', 'Shader']];
  displayNames.forEach((name, idx) => {
    rows.push([idx + 1, name, pgpShaderLabel(name)]);
  });
  const csv = rows.map((row) => row.map(pgpCsvField).join(',')).join('\r\n') + '\r\n';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: `pgpatcher-ranked-mods-${stamp}.csv` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
});

// ModruleSync export (director's own ask, 2026-09-06) -- ModruleSync is a static, zero-backend page
// with no way to know which of a user's mods actually have real meshes/shaders (that data only ever
// exists inside a real PGPatcher/pgtools scan, which this editor already just ran). Its own New Mods
// panel was showing literally every unmatched mod as a drag candidate, the vast majority of which can
// never take a real priority at all. Rather than a name-based heuristic on ModruleSync's own side
// (unreliable both ways -- misses real PBR mods with generic names, catches unrelated ones with "PBR"
// in the name), this hands ModruleSync the REAL, already-known answer: same modrules.json shape, plus
// one extra `patchable` field per mod. match-engine.js reads this field when present and silently
// drops a non-patchable, unmatched mod from the New Mods bucket instead of listing it; a plain
// vanilla modrules.json (no `patchable` field) falls back to today's unfiltered behavior, so this
// stays fully optional.
//
// `patchable` here deliberately uses pgpHasAnyRealShader, NOT the hasMeshes-or-any-shader rule
// pgpDeriveRankedUnranked's own fresh-setup filter uses (tightened 2026-09-06, director's own live
// finding). That broader rule is correct for the Editor's own Ranked/Unranked split -- it mirrors
// real PGPatcher's ModSortDialog inclusion rule exactly. But ModruleSync only reads this field to
// decide "is this worth surfacing as a New Mods candidate at all", and hasMeshes alone is too broad
// for that: any mod with custom NPCs/followers has facegen .nif files, which sets hasMeshes true even
// with zero PBR/Complex Material/Parallax work. Confirmed live: a 946-facegen-.nif mod with no real
// shader work was cluttering ModruleSync's New Mods panel purely off hasMeshes. Requiring a real
// shader classification here is a different, narrower question than the Editor's own display rule --
// do not unify these two.
// Priority here is computed the SAME way /save's own real formula does (itemCount - enabled-first
// index) -- not read back off disk -- so this reflects the CURRENT in-memory session even before a
// Save.
//
// Moved (2026-09-06, director's own call) from its own standalone Ranked-panel toolbar button into
// the Save & Import... flow below -- that modal already explains ModruleSync and walks the user
// through the merge, so generating the file there (where the "Import" concept already lives) reads
// more coherently than a separate, easy-to-miss export button elsewhere on the screen.
function pgpDownloadForModruleSync() {
  const isEnabledFor = (name) => !!pgpEnabled.get(name);
  const itemCount = pgpRanked.length + pgpUnranked.length;
  const enabledFirstOrder = pgpRanked.filter(isEnabledFor).concat(pgpRanked.filter((n) => !isEnabledFor(n)));
  const priorityByName = new Map();
  enabledFirstOrder.forEach((name, i) => {
    priorityByName.set(name, isEnabledFor(name) ? itemCount - i : -1);
  });

  const out = {};
  pgpModsByName.forEach((mod, name) => {
    const patchable = pgpHasAnyRealShader(mod);
    out[name] = {
      priority: priorityByName.has(name) ? priorityByName.get(name) : -1,
      enabled: isEnabledFor(name),
      meshesignored: !!mod.areMeshesIgnored,
      patchable,
    };
  });
  const json = JSON.stringify(out, null, 2);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: `modrulesync-input-${stamp}.json` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// ---------- Footer actions (steps 3 & 4) ----------

// Director's own real complaint: leaving the editor (Home, then back) lands right back on the
// editor screen -- this app never re-fetches on re-entry, so that's expected -- but there was no
// way to actually back OUT of it without either a full "Reload from PGPatcher" (a real multi-minute
// re-scan) or committing to Save/Build. This just resets to the Idle landing screen, no network
// call, same dirty-changes confirm Reload already has.
//
// showConfirmModal (work-through-app.js, #wtConfirmModal) instead of the native confirm() -- director's
// own correction, 2026-08-19: a plain browser confirm() dialog reads jarringly out of theme. This
// reuses the same shared, already-themed confirm modal every other tool in this project already
// uses for exactly this "are you sure" pattern, rather than inventing a PGPatcher-only one.
function pgpResetToIdle() {
  // Mid-operation guard ("coming back from another tool starts clean", 2026-09-17): a load/build/
  // deploy-all still genuinely running (pgpLoadEventSource/pgpBuildEventSource/
  // pgpDeployAllPollInterval) must keep running in view when the user comes back -- this used to
  // defensively close all three unconditionally on the assumption none would ever really still be
  // open here ("if one somehow survived"), but this function is called from the exact same
  // "arriving from a different top-level area" entry point every other tool's own reset-on-entry is
  // (shell.js's navigateToArea), which every one of THOSE turned out to be reachable mid-operation
  // through -- there's no reason this tool is architecturally different. A finished/failed run
  // always closes its own stream/poll, so this never blocks a genuinely-finished one.
  if (pgpLoadEventSource || pgpBuildEventSource || pgpDeployAllPollInterval) return;
  pgpModsByName = new Map();
  pgpRanked = [];
  pgpUnranked = [];
  pgpOriginalRankedOrder = [];
  pgpOriginalModsByName = new Map();
  pgpOriginalUnranked = [];
  pgpOriginalEnabled = new Map();
  pgpSelected.clear();
  pgpLastClicked = null;
  pgpEnabled = new Map();
  pgpDirty = false;
  pgpHideError();
  $g('pgpatcherImportToast').classList.add('hidden');
  $g('pgpatcherNotConfigured').classList.add('hidden');
  $g('pgpatcherModeLabel').classList.add('hidden');
  $g('pgpatcherEditor').classList.add('hidden');
  $g('pgpatcherBuilding').classList.add('hidden');
  $g('pgpatcherIdle').classList.remove('hidden');
  $g('pgpatcherLoadBtn').disabled = false; // defensive -- Idle is back, so Load must be clickable again
}

$g('pgpatcherStartOverBtn').addEventListener('click', async () => {
  if (pgpDirty && !(await showConfirmModal('You have unsaved changes that will be lost. Start over anyway?'))) return;
  pgpResetToIdle();
});

// Revert Changes (queue: pgpatcher-revert-changes) -- repurposes what used to be a full re-scan
// ("Reset" -> pgpatcherLoad(), a real multi-minute PGPatcher/Vortex re-scan) into the cheap thing the
// director actually wants: put the panel back to exactly how it looked right after THIS session's own
// load, from the snapshots pgpHandleLoadEvent captured at that moment -- no network call at all. A
// genuine re-scan (mods changed in Vortex since opening) still needs "Start over": clicking Load again
// is a real fresh scan by definition, so that capability isn't lost, just reached a different way.
function pgpRevertChanges() {
  pgpModsByName = structuredClone(pgpOriginalModsByName);
  pgpRanked = [...pgpOriginalRankedOrder];
  pgpUnranked = [...pgpOriginalUnranked];
  pgpEnabled = structuredClone(pgpOriginalEnabled);
  pgpSelected.clear();
  pgpLastClicked = null;
  pgpClipboard = [];
  pgpDirty = false;
  pgpSetStatus('no changes yet');
  pgpRenderAll();
}

$g('pgpatcherReloadBtn').addEventListener('click', async () => {
  if (pgpDirty && !(await showConfirmModal('Revert to how this was when you loaded it? Unsaved changes will be lost.'))) return;
  pgpRevertChanges();
});

window.pgpResetToIdle = pgpResetToIdle;

async function pgpatcherSaveOrder() {
  pgpHideError();
  try {
    const result = await pgpatcherApi('POST', '/api/pgpatcher/save', {
      order: pgpRanked,
      unranked: pgpUnranked,
      enabled: Object.fromEntries(pgpEnabled),
      // Every mod THIS load's own pgtools scan reported, meshless ones included -- pgpModsByName is
      // never filtered (pgpDeriveRankedUnranked only filters what gets DISPLAYED in Ranked/New Mods).
      // Lets /save seed a real placeholder entry for every mod real PGPatcher would also know about
      // but this editor doesn't show, straight from data this session already has -- no separate live
      // Vortex call needed on the backend.
      allModNames: [...pgpModsByName.keys()],
      ...pgpModeBody(),
    });
    if (result.cancelled) return false; // the folder picker was closed -- nothing written
    pgpRememberPickedFolder(result.pickedDir);
    pgpDirty = false;
    pgpSetStatus(pgpIsPglite() ? 'saved' : `saved — backed up to ${result.backupPath}`);
    return true;
  } catch (e) {
    if (pgpIsPglite()) {
      pgpRememberPickedFolder(e.body && e.body.pickedDir);
      pgpSetStatus("⚠️ Couldn't save to your PGLite folder. Check it in Settings.", (e.body && e.body.error) || e.message);
    } else {
      pgpShowError(e);
    }
    return false;
  }
}

// Settings loads once per page, so a folder picked from here has to reach its field, or the next Settings save would
// blank it again.
function pgpRememberPickedFolder(dir) {
  if (dir) $g('settingsPgliteDirInput').value = dir;
}

// ---------- Save & Import via ModruleSync (design/mockup-pgpatcher-modrulesync-import.html) ----------
// The standalone Save button now offers a 3-way choice instead of saving immediately. This does NOT
// touch pgpatcherBuildBtn's own save-then-build flow above/below -- that keeps calling
// pgpatcherSaveOrder() directly, unchanged.
function pgpShowSaveChoiceModal() { $g('pgpatcherSaveChoiceModal').classList.remove('hidden'); }
function pgpHideSaveChoiceModal() { $g('pgpatcherSaveChoiceModal').classList.add('hidden'); }
function pgpShowModruleSyncModal() { $g('pgpatcherModruleSyncModal').classList.remove('hidden'); }
function pgpHideModruleSyncModal() { $g('pgpatcherModruleSyncModal').classList.add('hidden'); }

$g('pgpatcherSaveBtn').addEventListener('click', pgpShowSaveChoiceModal);

$g('pgpatcherSaveChoiceCancelBtn').addEventListener('click', pgpHideSaveChoiceModal);

$g('pgpatcherSaveChoiceSaveBtn').addEventListener('click', async () => {
  const btn = $g('pgpatcherSaveChoiceSaveBtn');
  btn.disabled = true;
  await pgpatcherSaveOrder();
  btn.disabled = false;
  pgpHideSaveChoiceModal();
});

$g('pgpatcherSaveChoiceImportBtn').addEventListener('click', async () => {
  const btn = $g('pgpatcherSaveChoiceImportBtn');
  btn.disabled = true;
  const saved = await pgpatcherSaveOrder();
  btn.disabled = false;
  if (!saved) {
    // pgpatcherSaveOrder already said why (PGPatcher mode stays on the choice modal, as before). PGLite's warning
    // is on the footer line behind it, so the modal closes to show it.
    if (pgpIsPglite()) pgpHideSaveChoiceModal();
    return;
  }
  // Save & Import... saves the real modrules.json AND downloads the ModruleSync-ready file in one
  // step (director's own call, 2026-09-06) -- this modal already explains ModruleSync and walks the
  // user through the merge, so this is where generating that file belongs now, not a separate
  // standalone button elsewhere on the screen.
  pgpDownloadForModruleSync();
  pgpHideSaveChoiceModal();
  pgpShowModruleSyncModal();
});

$g('pgpatcherModruleSyncCloseBtn').addEventListener('click', pgpHideModruleSyncModal);

// Applies an imported modrules.json's own priorities onto the CURRENT session -- only `priority`
// travels (this spec's own "only priority travels" rule); `enabled` is left exactly as this session
// already has it, same "sticky" behavior /save itself already applies. A name with no entry in the
// imported file is left completely untouched. Re-derives Ranked/New with the SAME shared filter
// pgpHandleLoadEvent's own /load path uses (pgpDeriveRankedUnranked above), so the two can never
// silently drift apart.
function pgpApplyImportedModrules(modrules, filename) {
  let matched = 0;
  for (const [name, mod] of pgpModsByName) {
    const imported = modrules[name];
    if (!imported || typeof imported.priority !== 'number') continue;
    mod.priority = imported.priority;
    // Director's own explicit call (2026-09-06): a mod that receives a REAL priority from the merge
    // should also come in checked, not just ranked. Reading `imported.enabled` wouldn't actually
    // achieve that -- ModruleSync's own buildFinalRules never changes `enabled`, only `priority`, so
    // that field is just a pass-through of whatever the end-user's OWN file already had; it carries
    // no signal about whether this is a genuine author match. `priority !== -1` IS that real signal --
    // gated so an unmatched entry (reset to -1 by the merge, same as before this change) is never
    // force-enabled.
    if (imported.priority !== -1) pgpEnabled.set(name, true);
    matched += 1;
  }
  const derived = pgpDeriveRankedUnranked([...pgpModsByName.values()], false, pgpShowShapeDataOnly);
  pgpRanked = derived.ranked;
  pgpUnranked = derived.unranked;
  pgpDirty = true;
  pgpSetStatus('unsaved changes (imported, not yet saved)');
  pgpRenderAll();

  const box = $g('pgpatcherImportToast');
  box.innerHTML = '';
  box.appendChild(el('div', { class: 'callout__title' },
    `🎉 Successfully imported ${filename} (${pgpRanked.length} ranked, ${pgpUnranked.length} new/unranked)!`));
  box.appendChild(el('p', {}, 'Take a quick look below, then click Save (Apply) to lock it into modrules.json.'));
  box.classList.remove('hidden');

  return matched;
}

$g('pgpatcherModruleSyncImportBtn').addEventListener('click', async () => {
  const btn = $g('pgpatcherModruleSyncImportBtn');
  btn.disabled = true;
  try {
    const result = await pgpatcherApi('POST', '/api/pgpatcher/import-modrules', {});
    if (result.cancelled) return; // user closed the native file picker -- stay on this modal
    // path is a full OS path (e.g. "D:\Downloads\modrules-merged.json") -- show just the filename,
    // matching the mockup's own screen-3 toast wording.
    const filename = result.path.split(/[\\/]/).pop();
    pgpApplyImportedModrules(result.modrules, filename);
    pgpHideModruleSyncModal();
  } catch (e) {
    pgpShowError(e);
  } finally {
    btn.disabled = false;
  }
});

$g('pgpatcherBuildBtn').addEventListener('click', async () => {
  const btn = $g('pgpatcherBuildBtn');
  btn.disabled = true;
  const saved = await pgpatcherSaveOrder();
  btn.disabled = false; // the button lives on the editor screen, about to be hidden either way --
                         // re-enabled now so it's back to normal whenever the editor next shows again
                         // (only on a failed build -- a successful one starts a fresh session instead
                         // of returning here), not left disabled from this click.
  if (!saved) return;
  await pgpatcherBuild();
});

$g('pgpatcherCancelBuildBtn').addEventListener('click', pgpatcherCancelBuild);
// A completed build isn't something to go "back" from -- the mod list Vortex reports could easily
// have changed since (re-enabling mods for Deploy, etc.), so this starts a genuinely fresh session
// (same reset pgpatcherStartOverBtn uses) rather than reopening the now-stale editor state
// (director's own call, 2026-08-20).
$g('pgpatcherBuildingBackToEditorBtn').addEventListener('click', () => {
  pgpResetToIdle();
});
// The failure state's own "back" button -- deliberately NOT pgpResetToIdle() like the success
// button above. Nothing in Vortex changed as a result of a build that never finished, so the
// Ranked/New Mods state the director was just working on is still perfectly valid; this just
// re-shows it, the same way a failed build always used to (just gated behind an explicit click now
// instead of happening automatically underneath the error banner -- see pgpHandleBuildEvent's own
// error branch).
$g('pgpatcherBuildingFailureBackBtn').addEventListener('click', () => {
  $g('pgpatcherBuilding').classList.add('hidden');
  $g('pgpatcherEditor').classList.remove('hidden');
});
$g('pgpatcherDeployBtn').addEventListener('click', () => pgpDeployAll());

// Congrats-screen CSV export (director's own ask, 2026-09-06, prompts/handoff-latest.md's own
// scoping writeup) -- a mod author reviewing the final sort order in a spreadsheet needs BOTH the
// raw modrules.json key (frequently an unreadable Nexus-derived folder name) and Vortex's own
// friendly "common name" for it. Reads `friendlyName` straight off pgpModsByName -- already attached
// by /load itself (server-side, once, at load time), so this needs no extra live Vortex call of its
// own. Same Blob-download shape pgpatcherRankedExportBtn already uses just above. `pgpRanked` here is
// the TRUE saved priority order (top = highest/winning), not pgpRankedDisplayOrder's own checked-
// first visual regrouping -- a spreadsheet reference for "what actually won" should reflect
// modrules.json itself, not this editor's own display convenience.
$g('pgpatcherBuildingExportCsvBtn').addEventListener('click', () => {
  const total = pgpRanked.length;
  const rows = [['Priority', 'Common Name', 'File Name']];
  pgpRanked.forEach((name, idx) => {
    const mod = pgpModsByName.get(name);
    rows.push([total - idx, (mod && mod.friendlyName) || '', name]);
  });
  const csv = rows.map((row) => row.map(pgpCsvField).join(',')).join('\r\n') + '\r\n';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: `pgpatcher-priority-order-${stamp}.csv` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
});

// ---------- Idle screen ----------
$g('pgpatcherLoadBtn').addEventListener('click', pgpatcherLoad);
$g('pgpatcherModePgpatcherBtn').addEventListener('click', () => pgpChooseMode('pgpatcher'));
$g('pgpatcherModePgliteBtn').addEventListener('click', () => pgpChooseMode('pglite'));
pgpRestoreMode();
$g('pgpatcherCancelLoadBtn').addEventListener('click', pgpatcherCancelLoad);
$g('pgpatcherGoToSettings').addEventListener('click', (e) => {
  e.preventDefault();
  navigateToArea('settings');
  if (typeof showSettingsCategory === 'function') showSettingsCategory('pgpatcher');
});

// Landing state: idle, with an explicit "Read mod data" button -- see this file's own header
// comment for why this isn't an automatic fetch on area-open.
$g('pgpatcherIdle').classList.remove('hidden');
