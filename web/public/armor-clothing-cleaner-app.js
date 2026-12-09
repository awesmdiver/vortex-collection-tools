'use strict';
// Armor & Clothing Cleaner (working name; the Skyrim theme name comes later) -- front end for Step 1, the read-only
// list of armor, clothing and shield mod families. All real logic lives in lib/armor-clothing-cleaner.js; this file
// starts the read, shows its real progress, and renders, filters and searches the answer. Nothing here changes
// anything. Reference mockup: design/mockup-armor-and-clothing.html, Version 5 ("Step 1", "When nothing matches").

function $acc(id) { return document.getElementById(id); }
function escHtmlAcc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const accNum = (n) => Number(n || 0).toLocaleString('en-US');
const accPlural = (n, one, many) => `${accNum(n)} ${n === 1 ? one : many}`;

async function accApi(method, path, body) {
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

function accShowCriticalError(message) {
  const el = $acc('accCriticalError');
  el.innerHTML = `<div class="callout__title">🛑 Couldn't read your mods</div><p>${escHtmlAcc(message)}</p>`;
  el.classList.remove('hidden');
}
function accHideCriticalError() {
  $acc('accCriticalError').classList.add('hidden');
  $acc('accCriticalError').innerHTML = '';
  $acc('accBridgeOutdated').classList.add('hidden');
}
// The Bridge is older than the one with GET /categories (0.35.0). The same body as Settings' and Home's banner and
// the start-up pop-up (index.html #bridgeOutdatedBodyTpl, filled by settings-app.js's renderOutdatedBridgeBody), so
// the steps exist once. This tool's own reason sits right under the title, and Try again asks the server again: a new
// enough Bridge starts the read as if the page had just opened, an old one comes straight back here.
function accShowBridgeOutdated(body) {
  const el = $acc('accBridgeOutdated');
  el.innerHTML = '';
  window.renderOutdatedBridgeBody(el, { version: body.version, shippedVersion: body.minVersion });
  const reason = document.createElement('p');
  reason.innerHTML = `This tool needs Vortex Bridge <code>v${escHtmlAcc(body.minVersion || '')}</code> or newer to read your mod categories.`;
  el.querySelector('.callout__title').after(reason);
  const row = document.createElement('p');
  const retry = document.createElement('button');
  retry.className = 'btn btn--secondary';
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => accStartScan());
  row.appendChild(retry);
  el.appendChild(row);
  el.classList.remove('hidden');
}
// Same shared-modal handling every other Vortex-gated tool uses (defined in shell.js).
function accHandleError(e, retryFn) {
  if (window.isServerUnreachableError && window.isServerUnreachableError(e)) {
    window.showServerUnreachableError(retryFn || (() => {}));
    return;
  }
  if (e.status === 409 && e.body?.error === 'bridge-outdated') {
    accShowBridgeOutdated(e.body);
    return;
  }
  if ((e.status === 409 && e.body?.error === 'bridge-unavailable') || e.bridge) {
    window.showBridgeUnavailableModal(retryFn || (() => {}));
    return;
  }
  accShowCriticalError(e.message);
}

// ---- State ----

let accData = null; // the last finished list (GET /result)
let accEventSource = null; // open while the plugins are being read
const accExpanded = new Set();
const accFilters = { type: new Set(), ext: new Set(), coll: new Set(), reach: new Set() };
const ACC_NOT_FROM_COLLECTION = '\u0000none';
// How many collections a whole family (main mod and add-ons together) is in. Unlike the rest, each one must hold.
const ACC_REACH = { one: (p) => p.colls.size === 1, none: (p) => p.colls.size === 0 };

// ---- Reading, with real progress ----

function accSetProgress(frame) {
  const bar = $acc('accProgressBar');
  const text = $acc('accProgressText');
  if (frame.phase === 'reading' && frame.total) {
    bar.style.width = `${Math.round((frame.current / frame.total) * 100)}%`;
    text.textContent = `Reading your plugins — ${accNum(frame.current)} of ${accNum(frame.total)}`;
  } else {
    // Vortex's mod list and the grouping have no count of their own: an honest, mostly-full bar plus the real step.
    bar.style.width = frame.phase === 'grouping' ? '100%' : '90%';
    text.textContent = frame.message || 'Working…';
  }
}

function accFinishStream() {
  if (accEventSource) { accEventSource.close(); accEventSource = null; }
}

