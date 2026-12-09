'use strict';
// Cleanup Duplicates (Utilities sub-tab). Layout and words: design/mockup-cleanup-duplicates-clear-rows.html.
// Reuses $g/el from cleanup-app.js, same "self-contained area, shared tiny helpers" convention every other
// *-app.js file here follows. Backend: web/duplicate-version-cleanup-routes.js.

const DVC_STEPS = ['Scan', 'Review', 'Clean'];

// The two lists, in screen order.
const DVC_LISTS = [
  { id: 'duplicates', title: 'Duplicate Entries', sub: 'Duplicate version found in Vortex; the extra entry will be removed.',
    columns: [{ label: 'Mod' }, { label: 'Duplicate Entries', width: '22%' }, { label: 'Collections', width: '24%' }] },
  { id: 'older', title: 'Older versions', sub: 'Older installed or downloaded versions, removed along with their downloads.',
    columns: [{ label: 'Mod' }, { label: 'Current installed', width: '18%' }, { label: 'Older version', width: '22%' }, { label: 'Collections', width: '20%' }] },
];
const DVC_LEGEND = 'A collection uses this version. Double-check before you remove it.';
const DVC_NOTHING = 'No duplicates or older versions found.';
const DVC_SOME_FAILED = 'Some items could not be removed';
const DVC_MANY_PROFILES = 'You have more than one Vortex profile, so installed copies are left alone. Unused downloads are still listed.';

const dvcState = {
  lists: { duplicates: [], older: [] },
  selected: new Set(), // row key
  manyProfiles: false, // from the last scan
  eventSource: null,
  picked: new Set(), // Screen 1's own scope picker -- collectionModId
  collectionsById: new Map(), // collectionModId -> { name, modCount }
};

