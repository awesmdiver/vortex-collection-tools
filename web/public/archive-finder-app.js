'use strict';
// Archive Finder (Utilities sub-tab) -- folded in 2026-07-28 from the standalone "Archive File
// Finder" project (see TECHNICAL.md's "Archive Finder" section for the full writeup). Reuses
// $g/el from cleanup-app.js, same "self-contained area, shared tiny helpers" convention already
// used across this project's other *-app.js files.

const afState = {
  configured: false,
  mode: 'files', // 'files' | 'archives'
  selected: new Map(), // key `${archivePath}|${internalPath}` -> item
  renderMode: 'files', // mode of the currently-rendered result set (survives tree browsing)
  currentUnits: [], // top-level rows for the active mode: file groups, or archive rows
  currentPageUnits: [], // just the file-groups actually rendered on the current page (files mode)
  showSelectedOnly: false,
  pageSize: 25, // 10 | 25 | 50 | 'all'
  page: 1,
  stats: null,
  extensions: ['.esp'],
  outputFolder: '',
  downloadsDir: '', // Settings' own Vortex downloads folder -- for the copy-full-path button
};

const AF_ITEM_KEY = (archivePath, internalPath) => `${archivePath}|${internalPath}`;
const AF_PAGE_SIZE = 25;
let afLastClickedFileCheckbox = null; // for shift-click range select -- see afApplyShiftRange

async function afApi(method, path, body) {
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

function afHandleError(e) {
  $g('afScanLoading').classList.add('hidden');
  if (e instanceof TypeError) {
    const box = $g('afCriticalError');
    box.textContent = '';
    box.appendChild(el('div', { class: 'callout__title' }, '🛑 Can’t Reach the App’s Server'));
    box.appendChild(el('p', {}, 'The local server that runs this app isn’t responding right now. If you closed the window running it (or it crashed), you’ll need to start it back up—clicking Refresh alone won’t fix it until the server itself is running again.'));
    box.classList.remove('hidden');
    return;
  }
  const box = $g('afCriticalError');
  box.textContent = e.message;
  box.classList.remove('hidden');
}

function afFmtDate(ts) {
  if (!ts) return 'never';
  return new Date(ts).toLocaleString();
}

function afFmtSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

// ---------- Load / config ----------

let afPageLoaded = false;
async function loadArchiveFinderPageOnce() {
  if (afPageLoaded) return;
  afPageLoaded = true;
  await afLoadConfig();
  if (afState.configured) await afLoadStats();
  afRunSearch();
}

async function afLoadConfig() {
  $g('afCriticalError').classList.add('hidden');
  try {
    const cfg = await afApi('GET', '/api/archive-finder/config');
    afState.configured = cfg.configured;
    afState.extensions = cfg.extensions || ['.esp'];
    afState.outputFolder = cfg.outputFolder || '';
    afState.downloadsDir = cfg.downloads || '';
    $g('afNotConfigured').classList.toggle('hidden', cfg.configured);
    if (!cfg.configured) {
      // configError (2026-08-27, GitHub issue #4): both fields ARE set, but the database itself
      // couldn't actually be opened (e.g. it's pointed at a folder Vortex manages, or an existing
      // file there isn't recognized as an Archive Finder index) -- show that real reason instead of
      // the generic "go set these up" text, which would be misleading here (they ARE set up).
      if (cfg.configError) {
        $g('afNotConfigured').textContent = cfg.configError;
      } else {
        const afName = window.themedToolName ? window.themedToolName('archive-finder', 'Archive Finder') : 'Archive Finder';
        $g('afNotConfigured').textContent = `Set up your Vortex downloads folder and ${afName} database folder under Settings first.`;
      }
      $g('afMain').classList.add('hidden');
      return;
    }
    $g('afMain').classList.remove('hidden');
    afRenderExtensionTags();
    afUpdateSelectionCount();
  } catch (e) {
    afHandleError(e);
  }
}

// keepFailedLink: mid-scan refresh -- the link is driven by the scan's own running count instead.
async function afLoadStats({ keepFailedLink = false } = {}) {
  const stats = await afApi('GET', '/api/archive-finder/stats');
  afState.stats = stats;
  $g('afStatsMeta').innerHTML = '';
  $g('afStatsMeta').appendChild(el('span', { class: 'accent-count' }, stats.archiveCount.toLocaleString()));
  $g('afStatsMeta').appendChild(document.createTextNode(' archives indexed · '));
  $g('afStatsMeta').appendChild(el('span', { class: 'accent-count' }, stats.fileCount.toLocaleString()));
  $g('afStatsMeta').appendChild(document.createTextNode(` files matched · last scan ${afFmtDate(stats.lastScanned)}`));
  afShowCollectionInfo(stats.collectionInfo, stats.collectionNote);
  if (keepFailedLink) return;
  afShowSevenZipMissing(!!stats.sevenZipMissing);
  afShowFailedLink(stats.errorCount);
}

// Second half of the stats line plus the amber line when Vortex could not be reached at the last refresh.
function afShowCollectionInfo(info, note) {
  const meta = $g('afStatsMeta');
  if (!info) {
    meta.appendChild(document.createTextNode(' · collection info not updated yet'));
  } else {
    meta.appendChild(document.createTextNode(' · '));
    meta.appendChild(el('span', { class: 'accent-count' }, info.collectionCount.toLocaleString()));
    meta.appendChild(document.createTextNode(` collection${info.collectionCount === 1 ? '' : 's'} listing `));
    meta.appendChild(el('span', { class: 'accent-count' }, info.archiveCount.toLocaleString()));
    meta.appendChild(document.createTextNode(` archive${info.archiveCount === 1 ? '' : 's'} · collection info updated ${afFmtDate(info.updatedAt)}`));
  }
  const box = $g('afCollectionNote');
  box.textContent = note ? `⚠️ ${note}` : '';
  box.classList.toggle('hidden', !note);
}

function afShowFailedLink(count) {
  const wrap = $g('afFailedLinkWrap');
  if (count) {
    $g('afFailedLinkAnchor').textContent = `${count} archive${count === 1 ? '' : 's'} failed to read`;
    wrap.classList.remove('hidden');
  } else {
    wrap.classList.add('hidden');
  }
}

// ---------- 7-Zip missing ----------

// One message in place of the failed-archives link: 7-Zip itself could not be started, so no archive
// was actually read (see lib/archive-finder-scanner.js).
function afShowSevenZipMissing(show) {
  $g('afSevenZipMissing').classList.toggle('hidden', !show);
  $g('afLocateSevenZipError').classList.add('hidden');
  if (show) $g('afFailedLinkWrap').classList.add('hidden');
}

$g('afLocateSevenZipBtn').addEventListener('click', async () => {
  const errEl = $g('afLocateSevenZipError');
  errEl.classList.add('hidden');
  try {
    const res = await afApi('POST', '/api/archive-finder/locate-sevenzip');
    if (res.cancelled) return;
    afShowSevenZipMissing(false);
    $g('afScanProgressWrap').classList.remove('hidden');
    $g('afScanProgressText').textContent = 'Found 7-Zip. Click Save & Rescan to read your archives.';
  } catch (e) {
    errEl.textContent = e.message || String(e);
    errEl.classList.remove('hidden');
  }
});

// ---------- Extension tags ----------

function afRenderExtensionTags() {
  const container = $g('afExtensionTags');
  container.innerHTML = '';
  for (const ext of afState.extensions) {
    const removeBtn = el('button', { class: 'af-tag-remove', type: 'button', 'aria-label': 'remove' }, '×');
    removeBtn.addEventListener('click', () => {
      afState.extensions = afState.extensions.filter((e) => e !== ext);
      afRenderExtensionTags();
      afSaveExtensions();
    });
    container.appendChild(el('span', { class: 'badge badge--info' }, [ext + ' ', removeBtn]));
  }
}

function afNormalizeExtension(raw) {
  let ext = raw.trim().toLowerCase();
  if (!ext) return null;
  if (!ext.startsWith('.')) ext = '.' + ext;
  return ext;
}

async function afSaveExtensions() {
  try {
    await afApi('POST', '/api/archive-finder/config', { extensions: afState.extensions });
  } catch (e) {
    afHandleError(e);
  }
}

$g('afAddExtensionBtn').addEventListener('click', () => {
  const ext = afNormalizeExtension($g('afNewExtensionInput').value);
  $g('afNewExtensionInput').value = '';
  if (!ext || afState.extensions.includes(ext)) return;
  afState.extensions.push(ext);
  afRenderExtensionTags();
  afSaveExtensions();
});
$g('afNewExtensionInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $g('afAddExtensionBtn').click(); }
});

