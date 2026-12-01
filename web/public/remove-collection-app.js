'use strict';
// Safe Collection Removal ("The Quartermaster") -- front end. All real logic lives server-side in
// lib/remove-collection-runner.js; this file only renders what the API returns and echoes the
// user's own selections back on Apply. Reference mockup: design/vortex-remove-collection-mockup.html.

function $rc(id) { return document.getElementById(id); }
function escHtmlRc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function rcApi(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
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

function rcShowCriticalError(elId, message) {
  const el = $rc(elId);
  el.innerHTML = `<div class="callout__title">🛑 Couldn't do that</div><p>${escHtmlRc(message)}</p>`;
  el.classList.remove('hidden');
}
function rcHideCriticalError(elId) {
  $rc(elId).classList.add('hidden');
  $rc(elId).innerHTML = '';
}

// Same shared-modal error handling every other Vortex-gated tool in this app already uses
// (isServerUnreachableError/showServerUnreachableError/showVortexRunningModal/
// showBridgeUnavailableModal -- defined in shell.js, loaded before this file).
function rcHandleError(e, elId, retryFn) {
  if (window.isServerUnreachableError && window.isServerUnreachableError(e)) {
    window.showServerUnreachableError(retryFn || (() => {}));
    return;
  }
  if (e.status === 409 && e.body?.error === 'bridge-unavailable') {
    window.showBridgeUnavailableModal(retryFn || (() => {}));
    return;
  }
  rcShowCriticalError(elId, e.message);
}

let rcCollections = [];
let rcCurrentReview = null; // { collectionModId, collectionName, shared: [...], only: [...] }
let rcSelection = { shared: new Set(), only: new Set() }; // keys of the mods checked to remove

// ---- Stepper (2026-09-01) -- mirrored directly from Update Collection v2's own ucv2Steps/
// ucv2RenderStepper (web/public/update-collection-v2-app.js), not a second implementation. Fixed
// 3-pill list (no conditional steps the way Update Collection's Removed/Optional Installs pills are) --
// Review, the live removal progress, and the final result all fold into the "Remove" pill's own
// active state throughout, same reasoning ucv2ScreenStep's own header comment documents for Apply
// Progress + Apply Result staying pinned to "Apply" (no separate pill would otherwise get stuck
// reading "in progress" once the removal has actually finished, since there's no 4th step to mark it
// "done" relative to).
function rcSteps() { return ['Pick a collection', 'Review', 'Remove']; }
function rcRenderStepper(activeIdx) {
  const steps = rcSteps();
  $rc('rcStepper').innerHTML = steps.map((label, i) => {
    const cls = i < activeIdx ? 'done' : i === activeIdx ? 'active' : '';
    const num = i < activeIdx ? '✓' : String(i + 1);
    return `<div class="merge-step ${cls}"><b>${num}</b>${label}</div>`;
  }).join('');
}
// rcScreen1 is visible by default (no "hidden" class in the markup) and nothing else calls
// rcGoScreen('rcScreen1') on a first visit -- same real gap ucv2RenderStepper(0)'s own header comment
// documents -- so step 1 needs its own explicit initial render here or it never shows as active until
// the user starts a review.
rcRenderStepper(0);
// True once rcRemoveCollection's own POST has actually started a real removal server-side (the
// "Remove" step, index 2) -- false while rcScreen2 is showing the Review sub-section (index 1). Reset
// on every fresh rcOpenReview so re-entering a review after a prior removal doesn't stay pinned at
// step 3. rcScreen2 itself hosts all three of Review/Progress/Result as sub-sections (no separate
// screen ids the way Update Collection v2 has for Apply Progress/Apply Result), so this flag is what
// actually distinguishes "Review" from "Remove" for the stepper -- the screen id alone can't.
let rcRemovalPhaseActive = false;

// ---- Screen 1: pick a collection ----

function rcRenderCollections() {
  const grid = $rc('rcCollectionGrid');
  const empty = $rc('rcEmpty');
  if (rcCollections.length === 0) {
    grid.innerHTML = '';
    empty.textContent = 'No installed collections found yet. Add one through Vortex first (Mods → Get More → Collections), then come back here.';
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  grid.innerHTML = rcCollections.map((c) => {
    // Rev badge (2026-08-29, director's own direct ask) -- same "checked = /check-updates has run"
    // convention and markup as Update Collection v2's own ucv2RenderCollections badge, just against
    // this screen's own collections list.
    const badge = c.installedRevision !== undefined
      ? `<span class="ucv2-card__badge">Rev ${escHtmlRc(c.installedRevision ?? '?')}</span>`
      : '';
    return `<div class="ucv2-card">
    <div class="ucv2-card__image" style="background:linear-gradient(135deg,var(--surface-2),var(--bg))">
      ${c.pictureUrl ? `<img src="${escHtmlRc(c.pictureUrl)}" alt="">` : ''}
      <div class="ucv2-card__scrim"></div>
      ${badge}
      <div class="ucv2-card__body">
        <div class="ucv2-card__title">${escHtmlRc(c.name)}</div>
        <div class="ucv2-card__author">by ${escHtmlRc(c.author || 'unknown')}</div>
        <div class="ucv2-card__meta"><span>${c.modCount} mods</span></div>
      </div>
    </div>
    <div class="ucv2-card__actions">
      <button class="btn btn--danger btn--small" data-rc-open-review data-mod-id="${escHtmlRc(c.modId)}" style="width:100%">Remove collection</button>
    </div>
  </div>`;
  }).join('');
  // One listener on the grid instead of an inline onclick per button: the collection id is outside text and must never
  // be part of script. Wired once; the grid element stays for the life of the page.
  if (!grid.dataset.actionsWired) {
    grid.dataset.actionsWired = '1';
    grid.addEventListener('click', (ev) => {
      const btn = ev.target.closest && ev.target.closest('button[data-rc-open-review]');
      if (btn && !btn.disabled && grid.contains(btn)) rcOpenReview(btn.dataset.modId);
    });
  }
}

// Same server-side-cache polling pattern as Update Collection v2's own ucv2LoadCollections -- the
// collections grid (images/metadata) is populated automatically once at server startup; if this loads
// before that finishes (a real race right after the server starts), the response says so
// (`refreshing: true`) and this keeps the loading state up and polls again shortly, rather than
// showing a blank/stale grid.
let rcCollectionsPollTimer = null;
function rcStopCollectionsPolling() {
  if (rcCollectionsPollTimer) { clearTimeout(rcCollectionsPollTimer); rcCollectionsPollTimer = null; }
}

async function rcLoadCollections() {
  rcHideCriticalError('rcCriticalError');
  rcStopCollectionsPolling();
  $rc('rcLoading').classList.remove('hidden');
  try {
    const data = await rcApi('GET', '/api/remove-collection/collections');
    rcCollections = data.collections;
    rcRenderCollections();
    if (data.refreshing) {
      rcCollectionsPollTimer = setTimeout(rcLoadCollections, 2000);
    } else {
      $rc('rcLoading').classList.add('hidden');
    }
  } catch (e) {
    $rc('rcLoading').classList.add('hidden');
    rcHandleError(e, 'rcCriticalError', rcLoadCollections);
  }
}
window.rcLoadCollections = rcLoadCollections;

// Same "fires once each time arriving from a DIFFERENT area" reset pattern (2026-08-27,
// merge-entry-reset) -- resets rcCurrentReview and rcSelection back to their defaults, goes back to
// Screen 1, and re-loads the collections list fresh. Reuses rcCancelReview's own reset logic plus the
// collections reload it already does.
function rcResetOnEntry() {
  rcCancelReview();
}
window.rcResetOnEntry = rcResetOnEntry;

// ---- Screen 2: review shared mods, then remove ----

// .name-row (2026-09-01) -- the shared "Bordered name row" class DESIGN.md's own "Consolidating the
// checkbox-selection variants" section documents, replacing this tool's former .rc-mod-row. Mirrors
// design/vortex-bordered-row-mockup.html's own canonical markup exactly (label IS the row -- checkbox,
// name/meta block, spacer, trailing badge, all directly inside one clickable <label>), not the old
// div-wrapping-a-label shape. See that mockup's own file for why: DESIGN.md's original plan named
// TWO call sites to consolidate (.merge-chk-row alongside this one), but Merge Plugins' own Step 0
// collection picker had already independently migrated to the .coll-card/.picker-grid pattern by the
// time this was actually built -- .merge-chk-row was dead CSS with zero real call sites left, removed
// rather than "repointed." This is the one real, live consolidation.
function rcModRowHtml(m, group) {
  const checked = rcSelection[group].has(m.key);
  const badge = m.shared
    ? `<div class="spacer"></div><span class="badge badge--warning">required by ${m.usedBy.length} other${m.usedBy.length === 1 ? '' : 's'}</span>`
    : '';
  return `<label class="name-row${checked ? ' on' : ''}">
    <input type="checkbox" data-group="${group}" data-key="${escHtmlRc(m.key)}" ${checked ? 'checked' : ''}>
    <div>
      <div class="nm">${escHtmlRc(m.name)}</div>
      <div class="sub2">${escHtmlRc(m.version || '')}${m.shared ? ` &middot; also required by: ${escHtmlRc(m.usedBy.join(', '))}` : ''}</div>
    </div>
    ${badge}
  </label>`;
}

function rcUpdateCounts() {
  const r = rcCurrentReview;
  $rc('rcSharedCount').textContent = `${rcSelection.shared.size} of ${r.shared.length} selected to remove`;
  $rc('rcOnlyCount').textContent = `${rcSelection.only.size} of ${r.only.length} selected to remove`;
}

// Set a single checkbox's checked state, keep rcSelection and the row's ".on" accent
// (.name-row's own state class -- see design/vortex-bordered-row-mockup.html) in sync.
function rcSetRowChecked(cb, checked) {
  cb.checked = checked;
  const group = cb.dataset.group;
  if (checked) rcSelection[group].add(cb.dataset.key); else rcSelection[group].delete(cb.dataset.key);
  const row = cb.closest('.name-row');
  if (row) row.classList.toggle('on', checked);
}

// Per-group last-clicked checkbox, for shift-click range select (DESIGN.md's "Selectable lists"
// core pattern -- "click one, shift-click another, toggle everything between").
let rcLastClicked = { shared: null, only: null };

function rcWireCheckboxes() {
  document.querySelectorAll('#rcSharedList input[data-group], #rcOnlyList input[data-group]').forEach((cb) => {
    cb.addEventListener('click', (e) => {
      const group = cb.dataset.group;
      if (e.shiftKey && rcLastClicked[group]) {
        const all = Array.from(document.querySelectorAll(`input[data-group="${group}"]`));
        const from = all.indexOf(rcLastClicked[group]);
        const to = all.indexOf(cb);
        if (from !== -1 && to !== -1) {
          const [lo, hi] = from < to ? [from, to] : [to, from];
          for (let i = lo; i <= hi; i += 1) rcSetRowChecked(all[i], cb.checked);
        }
      } else {
        rcSetRowChecked(cb, cb.checked);
      }
      rcLastClicked[group] = cb;
      rcUpdateCounts();
    });
  });
}

function rcRenderReviewScreen() {
  const r = rcCurrentReview;
  $rc('rcReviewTitle').textContent = `Remove "${r.collectionName}"?`;
  $rc('rcReviewLead').textContent = `This collection has ${r.modCount} mod${r.modCount === 1 ? '' : 's'}. `
    + `${r.shared.length} of ${r.shared.length === 1 ? 'it is' : 'them are'} required by another installed collection too -- review below before anything is removed.`;
  $rc('rcReviewLead').classList.remove('hidden');
  $rc('rcDeleteArchivesRow').classList.remove('hidden');

  const hasShared = r.shared.length > 0;
  $rc('rcUnverifiedWarning').classList.toggle('hidden', !(hasShared && r.otherCollectionsUnverified));
  $rc('rcSharedWarning').classList.toggle('hidden', !hasShared);
  if (hasShared) {
    $rc('rcSharedWarningTitle').textContent = `⚠️ ${r.shared.length} of these mods ${r.shared.length === 1 ? 'is' : 'are'} required by multiple collections`;
  }
  $rc('rcSharedSection').classList.toggle('hidden', !hasShared);
  $rc('rcOnlySection').classList.toggle('hidden', r.only.length === 0);

  $rc('rcSharedList').innerHTML = r.shared.map((m) => rcModRowHtml(m, 'shared')).join('');
  $rc('rcOnlyList').innerHTML = r.only.map((m) => rcModRowHtml(m, 'only')).join('');
  rcWireCheckboxes();
  rcUpdateCounts();

  $rc('rcDeleteArchivesCheckbox').checked = false;
  $rc('rcApplyResult').classList.add('hidden');
  $rc('rcApplyResult').innerHTML = '';
  const removeBtn = $rc('rcRemoveBtn');
  removeBtn.classList.remove('hidden');
  removeBtn.disabled = false;
  removeBtn.textContent = 'Remove collection →';
  // "Back", not "Cancel" (2026-09-01, DESIGN.md's own decided rule: Cancel is only right when going
  // back is genuinely impossible -- nothing destructive has happened yet at this point, rcCancelReview
  // just returns to Screen 1, same shape Update Collection v2's own ucv2CancelReview already got
  // renamed for). rcRenderApplyResult below still correctly sets this to "Back to collections" once a
  // real removal has actually run.
  $rc('rcCancelBtn').textContent = 'Back';
}

async function rcOpenReview(modId) {
  rcRemovalPhaseActive = false;
  rcRetryId = null;
  $rc('rcRetryBtn').classList.add('hidden');
  rcGoScreen('rcScreen2');
  rcHideCriticalError('rcCriticalError2');
  // The heading and sentence sit outside the part hidden while loading: never leave the last result's there.
  $rc('rcReviewTitle').textContent = '';
  $rc('rcReviewLead').textContent = '';
  $rc('rcReviewBody').classList.add('hidden');
  $rc('rcLoading2').classList.remove('hidden');
  try {
    const review = await rcApi('POST', '/api/remove-collection/review', { collectionModId: modId });
    rcCurrentReview = review;
    // Only-required mods default checked (safe to remove); shared mods default UNCHECKED (kept safe)
    // -- the real gap this tool closes over Vortex's own flat "Remove mods" checkbox.
    rcSelection = { shared: new Set(), only: new Set(review.only.map((m) => m.key)) };
    rcRenderReviewScreen();
    $rc('rcReviewBody').classList.remove('hidden');
  } catch (e) {
    rcGoScreen('rcScreen1');
    rcHandleError(e, 'rcCriticalError', () => rcOpenReview(modId));
  } finally {
    $rc('rcLoading2').classList.add('hidden');
  }
}
window.rcOpenReview = rcOpenReview;

function rcGoScreen(id) {
  $rc('rcScreen1').classList.toggle('hidden', id !== 'rcScreen1');
  $rc('rcScreen2').classList.toggle('hidden', id !== 'rcScreen2');
  rcRenderStepper(id === 'rcScreen1' ? 0 : (rcRemovalPhaseActive ? 2 : 1));
  window.scrollTo(0, 0);
}

function rcWireSelectionBar(prefix, group) {
  $rc(`${prefix}SelectAll`).addEventListener('click', () => {
    document.querySelectorAll(`input[data-group="${group}"]`).forEach((cb) => rcSetRowChecked(cb, true));
    rcUpdateCounts();
  });
  $rc(`${prefix}Clear`).addEventListener('click', () => {
    document.querySelectorAll(`input[data-group="${group}"]`).forEach((cb) => rcSetRowChecked(cb, false));
    rcUpdateCounts();
  });
  $rc(`${prefix}Invert`).addEventListener('click', () => {
    document.querySelectorAll(`input[data-group="${group}"]`).forEach((cb) => rcSetRowChecked(cb, !cb.checked));
    rcUpdateCounts();
  });
}
rcWireSelectionBar('rcShared', 'shared');
rcWireSelectionBar('rcOnly', 'only');

// Why a removed mod's download was left in place (lib/removed-mod-downloads.js).
const RC_DOWNLOAD_KEPT = {
  'in-use': 'Download kept: another mod or collection uses it.',
  unproven: 'Download kept: could not confirm it belongs to this mod.',
  unchecked: 'Download kept: could not check if anything else uses it.',
};

// The parts of the screen that ask the question. They go once there is a result.
const RC_QUESTION_IDS = ['rcReviewLead', 'rcUnverifiedWarning', 'rcSharedWarning', 'rcDeleteArchivesRow', 'rcSharedSection', 'rcOnlySection'];

const rcCount = (n, one, many) => (n === 1 ? one : many.replace('{n}', n));

// The result box and the folded lists. A problem box names every problem first; what worked is folded away.
// A download kept on purpose is a note beside its mod, never a problem.
function rcResultHtml(result) {
  const removed = result.modResults.filter((r) => r.ok === true);
  const modFails = result.modResults.filter((r) => r.ok === false);
  const files = result.deletedArchiveResults || [];
  const filesDeleted = files.filter((r) => r.ok !== false);
  const fileFails = files.filter((r) => r.ok === false);
  const allOk = result.ok && modFails.length === 0 && fileFails.length === 0;
  const removedLine = removed.length ? rcCount(removed.length, '1 mod was removed.', '{n} mods were removed.') : '';

  let title;
  const lines = [];
  if (allOk) {
    title = `🎉 "${result.collectionName}" removed`;
  } else {
    if (modFails.length) title = rcCount(modFails.length, '⚠️ 1 mod was not removed', '⚠️ {n} mods were not removed');
    else if (!result.ok) title = '⚠️ Vortex could not remove this collection';
    else title = rcCount(fileFails.length, '⚠️ 1 download file was not deleted', '⚠️ {n} download files were not deleted');
    // The collection's own reason: it is not a mod, so it has no row in the table.
    if (!result.ok) lines.push(result.error || 'Vortex could not remove this collection. Check the Vortex log.');

    if (modFails.length && fileFails.length) {
      lines.push(`${rcCount(modFails.length, '1 mod was not removed,', '{n} mods were not removed,')} `
        + rcCount(fileFails.length, 'and 1 download file was not deleted.', 'and {n} download files were not deleted.'));
    } else if (modFails.length) {
      lines.push([removedLine, rcCount(modFails.length,
        'This mod is still in Vortex. No download files were deleted for it.',
        'These {n} mods are still in Vortex. No download files were deleted for them.')].filter(Boolean).join(' '));
    } else if (fileFails.length) {
      // "All" only when the collection went and none of its mods was left in place.
      const lead = result.ok && result.modsKept === 0
        ? rcCount(removed.length, 'The collection and its 1 mod were removed from Vortex.', 'The collection and all {n} mods were removed from Vortex.')
        : removedLine;
      lines.push([lead, rcCount(fileFails.length, 'This download file was not deleted.', 'These {n} download files were not deleted.')].filter(Boolean).join(' '));
    } else if (removedLine) {
      lines.push(removedLine);
    }
  }

  let rows = [...modFails, ...fileFails].map((r) => [r.name, r.error || '']);
  let body = lines.map((line) => `<p>${escHtmlRc(line)}</p>`).join('');
  // Vortex did not confirm: never "not removed". Only what a read of Vortex showed gets a row.
  if (result.unconfirmed) {
    title = '⚠️ Vortex didn\'t confirm the removal';
    body = '<p>Part or all of it may still be in Vortex.<br>Check in Vortex, or click <strong>Retry</strong> to check and try again.</p>'
      + (result.unreadable ? `<p>${escHtmlRc('Vortex didn\'t answer, so the tool can\'t check what is left.')}</p>` : '');
    rows = [
      ...(result.collectionStillListed ? [[result.collectionName, 'Still listed in Vortex.']] : []),
      ...modFails.map((r) => [r.name, 'Still listed in Vortex.']),
      ...fileFails.map((r) => [r.name, r.error || '']),
      ...(result.filesPending || []).map((name) => [name, 'May still be on your PC.']),
    ];
  }
  const table = rows.length
    ? '<table class="plan-table rc-result-table"><thead><tr><th>Mod</th><th>What happened</th></tr></thead><tbody>'
      + rows.map(([name, what]) => `<tr><td>${escHtmlRc(name)}</td><td>${escHtmlRc(what)}</td></tr>`).join('')
      + '</tbody></table>'
    : '';

  const folded = (label, rows, note) => (rows.length
    ? '<details class="chip-list-details rc-result-list"><summary><span class="chip-list-details__caret">▸</span>'
      + `<strong>${label}</strong><span class="chip-list-details__count">${rows.length}</span></summary>`
      + '<div class="chip-list-details__body"><ul>'
      + rows.map((r) => `<li><span class="rc-result-tick">✓</span> ${escHtmlRc(r.name)}${note(r)}</li>`).join('')
      + '</ul></div></details>'
    : '');
  const keptNote = (r) => (r.downloadKept
    ? ` &middot; <span class="muted">${escHtmlRc(RC_DOWNLOAD_KEPT[r.downloadKept] || RC_DOWNLOAD_KEPT.unchecked)}</span>`
    : '');

  return `<div class="callout ${allOk && !result.unconfirmed ? 'callout--success' : 'callout--warning'} rc-result-box">`
    + `<div class="callout__title">${escHtmlRc(title)}</div>`
    + body + table + '</div>'
    + folded('Mods removed', removed, keptNote)
    + folded('Download files deleted', filesDeleted, () => '');
}

function rcResultHeading(result) {
  if (result.unconfirmed) return `"${result.collectionName}" may not be fully removed`;
  const complete = result.ok && result.modResults.every((r) => r.ok !== false);
  return complete ? `"${result.collectionName}" was removed` : `"${result.collectionName}" was not fully removed`;
}

// The removal the Retry button belongs to. Held only while its result is on screen: leaving the page drops it.
let rcRetryId = null;
let rcRetrying = false; // a Retry is running

// While Retry runs only the heading and one line show.
function rcSetRetrying(on) {
  $rc('rcRetryStatus').classList.toggle('hidden', !on);
  $rc('rcApplyResult').classList.toggle('hidden', on);
  $rc('rcCancelBtn').classList.toggle('hidden', on);
  $rc('rcRetryBtn').disabled = on;
}

async function rcRetryRemoval() {
  if (!rcRetryId || rcRetrying) return; // a second press does nothing
  rcRetrying = true;
  rcHideCriticalError('rcCriticalError2');
  rcSetRetrying(true);
  try {
    await rcApi('POST', '/api/remove-collection/retry', { retryId: rcRetryId });
  } catch (e) {
    rcRetrying = false;
    rcSetRetrying(false);
    // No longer held (this tool was restarted): nothing may act on the old list, so back to a fresh pick.
    if (e.status === 410) { rcCollections = []; rcCancelReview(); return; }
    rcHandleError(e, 'rcCriticalError2', rcRetryRemoval);
    return;
  }
  rcStreamRemoval();
}
$rc('rcRetryBtn').addEventListener('click', rcRetryRemoval);

function rcRenderApplyResult(result) {
  rcRetryId = result.unconfirmed ? result.retryId : null;
  rcRetrying = false;
  rcSetRetrying(false);
  $rc('rcRetryBtn').classList.toggle('hidden', !rcRetryId);
  $rc('rcRemoveBtn').classList.add('hidden');
  $rc('rcCancelBtn').textContent = 'Back to collections';
  RC_QUESTION_IDS.forEach((id) => $rc(id).classList.add('hidden'));
  rcHideCriticalError('rcCriticalError2');
  $rc('rcReviewTitle').textContent = rcResultHeading(result);
  const box = $rc('rcApplyResult');
  box.innerHTML = rcResultHtml(result);
  box.classList.remove('hidden');
  if (result.notice) rcShowCriticalError('rcCriticalError2', result.notice);
  window.scrollTo(0, 0);
}

function rcStreamRemoval() {
  if (rcApplyEventSource) rcApplyEventSource.close();
  const es = new EventSource('/api/remove-collection/apply/events');
  rcApplyEventSource = es;
  es.onmessage = (msg) => rcHandleApplyEvent(JSON.parse(msg.data));
}

// Real SSE-streamed progress (2026-08-25) -- POST /apply now only validates + starts the removal,
// then returns as soon as it's genuinely running server-side; GET /apply/events streams real phase
// updates (some with a per-item count, some phase-text-only -- see remove-collection-runner.js's own
// applyRemoval comment for why). Same consumption shape as Workshop Report's own
// wrHandleCheckEvent/EventSource pairing, reused rather than inventing a second one.
let rcApplyEventSource = null;

// Phase label copy, plain language, matches what's actually happening at each real step (DESIGN.md's
// "say what's actually happening in plain language" rule) -- falls back to the server's own message
// when a phase isn't one of these (forward-compatible, never shows a blank line).
function rcSetApplyProgress(frame) {
  const bar = $rc('rcApplyProgressBar');
  const text = $rc('rcApplyProgressText');
  if (frame.phase === 'deleting-archives' && frame.total) {
    bar.style.width = `${Math.round((frame.current / frame.total) * 100)}%`;
    text.textContent = `${frame.current} / ${frame.total} — Deleting archives…`;
  } else {
    // No real per-item count exists for 'resolving'/'removing' (a single atomic Vortex Bridge call, no
    // progress possible from this side) -- an indeterminate-looking, mostly-full bar plus the real
    // status text is honest about that, same "Starting…" phase-only treatment Clear Update Flags
    // already uses before its own first per-mod event arrives.
    bar.style.width = '90%';
    text.textContent = frame.message || 'Working…';
  }
}

function rcFinishApplyStream() {
  if (rcApplyEventSource) { rcApplyEventSource.close(); rcApplyEventSource = null; }
  $rc('rcApplyProgress').classList.add('hidden');
}

function rcHandleApplyEvent(frame) {
  if (frame.type === 'phase') {
    rcSetApplyProgress(frame);
  } else if (frame.type === 'done') {
    rcFinishApplyStream();
    rcRenderApplyResult(frame);
    // A real removal happened (even a partial one) -- the collections grid may now be stale, so the
    // next visit to Screen 1 should reload rather than show a card for something already gone.
    rcCollections = [];
  } else if (frame.type === 'error') {
    rcFinishApplyStream();
    if (rcRetrying) { // the last result and its Retry come back
      rcRetrying = false;
      rcSetRetrying(false);
      rcHandleError(new Error(frame.message || 'The removal failed.'), 'rcCriticalError2', rcRetryRemoval);
      return;
    }
    const btn = $rc('rcRemoveBtn');
    btn.disabled = false;
    btn.textContent = 'Remove collection →';
    rcHandleError(new Error(frame.message || 'The removal failed.'), 'rcCriticalError2', rcRemoveCollection);
  }
}

async function rcRemoveCollection() {
  const r = rcCurrentReview;
  const selectedModIds = [...rcSelection.shared, ...rcSelection.only];
  const btn = $rc('rcRemoveBtn');
  btn.disabled = true;
  btn.textContent = 'Removing…';
  rcHideCriticalError('rcCriticalError2');
  try {
    await rcApi('POST', '/api/remove-collection/apply', {
      collectionModId: r.collectionModId,
      selectedModIds,
      deleteArchives: $rc('rcDeleteArchivesCheckbox').checked,
    });
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Remove collection →';
    rcHandleError(e, 'rcCriticalError2', rcRemoveCollection);
    return;
  }

  // A real removal is now genuinely running server-side -- only now switch to the progress view and
  // start streaming it. rcRemovalPhaseActive pins the stepper at index 2 ("Remove") from here through
  // both the live progress bar and the final result -- see that flag's own declaration comment.
  rcRemovalPhaseActive = true;
  rcRenderStepper(2);
  $rc('rcApplyProgressBar').style.width = '0%';
  $rc('rcApplyProgressText').textContent = 'Starting…';
  $rc('rcApplyProgress').classList.remove('hidden');

  rcStreamRemoval();
}
$rc('rcRemoveBtn').addEventListener('click', rcRemoveCollection);

function rcCancelReview() {
  // Mid-operation guard ("coming back from another tool starts clean", 2026-09-17): a real removal
  // still genuinely streaming (rcApplyEventSource open) must keep running in view when the user comes
  // back or clicks Back/Cancel/Back-to-collections (this one shared button, same triple-duty
  // convention as Rebuild Missing Files' own rmfBackToPickerBtn) -- resetting to Screen 1 here would
  // strand its own progress reporting, and unlike Rebuild Collection/Update Collection v2's own
  // deploy buttons, nothing here disables this button for the duration to prevent it directly.
  // rcRemovalPhaseActive is deliberately NOT the check here -- it stays true from the moment removal
  // STARTS through a completed result screen (only rcOpenReview/this function itself ever clear it),
  // so it can't tell "still running" apart from "done, just showing results" the way
  // rcApplyEventSource can (rcFinishApplyStream nulls it the moment a real 'done'/'error' frame
  // arrives) -- checking it instead would block a genuinely-finished removal from ever resetting.
  if (rcApplyEventSource || rcRetrying) return;
  rcRetryId = null;
  $rc('rcRetryBtn').classList.add('hidden');
  rcCurrentReview = null;
  rcRemovalPhaseActive = false;
  rcGoScreen('rcScreen1');
  if (rcCollections.length === 0) rcLoadCollections();
}
$rc('rcCancelBtn').addEventListener('click', rcCancelReview);