async function accLoadResult() {
  try {
    accData = await accApi('GET', '/api/armor-clothing-cleaner/result');
  } catch (e) {
    $acc('accProgress').classList.add('hidden');
    accHandleError(e, accStartScan);
    return;
  }
  accFamiliesPrepared = null;
  $acc('accProgress').classList.add('hidden');
  $acc('accContent').classList.remove('hidden');
  accRenderSlots();
  accRenderExcluded();
  accRenderFilters();
  accRenderList();
}

// ---- "{n} mods excluded", with a way to this tool's list in Settings ----

function accRenderExcluded() {
  const el = $acc('accExcluded');
  const n = (accData && accData.excludedCount) || 0;
  if (!n) { el.classList.add('hidden'); return; }
  $acc('accExcludedText').textContent = `${accPlural(n, 'mod', 'mods')} excluded`;
  el.classList.remove('hidden');
}

$acc('accExcludedLink').addEventListener('click', (e) => {
  e.preventDefault();
  navigateToArea('settings');
  if (typeof showSettingsCategory === 'function') showSettingsCategory('armorclothing');
  if (window.loadAccExcluded) window.loadAccExcluded();
});

function accHandleEvent(frame) {
  if (frame.type === 'phase') {
    accSetProgress(frame);
  } else if (frame.type === 'done') {
    accFinishStream();
    accLoadResult();
  } else if (frame.type === 'error') {
    accFinishStream();
    $acc('accProgress').classList.add('hidden');
    const err = new Error(frame.message || 'The read failed.');
    err.bridge = !!frame.bridge;
    accHandleError(err, accStartScan);
  }
}

async function accStartScan() {
  if (accEventSource) return;
  accHideCriticalError();
  $acc('accContent').classList.add('hidden');
  $acc('accProgressBar').style.width = '0%';
  $acc('accProgressText').textContent = 'Starting…';
  $acc('accProgress').classList.remove('hidden');
  try {
    await accApi('POST', '/api/armor-clothing-cleaner/scan');
  } catch (e) {
    $acc('accProgress').classList.add('hidden');
    accHandleError(e, accStartScan);
    return;
  }
  const es = new EventSource('/api/armor-clothing-cleaner/scan/events');
  accEventSource = es;
  es.onmessage = (msg) => accHandleEvent(JSON.parse(msg.data));
}

function accResetOnEntry() {
  if (accEventSource) return; // a read is already running: keep showing it
  accStartScan();
}
window.accResetOnEntry = accResetOnEntry;

// ---- Light plugins line ----

function accRenderSlots() {
  const el = $acc('accSlots');
  const s = accData && accData.lightSlots;
  if (!s) { el.classList.add('hidden'); return; }
  el.innerHTML = `<span class="muted">Active light plugins:</span> <strong>${accNum(s.light)}</strong> <span class="muted">of ${accNum(s.lightLimit)} limit</span>`;
  el.classList.remove('hidden');
}

// ---- What each family holds, worked out once per list (for filters and search) ----

let accFamiliesPrepared = null;

function accRowInfo(row) {
  return accData.mods[row.key];
}

function accPrepareFamilies() {
  if (accFamiliesPrepared) return accFamiliesPrepared;
  accFamiliesPrepared = accData.families.map((fam) => {
    const rows = fam.rows;
    const types = new Set();
    const exts = new Set();
    const colls = new Set();
    let notFromColl = false;
    const text = [];
    for (const row of rows) {
      const info = accRowInfo(row) || {};
      const items = info.items || {};
      // The plugins say which; when they add nothing new, the name guess, then the mod's Vortex category.
      const anyItems = items.armor || items.clothing || items.shields;
      const kind = anyItems ? null : (info.fallbackKind || info.categoryKind);
      if (items.armor || kind === 'armor') types.add('armor');
      if (items.clothing || kind === 'clothing') types.add('clothing');
      if (items.shields || kind === 'shields') types.add('shields');
      const plugins = info.plugins || [];
      for (const p of plugins) {
        const m = /\.(esl|esp)$/i.exec(p || '');
        if (m) exts.add(m[1].toLowerCase());
      }
      for (const c of info.collections || []) colls.add(c);
      if (!(info.collections || []).length) notFromColl = true;
      text.push(info.name || '', ...plugins, ...(info.collections || []));
    }
    return { fam, rows, types, exts, colls, notFromColl, text: text.join('\n').toLowerCase() };
  });
  return accFamiliesPrepared;
}

function accMatches(p, query) {
  const f = accFilters;
  if (f.type.size && ![...f.type].some((t) => p.types.has(t))) return false;
  if (f.ext.size && ![...f.ext].some((x) => p.exts.has(x))) return false;
  if (f.coll.size && ![...f.coll].some((c) => (c === ACC_NOT_FROM_COLLECTION ? p.notFromColl : p.colls.has(c)))) return false;
  if (![...f.reach].every((r) => ACC_REACH[r](p))) return false;
  if (query && !p.text.includes(query)) return false;
  return true;
}