async function dvcApi(method, path, body) {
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

function escHtmlDvc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function dvcHandleError(e) {
  if (window.isServerUnreachableError && window.isServerUnreachableError(e)) {
    window.showServerUnreachableError();
    return;
  }
  const box = $g('dvcCriticalError');
  const title = (e.body && e.body.error === 'bridge-unavailable') ? '🛑 Vortex Connection Required'
    : (e.body && e.body.error === 'not-configured') ? '🛑 Setup Required'
      : '🛑 Something Went Wrong';
  // An ignore refusal is a warning: one triangle, the paragraphs under the title's words.
  const warning = vctIsIgnoreWarning(e.message);
  box.className = `callout callout--${warning ? 'warning' : 'critical'}`;
  box.innerHTML = warning
    ? `<div class="callout__title">${escHtmlDvc(title.replace(/^🛑/, '⚠️'))}</div><div class="callout__body">${vctWarningParagraphs(e.message)}</div>`
    : `<div class="callout__title">${escHtmlDvc(title)}</div><p>${escHtmlDvc(e.message)}</p>`;
  box.classList.remove('hidden');
}
function dvcHideCriticalError() { $g('dvcCriticalError').classList.add('hidden'); }

function dvcRenderStepper(activeIdx) {
  $g('dvcStepper').innerHTML = DVC_STEPS.map((label, i) => {
    const cls = i < activeIdx ? 'done' : i === activeIdx ? 'active' : '';
    const num = i < activeIdx ? '✓' : String(i + 1);
    return `<div class="merge-step ${cls}"><b>${num}</b>${label}</div>`;
  }).join('');
}

function dvcGoScreen(id, stepIdx) {
  ['dvcScreen1', 'dvcScreen2', 'dvcScreen3'].forEach((s) => $g(s).classList.toggle('hidden', s !== id));
  dvcRenderStepper(stepIdx);
  window.scrollTo(0, 0);
}

// ---------- Screen 2: the two lists ----------

function dvcNameList(names) {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
}

function dvcInfoIcon(title) {
  return `<svg class="dvc-info" viewBox="0 0 16 16" width="15" height="15" role="img" aria-label="${escHtmlDvc(title)}"><title>${escHtmlDvc(title)}</title><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="7.2" y="7" width="1.6" height="4.6" fill="currentColor"/><circle cx="8" cy="4.8" r="1" fill="currentColor"/></svg>`;
}

function dvcCollectionsCell(row) {
  return `<td class="collections-cell">${row.collections.map((c) => `<div>${escHtmlDvc(c)}</div>`).join('') || '<div class="muted">(none)</div>'}</td>`;
}

function dvcRowHtml(listId, row) {
  const checked = dvcState.selected.has(row.key);
  const icon = row.asks.length ? ` ${dvcInfoIcon(`${dvcNameList(row.asks)} ${row.asks.length === 1 ? 'uses' : 'use'} this version`)}` : '';
  const versions = listId === 'older'
    ? `<td>${escHtmlDvc(row.currentVersion)}</td><td>${escHtmlDvc(row.version)}${icon}</td>`
    : `<td>${escHtmlDvc(row.version)}</td>`;
  return `<tr class="${checked ? 'selected' : ''}">
    <td><input type="checkbox" data-key="${escHtmlDvc(row.key)}" ${checked ? 'checked' : ''}></td>
    <td class="mod-name-cell" title="${escHtmlDvc(row.mod)}">${escHtmlDvc(row.mod)}</td>
    ${versions}
    ${dvcCollectionsCell(row)}
  </tr>`;
}

function dvcListHtml(list) {
  const rows = dvcState.lists[list.id];
  if (rows.length === 0) return ''; // an empty list is not shown
  const all = rows.every((r) => dvcState.selected.has(r.key));
  const head = list.columns.map((c) => `<th${c.width ? ` style="width:${c.width}"` : ''}>${c.label}</th>`).join('');
  const legend = rows.some((r) => r.asks.length) ? `<p class="dvc-legend">${dvcInfoIcon(DVC_LEGEND)} ${DVC_LEGEND}</p>` : '';
  return `<section class="dvc-list" data-list="${list.id}">
    <h3 class="dvc-list__title">${list.title}</h3>
    <p class="dvc-list__sub">${list.sub}</p>
    <div class="selection-bar">
      <button class="link-btn" data-pick="all">Select all</button>
      <button class="link-btn" data-pick="none">Select none</button>
      <button class="link-btn" data-pick="invert">Invert</button>
    </div>
    <div class="plan-table-wrap">
      <table class="plan-table">
        <thead><tr><th style="width:34px"><input type="checkbox" data-pick="header" ${all ? 'checked' : ''}></th>${head}</tr></thead>
        <tbody>${rows.map((r) => dvcRowHtml(list.id, r)).join('')}</tbody>
      </table>
    </div>
    ${legend}
  </section>`;
}

function dvcRenderLists() {
  const html = DVC_LISTS.map(dvcListHtml).join('');
  // Drawn with the lists, from the same scan answer, so nothing moves after they show.
  const note = dvcState.manyProfiles ? `<p class="dvc-list__sub">${DVC_MANY_PROFILES}</p>` : '';
  $g('dvcLists').innerHTML = note + (html || `<p class="dvc-empty">${DVC_NOTHING}</p>`);
  $g('dvcRemoveBtn').classList.toggle('hidden', !html);
  dvcUpdateRemoveButton();
}

function dvcUpdateRemoveButton() {
  const n = dvcState.selected.size;
  $g('dvcRemoveBtn').textContent = n === 0 ? 'Remove' : `Remove ${n} item${n === 1 ? '' : 's'}`;
  $g('dvcRemoveBtn').disabled = n === 0;
}

function dvcPick(listId, how, checked) {
  const rows = dvcState.lists[listId];
  for (const r of rows) {
    const on = how === 'all' ? true : how === 'none' ? false : how === 'invert' ? !dvcState.selected.has(r.key) : checked;
    if (on) dvcState.selected.add(r.key); else dvcState.selected.delete(r.key);
  }
  dvcRenderLists();
}

$g('dvcLists').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-pick]');
  if (button) dvcPick(button.closest('.dvc-list').dataset.list, button.dataset.pick);
});
$g('dvcLists').addEventListener('change', (e) => {
  const box = e.target;
  if (box.dataset.pick === 'header') { dvcPick(box.closest('.dvc-list').dataset.list, 'header', box.checked); return; }
  if (!box.dataset.key) return;
  if (box.checked) dvcState.selected.add(box.dataset.key); else dvcState.selected.delete(box.dataset.key);
  dvcRenderLists();
});