// ---------- Scan ----------

let afScanEventSource = null;
let afLastMidScanStats = 0;

$g('afRescanBtn').addEventListener('click', async () => {
  $g('afRescanBtn').disabled = true;
  $g('afCollectionInfoBtn').disabled = true;
  $g('afScanLoading').innerHTML = '<span class="spinner"></span> Scanning&hellip;';
  const wrap = $g('afScanProgressWrap');
  wrap.classList.remove('hidden');
  $g('afScanProgressBar').style.width = '0%';
  $g('afScanProgressText').textContent = 'Starting scan…';
  $g('afScanLoading').classList.remove('hidden');
  afShowFailedLink(0); // a new scan starts with a clean failed count
  $g('afScanSkippedWarn').classList.add('hidden');
  $g('afStopScanBtn').disabled = false;
  $g('afStopScanBtn').classList.remove('hidden');
  $g('afSkipArchiveBtn').classList.add('hidden');

  try {
    await afApi('POST', '/api/archive-finder/scan');
  } catch (e) {
    // A 409 here just means a scan is already running (e.g. from another tab) -- still attach
    // below to watch its progress, same as if this tab had started it.
    if (e.status !== 409) {
      afHandleError(e);
      $g('afRescanBtn').disabled = false;
      $g('afCollectionInfoBtn').disabled = false;
      $g('afScanLoading').classList.add('hidden');
      return;
    }
  }

  if (afScanEventSource) afScanEventSource.close();
  const es = new EventSource('/api/archive-finder/scan/events');
  afScanEventSource = es;
  es.onmessage = (msg) => afHandleScanEvent(JSON.parse(msg.data));
});

// "Update collection info": refreshes only which collections list each archive (no archive is read).
$g('afCollectionInfoBtn').addEventListener('click', async () => {
  $g('afCollectionInfoBtn').disabled = true;
  $g('afRescanBtn').disabled = true;
  $g('afScanLoading').innerHTML = '<span class="spinner"></span> Updating collection info&hellip;';
  $g('afScanLoading').classList.remove('hidden');
  $g('afCriticalError').classList.add('hidden');
  try {
    await afApi('POST', '/api/archive-finder/collections/refresh');
    await afLoadStats({ keepFailedLink: true });
    afRunSearch();
  } catch (e) {
    afHandleError(e);
  } finally {
    $g('afCollectionInfoBtn').disabled = false;
    $g('afRescanBtn').disabled = false;
    $g('afScanLoading').classList.add('hidden');
  }
});

$g('afSkipArchiveBtn').addEventListener('click', () => {
  $g('afSkipArchiveBtn').classList.add('hidden');
  afApi('POST', '/api/archive-finder/scan/skip').catch(afHandleError);
});
$g('afStopScanBtn').addEventListener('click', () => {
  $g('afStopScanBtn').disabled = true;
  afApi('POST', '/api/archive-finder/scan/stop').catch(afHandleError);
});

function afHandleScanEvent(frame) {
  if (frame.type === 'progress') {
    if (frame.phase === 'listing' || frame.phase === 'collections') {
      $g('afScanProgressText').textContent = frame.message;
    } else {
      const pct = frame.total ? Math.round((frame.current / frame.total) * 100) : 100;
      $g('afScanProgressBar').style.width = pct + '%';
      // Past 10 s on one archive, show how long and offer Skip for that one archive.
      const slow = frame.activeSeconds >= 10;
      $g('afScanProgressText').textContent = `${frame.current} / ${frame.total} — ${slow ? 'reading ' : ''}${frame.message}${slow ? ` (${frame.activeSeconds} s)` : ''}`;
      $g('afSkipArchiveBtn').classList.toggle('hidden', !slow);
    }
    // This scan's failures so far (never more than archives read); the stored stats line follows
    // every couple of seconds so both stay in step.
    if (typeof frame.errors === 'number') afShowFailedLink(frame.errors);
    const now = Date.now();
    if (now - afLastMidScanStats > 2000) {
      afLastMidScanStats = now;
      afLoadStats({ keepFailedLink: true }).catch(() => {});
    }
  } else if (frame.type === 'done') {
    $g('afScanProgressText').textContent =
      `${frame.stopped ? 'Stopped' : 'Done'}: ${frame.scanned} scanned, ${frame.skipped} unchanged, ${frame.removed} removed` +
      (frame.errors ? `, ${frame.errors} failed to read` : '') +
      (frame.stopped ? '. The next scan carries on from here.' : '');
    $g('afStopScanBtn').classList.add('hidden');
    $g('afSkipArchiveBtn').classList.add('hidden');
    if (frame.tookTooLong) {
      const n = frame.tookTooLong;
      $g('afScanSkippedWarn').textContent = n === 1
        ? '⚠️ Done. 1 archive took too long and was skipped; it will be tried again next scan.'
        : `⚠️ Done. ${n} archives took too long and were skipped; they will be tried again next scan.`;
      $g('afScanSkippedWarn').classList.remove('hidden');
    }
    $g('afScanProgressBar').style.width = '100%';
    $g('afRescanBtn').disabled = false;
    $g('afCollectionInfoBtn').disabled = false;
    $g('afScanLoading').classList.add('hidden');
    if (afScanEventSource) { afScanEventSource.close(); afScanEventSource = null; }
    afLoadStats();
  } else if (frame.type === 'error') {
    $g('afStopScanBtn').classList.add('hidden');
    $g('afSkipArchiveBtn').classList.add('hidden');
    if (frame.code === 'sevenzip-unavailable') {
      $g('afScanProgressWrap').classList.add('hidden');
      afShowSevenZipMissing(true);
    } else {
      $g('afScanProgressText').textContent = frame.message || 'Scan failed.';
    }
    $g('afRescanBtn').disabled = false;
    $g('afCollectionInfoBtn').disabled = false;
    $g('afScanLoading').classList.add('hidden');
    if (afScanEventSource) { afScanEventSource.close(); afScanEventSource = null; }
  }
}