// ---- Filters (multi-select within a row; the list matches every row) ----

function accBadgeHtml(group, value, label) {
  const on = accFilters[group].has(value);
  return `<span class="badge ${on ? 'badge--info badge--filter-active' : 'badge--neutral'} badge--clickable" data-acc-group="${group}" data-acc-value="${escHtmlAcc(value)}">${escHtmlAcc(label)}</span>`;
}

function accRenderFilters() {
  $acc('accFilterType').innerHTML = [['armor', 'Armor'], ['clothing', 'Clothing'], ['shields', 'Shields']].map(([v, l]) => accBadgeHtml('type', v, l)).join('');
  $acc('accFilterExt').innerHTML = [['esl', '.esl'], ['esp', '.esp']].map(([v, l]) => accBadgeHtml('ext', v, l)).join('');
  const colls = (accData && accData.collections) || [];
  for (const c of [...accFilters.coll]) if (c !== ACC_NOT_FROM_COLLECTION && !colls.includes(c)) accFilters.coll.delete(c);
  $acc('accFilterColl').innerHTML = colls.map((c) => accBadgeHtml('coll', c, c)).join('') + accBadgeHtml('coll', ACC_NOT_FROM_COLLECTION, 'Not from a collection');
  $acc('accFilterReach').innerHTML = [['one', 'In one collection only'], ['none', 'Not in a collection']].map(([v, l]) => accBadgeHtml('reach', v, l)).join('');
}

document.querySelectorAll('#accFilterType, #accFilterExt, #accFilterColl, #accFilterReach').forEach((row) => {
  row.addEventListener('click', (e) => {
    const b = e.target.closest('[data-acc-group]');
    if (!b) return;
    const set = accFilters[b.dataset.accGroup];
    const v = b.dataset.accValue;
    if (set.has(v)) set.delete(v); else set.add(v);
    accRenderFilters();
    accRenderList();
  });
});

function accClearFilters() {
  for (const set of Object.values(accFilters)) set.clear();
  $acc('accSearch').value = '';
  accRenderFilters();
  accRenderList();
}
$acc('accClearFilters').addEventListener('click', (e) => { e.preventDefault(); accClearFilters(); });
$acc('accSearch').addEventListener('input', () => accRenderList());

// ---- The list ----

function accAddsLines(info) {
  const items = info.items || {};
  const lines = [];
  if (items.armor) lines.push(accPlural(items.armor, 'armor item', 'armor items'));
  if (items.clothing) lines.push(accPlural(items.clothing, 'clothing item', 'clothing items'));
  if (items.shields) lines.push(accPlural(items.shields, 'shield', 'shields'));
  if (lines.length) return lines;
  if (info.fallbackKind) {
    return [{ armor: 'Armor items (guessed from the name)', clothing: 'Clothing items (guessed from the name)', shields: 'Shields (guessed from the name)' }[info.fallbackKind]];
  }
  if (info.edits) return ['Edits existing items'];
  if (!(info.plugins || []).length) return [info.texturesOnly ? 'Textures only' : 'No plugin'];
  return ['—'];
}

function accRowHtml(row, fam) {
  const info = accRowInfo(row) || {};
  const plugins = info.plugins || [];
  const hover = plugins.length ? plugins.join('\n') : 'No plugin';
  const indent = 10 + row.depth * 22;
  const arrow = row.depth > 0 ? '↳ ' : '';
  const adds = accAddsLines(info).map((l) => `<div>${escHtmlAcc(l)}</div>`).join('');
  const colls = (info.collections || []).map((c) => `<div>${escHtmlAcc(c)}</div>`).join('');
  let acts = '';
  if (info.hasFolder) acts += `<button type="button" class="btn btn--ghost btn--small" data-acc-folder="${escHtmlAcc(row.key)}">Mod folder</button>`;
  if (info.nexusUrl) acts += `<a class="btn btn--ghost btn--small acc-nexus-link" href="${escHtmlAcc(info.nexusUrl)}" target="_blank" rel="noopener">Nexus page</a>`;
  acts += `<button type="button" class="btn btn--ghost btn--small" data-acc-exclude="${escHtmlAcc(row.key)}">Exclude</button>`;
  return `<tr class="${row.depth ? 'acc-addon' : 'acc-main'}">`
    + `<td class="acc-name" style="padding-left:${indent}px">${escHtmlAcc(arrow)}<span title="${escHtmlAcc(hover)}">${escHtmlAcc(info.name || row.key)}</span></td>`
    + `<td class="acc-adds">${adds}</td>`
    + `<td class="acc-coll">${colls}</td>`
    + `<td class="acc-acts-cell"><span class="acc-acts">${acts}</span></td></tr>`;
}