function dvcShowLists(data) {
  dvcState.lists = { duplicates: data.duplicates || [], older: data.older || [] };
  dvcState.manyProfiles = !!data.manyProfiles;
  // Ticked: only what the scan could show is safe.
  dvcState.selected = new Set([...dvcState.lists.duplicates, ...dvcState.lists.older].filter((r) => r.ticked).map((r) => r.key));
  dvcRenderLists();
}

// ---------- Screen 1: collection picker + scan ----------

// Real checkbox picker (2026-09-01), ported from Rebuild Missing Files' own
// rmfRenderPickerGroup/rmfUpdatePickCount (web/public/rebuild-missing-app.js) -- same
// .coll-card/.picker-grid component and cart-bar pattern, not a new one-off. Two real differences
// from that source: no per-card "last checked/fixed" sub-line (this tool has no equivalent state to
// show), and the Scan button is NEVER disabled at zero picked -- see dvcUpdatePickCount below.

let dvcCartTagsOpen = false;

function dvcRenderPickerGroup(sectionId, gridId, countId, items, countText) {
  $g(sectionId).classList.toggle('hidden', items.length === 0);
  if (items.length === 0) return;
  $g(countId).textContent = countText;
  const grid = $g(gridId);
  grid.innerHTML = '';
  for (const item of items) {
    dvcState.collectionsById.set(item.modId, item);
    const checkbox = el('input', { type: 'checkbox', 'data-mod-id': item.modId });
    checkbox.checked = dvcState.picked.has(item.modId);
    const subLine = el('div', { class: 'sub' }, `${item.modCount} mod${item.modCount === 1 ? '' : 's'}`);
    const card = el('label', { class: `coll-card${checkbox.checked ? ' sel' : ''}` }, [
      checkbox,
      el('div', { class: 'meta' }, [el('div', { class: 'name' }, item.name), subLine]),
    ]);
    checkbox.addEventListener('change', () => {
      card.classList.toggle('sel', checkbox.checked);
      if (checkbox.checked) dvcState.picked.add(item.modId);
      else dvcState.picked.delete(item.modId);
      dvcUpdatePickCount();
    });
    grid.appendChild(card);
  }
}

function dvcUpdatePickCount() {
  const n = dvcState.picked.size;
  $g('dvcPickCountNum').textContent = String(n);
  $g('dvcPickCountPlural').textContent = n === 1 ? '' : 's';

  const toggleBtn = $g('dvcCartToggleBtn');
  toggleBtn.hidden = n === 0;
  if (n === 0) dvcCartTagsOpen = false;

  const tagList = $g('dvcCartTagList');
  tagList.classList.toggle('open', dvcCartTagsOpen);
  tagList.innerHTML = '';
  for (const id of dvcState.picked) {
    const name = dvcState.collectionsById.get(id)?.name || id;
    const tag = el('span', { class: 'rmf-cartbar__tag' }, [name]);
    const removeBtn = el('button', { title: 'Remove' }, '×');
    removeBtn.addEventListener('click', () => {
      dvcState.picked.delete(id);
      const checkbox = document.querySelector(`.coll-card input[type="checkbox"][data-mod-id="${id}"]`);
      if (checkbox) { checkbox.checked = false; checkbox.closest('.coll-card').classList.remove('sel'); }
      dvcUpdatePickCount();
    });
    tag.appendChild(removeBtn);
    tagList.appendChild(tag);
  }
}
$g('dvcCartToggleBtn').addEventListener('click', () => {
  dvcCartTagsOpen = !dvcCartTagsOpen;
  dvcUpdatePickCount();
});

