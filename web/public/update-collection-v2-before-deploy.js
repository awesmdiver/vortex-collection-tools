'use strict';
// "Before you deploy in Vortex" card on Update Collection's update-completed screen (2026-11-21).
// After an update Vortex usually opens its External Changes screen, whose buttons delete or move files with no
// clear warning (docs/VORTEX-EXTERNAL-CHANGES.md). The card says what to press, before and after Deploy.
//
// Pure pieces (the html, the "should it show" rule, the poller) live here so scripts/test-ucv2-before-deploy.js
// can run them without a page. update-collection-v2-app.js wires them to the real screen. Loaded before it.
//
// Every string below is a DRAFT for the design side's Gemini pass. Vortex's own section and button names
// (External Changes, Links were deleted, File content modified, Source files were deleted, Revert all changes,
// Save all changes, Save, Revert, Cancel) stay exactly as Vortex writes them.

const UCV2_BD_HEADING_CALM = 'Before you deploy in Vortex';
const UCV2_BD_LINE_CALM = 'Vortex will probably ask you to settle file changes (on a screen called <b>External Changes</b>), whether you deploy here or later in Vortex. Choose these so the updated files are kept:';
const UCV2_BD_HEADING_NOW = '⚠️ Vortex is asking about External Changes now. Choose these:';
const UCV2_BD_WARNING = '⚠️ Do not press <b>Save</b> under "Links were deleted", or <b>Revert</b> under "Source files were deleted". <b>Cancel</b> is always safe.';
const UCV2_BD_TOOL_LINE = 'If you changed plugins on purpose with a tool such as ESLifier, run it again after you deploy.';
const UCV2_BD_MORE_LINK = 'More about this screen';
const UCV2_BD_ROWS = [
  { section: 'Links were deleted', press: 'Revert all changes', what: 'Links the updated files back into your game folder.' },
  { section: 'File content modified', press: 'Revert all changes', what: 'Keeps the updated files and replaces the old copies.' },
  { section: 'Source files were deleted', press: 'Save all changes', what: 'Removes old files no longer in the update.' },
];
const UCV2_BD_POLL_MS = 3000;

function ucv2BdEsc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Shown after an update (or optional pass) that changed at least one mod; never when it changed nothing.
function ucv2BdShouldShow(result) {
  if (!result) return false;
  const changed = (k) => (result[k] || []).some((r) => r && r.ok !== false);
  return changed('updatedResults') || changed('addedResults') || changed('removedResults');
}

// The real counts for THIS run, only when the trace left a prediction on the result (result.externalChangesPrediction =
// { mods, modified, sourceDeleted, linksDeleted }). No prediction, or no numbers: no line, never a guess.
function ucv2BdCountsLine(prediction) {
  const p = prediction;
  if (!p || typeof p !== 'object') return '';
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  const mods = n(p.mods), a = n(p.modified), b = n(p.sourceDeleted), c = n(p.linksDeleted);
  if (mods === null || a === null || b === null || c === null) return '';
  if (a + b + c === 0) return '';
  return `Vortex will ask about ${mods} mod${mods === 1 ? '' : 's'}: ${a} file${a === 1 ? '' : 's'} modified, ${b} removed by the update, ${c} with links to restore.`;
}

// opts: { pending (Vortex's screen is open now), prediction, canOpenHelp }
function ucv2BdRenderCard(opts) {
  const o = opts || {};
  const rows = UCV2_BD_ROWS.map((r) => `<tr><td><b>${ucv2BdEsc(r.section)}</b></td><td><b>${ucv2BdEsc(r.press)}</b></td><td class="muted">${ucv2BdEsc(r.what)}</td></tr>`).join('');
  const head = o.pending
    ? `<p style="color:var(--warning);font-weight:600;margin:0 0 8px" id="ucv2BeforeDeployHead">${UCV2_BD_HEADING_NOW}</p>`
    : `<div style="font-weight:600;margin-bottom:4px" id="ucv2BeforeDeployHead">${ucv2BdEsc(UCV2_BD_HEADING_CALM)}</div>`
      + `<p class="muted" style="margin:0 0 8px">${UCV2_BD_LINE_CALM}</p>`;
  const counts = ucv2BdCountsLine(o.prediction);
  const more = o.canOpenHelp ? ` <a href="#" id="ucv2BeforeDeployMore">${ucv2BdEsc(UCV2_BD_MORE_LINK)}</a>` : '';
  return head
    + '<table class="plan-table"><thead><tr><th>Section on Vortex’s screen</th><th>Press</th><th>What it does</th></tr></thead><tbody>' + rows + '</tbody></table>'
    + (counts ? `<p class="muted" style="margin:8px 0 0">${ucv2BdEsc(counts)}</p>` : '')
    + `<p class="muted" style="color:var(--warning);margin:8px 0 0">${UCV2_BD_WARNING}</p>`
    + `<p class="muted" style="margin:8px 0 0">${ucv2BdEsc(UCV2_BD_TOOL_LINE)}${more}</p>`;
}