// ---------- Search ----------

document.querySelectorAll('input[name=afSearchMode]').forEach((radio) => {
  radio.addEventListener('change', (e) => {
    if (!e.target.checked) return;
    afState.mode = e.target.value;
    afCloseTree();
    afRunSearch();
  });
});

let afSearchDebounce = null;
$g('afSearchInput').addEventListener('input', () => {
  clearTimeout(afSearchDebounce);
  afSearchDebounce = setTimeout(afRunSearch, 200);
});
$g('afSearchInput').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  clearTimeout(afSearchDebounce);
  afRunSearch();
});
$g('afSearchBtn').addEventListener('click', () => {
  clearTimeout(afSearchDebounce);
  afRunSearch();
});

function afShowEmptyResults(message) {
  afState.currentUnits = [];
  $g('afResultsTable').classList.add('hidden');
  $g('afArchiveResultsList').classList.add('hidden');
  $g('afPaginationBar').classList.add('hidden');
  $g('afSelectionActions').classList.add('hidden');
  $g('afShowSelectedOnlyLabel').classList.add('hidden');
  afHideSelectAllBanner();
  afUpdateSelectionCount();
  const empty = $g('afNoResults');
  empty.textContent = message;
  empty.classList.remove('hidden');
}

async function afRunSearch() {
  if (!afState.configured) return;
  const q = $g('afSearchInput').value.trim();
  $g('afTreePanel').classList.add('hidden');
  $g('afNoResults').classList.add('hidden');

  // Reset selection on every NEW search -- but paging/page-size within the SAME results (handled
  // elsewhere, never here) must keep it. See DESIGN.md's "Selectable results tables" section.
  afState.selected.clear();
  afState.showSelectedOnly = false;
  $g('afShowSelectedOnlyInput').checked = false;
  afLastClickedFileCheckbox = null;
  afHideSelectAllBanner();
  afUpdateSelectionCount();

  if (afState.stats && afState.stats.archiveCount === 0) {
    afShowEmptyResults('No data available — nothing has been scanned yet. Click Save & Rescan above first.');
    return;
  }
  if (!q) {
    afShowEmptyResults('No matches yet. Type a mod name above.');
    return;
  }

  let rows;
  try {
    rows = await afApi('GET', `/api/archive-finder/search?q=${encodeURIComponent(q)}&mode=${afState.mode}`);
  } catch (e) {
    afHandleError(e);
    return;
  }
  if (!rows.length) {
    afShowEmptyResults(`No matches found for "${q}".`);
    return;
  }

  afState.renderMode = afState.mode;
  afState.currentUnits = afState.mode === 'files' ? afGroupFileRows(rows) : rows;
  afState.page = 1;
  afRenderCurrentPage();
}

// Rows come pre-sorted (archive name, then file name) from the API, so consecutive rows sharing
// an archive are already contiguous -- group them so an archive with many matches collapses to
// one "N matching files" row instead of flooding the list.
function afGroupFileRows(rows) {
  const groups = [];
  let current = null;
  for (const row of rows) {
    if (!current || current.archivePath !== row.archivePath) {
      current = { archivePath: row.archivePath, archiveName: row.archiveName, collections: row.collections || [], items: [] };
      groups.push(current);
    }
    current.items.push(row);
  }
  return groups;
}

function afPaginate(units) {
  const total = units.length;
  const size = afState.pageSize === 'all' ? Math.max(total, 1) : afState.pageSize;
  const totalPages = Math.max(1, Math.ceil(total / size));
  if (afState.page > totalPages) afState.page = totalPages;
  const start = (afState.page - 1) * size;
  return { pageItems: units.slice(start, start + size), totalPages, total };
}

// Every individual file item across the WHOLE current result set (all pages), 'files' mode only --
// the basis for Select All/Invert/Clear (which act on all results, not just the visible page, per
// DESIGN.md's own mockup note) and for the "select all M results" banner's own M.
function afAllFileItems() {
  if (afState.renderMode !== 'files') return [];
  return afState.currentUnits.flatMap((g) => g.items);
}

// "Show selected only" reuses the existing single-item-group render path unchanged: each selected
// file becomes its own one-item "group" (so it renders as a plain, non-expandable row showing its
// own archive name), no re-grouping by archive -- reviewing a hand-picked selection doesn't
// benefit from collapsing it back down.
function afSelectedOnlyUnits() {
  return Array.from(afState.selected.values()).map((item) => ({
    archivePath: item.archivePath, archiveName: item.archiveName, collections: item.collections || [], items: [item],
  }));
}