function accWarningText(fam) {
  // One warning is left: the "shared add-on" one went when catch-all mods stopped joining families (2026-12-02).
  return (fam.warnings || []).filter((w) => w.kind === 'missingMaster').map(() => 'Will cause missing master.').join('\n');
}

function accFamilyHtml(p) {
  const fam = p.fam;
  const open = accExpanded.has(fam.id);
  const meta = `${accPlural(p.rows.length, 'mod', 'mods')} · ${accPlural(p.colls.size, 'collection', 'collections')}`;
  const warn = fam.warnings && fam.warnings.length
    ? `<span class="acc-warn" title="${escHtmlAcc(accWarningText(fam))}">⚠️</span>` : '';
  let body = '';
  if (open) {
    body = '<div class="plan-table-wrap acc-table-wrap"><table class="plan-table acc-table">'
      + '<colgroup><col><col class="acc-col-adds"><col class="acc-col-coll"><col class="acc-col-acts"></colgroup>'
      + '<thead><tr><th>Mod &amp; add-ons</th><th>What it adds</th><th>Collections</th><th></th></tr></thead><tbody>'
      + p.rows.map((r) => accRowHtml(r, fam)).join('')
      + '</tbody></table></div>';
  }
  return `<div class="path-row acc-family" data-acc-family="${escHtmlAcc(fam.id)}">`
    + `<div class="acc-fam-head"><span class="acc-caret">${open ? '▼' : '▶'}</span>${warn}`
    + `<strong class="acc-fam-name">${escHtmlAcc(fam.name)}</strong><span class="muted acc-fam-meta">${escHtmlAcc(meta)}</span></div>`
    + body + '</div>';
}

let accVisible = [];

function accRenderList() {
  if (!accData) return;
  const all = accPrepareFamilies();
  const query = $acc('accSearch').value.trim().toLowerCase();
  accVisible = all.filter((p) => accMatches(p, query));
  $acc('accShowing').textContent = `Showing ${accNum(accVisible.length)} of ${accNum(all.length)}`;
  const list = $acc('accList');
  if (!all.length) {
    list.innerHTML = '<div class="acc-empty">No armor, clothing, or shield mods found.</div>';
    return;
  }
  if (!accVisible.length) {
    list.innerHTML = '<div class="acc-empty">No mod families match your search and filters. <a href="#" class="acc-link" data-acc-clear>Clear filters</a></div>';
    return;
  }
  list.innerHTML = accVisible.map(accFamilyHtml).join('');
}

$acc('accList').addEventListener('click', async (e) => {
  if (e.target.closest('[data-acc-clear]')) { e.preventDefault(); accClearFilters(); return; }
  const nexus = e.target.closest('.acc-nexus-link');
  if (nexus) {
    // Separate window, not a tab (DESIGN.md "External links open in a separate window").
    e.preventDefault();
    window.open(nexus.href, '_blank', 'noopener,width=1200,height=900');
    return;
  }
  const excludeBtn = e.target.closest('[data-acc-exclude]');
  if (excludeBtn) {
    // The server keeps the mod on the exclude list and answers with the list redrawn without it.
    excludeBtn.disabled = true;
    try {
      accData = await accApi('POST', '/api/armor-clothing-cleaner/exclude', { modKey: excludeBtn.dataset.accExclude });
    } catch (err) {
      excludeBtn.disabled = false;
      accHandleError(err);
      return;
    }
    accFamiliesPrepared = null;
    accRenderExcluded();
    accRenderFilters();
    accRenderList();
    return;
  }
  const folderBtn = e.target.closest('[data-acc-folder]');
  if (folderBtn) {
    try {
      await accApi('POST', '/api/armor-clothing-cleaner/open-folder', { modKey: folderBtn.dataset.accFolder });
    } catch (err) {
      accHandleError(err);
    }
    return;
  }
  const head = e.target.closest('.acc-fam-head');
  if (!head) return;
  const id = head.parentElement.dataset.accFamily;
  if (accExpanded.has(id)) accExpanded.delete(id); else accExpanded.add(id);
  accRenderList();
});

$acc('accExpandAll').addEventListener('click', (e) => {
  e.preventDefault();
  for (const p of accVisible) accExpanded.add(p.fam.id);
  accRenderList();
});
$acc('accCollapseAll').addEventListener('click', (e) => {
  e.preventDefault();
  accExpanded.clear();
  accRenderList();
});