// What a poll answer means. Returns true / false for "Vortex's screen is open", or null when the answer says nothing
// (no answer, or the server fell back to its own flag because Vortex did not answer): the card then stays as it is.
function ucv2BdPendingFrom(progress) {
  if (!progress || typeof progress !== 'object' || progress.stale === true) return null;
  const dialogs = Array.isArray(progress.blockingDialogs) ? progress.blockingDialogs : [];
  return progress.externalChangesPending === true || dialogs.some((d) => d && /external/i.test(d.title || ''));
}

// The light poll. One request in flight at a time, GET /api/deploy/all/progress about every 3 s, doubling (up to
// 15 s) after a failed or slow answer. Never asks while a deploy started from this screen is running (that deploy's
// own poll feeds feed()). Stops the moment stop() is called. A failure is logged once and never shown.
// deps: { api(method, path), deployInFlight(), onPending(bool), log(msg), nextDelay(cur, ok, tookMs), setTimeout, clearTimeout, now() }
function ucv2BdCreatePoller(deps) {
  const d = deps;
  let timer = null, running = false, delay = UCV2_BD_POLL_MS, logged = false;
  const schedule = () => { if (running) timer = d.setTimeout(tick, delay); };
  async function tick() {
    timer = null;
    if (!running) return;
    if (d.deployInFlight() || (d.paused && d.paused())) { schedule(); return; }
    const t0 = d.now();
    let progress = null, ok = true;
    try { progress = await d.api('GET', '/api/deploy/all/progress'); } catch (e) { ok = false; }
    if (!running) return;
    const pending = ok ? ucv2BdPendingFrom(progress) : null;
    if (pending === null) {
      if (!logged) { logged = true; d.log('Vortex did not answer the External Changes check; leaving the card as it is.'); }
      delay = Math.min(delay * 2, 15000);
    } else {
      logged = false;
      d.onPending(pending);
      delay = d.now() - t0 > 3000 ? Math.min(delay * 2, 15000) : UCV2_BD_POLL_MS;
      if (d.onProgress) d.onProgress(progress); // the same answer says whether it was deployed in Vortex (may stop this poll)
    }
    schedule();
  }
  return {
    start() { if (running) return; running = true; delay = UCV2_BD_POLL_MS; logged = false; schedule(); },
    stop() { running = false; if (timer) { d.clearTimeout(timer); timer = null; } },
    feed(progress) { const p = ucv2BdPendingFrom(progress); if (p !== null && running) d.onPending(p); },
    isRunning() { return running; },
  };
}

// "Was it deployed in Vortex's own window?" The same rule as the server's syncDeployPendingWithVortex: only a clear
// "nothing needs deploying", with no deploy running and no outside changes waiting. Anything unknown is false.
function ucv2DeployedElsewhere(p) {
  return !!p && typeof p === 'object' && p.stale !== true && p.active !== true
    && p.needToDeploy === false && p.externalChangesPending !== true;
}

// ---- "Is the rule cycle still there?" (2026-11-28) ----
// Retry Deploy after a deploy a rule cycle blocked asks this first, so it never repeats a deploy that cannot work.
const UCV2_CYCLE_CHECK_BUSY_LABEL = 'Checking Vortex…';
const UCV2_CYCLE_CHECK_MIN_MS = 700; // long enough to see that the check ran when the cycle message comes back unchanged