function afRenderCurrentPage() {
  $g('afResultsTable').classList.add('hidden');
  $g('afArchiveResultsList').classList.add('hidden');
  $g('afTreePanel').classList.add('hidden');

  const isFiles = afState.renderMode === 'files';
  const hasResults = afState.currentUnits.length > 0;
  // The selection bar's Extract/Clear buttons are also how a "Display Archive" tree-view selection
  // gets extracted (see afRenderTreeNode) -- so this only needs to hide for a genuinely empty result
  // set (handled in afShowEmptyResults), not for archives mode itself. Select All/Invert/Clear and
  // "Show selected only" are files-mode-only features and stay harmless no-ops in archives mode
  // (afAllFileItems() returns [] there).
  $g('afSelectionActions').classList.toggle('hidden', !hasResults);
  $g('afShowSelectedOnlyLabel').classList.toggle('hidden', !isFiles || !hasResults);
  if (!hasResults) {
    $g('afPaginationBar').classList.add('hidden');
    afHideSelectAllBanner();
    return;
  }

  const sourceUnits = (isFiles && afState.showSelectedOnly) ? afSelectedOnlyUnits() : afState.currentUnits;
  const { pageItems, totalPages, total } = afPaginate(sourceUnits);
  if (!total) {
    // Only reachable via "Show selected only" with nothing selected -- clear the stale table instead
    // of leaving the previous page's rows on screen with no indication why nothing changed.
    $g('afResultsTable').classList.add('hidden');
    $g('afResultsBody').innerHTML = '';
    $g('afPaginationBar').classList.add('hidden');
    afHideSelectAllBanner();
    afUpdateSelectionCount();
    return;
  }
  if (isFiles) afRenderFileResultsPage(pageItems);
  else afRenderArchiveResultsPage(pageItems);
  afUpdatePaginationBar(totalPages, total);
  if (isFiles) afUpdateSelectionCount();
}

function afUpdatePaginationBar(totalPages, total) {
  const bar = $g('afPaginationBar');
  bar.classList.remove('hidden');
  $g('afPageIndicator').textContent = `Page ${afState.page} of ${totalPages} (${total} result${total === 1 ? '' : 's'})`;
  $g('afPrevPageBtn').disabled = afState.page <= 1;
  $g('afNextPageBtn').disabled = afState.page >= totalPages;
  document.querySelectorAll('.af-page-size-btn').forEach((btn) => {
    const v = btn.dataset.size === 'all' ? 'all' : Number(btn.dataset.size);
    const active = v === afState.pageSize;
    btn.classList.toggle('btn--primary', active);
    btn.classList.toggle('btn--ghost', !active);
  });
}

document.querySelectorAll('.af-page-size-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    afState.pageSize = btn.dataset.size === 'all' ? 'all' : Number(btn.dataset.size);
    afState.page = 1;
    afRenderCurrentPage();
  });
});
$g('afPrevPageBtn').addEventListener('click', () => {
  if (afState.page > 1) { afState.page--; afRenderCurrentPage(); }
});
$g('afNextPageBtn').addEventListener('click', () => {
  afState.page++; afRenderCurrentPage();
});

function afRenderFileResultsPage(groups) {
  afState.currentPageUnits = groups;
  $g('afResultsTable').classList.remove('hidden');
  const body = $g('afResultsBody');
  body.innerHTML = '';
  for (const group of groups) {
    if (group.items.length === 1) {
      body.appendChild(afBuildFileRow(group.items[0], false));
      continue;
    }
    body.appendChild(afBuildGroupRow(group));
    for (const row of group.items) {
      const tr = afBuildFileRow(row, true);
      tr.classList.add('hidden');
      body.appendChild(tr);
    }
  }
  afUpdateHeaderCheckboxState();
  afCheckSelectAllBanner();
}

// Nexus-style download filenames typically end "-<modId>-<version>-<timestamp>.<ext>" (version can
// itself be dash-joined, e.g. "4-1-6" for v4.1.6) -- strip that tail when it parses confidently so
// the table shows a readable mod name instead of the raw download filename. Falls back to the full
// name for anything that doesn't match this exact shape -- this project's own naming-convention
// code (lib/download-naming.js) already notes a newer, space-separated Vortex download format that
// this deliberately does NOT also try to parse; better to show the full name than guess wrong on an
// unfamiliar pattern.
const AF_ARCHIVE_SUFFIX_RE = /^(.+?)-(\d{2,8})-(\d+(?:-\d+){0,3})-(\d{9,11})(\.[a-z0-9]+)$/i;
function afStripArchiveSuffix(fullName) {
  const m = fullName.match(AF_ARCHIVE_SUFFIX_RE);
  return m ? m[1] : fullName;
}

function afFullArchivePath(archiveName) {
  const dir = (afState.downloadsDir || '').replace(/\//g, '\\').replace(/\\+$/, '');
  return dir ? `${dir}\\${archiveName}` : archiveName;
}

function afCopyToClipboard(text, btn) {
  const finish = () => {
    const old = btn.textContent;
    btn.textContent = '✓';
    btn.classList.add('done');
    setTimeout(() => { btn.textContent = old; btn.classList.remove('done'); }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(finish).catch(finish);
  } else {
    finish();
  }
}

// "Found in collection" cell: every collection that lists the archive, on one line (ellipsis), a count when
// there is more than one, and the full list on hover. None at all is a muted "None".
function afBuildCollectionCell(collections) {
  if (!collections || !collections.length) return el('span', { class: 'muted' }, 'None');
  const names = collections.map((c) => (c.version ? `${c.name} (${c.version})` : c.name));
  const kids = [el('span', { class: 'af-coll-names' }, collections.map((c) => c.name).join(', '))];
  if (collections.length > 1) kids.push(el('span', { class: 'accent-count' }, String(collections.length)));
  return el('div', { class: 'af-coll-cell', title: names.join('\n') }, kids);
}

// Shared "readable name + hover-revealed copy-full-path button" cell, used by both a plain file
// row's own archive column and a group row's archive column.
function afBuildArchiveCell(archiveName) {
  const displayName = afStripArchiveSuffix(archiveName);
  const nameSpan = el('span', { class: 'af-arch-name', title: archiveName }, displayName);
  const copyBtn = el('button', { type: 'button', class: 'af-copy-btn', title: 'Copy full path' }, '⧉');
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    afCopyToClipboard(afFullArchivePath(archiveName), copyBtn);
  });
  return el('div', { class: 'af-arch-cell' }, [nameSpan, copyBtn]);
}

function afSetItemSelected(item, checked) {
  const key = AF_ITEM_KEY(item.archivePath, item.internalPath);
  if (checked) afState.selected.set(key, item);
  else afState.selected.delete(key);
}

// Shift-click range select (DESIGN.md's "Selectable results tables" section) -- toggles every FILE
// row checkbox (never group-row checkboxes) between the last individually-clicked one and the one
// just clicked, to match `checked`. Reuses each row's own 'change' handler (via a dispatched event)
// for the actual state update, rather than duplicating that logic here -- toCb is skipped since its
// own 'change' handler already runs normally for the checkbox the user actually clicked.
function afApplyShiftRange(fromCb, toCb, checked) {
  const all = Array.from(document.querySelectorAll('#afResultsBody tr.af-file-row input[type=checkbox]'));
  const i1 = all.indexOf(fromCb);
  const i2 = all.indexOf(toCb);
  if (i1 === -1 || i2 === -1) return;
  const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
  for (let i = lo; i <= hi; i++) {
    const cb = all[i];
    if (cb === toCb) continue;
    if (cb.checked !== checked) {
      cb.checked = checked;
      cb.dispatchEvent(new Event('change'));
    }
  }
}