async function dvcLoadCollections() {
  $g('dvcPickerLoading').classList.remove('hidden');
  try {
    const data = await dvcApi('GET', '/api/duplicate-version-cleanup/collections');
    dvcRenderPickerGroup('dvcInstalledSection', 'dvcInstalledGrid', 'dvcInstalledCount', data.installed || [], `${(data.installed || []).length} found`);
    dvcRenderPickerGroup('dvcWorkshopSection', 'dvcWorkshopGrid', 'dvcWorkshopCount', data.workshop || [], "collections you're authoring, not installed");
  } catch (e) {
    // Best-effort only -- the picker just stays empty if this fails; a whole-install scan still
    // works fine with nothing checked.
  } finally {
    $g('dvcPickerLoading').classList.add('hidden');
  }
}

$g('dvcScanBtn').addEventListener('click', dvcStartScan);
async function dvcStartScan() {
  dvcHideCriticalError();
  $g('dvcScanningState').style.display = '';
  $g('dvcScanBtn').disabled = true;
  const collectionModIds = [...dvcState.picked];
  try {
    dvcShowLists(await dvcApi('POST', '/api/duplicate-version-cleanup/scan', { collectionModIds }));
    dvcGoScreen('dvcScreen2', 1);
  } catch (e) {
    dvcHandleError(e);
  } finally {
    $g('dvcScanningState').style.display = 'none';
    $g('dvcScanBtn').disabled = false;
  }
}

$g('dvcBackBtn').addEventListener('click', () => dvcGoScreen('dvcScreen1', 0));

// No confirm modal (2026-09-01, director's own direct ask).
$g('dvcRemoveBtn').addEventListener('click', () => { dvcStartRemove(); });

// ---------- Screen 3: remove (progress, then result) ----------

async function dvcStartRemove() {
  const keys = [...dvcState.selected];
  dvcHideCriticalError();
  dvcGoScreen('dvcScreen3', 2);
  $g('dvcCleanProgress').style.display = '';
  $g('dvcCleanResult').classList.add('hidden');
  $g('dvcCleanBar').style.width = '0%';
  $g('dvcCleanPhaseText').textContent = 'Starting…';
  $g('dvcCleanRowsContainer').innerHTML = '';
  const cancelBtn = $g('dvcCancelCleanBtn');
  cancelBtn.disabled = true;
  cancelBtn.textContent = 'Cancel';

  try {
    await dvcApi('POST', '/api/duplicate-version-cleanup/remove', { keys });
  } catch (e) {
    $g('dvcCleanProgress').style.display = 'none';
    dvcHandleError(e);
    dvcGoScreen('dvcScreen2', 1);
    return;
  }

  if (dvcState.eventSource) dvcState.eventSource.close();
  const es = new EventSource('/api/duplicate-version-cleanup/remove/events');
  dvcState.eventSource = es;
  es.onmessage = (msg) => dvcHandleRemoveEvent(JSON.parse(msg.data));
}

function dvcItemName(name, version) {
  return [name, version].filter(Boolean).join(' · ') || 'An item';
}

// One line per item: what was done, or why it wasn't.
function dvcResultLine(result) {
  const div = document.createElement('div');
  div.className = 'apply-row';
  const reason = result.ok ? '' : (vctIsIgnoreWarning(result.reason) ? vctIgnoreWarningHtml(result.reason) : `<div class="apply-row__step">${escHtmlDvc(result.reason)}</div>`);
  div.innerHTML = `<div><div class="apply-row__name">${result.ok ? '✓' : '✗'} ${escHtmlDvc(dvcItemName(result.name, result.version))}</div>${reason}</div>`;
  return div;
}