// deps: { api(method, path), sleep(ms), now() }. Resolves { state: 'cycle' | 'clear' | 'unknown', error }.
// Only a plain 'clear' answer allows a deploy; error is the failed request, for the shared error handling.
async function ucv2CheckForCycle(deps) {
  const startedAt = deps.now();
  let state = 'unknown', error = null;
  try {
    const answer = await deps.api('GET', '/api/update-collection-v2/deploy-cycle-check');
    if (answer && (answer.state === 'cycle' || answer.state === 'clear')) state = answer.state;
  } catch (e) { error = e; }
  const left = UCV2_CYCLE_CHECK_MIN_MS - (deps.now() - startedAt);
  if (left > 0) await deps.sleep(left);
  return { state, error };
}

// During a deploy started from this screen, the stall hint shows only when it carries a real message (Vortex is waiting
// on one of its windows). The generic "taking longer than usual" default is never drawn.
function ucv2DeployStallShouldShow(show, message) {
  return !!show && !!message;
}

// ---- "Did Vortex really finish deploying?" (2026-11-22) ----
// A deploy can end with Vortex still saying it needs one (a plugin sort refused because of cyclic rules, for example) while
// the deploy call itself looked fine. Before the green "All Set" banner, ask Vortex (GET /api/deploy/all/progress, which
// reads the Bridge's needToDeploy) up to UCV2_DEPLOYED_CHECK_READS times, UCV2_DEPLOYED_CHECK_GAP_MS apart, then decide.
// Never an open-ended poll. Words are DRAFTS for the design side's Gemini pass.
const UCV2_DEPLOYED_CHECK_READS = 3;
const UCV2_DEPLOYED_CHECK_GAP_MS = 2000;
const UCV2_STILL_NEEDS_DEPLOY_LINE = 'The update is applied, but Vortex still needs to deploy. Open Vortex and press Deploy there. If it keeps failing, Vortex will say why.';
const UCV2_DEPLOY_UNKNOWN_LINE = 'The update is applied. I could not check whether Vortex finished deploying. Open Vortex to make sure.';
const UCV2_DEPLOY_AGAIN_LABEL = 'Deploy again';

// deps: { api(method, path), sleep(ms) }. Returns { state: 'done' | 'needs' | 'unknown', reason }.
//  done    = Vortex answered needToDeploy:false (any read; a true first read then false is just lag).
//  needs   = the last answer that said anything was needToDeploy:true. reason = Vortex's own refusal text, if it gave one.
//  unknown = no read gave a true/false answer (no answer, stale fallback, old Bridge without the field).
async function ucv2CheckDeployedState(deps) {
  let sawNeeds = false, reason = '';
  for (let i = 0; i < UCV2_DEPLOYED_CHECK_READS; i++) {
    if (i > 0) await deps.sleep(UCV2_DEPLOYED_CHECK_GAP_MS);
    let p = null;
    try { p = await deps.api('GET', '/api/deploy/all/progress'); } catch (e) { p = null; }
    if (!p || typeof p !== 'object' || p.stale === true) continue;
    if (p.needToDeploy === false) return { state: 'done', reason: '' };
    if (p.needToDeploy === true) {
      sawNeeds = true;
      const t = typeof p.error === 'string' ? p.error : (typeof p.message === 'string' ? p.message : '');
      if (t) reason = t;
    }
  }
  return sawNeeds ? { state: 'needs', reason } : { state: 'unknown', reason: '' };
}

// The amber line (no box, the page's own warning icon) for the two not-confirmed states. Refusal text goes on a muted second line.
function ucv2DeployUncheckedHtml(check) {
  const c = check || {};
  const line = c.state === 'needs' ? UCV2_STILL_NEEDS_DEPLOY_LINE : UCV2_DEPLOY_UNKNOWN_LINE;
  const second = c.state === 'needs' && c.reason ? `<p class="muted" style="margin:4px 0 0">${ucv2BdEsc(c.reason)}</p>` : '';
  return `<p style="color:var(--warning);margin:0">⚠️ ${ucv2BdEsc(line)}</p>${second}`;
}

// ---- "Did the plugin sort fail?" (2026-11-22) ----
// After a deploy the progress check calls finished, Vortex's own notifications can still say the plugin sort failed
// (id loot-cycle-warning, "Plugins not sorted because of cyclic rules"). Read once through GET /api/deploy/notifications
// (Bridge 0.31.0+; an older Bridge answers { supported:false } and nothing is shown). Words are DRAFTS for the design side's Gemini pass.
const UCV2_CYCLE_NOTIFICATION_ID = 'loot-cycle-warning';
const UCV2_SORT_FAILED_LINE = 'Vortex deployed, but could not sort your plugins because of a loop in the plugin rules. Your game may crash or load in the wrong order. Open Vortex, go to Plugins and press More on the warning to see which rules clash.';
const UCV2_ALSO_SHOWS_PREFIX = 'Vortex also shows: ';
const UCV2_ALSO_SHOWS_MAX = 3;
const UCV2_ALSO_TITLE_MAX = 60;