function afBuildFileRow(row, indented) {
  const key = AF_ITEM_KEY(row.archivePath, row.internalPath);
  const item = { archivePath: row.archivePath, internalPath: row.internalPath, fileName: row.fileName, archiveName: row.archiveName, collections: row.collections || [] };
  const checkbox = el('input', { type: 'checkbox' });
  if (afState.selected.has(key)) checkbox.checked = true;

  const tr = el('tr', { class: indented ? 'af-file-row group-child' : 'af-file-row' }, [
    el('td', { class: 'col-check' }, [checkbox]),
    el('td', {}, row.fileName),
    el('td', { class: 'col-ext' }, row.extension),
    el('td', {}, indented ? '' : [afBuildArchiveCell(row.archiveName)]),
    el('td', {}, indented ? '' : [afBuildCollectionCell(row.collections)]),
  ]);
  tr.dataset.key = key;
  tr.classList.toggle('selected', checkbox.checked);

  checkbox.addEventListener('click', (e) => {
    if (e.shiftKey && afLastClickedFileCheckbox && afLastClickedFileCheckbox !== checkbox) {
      afApplyShiftRange(afLastClickedFileCheckbox, checkbox, checkbox.checked);
    }
    afLastClickedFileCheckbox = checkbox;
  });
  checkbox.addEventListener('change', (e) => {
    afSetItemSelected(item, e.target.checked);
    tr.classList.toggle('selected', e.target.checked);
    if (indented) afSyncGroupCheckbox(tr);
    afUpdateSelectionCount();
    afUpdateHeaderCheckboxState();
    afCheckSelectAllBanner();
  });
  return tr;
}

function afBuildGroupRow(group) {
  const items = group.items.map((row) => ({ archivePath: row.archivePath, internalPath: row.internalPath, fileName: row.fileName, archiveName: row.archiveName }));
  const selectedCount = items.filter((it) => afState.selected.has(AF_ITEM_KEY(it.archivePath, it.internalPath))).length;

  const groupCheckbox = el('input', { type: 'checkbox' });
  groupCheckbox.checked = selectedCount === items.length;
  groupCheckbox.indeterminate = selectedCount > 0 && selectedCount < items.length;

  const toggleBtn = el('button', { type: 'button', class: 'af-expander' }, `▸ ${items.length} matching files`);

  const tr = el('tr', { class: 'group-row' }, [
    el('td', { class: 'col-check' }, [groupCheckbox]),
    el('td', {}, [toggleBtn]),
    el('td', { class: 'col-ext' }, [el('span', { class: 'muted' }, '—')]),
    el('td', {}, [afBuildArchiveCell(group.archiveName)]),
    el('td', {}, [afBuildCollectionCell(group.collections)]),
  ]);
  tr.classList.toggle('selected', groupCheckbox.checked);

  groupCheckbox.addEventListener('change', () => {
    const checked = groupCheckbox.checked;
    groupCheckbox.indeterminate = false;
    for (const it of items) afSetItemSelected(it, checked);
    tr.classList.toggle('selected', checked);
    let sib = tr.nextElementSibling;
    while (sib && sib.classList.contains('group-child')) {
      sib.querySelector('input[type=checkbox]').checked = checked;
      sib.classList.toggle('selected', checked);
      sib = sib.nextElementSibling;
    }
    afUpdateSelectionCount();
    afUpdateHeaderCheckboxState();
    afCheckSelectAllBanner();
  });

  toggleBtn.addEventListener('click', () => {
    let sib = tr.nextElementSibling;
    const wasCollapsed = sib && sib.classList.contains('hidden');
    while (sib && sib.classList.contains('group-child')) {
      sib.classList.toggle('hidden');
      sib = sib.nextElementSibling;
    }
    toggleBtn.textContent = `${wasCollapsed ? '▾' : '▸'} ${items.length} matching files`;
  });

  return tr;
}

function afSyncGroupCheckbox(childRow) {
  let groupRow = childRow.previousElementSibling;
  while (groupRow && !groupRow.classList.contains('group-row')) {
    groupRow = groupRow.previousElementSibling;
  }
  if (!groupRow) return;
  const groupCheckbox = groupRow.querySelector('input[type=checkbox]');
  let sib = groupRow.nextElementSibling;
  let total = 0;
  let checkedCount = 0;
  while (sib && sib.classList.contains('group-child')) {
    total++;
    if (sib.querySelector('input[type=checkbox]').checked) checkedCount++;
    sib = sib.nextElementSibling;
  }
  const allChecked = total > 0 && checkedCount === total;
  groupCheckbox.checked = allChecked;
  groupCheckbox.indeterminate = checkedCount > 0 && checkedCount < total;
  groupRow.classList.toggle('selected', allChecked);
}

// Recomputes every rendered row's checkbox/selected-class from afState.selected -- used after a
// BULK change that doesn't go through any one row's own 'change' handler (the header checkbox,
// Select All/Invert/Clear, and the "select all M results" banner button all touch afState.selected
// directly for many items at once, then call this instead of dispatching N synthetic events).
function afRefreshRowsFromState() {
  document.querySelectorAll('#afResultsBody tr.af-file-row').forEach((tr) => {
    const cb = tr.querySelector('input[type=checkbox]');
    const checked = afState.selected.has(tr.dataset.key);
    cb.checked = checked;
    tr.classList.toggle('selected', checked);
  });
  document.querySelectorAll('#afResultsBody tr.group-row').forEach((tr) => {
    afSyncGroupCheckbox(tr.nextElementSibling && tr.nextElementSibling.classList.contains('group-child') ? tr.nextElementSibling : tr);
  });
  afUpdateHeaderCheckboxState();
}

function afCurrentPageFlatItems() {
  return (afState.currentPageUnits || []).flatMap((g) => g.items);
}

function afUpdateHeaderCheckboxState() {
  const headerCb = $g('afHeaderCheckbox');
  if (!headerCb) return;
  const pageItems = afCurrentPageFlatItems();
  const selectedCount = pageItems.filter((it) => afState.selected.has(AF_ITEM_KEY(it.archivePath, it.internalPath))).length;
  headerCb.checked = pageItems.length > 0 && selectedCount === pageItems.length;
  headerCb.indeterminate = selectedCount > 0 && selectedCount < pageItems.length;
}