function dvcHandleRemoveEvent(frame) {
  if (frame.type === 'cancellable') {
    $g('dvcCancelCleanBtn').disabled = false;
  } else if (frame.type === 'item-start') {
    $g('dvcCleanPhaseText').textContent = `Item ${frame.index} of ${frame.total} — ${dvcItemName(frame.name, frame.version)}`;
    $g('dvcCleanBar').style.width = `${Math.round(((frame.index - 1) / frame.total) * 100)}%`;
  } else if (frame.type === 'item-phase') {
    const phase = { checking: 'Checking…', linking: 'Linking its new download…', removing: 'Removing…' }[frame.phase] || frame.phase;
    $g('dvcCleanPhaseText').textContent = `Item ${frame.index} of ${frame.total} — ${dvcItemName(frame.name, frame.version)}: ${phase}`;
  } else if (frame.type === 'item-done') {
    $g('dvcCleanBar').style.width = `${Math.round((frame.index / frame.total) * 100)}%`;
    $g('dvcCleanRowsContainer').appendChild(dvcResultLine(frame.result));
  } else if (frame.type === 'remove-complete') {
    if (dvcState.eventSource) { dvcState.eventSource.close(); dvcState.eventSource = null; }
    dvcRenderResult(frame.results, frame.cancelled);
  } else if (frame.type === 'remove-error') {
    if (dvcState.eventSource) { dvcState.eventSource.close(); dvcState.eventSource = null; }
    $g('dvcCleanProgress').style.display = 'none';
    dvcHandleError(new Error(frame.message || 'The cleanup failed.'));
    dvcGoScreen('dvcScreen2', 1);
  }
}

function dvcRenderResult(results, cancelled) {
  $g('dvcCleanProgress').style.display = 'none';
  $g('dvcCleanResult').classList.remove('hidden');
  const removed = results.filter((r) => r.ok).length;
  const failed = results.length - removed;
  const removedText = `Removed ${removed} item${removed === 1 ? '' : 's'}`;
  const callout = $g('dvcCleanResultCallout');
  callout.className = `callout callout--${failed || cancelled ? 'warning' : 'success'}`;
  $g('dvcCleanResultTitle').textContent = failed ? DVC_SOME_FAILED : cancelled ? `Cancelled. ${removedText}` : removedText;
  $g('dvcCleanResultBody').textContent = failed ? `${cancelled ? 'Cancelled. ' : ''}${removedText}.` : '';
  $g('dvcCleanResultBody').classList.toggle('hidden', !failed);
  // Every item attempted, with what happened to it.
  const rows = $g('dvcResultRows');
  rows.innerHTML = '';
  for (const r of results) rows.appendChild(dvcResultLine(r));
}

$g('dvcCancelCleanBtn').addEventListener('click', async () => {
  const btn = $g('dvcCancelCleanBtn');
  btn.textContent = 'Stopping after this item finishes…';
  btn.disabled = true;
  try {
    await dvcApi('POST', '/api/duplicate-version-cleanup/remove/cancel', {});
  } catch (e) {
    // Already finished or already gone -- the stream's own 'remove-complete' event resolves the UI either way.
  }
});

$g('dvcDoneBtn').addEventListener('click', () => {
  dvcState.selected.clear();
  dvcGoScreen('dvcScreen1', 0);
});

// ---------- Reset-on-entry (same seam every other Utilities sub-tab uses, see cleanup-app.js) ----------

function dvcResetOnEntry() {
  // Mid-operation guard ("coming back from another tool starts clean", 2026-09-17): a removal still
  // running (dvcState.eventSource open) must keep running in view when the user comes back. A
  // finished/failed one already closes +nulls its own eventSource, so this never blocks it.
  if (dvcState.eventSource) return;
  dvcState.lists = { duplicates: [], older: [] };
  dvcState.selected.clear();
  dvcState.picked.clear();
  dvcHideCriticalError();
  $g('dvcScanningState').style.display = 'none';
  dvcGoScreen('dvcScreen1', 0);
  dvcUpdatePickCount();
  dvcLoadCollections();
}
window.dvcResetOnEntry = dvcResetOnEntry;

dvcRenderStepper(0);