// deps: { api(method, path) }. Resolves to an array of notifications, or null (no answer / old Bridge). Never throws.
async function ucv2ReadDeployNotifications(deps) {
  try {
    const r = await deps.api('GET', '/api/deploy/notifications');
    return r && r.supported === true && Array.isArray(r.notifications) ? r.notifications : null;
  } catch { return null; }
}

// -> { cycle: bool, cycleDetail: string, others: [titles] }. Only types warning and error count for "others";
// titles are cut, capped at three, and never explained.
function ucv2NotificationsView(list) {
  const out = { cycle: false, cycleDetail: '', others: [] };
  if (!Array.isArray(list)) return out;
  for (const n of list) {
    if (!n || typeof n !== 'object') continue;
    if (n.id === UCV2_CYCLE_NOTIFICATION_ID) {
      out.cycle = true;
      // Vortex's own text, only when it says more than the standard sentence (never guessed).
      const m = typeof n.message === 'string' ? n.message.trim() : '';
      if (m && !/not sorted because of cyclic rules/i.test(m)) out.cycleDetail = m.length > 300 ? m.slice(0, 299) + '…' : m;
      continue;
    }
    if (n.type !== 'warning' && n.type !== 'error') continue;
    const t = typeof n.title === 'string' ? n.title.trim() : '';
    if (!t || out.others.length >= UCV2_ALSO_SHOWS_MAX) continue;
    out.others.push(t.length > UCV2_ALSO_TITLE_MAX ? t.slice(0, UCV2_ALSO_TITLE_MAX - 1) + '…' : t);
  }
  return out;
}

function ucv2AlsoShowsHtml(others) {
  if (!others || !others.length) return '';
  return `<p class="muted" style="margin:4px 0 0">${ucv2BdEsc(UCV2_ALSO_SHOWS_PREFIX + others.join(', '))}</p>`;
}

// The amber line for a failed plugin sort: no box, the page's own warning style, no Deploy again (it would not fix a loop).
function ucv2SortFailedHtml(view) {
  const v = view || {};
  const detail = v.cycleDetail ? `<p class="muted" style="margin:4px 0 0">${ucv2BdEsc(v.cycleDetail)}</p>` : '';
  return `<p style="color:var(--warning);margin:0">⚠️ ${ucv2BdEsc(UCV2_SORT_FAILED_LINE)}</p>${detail}${ucv2AlsoShowsHtml(v.others)}`;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ucv2ReadDeployNotifications, ucv2NotificationsView, ucv2AlsoShowsHtml, ucv2SortFailedHtml,
    UCV2_CYCLE_NOTIFICATION_ID, UCV2_SORT_FAILED_LINE, UCV2_ALSO_SHOWS_PREFIX,
    ucv2CheckDeployedState, ucv2DeployUncheckedHtml, UCV2_DEPLOYED_CHECK_READS, UCV2_DEPLOYED_CHECK_GAP_MS,
    UCV2_STILL_NEEDS_DEPLOY_LINE, UCV2_DEPLOY_UNKNOWN_LINE, UCV2_DEPLOY_AGAIN_LABEL,
    ucv2DeployStallShouldShow,
    ucv2DeployedElsewhere, ucv2CheckForCycle, UCV2_CYCLE_CHECK_BUSY_LABEL, UCV2_CYCLE_CHECK_MIN_MS,
    UCV2_BD_HEADING_CALM, UCV2_BD_LINE_CALM, UCV2_BD_HEADING_NOW, UCV2_BD_WARNING, UCV2_BD_TOOL_LINE, UCV2_BD_MORE_LINK, UCV2_BD_ROWS, UCV2_BD_POLL_MS,
    ucv2BdShouldShow, ucv2BdCountsLine, ucv2BdRenderCard, ucv2BdPendingFrom, ucv2BdCreatePoller,
  };
}