// The Gmail/GitHub "Select all M results?" pattern -- the header checkbox only ever selects the
// current PAGE; when the whole result set is bigger than that, offer to extend the selection to
// everything. Suppressed while reviewing "Show selected only" (trivially always page-selected
// there) and once every result is already selected (nothing left to offer).
function afCheckSelectAllBanner() {
  if (afState.renderMode !== 'files' || afState.showSelectedOnly) { afHideSelectAllBanner(); return; }
  const allItems = afAllFileItems();
  const total = allItems.length;
  const pageItems = afCurrentPageFlatItems();
  const pageSelectedCount = pageItems.filter((it) => afState.selected.has(AF_ITEM_KEY(it.archivePath, it.internalPath))).length;
  const allPageSelected = pageItems.length > 0 && pageSelectedCount === pageItems.length;
  const allAlreadySelected = total > 0 && allItems.every((it) => afState.selected.has(AF_ITEM_KEY(it.archivePath, it.internalPath)));
  if (allPageSelected && total > pageItems.length && !allAlreadySelected) {
    $g('afSelectAllBannerPageCount').textContent = pageItems.length;
    $g('afSelectAllBannerTotalCount').textContent = total;
    $g('afSelectAllBanner').classList.remove('hidden');
  } else {
    afHideSelectAllBanner();
  }
}
function afHideSelectAllBanner() {
  $g('afSelectAllBanner').classList.add('hidden');
}

function afRenderArchiveResultsPage(rows) {
  const list = $g('afArchiveResultsList');
  list.classList.remove('hidden');
  list.innerHTML = '';
  for (const row of rows) {
    const children = [
      el('span', {}, row.archiveName),
      el('span', { class: 'muted', style: 'margin-left: 10px;' }, afFmtSize(row.size)),
    ];
    if (row.collections && row.collections.length) children.push(el('span', { class: 'muted af-coll-inline', title: row.collections.map((c) => c.name).join('\n') }, `In collection: ${row.collections.map((c) => c.name).join(', ')}`));
    if (row.scanError) children.push(el('span', { class: 'badge badge--critical', style: 'margin-left: 10px;', title: row.scanError }, 'unreadable'));
    const li = el('li', {}, children);
    if (!row.scanError) {
      li.style.cursor = 'pointer';
      li.addEventListener('click', () => afOpenTree(row));
    } else {
      li.style.opacity = '0.6';
    }
    list.appendChild(li);
  }
}

async function afOpenTree(archiveRow) {
  $g('afArchiveResultsList').classList.add('hidden');
  const panel = $g('afTreePanel');
  panel.classList.remove('hidden');
  $g('afTreeArchiveName').textContent = archiveRow.archiveName;
  const body = $g('afTreeBody');
  body.textContent = 'Loading contents…';
  try {
    const data = await afApi('GET', `/api/archive-finder/archive-tree?id=${archiveRow.archiveId}`);
    body.innerHTML = '';
    body.appendChild(afRenderTreeNode(data.tree, data.archivePath, true));
  } catch (e) {
    body.innerHTML = '';
    body.appendChild(el('p', { class: 'muted' }, e.message));
  }
}

function afRenderTreeNode(node, archivePath, isRoot) {
  if (node.type === 'file') {
    const key = AF_ITEM_KEY(archivePath, node.internalPath);
    const checkbox = el('input', { type: 'checkbox' });
    if (afState.selected.has(key)) checkbox.checked = true;
    const item = { archivePath, internalPath: node.internalPath, fileName: node.name, archiveName: afArchivePathBaseName(archivePath) };
    checkbox.addEventListener('change', (e) => {
      if (e.target.checked) afState.selected.set(key, item);
      else afState.selected.delete(key);
      afUpdateSelectionCount();
    });
    return el('div', { style: 'display: flex; gap: 10px; align-items: center; padding: 4px 0;' }, [
      checkbox,
      el('span', {}, node.name),
      el('span', { class: 'muted' }, afFmtSize(node.size)),
    ]);
  }

  if (isRoot) {
    const container = document.createElement('div');
    for (const child of node.children) container.appendChild(afRenderTreeNode(child, archivePath, false));
    return container;
  }

  const details = el('details', {}, [el('summary', {}, node.name)]);
  for (const child of node.children) details.appendChild(afRenderTreeNode(child, archivePath, false));
  return details;
}

function afArchivePathBaseName(p) {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1];
}

$g('afCloseTreeBtn').addEventListener('click', afCloseTree);
function afCloseTree() {
  $g('afTreePanel').classList.add('hidden');
  if (afState.mode === 'archives' && afState.currentUnits.length) afRenderCurrentPage();
}

function afUpdateSelectionCount() {
  const n = afState.selected.size;
  const total = afAllFileItems().length;
  $g('afSelectionCount').textContent = total ? `${n} of ${total} selected` : (n ? `${n} selected` : '');
  const extractBtn = $g('afExtractBtn');
  extractBtn.textContent = `Extract Selected (${n})`;
  extractBtn.disabled = n === 0;
}

$g('afSelectAllBtn').addEventListener('click', () => {
  for (const it of afAllFileItems()) afSetItemSelected(it, true);
  afRefreshRowsFromState();
  afUpdateSelectionCount();
  afCheckSelectAllBanner();
});
$g('afInvertSelectionBtn').addEventListener('click', () => {
  for (const it of afAllFileItems()) {
    const key = AF_ITEM_KEY(it.archivePath, it.internalPath);
    afSetItemSelected(it, !afState.selected.has(key));
  }
  afRefreshRowsFromState();
  afUpdateSelectionCount();
  afCheckSelectAllBanner();
});
$g('afClearSelectionBtn').addEventListener('click', () => {
  afState.selected.clear();
  document.querySelectorAll('#afTreeBody input[type=checkbox]').forEach((cb) => { cb.checked = false; cb.indeterminate = false; });
  afRefreshRowsFromState();
  afUpdateSelectionCount();
  afHideSelectAllBanner();
});
$g('afSelectAllBannerBtn').addEventListener('click', () => {
  for (const it of afAllFileItems()) afSetItemSelected(it, true);
  afRefreshRowsFromState();
  afUpdateSelectionCount();
  afHideSelectAllBanner();
});
$g('afHeaderCheckbox').addEventListener('change', (e) => {
  const checked = e.target.checked;
  for (const it of afCurrentPageFlatItems()) afSetItemSelected(it, checked);
  afRefreshRowsFromState();
  afUpdateSelectionCount();
  afCheckSelectAllBanner();
});
$g('afShowSelectedOnlyInput').addEventListener('change', (e) => {
  afState.showSelectedOnly = e.target.checked;
  afState.page = 1;
  afRenderCurrentPage();
});

// ---------- Extraction ----------

// One modal, four inner states, toggled by section visibility -- mirrors the file-retriever's own
// #frProgress/#frResult sibling-section pattern rather than stacking separate modal overlays:
//   form     -- destination picker (today's only state)
//   warning  -- some selected items collide with an existing destination file; confirm-first
//   progress -- spinner while the real (or overwrite) extract request is in flight
//   result   -- summary callout (+ failures list, if any) and a Return button
function afExtractSetState(state) {
  $g('afExtractFormSection').classList.toggle('hidden', state !== 'form');
  $g('afExtractOverwriteWarning').classList.toggle('hidden', state !== 'warning');
  $g('afExtractProgress').classList.toggle('hidden', state !== 'progress');
  $g('afExtractResult').classList.toggle('hidden', state !== 'result');
  $g('afExtractCancelBtn').classList.toggle('hidden', state === 'progress' || state === 'result');
  $g('afExtractConfirmBtn').classList.toggle('hidden', state !== 'form');
  $g('afExtractOverwriteConfirmBtn').classList.toggle('hidden', state !== 'warning');
  $g('afExtractReturnBtn').classList.toggle('hidden', state !== 'result');
}

// Keys of items the most recent extraction actually wrote (ok:true) -- read by the Return button to
// clear only those rows out of the main results table, per-key so a partial-failure batch correctly
// leaves the failed rows in place for a retry.
let afExtractLastOkKeys = [];

$g('afExtractBtn').addEventListener('click', () => {
  if (!afState.selected.size) return;
  $g('afExtractCount').textContent = afState.selected.size;
  $g('afExtractDestInput').value = afState.outputFolder;
  $g('afExtractResults').innerHTML = '';
  $g('afExtractResults').classList.add('hidden');
  afExtractSetState('form');
  $g('afExtractModal').classList.remove('hidden');
});
$g('afExtractCancelBtn').addEventListener('click', () => {
  $g('afExtractModal').classList.add('hidden');
});
$g('afExtractBrowseBtn').addEventListener('click', async () => {
  try {
    const res = await afApi('POST', '/api/settings/browse-folder', { title: 'Choose an extraction destination', initialDir: $g('afExtractDestInput').value.trim() || undefined });
    if (res.path) $g('afExtractDestInput').value = res.path;
  } catch (e) {
    afHandleError(e);
  }
});

// Shared by both the no-collision path (confirm click) and the overwrite-confirmed path (warning's
// own confirm click) -- only the `overwrite` flag differs between them.
async function afRunExtraction(overwrite) {
  const outputFolder = $g('afExtractDestInput').value.trim();
  const flat = $g('afExtractFlatInput').checked;
  const items = Array.from(afState.selected.values()).map((it) => ({ archivePath: it.archivePath, internalPath: it.internalPath }));
  const labels = Array.from(afState.selected.values());
  afExtractSetState('progress');
  try {
    const res = await afApi('POST', '/api/archive-finder/extract', { items, outputFolder, flat, overwrite });
    afState.outputFolder = res.outputFolder;

    const archivePaths = new Set();
    const failedRows = [];
    res.results.forEach((r, i) => {
      if (r.ok) {
        archivePaths.add(items[i].archivePath);
      } else {
        const label = labels[i] ? labels[i].fileName : r.key;
        failedRows.push(`✗ ${label}: ${r.error}`);
      }
    });
    afExtractLastOkKeys = res.results.filter((r) => r.ok).map((r) => r.key);
    const okCount = res.results.length - failedRows.length;
    const allOk = failedRows.length === 0;

    const resultsEl = $g('afExtractResults');
    resultsEl.innerHTML = '';
    if (failedRows.length > 0) {
      failedRows.forEach((line) => resultsEl.appendChild(el('li', { class: 'fail' }, line)));
      resultsEl.classList.remove('hidden');
    } else {
      resultsEl.classList.add('hidden');
    }

    $g('afExtractResultCallout').className = `callout ${allOk ? 'callout--success' : 'callout--warning'}`;
    // Full-success copy is the reviewed pick from the archive-finder-overwrite-and-completion-copy
    // queue item ("All done!" / "Successfully extracted {n} files from {m} archives."). The
    // partial-failure line is this task's own (that copy pass only covered the full-success case) --
    // matches this app's own established "N of M -- X failed (see below)" convention (see
    // clear-update-flags-app.js's cufRenderResult), so it's consistent house style, not an
    // unreviewed placeholder, but flagging it since it wasn't part of that Gemini pass.
    $g('afExtractResultTitle').textContent = allOk ? '🎉 All done!' : '⚠️ Extracted with some problems';
    $g('afExtractResultBody').textContent = allOk
      ? `Successfully extracted ${okCount} file${okCount === 1 ? '' : 's'} from ${archivePaths.size} archive${archivePaths.size === 1 ? '' : 's'}.`
      : `${okCount} of ${res.results.length} extracted (${failedRows.length} failed) — see below.`;
    afExtractSetState('result');
  } catch (e) {
    afExtractSetState('form'); // let the user see the error and retry rather than stranding them mid-flow
    afHandleError(e);
  }
}

$g('afExtractConfirmBtn').addEventListener('click', async () => {
  const outputFolder = $g('afExtractDestInput').value.trim();
  const flat = $g('afExtractFlatInput').checked;
  const items = Array.from(afState.selected.values()).map((it) => ({ archivePath: it.archivePath, internalPath: it.internalPath }));
  $g('afExtractConfirmBtn').disabled = true;
  try {
    const check = await afApi('POST', '/api/archive-finder/extract', { items, outputFolder, flat, checkOnly: true });
    if (check.results.some((r) => r.collides)) {
      afExtractSetState('warning');
    } else {
      await afRunExtraction(false);
    }
  } catch (e) {
    afHandleError(e);
  } finally {
    $g('afExtractConfirmBtn').disabled = false;
  }
});
$g('afExtractOverwriteConfirmBtn').addEventListener('click', async () => {
  $g('afExtractOverwriteConfirmBtn').disabled = true;
  try {
    await afRunExtraction(true);
  } finally {
    $g('afExtractOverwriteConfirmBtn').disabled = false;
  }
});
$g('afExtractReturnBtn').addEventListener('click', () => {
  $g('afExtractModal').classList.add('hidden');
  const okKeys = afExtractLastOkKeys;
  afExtractLastOkKeys = [];
  if (!okKeys.length) return;
  const okKeySet = new Set(okKeys);
  for (const key of okKeySet) afState.selected.delete(key);
  // Individual file rows only exist in 'files' mode's currentUnits (archive-grouped items);
  // 'archives' mode's currentUnits are whole-archive rows with no per-file entries to remove.
  if (afState.renderMode === 'files') {
    for (const group of afState.currentUnits) {
      group.items = group.items.filter((it) => !okKeySet.has(AF_ITEM_KEY(it.archivePath, it.internalPath)));
    }
    afState.currentUnits = afState.currentUnits.filter((g) => g.items.length > 0);
    afRenderCurrentPage();
  }
  afUpdateSelectionCount();
});

// ---------- Failed archives ----------

const afFailedSelected = new Set();
const afFailedNames = new Map();

$g('afFailedLinkAnchor').addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    const rows = await afApi('GET', '/api/archive-finder/failed-archives');
    afFailedSelected.clear();
    afRenderFailedList(rows);
    $g('afFailedResults').innerHTML = '';
    $g('afFailedModal').classList.remove('hidden');
  } catch (err) {
    afHandleError(err);
  }
});

// One expandable group per distinct reason, with a count, so a thousand identical failures read as
// one line ("Corrupt or incomplete: 12") instead of a wall of rows.
function afRenderFailedList(rows) {
  const list = $g('afFailedList');
  list.innerHTML = '';
  afFailedNames.clear();
  const groups = new Map();
  for (const row of rows) {
    afFailedNames.set(row.archiveId, row.archiveName);
    if (!groups.has(row.reason)) groups.set(row.reason, []);
    groups.get(row.reason).push(row);
  }
  const ordered = Array.from(groups).sort((a, b) => b[1].length - a[1].length);
  for (const [reason, groupRows] of ordered) {
    const rowBoxes = [];
    const ul = el('ul', { class: 'sync-result-list' });
    for (const row of groupRows) {
      const checkbox = el('input', { type: 'checkbox' });
      rowBoxes.push(checkbox);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) afFailedSelected.add(row.archiveId);
        else afFailedSelected.delete(row.archiveId);
        afUpdateFailedSelectionCount();
      });
      ul.appendChild(el('li', {}, [
        checkbox,
        el('strong', { style: 'margin-left: 8px;' }, row.archiveName),
      ]));
    }
    const groupBox = el('input', { type: 'checkbox', 'aria-label': `Select all: ${reason}` });
    groupBox.addEventListener('click', (e) => e.stopPropagation());
    groupBox.addEventListener('change', () => {
      for (const cb of rowBoxes) {
        cb.checked = groupBox.checked;
        cb.dispatchEvent(new Event('change'));
      }
    });
    list.appendChild(el('details', {}, [
      el('summary', {}, [groupBox, el('span', { style: 'margin-left: 8px;' }, `${reason}: ${groupRows.length}`)]),
      ul,
    ]));
  }
  afUpdateFailedSelectionCount();
}

function afUpdateFailedSelectionCount() {
  $g('afFailedSelectAllInput').checked = false;
}

$g('afFailedSelectAllInput').addEventListener('change', (e) => {
  document.querySelectorAll('#afFailedList input[type=checkbox]').forEach((cb) => {
    cb.checked = e.target.checked;
    cb.dispatchEvent(new Event('change'));
  });
});

function afCloseFailedModal() {
  $g('afFailedModal').classList.add('hidden');
  afLoadStats();
}

// Close three more ways besides the Close button: the corner x, Esc, and a click outside the box.
$g('afFailedCloseBtn').addEventListener('click', afCloseFailedModal);
$g('afFailedXBtn').addEventListener('click', afCloseFailedModal);
$g('afFailedModal').addEventListener('click', (e) => {
  if (e.target === $g('afFailedModal')) afCloseFailedModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($g('afFailedModal').classList.contains('hidden')) return;
  if (!$g('afDeleteConfirmModal').classList.contains('hidden')) return; // Esc closes the top pop-up only
  afCloseFailedModal();
});

$g('afFailedUntrackBtn').addEventListener('click', async () => {
  if (!afFailedSelected.size) return;
  const archiveIds = Array.from(afFailedSelected);
  try {
    const res = await afApi('POST', '/api/archive-finder/failed-archives/untrack', { archiveIds });
    afReportFailedAction(res.results, 'Removed from index');
    const remaining = await afApi('GET', '/api/archive-finder/failed-archives');
    afFailedSelected.clear();
    afRenderFailedList(remaining);
  } catch (e) {
    afHandleError(e);
  }
});

// Serious register -- a permanent, no-undo disk delete. Confirm modal (not a native confirm())
// matches this project's own established pattern for destructive actions (see cleanupDeleteConfirmModal).
let afPendingFailedDeleteIds = null;
$g('afFailedDeleteBtn').addEventListener('click', () => {
  if (!afFailedSelected.size) return;
  afPendingFailedDeleteIds = Array.from(afFailedSelected);
  const n = afPendingFailedDeleteIds.length;
  $g('afDeleteConfirmModalText').textContent = n > 50
    ? `Delete ${n} files from disk? This can't be undone.`
    : `This permanently deletes ${n} file(s) from disk. This cannot be undone.`;
  $g('afDeleteConfirmModal').classList.remove('hidden');
});
$g('afDeleteConfirmCancelBtn').addEventListener('click', () => {
  $g('afDeleteConfirmModal').classList.add('hidden');
  afPendingFailedDeleteIds = null;
});
$g('afDeleteConfirmOkBtn').addEventListener('click', async () => {
  $g('afDeleteConfirmModal').classList.add('hidden');
  const archiveIds = afPendingFailedDeleteIds;
  afPendingFailedDeleteIds = null;
  if (!archiveIds) return;
  try {
    const res = await afApi('POST', '/api/archive-finder/failed-archives/delete-file', { archiveIds });
    afReportFailedAction(res.results, 'Deleted from disk');
    const remaining = await afApi('GET', '/api/archive-finder/failed-archives');
    afFailedSelected.clear();
    afRenderFailedList(remaining);
  } catch (e) {
    afHandleError(e);
  }
});

function afReportFailedAction(results, okLabel) {
  const resultsEl = $g('afFailedResults');
  resultsEl.innerHTML = '';
  for (const r of results) {
    const name = afFailedNames.get(r.archiveId) || `archive #${r.archiveId}`;
    resultsEl.appendChild(r.ok
      ? el('p', { class: 'ok' }, `✓ ${okLabel}: ${name}`)
      : el('p', { class: 'fail' }, `✗ ${name}: ${r.error}`));
  }
}
