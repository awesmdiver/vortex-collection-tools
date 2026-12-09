'use strict';
// Settings UI -- talks only to /api/settings. Fully independent of app.js/sync-app.js, same
// convention as sync-app.js's own header comment: its own tiny $/api helpers so this area can be
// worked on without touching the already-validated Rebuild/Update Collection code at all.

function $g(id) { return document.getElementById(id); }

// Declared up top (not near its listeners further down) so loadSettings()'s own reset of it can
// never run into a temporal-dead-zone ordering question -- see the "Unsaved-changes navigation
// guard" section below for how this is tracked and used.
let settingsDirty = false;

// Fields with no valid blank state -- Rebuild Collection can't scan a collection without
// staging/downloads, and Update Collection can't save a backup without somewhere real to put it.
// backupRoot/state are deliberately excluded: backupRoot only matters if backups are turned on
// (off by default), and state auto-detects a real default.
// label is a FUNCTION, not a static string -- the parenthetical tool name needs to reflect
// whichever brand theme is active when the "missing required field" message actually renders
// (window.themedToolName, theme.js), not whatever was true when this file loaded.
// App Data (2026-09-14, "split Logs from App Data"): ucv2TrackingDir/cleanupExcludeListDir/
// archiveFinderDbDir/modExceptionListDir are RETIRED from this list (and their own Settings fields
// removed entirely) -- appDataDir replaces all four, one required field instead of four.
const REQUIRED_FIELDS = [
  { key: 'staging', inputId: 'settingsStagingInput', label: () => 'Vortex staging folder' },
  { key: 'downloads', inputId: 'settingsDownloadsInput', label: () => 'Vortex downloads folder' },
  { key: 'syncBackupRoot', inputId: 'settingsSyncBackupRootInput', label: () => `Backups folder (${themedName('sync', 'Update Collection')})` },
  { key: 'skyrimDataDir', inputId: 'settingsSkyrimDataDirInput', label: () => `Skyrim Data folder (${themedName('missing-masters', 'Missing Masters')})` },
  { key: 'pluginsListDir', inputId: 'settingsPluginsListDirInput', label: () => `Plugins.txt location (${themedName('missing-masters', 'Missing Masters')})` },
  { key: 'dummyMastersOutputDir', inputId: 'settingsDummyMastersOutputDirInput', label: () => `Dummy Masters output folder (${themedName('missing-masters', 'Missing Masters')})` },
  { key: 'appDataDir', inputId: 'settingsAppDataDirInput', label: () => 'App Data folder' },
];
function themedName(id, fallback) { return window.themedToolName ? window.themedToolName(id, fallback) : fallback; }

async function settingsApi(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `Request failed (${res.status})`);
  return data;
}

// This page has no Vortex-running concerns of its own (Settings never touches Vortex's state DB),
// so unlike app.js's/sync-app.js's own handleApiError/handleSyncApiError, the only thing this
// checks for is the server being fully unreachable -- same shared shell.js modal either way.
function handleSettingsApiError(e, retryFn) {
  if (isServerUnreachableError(e)) {
    showServerUnreachableError(retryFn);
    return true;
  }
  return false;
}

// ---------- Theme ----------
// 'system' (default) means no explicit override -- styles.css follows the OS/browser's own
// prefers-color-scheme media query in that case. index.html's inline bootstrap script applies
// whatever was already stored here before first paint, so this only needs to handle live changes
// made from this page itself.
function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

const themeSelect = $g('settingsThemeSelect');
themeSelect.value = localStorage.getItem('theme') || 'system';
themeSelect.addEventListener('change', () => {
  const theme = themeSelect.value;
  localStorage.setItem('theme', theme);
  applyTheme(theme);
});

// ---------- Brand (theme.js's "Style") ----------
// Separate axis from Appearance's own "theme" key above -- see DESIGN.md's "Brand theming
// framework". theme.js reads this exact localStorage key ('vct-theme') and defaults to 'skyrim'
// when nothing's been chosen yet (2026-08-15: director's own call -- Skyrim is the default
// experience now, "Standard" is the opt-out for someone who wants the plain original). A full
// reload is the simplest correct way to apply a brand swap -- theme.js's own DOM-filling pass only
// ever runs once per page load today, and a brand change touches dozens of elements across the
// whole app (Home cards, every tool-hero, Settings' own rail/panes, banners) -- not worth building
// a live re-apply path for a setting that's rarely touched.
const brandThemeSelect = $g('settingsBrandThemeSelect');
brandThemeSelect.value = localStorage.getItem('vct-theme') || 'skyrim';
brandThemeSelect.addEventListener('change', () => {
  localStorage.setItem('vct-theme', brandThemeSelect.value);
  location.reload();
});

// ---------- Font (only meaningful once a themed Style has its own fonts map) ----------
// Own localStorage key PER theme ('vct-font-<themeId>'), not one shared key -- switching Style
// later shouldn't silently carry a font choice made for a completely different theme's own font
// list over to the new one. theme.js already reads this exact key/fallback (applyFont) -- this is
// just the picker UI for it, kept in sync with whatever theme.js actually applied.
function renderFontPicker() {
  const theme = window.activeTheme;
  const group = $g('settingsFontFieldGroup');
  const select = $g('settingsFontSelect');
  if (!theme || !theme.fonts || !theme.defaultFont) {
    group.hidden = true;
    return;
  }
  group.hidden = false;
  const current = localStorage.getItem(`vct-font-${theme.id}`) || theme.defaultFont;
  select.innerHTML = '';
  for (const [fontId, font] of Object.entries(theme.fonts)) {
    const opt = document.createElement('option');
    opt.value = fontId;
    opt.textContent = font.label;
    if (fontId === current) opt.selected = true;
    select.appendChild(opt);
  }
}
renderFontPicker();
window.addEventListener('themeready', renderFontPicker);
$g('settingsFontSelect').addEventListener('change', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  localStorage.setItem(`vct-font-${theme.id}`, $g('settingsFontSelect').value);
  location.reload();
});

// ---------- Color (a personal override layered on top of whichever Style is active) ----------
// Unlike Font above, always shown regardless of Style -- useful even for Standard, which has a real
// --accent of its own to override. Own localStorage key per theme+color
// ('vct-color-accent-<themeId>'/'vct-color-bg-<themeId>'), same per-theme scoping the font picker
// already established. theme.js's own getThemeColorOverride reads these same keys -- this is just
// the picker UI, kept in sync with whatever theme.js actually applied. Reads the CURRENT computed
// --accent (not theme.accent) as the swatch's starting value, so it reflects an override that's
// already active, not always the theme's own unmodified default.
function renderColorPickers() {
  const theme = window.activeTheme;
  if (!theme) return;
  const computedAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  const accentInput = $g('settingsAccentColorInput');
  accentInput.value = computedAccent || theme.accent || '#000000';
  $g('settingsAccentColorHex').textContent = accentInput.value;

  // Background tint only has anything visible to affect under a theme that actually has a Home
  // background rule (styles.css's own [data-brand="..."] #area-home selector list) -- Standard has
  // none, so the picker would be a no-op with nothing to show for it.
  //
  // The theme DECLARES this now, rather than the check naming one theme by id (2026-08-19). The old
  // `theme.id === 'skyrim'` literal was the reason Fallout 4's picker stayed hidden even once it had
  // a real wash of its own to tint -- exactly the growth this code's own earlier comment predicted.
  // A new theme opts in by setting "hasHomeBackgroundWash": true AND adding its own selector to that
  // CSS rule; both halves are needed, or the picker hides a real control or offers a no-op one.
  const hasHomeBackgroundWash = !!theme.hasHomeBackgroundWash;
  const bgGroup = $g('settingsBgTintFieldGroup');
  bgGroup.style.display = hasHomeBackgroundWash ? '' : 'none';
  if (hasHomeBackgroundWash) {
    const bgOverride = window.getThemeColorOverride ? window.getThemeColorOverride(theme.id, 'bg') : null;
    // Real fix (2026-08-27): this used to fall back to computedAccent/theme.accent when there was no
    // override, which is the literal bug -- both swatches showing the identical accent hex. The
    // computed --bg-tint custom property is now ALWAYS set to a real value by theme.js's own
    // applyBackgroundTint (the theme's director-picked default, a derived default for a custom
    // accent, or the user's own override) -- reading it here, same pattern the accent swatch above
    // already uses for --accent, keeps this picker showing exactly what's actually rendered rather
    // than re-deriving a second, potentially-drifting copy of that same logic.
    const computedBgTint = getComputedStyle(document.documentElement).getPropertyValue('--bg-tint').trim();
    const bgInput = $g('settingsBgTintColorInput');
    bgInput.value = bgOverride || computedBgTint || theme.accent || '#000000';
    $g('settingsBgTintColorHex').textContent = bgInput.value;
  }
}
renderColorPickers();
window.addEventListener('themeready', renderColorPickers);

$g('settingsAccentColorInput').addEventListener('change', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  localStorage.setItem(`vct-color-accent-${theme.id}`, $g('settingsAccentColorInput').value);
  location.reload();
});
$g('settingsAccentColorReset').addEventListener('click', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  localStorage.removeItem(`vct-color-accent-${theme.id}`);
  location.reload();
});
$g('settingsBgTintColorInput').addEventListener('change', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  localStorage.setItem(`vct-color-bg-${theme.id}`, $g('settingsBgTintColorInput').value);
  location.reload();
});
$g('settingsBgTintColorReset').addEventListener('click', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  localStorage.removeItem(`vct-color-bg-${theme.id}`);
  location.reload();
});
// "Reset to match accent" (2026-08-27) -- a genuinely SEPARATE choice from the plain reset above,
// now that "no override" no longer means "= accent" (that was the bug this fix corrects). Sets the
// bg-tint override directly to whichever accent is CURRENTLY ACTIVE (the computed --accent, so this
// does the right thing under a custom accent override too, not just a theme's own default accent),
// rather than clearing anything -- an explicit user choice this fix is not meant to take away.
$g('settingsBgTintMatchAccent').addEventListener('click', () => {
  const theme = window.activeTheme;
  if (!theme) return;
  const computedAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  if (!computedAccent) return;
  localStorage.setItem(`vct-color-bg-${theme.id}`, computedAccent);
  location.reload();
});

// ---------- Two-pane category layout + rail pinning ----------
// See DESIGN.md's "Settings -- two-pane category layout" and "Pinning" sections. Every field stays
// in the DOM at all times -- switching category (or pinning a rail row) only ever toggles which
// .settings-pane is visible / moves a .settings-rail__row between the rail and its Pinned group.
// Nothing here touches loadSettings()/saveSettings() below; those already read/write every field
// regardless of which pane happens to be showing.
// 'merge' is a real, pre-existing gap in this list (its rail row/pane exist, but it was never added
// here) -- out of scope to fix as part of this change, flagged separately. 'cyclehelper' is added
// correctly below so it doesn't repeat that gap.
const SETTINGS_CATEGORY_ORDER = ['rebuild', 'update', 'missing', 'scrub', 'armorclothing', 'archive', 'cyclehelper', 'pgpatcher', 'savecleaner', 'paths', 'general'];
const SETTINGS_LAST_CATEGORY_KEY = 'settingsLastCategory';
const SETTINGS_PINNED_KEY = 'settingsPinnedCategories';

function loadPinnedCategories() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_PINNED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}
const pinnedCategories = loadPinnedCategories();
function savePinnedCategories() {
  localStorage.setItem(SETTINGS_PINNED_KEY, JSON.stringify(Array.from(pinnedCategories)));
}

function showSettingsCategory(cat) {
  localStorage.setItem(SETTINGS_LAST_CATEGORY_KEY, cat);
  document.querySelectorAll('.settings-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${cat}`));
  document.querySelectorAll('.settings-rail__item').forEach((b) => b.classList.toggle('active', b.dataset.cat === cat));
  // Same "land at the top of the new view" fix shell.js's own showToolArea already applies when
  // switching tool areas -- without it, switching category leaves you wherever the PREVIOUS
  // category's pane happened to be scrolled to.
  window.scrollTo(0, 0);
}

function setRailStarVisual(star, on) {
  star.classList.toggle('on', on);
  star.textContent = on ? '★' : '☆';
  star.title = on ? 'Unpin' : 'Pin to top';
}

// One fixed order every rail row lives in, whether it's currently in the main list or the Pinned
// group -- pinning/unpinning only ever lifts a row out or drops it back in, it never reorders
// whichever rows stay put (same rule, same reasoning, as Home's HOME_CANONICAL_ORDER).
function categoryOf(row) { return row.querySelector('.settings-rail__item').dataset.cat; }
function insertRailRowInOrder(container, row, beforeNode) {
  const myIndex = SETTINGS_CATEGORY_ORDER.indexOf(categoryOf(row));
  const rows = Array.from(container.querySelectorAll(':scope > .settings-rail__row'));
  const sibling = rows.find((sib) => sib !== row && SETTINGS_CATEGORY_ORDER.indexOf(categoryOf(sib)) > myIndex);
  if (sibling) container.insertBefore(row, sibling);
  else if (beforeNode) container.insertBefore(row, beforeNode);
  else container.appendChild(row);
}

// Builds the "📌 Pinned" label + divider the first time anything is pinned; returns the divider so
// callers can insert pinned rows before it -- label -> pinned rows -> divider -> the rest, matching
// design/vortex-settings-mockup.html. Without this anchor, a plain appendChild would land new rows
// AFTER the divider (the container's only children at that point are the label and the divider), so
// the divider ends up sitting directly under the label instead of below the pinned rows.
function ensurePinnedRailGroup() {
  const container = $g('settingsRailPinnedGroup');
  let divider = container.querySelector('.settings-rail__divider');
  if (!divider) {
    const label = document.createElement('div');
    label.className = 'settings-rail__group';
    label.textContent = '📌 Pinned';
    divider = document.createElement('div');
    divider.className = 'settings-rail__divider';
    container.appendChild(label);
    container.appendChild(divider);
  }
  return divider;
}
function clearPinnedRailGroupIfEmpty() {
  const container = $g('settingsRailPinnedGroup');
  if (!container.querySelector('.settings-rail__row')) container.innerHTML = '';
}

// Moves ONE rail row to reflect `pinned` -- used both for a live star click and for applying
// persisted pins at load. The row itself (and its listeners) is the same real node either way --
// re-parenting it moves it, it never gets cloned.
function applyCategoryPinState(cat, pinned) {
  const star = document.querySelector(`.settings-rail__pin[data-pin-key="${CSS.escape(cat)}"]`);
  if (!star) return;
  const row = star.closest('.settings-rail__row');
  setRailStarVisual(star, pinned);
  if (pinned) {
    const divider = ensurePinnedRailGroup();
    insertRailRowInOrder($g('settingsRailPinnedGroup'), row, divider);
  } else {
    insertRailRowInOrder($g('settingsRail'), row);
  }
  clearPinnedRailGroupIfEmpty();
}

function toggleCategoryPin(cat) {
  const pinning = !pinnedCategories.has(cat);
  if (pinning) pinnedCategories.add(cat); else pinnedCategories.delete(cat);
  savePinnedCategories();
  applyCategoryPinState(cat, pinning);
}

$g('settingsRail').addEventListener('click', (e) => {
  const pin = e.target.closest('.settings-rail__pin');
  if (pin) { toggleCategoryPin(pin.dataset.pinKey); return; }
  const item = e.target.closest('.settings-rail__item');
  if (item) showSettingsCategory(item.dataset.cat);
});

// Apply any pins already persisted from a previous visit, then land on the last-open category (or
// the first one, on a genuinely first visit) -- all before the very first paint.
for (const cat of pinnedCategories) applyCategoryPinState(cat, true);
const savedCategory = localStorage.getItem(SETTINGS_LAST_CATEGORY_KEY);
showSettingsCategory(SETTINGS_CATEGORY_ORDER.includes(savedCategory) ? savedCategory : SETTINGS_CATEGORY_ORDER[0]);

// Vortex Bridge version (2026-08-23) -- fired separately from loadSettings, not awaited inline, so a real
// network round-trip to the Vortex Bridge (needs Vortex genuinely open, up to a real timeout) never
// delays the rest of the Settings page from populating. Deliberately silent on failure -- "checking..."
// simply gets replaced by "not connected", same as any other real Bridge-unavailable case elsewhere in
// this project; no error modal for something this non-essential.
// Both Vortex Bridge banners are driven from this ONE /bridge-info result (2026-08-23), rather than either
// of them making its own call -- they answer the same question and would otherwise be able to
// disagree with each other and with the version line right above them.
//
// 'pending' until the first real response lands. That tri-state matters: shell.js's first-run branch
// can fire before OR after this resolves, and rendering "Optional: add the Vortex Bridge" on a not-yet-known
// answer would flash a banner at someone who already has the Vortex Bridge working, then yank it away. A
// failed fetch is NOT pending -- it resolves to null, which reads as not-connected, which is the
// honest interpretation of "we couldn't reach the Vortex Bridge."
let bridgeInfoState = 'pending';
let bridgeInfo = null;
let settingsFirstRunActive = false;

// Fills the "add the Vortex Bridge" banner's .bridge-install-methods slot from #bridgeInstallMethodsTpl.
// Idempotent -- it can be rendered any number of times, and a slot that's already filled is left alone.
function fillBridgeInstallMethods(banner) {
  const slot = banner.querySelector('.bridge-install-methods');
  if (!slot || slot.childElementCount > 0) return;
  slot.appendChild($g('bridgeInstallMethodsTpl').content.cloneNode(true));
}

// Every mount point for the outdated-Bridge warning (2026-08-23). Settings alone wasn't enough --
// someone can open the app, land on Home and start using tools without ever going near Settings, and
// this warning says results can be silently wrong. Both are filled from the SAME #bridgeOutdatedBodyTpl
// and the same bridgeInfo below, so they can't show different versions or disagree about whether
// there's a problem at all.
const BRIDGE_OUTDATED_BANNER_IDS = ['settingsBridgeOutdatedBanner', 'homeBridgeOutdatedBanner'];

// Fills one outdated-warning mount point from the shared template and stamps in the live versions.
// The clone is idempotent; the version text is re-set every time, so a later /bridge-info answer is
// always reflected rather than leaving a stale number on screen.
function renderOutdatedBanner(banner, info) {
  if (banner.childElementCount === 0) {
    banner.appendChild($g('bridgeOutdatedBodyTpl').content.cloneNode(true));
  }
  banner.querySelector('.bridge-outdated-current').textContent = info.version || '?';
  banner.querySelector('.bridge-outdated-min').textContent = info.shippedVersion || '?';
}
// The start-up pop-up (bridge-update-popup.js) is filled from this same template, so it never has a
// second copy of the warning or the steps.
window.renderOutdatedBridgeBody = renderOutdatedBanner;

// The real decision table for every Vortex Bridge banner. Safe to call repeatedly, from either entry point.
//   not connected      -> "add the Vortex Bridge" (first-run only, Settings only -- it's genuinely a setup step)
//   connected, too old -> "out of date" (always, on Home AND Settings, however the app was reached)
//   connected, current -> nothing; there is nothing to tell the user
function renderBridgeBanners() {
  const addBanner = $g('settingsFirstRunBridgeBanner');
  const outdatedBanners = BRIDGE_OUTDATED_BANNER_IDS.map($g).filter(Boolean);
  if (!addBanner || outdatedBanners.length === 0) return;

  if (bridgeInfoState === 'pending') {
    addBanner.classList.add('hidden');
    for (const b of outdatedBanners) b.classList.add('hidden');
    return;
  }

  const connected = !!(bridgeInfo && bridgeInfo.connected);
  const outdated = connected && !!bridgeInfo.outdated;

  for (const banner of outdatedBanners) {
    if (outdated) renderOutdatedBanner(banner, bridgeInfo);
    banner.classList.toggle('hidden', !outdated);
  }

  // Only ever the "never installed" case, and only during first-run -- someone who already has the
  // Vortex Bridge (current OR outdated) must never be told to install it.
  const showAdd = settingsFirstRunActive && !connected;
  if (showAdd) fillBridgeInstallMethods(addBanner);
  addBanner.classList.toggle('hidden', !showAdd);
}

// shell.js's own first-run branch calls this instead of unhiding the "add the Vortex Bridge" banner
// directly -- whether that banner is genuinely right to show depends on the Vortex Bridge check above, which
// shell.js has no view of.
window.markSettingsFirstRun = () => {
  settingsFirstRunActive = true;
  renderBridgeBanners();
};

// One /bridge-info (or watch) answer: the version line and every banner. null = not connected.
function applyBridgeInfo(info) {
  bridgeInfo = info;
  $g('settingsBridgeVersion').textContent = info && info.connected ? `v${info.version || '?'} connected` : 'not connected';
  bridgeInfoState = 'ready';
  renderBridgeBanners();
}
window.applyBridgeInfo = applyBridgeInfo;

// Called by loadSettings at page load, so the Home banner never waits for a visit to Settings.
async function loadBridgeVersionInfo() {
  let info = null;
  try {
    info = await settingsApi('GET', '/api/settings/bridge-info');
  } catch {
    info = null;
  }
  applyBridgeInfo(info);
}

// "Download missing archives automatically": the box shows what the tools will really do, and only a change the player
// makes is saved as their choice (see lib/auto-download-setting.js).
let settingsDownloadChoiceMade = false;
function ucv2ShowDownloadSetting(cfg) {
  settingsDownloadChoiceMade = false;
  $g('settingsDownloadMissingInput').checked = cfg.downloadMissingArchives === true;
}
$g('settingsDownloadMissingInput').addEventListener('change', () => { settingsDownloadChoiceMade = true; });

// ---------- Load current settings ----------
async function loadSettings() {
  const cfg = await settingsApi('GET', '/api/settings');
  $g('settingsToolVersion').textContent = cfg.toolVersion ? `v${cfg.toolVersion}` : '';
  loadBridgeVersionInfo();
  $g('settingsStagingInput').value = cfg.staging || '';
  $g('settingsDownloadsInput').value = cfg.downloads || '';
  $g('settingsBackupRootInput').value = cfg.backupRoot || '';
  $g('settingsSyncBackupRootInput').value = cfg.syncBackupRoot || '';
  $g('settingsStateInput').value = cfg.state || '';
  $g('settingsLogsDirInput').value = cfg.logsDir || '';
  if (cfg.defaultLogsDir) $g('settingsLogsDirInput').placeholder = `Default: ${cfg.defaultLogsDir}`;
  if (cfg.appLogProblem) {
    $g('homeAppLogFolder').textContent = cfg.appLogProblem.folder;
    $g('homeAppLogBanner').classList.remove('hidden');
  }
  $g('settingsAppDataDirInput').value = cfg.appDataDir || '';
  $g('settingsSkyrimDataDirInput').value = cfg.skyrimDataDir || '';
  $g('settingsPluginsListDirInput').value = cfg.pluginsListDir || '';
  $g('settingsDummyMastersOutputDirInput').value = cfg.dummyMastersOutputDir || '';
  $g('settingsArchiveFinderOutputDirInput').value = cfg.archiveFinderOutputDir || '';
  $g('settingsEslifierOutputDirInput').value = cfg.eslifierOutputDir || '';
  $g('settingsMergeOutputDirInput').value = cfg.mergeOutputDir || '';
  $g('settingsMergeStagingCopyDirInput').value = cfg.mergeStagingCopyDir || '';
  $g('settingsPgpatcherCfgDirInput').value = cfg.pgpatcherCfgDir || '';
  $g('settingsPgpatcherOutputBackupDirInput').value = cfg.pgpatcherOutputBackupDir || '';
  $g('settingsPgliteDirInput').value = cfg.pgliteDir || '';
  $g('settingsPgliteBrowseBtn').dataset.startDir = cfg.pgliteStartDir || '';
  $g('settingsSaveCleanerSavesDirInput').value = cfg.saveCleanerSavesDir || '';
  // saveCleanerSavesDirAutoDetected (GET-only, never sent back on save) -- set by web/settings-
  // routes.js's own GET / handler the first time this pane is ever opened with nothing configured
  // yet, same "auto-fill but never silently persist" convention as the rest of this app's defaults.
  $g('settingsSaveCleanerSavesDirAutoNote').textContent = cfg.saveCleanerSavesDirAutoDetected
    ? 'Auto-detected from your Windows Documents folder. Save to confirm, or Browse... to point elsewhere.'
    : '';
  $g('settingsSaveCleanerBackupRootInput').value = cfg.saveCleanerBackupRoot || '';
  $g('settingsSaveCleanerSavesDirFO4Input').value = cfg.saveCleanerSavesDirFO4 || '';
  $g('settingsSaveCleanerSavesDirFO4AutoNote').textContent = cfg.saveCleanerSavesDirFO4AutoDetected
    ? 'Auto-detected from your Windows Documents folder. Save to confirm, or Browse... to point elsewhere.'
    : '';
  $g('settingsSaveCleanerBackupRootFO4Input').value = cfg.saveCleanerBackupRootFO4 || '';
  $g('settingsSaveCleanerSavesDirStarfieldInput').value = cfg.saveCleanerSavesDirStarfield || '';
  $g('settingsSaveCleanerSavesDirStarfieldAutoNote').textContent = cfg.saveCleanerSavesDirStarfieldAutoDetected
    ? 'Auto-detected from your Windows Documents folder. Save to confirm, or Browse... to point elsewhere.'
    : '';
  $g('settingsSaveCleanerBackupRootStarfieldInput').value = cfg.saveCleanerBackupRootStarfield || '';
  $g('settingsMaxSaveCleanerBackupsInput').value = cfg.maxSaveCleanerBackupsToKeep != null ? cfg.maxSaveCleanerBackupsToKeep : '';
  const mergeAction = cfg.mergePostMergeAction || 'disable';
  document.querySelectorAll('input[name="settingsMergePostMergeAction"]').forEach((el) => {
    el.checked = el.value === mergeAction;
  });
  $g('settingsMaxBackupsInput').value = cfg.maxBackupsToKeep != null ? cfg.maxBackupsToKeep : '';
  $g('settingsMaxStateBackupsInput').value = cfg.maxStateBackupsToKeep != null ? cfg.maxStateBackupsToKeep : '';
  $g('settingsConcurrencyInput').value = cfg.concurrentExtractions || 1;
  $g('settingsServerPortInput').value = cfg.serverPort || 4321;
  $g('settingsServerHostInput').value = cfg.serverHost || '127.0.0.1';
  $g('settingsAutoOpenInput').checked = cfg.autoOpenBrowser !== false;
  ucv2ShowDownloadSetting(cfg);
  $g('settingsForceExtractMismatchInput').checked = cfg.forceExtractOffSiteMismatches === true;
  $g('settingsHideVortexVersionWarningInput').checked = cfg.hideVortexVersionWarning === true;
  $g('settingsPauseHealthCheckInput').checked = cfg.pauseVortexHealthCheck !== false;
  $g('settingsAppLogInput').checked = cfg.appLogEnabled === true;
  $g('settingsLogAutoDeleteInput').checked = cfg.logAutoDelete === true;
  $g('settingsLogKeepDaysInput').value = [7, 30, 90].includes(cfg.logKeepDays) ? String(cfg.logKeepDays) : '30';
  settingsShowLogKeepDays();
  $g('settingsNexusKeyStatus').textContent = cfg.hasNexusApiKey
    ? 'A key is already stored -- leave blank to keep it, or type a new one to replace it.'
    : 'No key stored yet.';
  // Exclude-list CONTENTS live in their own data file now (lib/cleanup-exclude-store.js), not in
  // config.json -- fetched separately. Gracefully empty if App Data isn't set yet.
  try {
    const ignored = await settingsApi('GET', '/api/cleanup/ignored');
    renderCleanupIgnoredList('staging', ignored.staging || []);
    renderCleanupIgnoredList('archives', ignored.archives || []);
  } catch {
    renderCleanupIgnoredList('staging', []);
    renderCleanupIgnoredList('archives', []);
  }
  await loadAccExcluded();
  await loadBackupRatioDismissInfo();
  await loadLogsInfo();
  await loadAppDataInfo();
  settingsDirty = false;
}

// The days drop-down only means something while old logs are deleted automatically.
function settingsShowLogKeepDays() {
  const off = !$g('settingsLogAutoDeleteInput').checked;
  $g('settingsLogKeepDaysInput').disabled = off;
  $g('settingsLogKeepDaysRow').classList.toggle('muted', off);
}
$g('settingsLogAutoDeleteInput').addEventListener('change', settingsShowLogKeepDays);

// mdBold/escHtml are globals defined in sync-app.js (loaded before this file, same page) -- reused
// here rather than redefined, per this project's own "no duplicate helpers across files on the same
// page" convention.
function renderBackupRatioDismissBody(count) {
  const intro = "Before a backup, we flag any collection with an unusually large share of mods Ignored or Disabled — a nudge in case it was accidental.";
  const tail = count > 0
    ? `Skipping reminders for **${count} collection${count === 1 ? '' : 's'}** marked as normal.`
    : "No collections have suppressed reminders yet.";
  $g('settingsBackupRatioDismissBody').innerHTML = `${mdBold(escHtml(intro))} ${mdBold(escHtml(tail))}`;
}

async function loadBackupRatioDismissInfo() {
  try {
    const { count } = await settingsApi('GET', '/api/sync/backup-ratio-dismiss-info');
    renderBackupRatioDismissBody(count);
  } catch {
    renderBackupRatioDismissBody(0);
  }
}

loadSettings().catch((e) => {
  if (!handleSettingsApiError(e, loadSettings)) {
    $g('settingsSaveStatus').textContent = `Could not load settings: ${e.message}`;
  }
});

// ---------- Restart flow ----------
// Polls a cheap, always-available GET until it succeeds again. The small initial delay matters: the
// OLD process keeps answering successfully for a brief window after the restart request is sent
// (server.close() is called a moment later, on the server side, not instantly) -- polling too early
// risks a false "it's back" the instant the OLD process's very last response lands, before it's
// actually been replaced. By the time this first poll fires, the old process has already stopped
// accepting new connections.
async function waitForServerBack(maxWaitMs, origin) {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, 750));
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`${origin}/api/settings`);
      if (res.ok) return true;
    } catch { /* still down -- keep polling */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function confirmRestart() {
  $g('settingsRestartModal').classList.remove('hidden');
  return new Promise((resolve) => {
    $g('settingsRestartCancelBtn').onclick = () => { $g('settingsRestartModal').classList.add('hidden'); resolve(false); };
    $g('settingsRestartConfirmBtn').onclick = () => { $g('settingsRestartModal').classList.add('hidden'); resolve(true); };
  });
}

// newOrigin lets a port/host change be handled correctly: if the server comes back on a
// DIFFERENT address than this tab is currently on, polling/reloading against the OLD address
// would spin until timeout (nothing ever answers there again) -- navigate to the new one instead.
// 0.0.0.0 is a bind-all address, not something a browser can navigate to, so it's normalized to
// 127.0.0.1 here the same way server.js does for its own auto-open.
async function restartServerAndWait(newOrigin) {
  const statusEl = $g('settingsSaveStatus');
  $g('settingsSaveBtn').disabled = true;
  statusEl.textContent = 'Restarting server…';
  try {
    await settingsApi('POST', '/api/settings/restart-server');
  } catch {
    // The connection can drop/reset mid-response once the server actually starts closing --
    // expected here, not a real failure. Proceed to polling regardless.
  }
  const target = newOrigin || location.origin;
  const backUp = await waitForServerBack(20000, target);
  $g('settingsSaveBtn').disabled = false;
  if (backUp) {
    statusEl.textContent = 'Server restarted.';
    if (target === location.origin) location.reload();
    else location.href = target;
  } else {
    statusEl.textContent = "Server didn't come back within 20s -- check the terminal it was started from.";
  }
}

// ---------- Header: Restart Server / Stop Server ----------
// Standalone versions of the same restart mechanics above, for when the user just wants to pick up
// a server-side code change (or a hung state) with nothing in Settings actually changed -- the
// Save-triggered restart flow above only ever fires when result.restartRequired comes back true,
// which never happens here. Reuses waitForServerBack (already defined above) but reports to this
// header's own status line/buttons rather than the Save button's, since that's what the user
// actually clicked.
function setServerActionStatus(text) {
  const el = $g('settingsServerActionStatus');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

$g('settingsRestartServerBtn').addEventListener('click', async () => {
  $g('settingsRestartServerBtn').disabled = true;
  $g('settingsStopServerBtn').disabled = true;
  setServerActionStatus('Restarting server…');
  try {
    await settingsApi('POST', '/api/settings/restart-server');
  } catch {
    // The connection can drop/reset mid-response once the server actually starts closing --
    // expected here, not a real failure. Proceed to polling regardless.
  }
  const backUp = await waitForServerBack(20000, location.origin);
  if (backUp) {
    setServerActionStatus('Server restarted.');
    location.reload();
  } else {
    $g('settingsRestartServerBtn').disabled = false;
    $g('settingsStopServerBtn').disabled = false;
    setServerActionStatus("Server didn't come back within 20s -- check the terminal it was started from.");
  }
});

$g('settingsStopServerBtn').addEventListener('click', () => {
  $g('settingsStopServerModal').classList.remove('hidden');
});
$g('settingsStopServerCancelBtn').addEventListener('click', () => {
  $g('settingsStopServerModal').classList.add('hidden');
});
$g('settingsStopServerConfirmBtn').addEventListener('click', async () => {
  $g('settingsStopServerModal').classList.add('hidden');
  $g('settingsRestartServerBtn').disabled = true;
  $g('settingsStopServerBtn').disabled = true;
  setServerActionStatus('Stopping server…');
  try {
    await settingsApi('POST', '/api/shutdown');
  } catch {
    // Same expected mid-shutdown connection drop as the restart flow above.
  }
  setServerActionStatus('Server stopped. Run start-server.bat (or start-server.ps1) to use this app again.');
});

// ---------- Save ----------
// Extracted into a plain function (not just the button's click handler) so shell.js's "unsaved
// changes" navigation guard can trigger the exact same save path, restart-confirmation flow
// included, rather than a second, drifting copy of this logic. Returns true only once the actual
// POST /api/settings succeeds -- that's the signal the navigation guard cares about (values are
// persisted); a subsequent restart-confirm decline/accept doesn't change that.
async function saveSettings() {
  const btn = $g('settingsSaveBtn');
  const statusEl = $g('settingsSaveStatus');
  // Checked BEFORE anything is disabled/sent -- a required field left blank is a mistake worth
  // catching immediately (no round trip needed), same intent as the server-side backstop in
  // web/settings-routes.js (which exists for a corrupt/manually-edited config.json, not the normal
  // path through this form).
  const missing = REQUIRED_FIELDS.filter((f) => $g(f.inputId).value.trim() === '');
  if (missing.length > 0) {
    statusEl.textContent = `Required setting(s) missing: ${missing.map((f) => f.label()).join(', ')}.`;
    return;
  }
  btn.disabled = true;
  statusEl.textContent = 'Saving…';
  try {
    const body = {
      staging: $g('settingsStagingInput').value,
      downloads: $g('settingsDownloadsInput').value,
      backupRoot: $g('settingsBackupRootInput').value,
      syncBackupRoot: $g('settingsSyncBackupRootInput').value,
      state: $g('settingsStateInput').value,
      logsDir: $g('settingsLogsDirInput').value,
      appDataDir: $g('settingsAppDataDirInput').value,
      skyrimDataDir: $g('settingsSkyrimDataDirInput').value,
      pluginsListDir: $g('settingsPluginsListDirInput').value,
      dummyMastersOutputDir: $g('settingsDummyMastersOutputDirInput').value,
      archiveFinderOutputDir: $g('settingsArchiveFinderOutputDirInput').value,
      eslifierOutputDir: $g('settingsEslifierOutputDirInput').value,
      mergeOutputDir: $g('settingsMergeOutputDirInput').value,
      mergeStagingCopyDir: $g('settingsMergeStagingCopyDirInput').value,
      mergePostMergeAction: document.querySelector('input[name="settingsMergePostMergeAction"]:checked')?.value || 'disable',
      pgpatcherCfgDir: $g('settingsPgpatcherCfgDirInput').value,
      pgpatcherOutputBackupDir: $g('settingsPgpatcherOutputBackupDirInput').value,
      pgliteDir: $g('settingsPgliteDirInput').value,
      saveCleanerSavesDir: $g('settingsSaveCleanerSavesDirInput').value,
      saveCleanerBackupRoot: $g('settingsSaveCleanerBackupRootInput').value,
      saveCleanerSavesDirFO4: $g('settingsSaveCleanerSavesDirFO4Input').value,
      saveCleanerBackupRootFO4: $g('settingsSaveCleanerBackupRootFO4Input').value,
      saveCleanerSavesDirStarfield: $g('settingsSaveCleanerSavesDirStarfieldInput').value,
      saveCleanerBackupRootStarfield: $g('settingsSaveCleanerBackupRootStarfieldInput').value,
      maxSaveCleanerBackupsToKeep: $g('settingsMaxSaveCleanerBackupsInput').value === '' ? null : Number($g('settingsMaxSaveCleanerBackupsInput').value),
      maxBackupsToKeep: $g('settingsMaxBackupsInput').value === '' ? null : Number($g('settingsMaxBackupsInput').value),
      maxStateBackupsToKeep: $g('settingsMaxStateBackupsInput').value === '' ? null : Number($g('settingsMaxStateBackupsInput').value),
      concurrentExtractions: Number($g('settingsConcurrencyInput').value) || 1,
      serverPort: Number($g('settingsServerPortInput').value) || 4321,
      serverHost: $g('settingsServerHostInput').value,
      autoOpenBrowser: $g('settingsAutoOpenInput').checked,
      ...(settingsDownloadChoiceMade ? { downloadMissingArchives: $g('settingsDownloadMissingInput').checked, downloadMissingArchivesChosen: true } : {}),
      forceExtractOffSiteMismatches: $g('settingsForceExtractMismatchInput').checked,
      hideVortexVersionWarning: $g('settingsHideVortexVersionWarningInput').checked,
      pauseVortexHealthCheck: $g('settingsPauseHealthCheckInput').checked,
      appLogEnabled: $g('settingsAppLogInput').checked,
      logAutoDelete: $g('settingsLogAutoDeleteInput').checked,
      logKeepDays: Number($g('settingsLogKeepDaysInput').value),
    };
    const keyInput = $g('settingsNexusKeyInput').value;
    if (keyInput.trim()) body.nexusApiKey = keyInput;
    const result = await settingsApi('POST', '/api/settings', body);
    $g('settingsNexusKeyInput').value = '';
    ucv2ShowDownloadSetting(result);
    if (window.ucv2SettingsSaved) window.ucv2SettingsSaved();
    $g('settingsNexusKeyStatus').textContent = result.hasNexusApiKey
      ? 'A key is already stored -- leave blank to keep it, or type a new one to replace it.'
      : 'No key stored yet.';
    btn.disabled = false;
    settingsDirty = false;
    if (result.restartRequired) {
      statusEl.textContent = 'Saved.';
      const shouldRestart = await confirmRestart();
      if (shouldRestart) {
        const resultHost = result.serverHost === '0.0.0.0' ? '127.0.0.1' : result.serverHost;
        const newOrigin = `http://${resultHost}:${result.serverPort}`;
        await restartServerAndWait(newOrigin);
      } else {
        $g('settingsRestartBanner').classList.remove('hidden');
      }
    } else {
      $g('settingsRestartBanner').classList.add('hidden');
      statusEl.textContent = 'Saved.';
    }
    return true;
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
    btn.disabled = false;
    return false;
  }
}
$g('settingsSaveBtn').addEventListener('click', saveSettings);

// ---------- Unsaved-changes navigation guard ----------
// settingsDirty tracks whether anything's changed since the last successful load/save -- reset on
// each loadSettings() call and on a successful saveSettings(). Delegated listener on the whole
// settings area (not one per field) so a field added later is covered automatically. window.* hooks
// are the deliberate seam shell.js's nav-click guard uses -- shell.js otherwise knows nothing about
// this file's internals (same "each area owns its own state" convention as app.js/sync-app.js).
// settingsThemeSelect/settingsBrandThemeSelect/settingsFontSelect excluded -- all three save to
// localStorage instantly on their own 'change' listener above and aren't part of saveSettings()'s
// payload at all, so they'd otherwise trigger a false "unsaved changes" warning.
const INSTANT_SAVE_IDS = new Set(['settingsThemeSelect', 'settingsBrandThemeSelect', 'settingsFontSelect', 'settingsAccentColorInput', 'settingsBgTintColorInput']);
function markDirty(e) { if (!INSTANT_SAVE_IDS.has(e.target.id)) settingsDirty = true; }
document.getElementById('area-settings').addEventListener('input', markDirty);
document.getElementById('area-settings').addEventListener('change', markDirty);
window.settingsIsDirty = () => settingsDirty;
window.settingsSave = saveSettings;
// Lets shell.js force a specific rail category open (used by the first-run flow to land on
// "paths" regardless of whatever category localStorage last remembered -- see shell.js's own
// first-run branch for why that mismatch was a real bug: the Welcome banner used to say "fill in
// the paths below" while the rail could be showing any other category entirely).
window.showSettingsCategory = showSettingsCategory;

// ---------- Browse (native folder picker) ----------
document.querySelectorAll('.settings-browse-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const input = $g(btn.dataset.target);
    btn.disabled = true;
    try {
      const result = await settingsApi('POST', '/api/settings/browse-folder', { initialDir: input.value || btn.dataset.startDir || undefined });
      if (result.path) input.value = result.path;
    } catch (e) {
      if (!handleSettingsApiError(e)) $g('settingsSaveStatus').textContent = `Browse failed: ${e.message}`;
    } finally {
      btn.disabled = false;
    }
  });
});

// ---------- External links (a real separate window, not a tab -- see DESIGN.md's "External links
// open in a separate window, not a tab") ----------
document.querySelectorAll('.mod-name-link').forEach((a) => {
  a.addEventListener('click', (e) => {
    e.preventDefault();
    window.open(a.href, '_blank', 'noopener,width=1200,height=900');
  });
});

$g('settingsClearNexusKeyBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSaveStatus');
  try {
    const result = await settingsApi('POST', '/api/settings', { clearNexusApiKey: true });
    $g('settingsNexusKeyInput').value = '';
    // Keeps an unsaved change of the box; otherwise shows what clearing the key did to it.
    if (!settingsDownloadChoiceMade) ucv2ShowDownloadSetting(result);
    if (window.ucv2SettingsSaved) window.ucv2SettingsSaved();
    $g('settingsNexusKeyStatus').textContent = 'No key stored yet.';
    statusEl.textContent = result.hasNexusApiKey ? 'Failed to clear.' : 'Key cleared.';
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});

// Real SSE-streamed progress (2026-08-25, closes docs/UI-PATTERN-MAP.md's Settings findings -- a
// static "Deleting…"/"Restoring…" text swap with no real feedback on genuinely slow filesystem work,
// same shape as Safe Collection Removal's own fix). Shared by the four actions below rather than
// duplicating the same kick-off-then-EventSource wiring four times -- see
// web/public/rules-generator-app.js's own rgAnalyze/rgHandleAnalyzeEvent and
// web/public/remove-collection-app.js's own rcRemoveCollection/rcHandleApplyEvent for the two real
// shapes this composes (a real per-item count vs. a live elapsed-time tick, decided server-side by
// which fields a given 'phase' frame carries).
async function settingsRunWithProgress(postUrl, eventsUrl, statusEl, { onPhase, onDone }) {
  try {
    await settingsApi('POST', postUrl);
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
    return;
  }
  const es = new EventSource(eventsUrl);
  es.onmessage = (msg) => {
    const frame = JSON.parse(msg.data);
    if (frame.type === 'phase') {
      onPhase(frame);
    } else if (frame.type === 'done') {
      es.close();
      onDone(frame);
    } else if (frame.type === 'error') {
      es.close();
      if (!handleSettingsApiError(new Error(frame.message))) statusEl.textContent = `Failed: ${frame.message || 'Something went wrong.'}`;
    }
  };
}

// ---------- Delete all backups ----------
$g('settingsDeleteBackupsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteBackupsStatus');
  try {
    const { backupRoot, count } = await settingsApi('GET', '/api/settings/backups-info');
    if (!backupRoot) {
      statusEl.textContent = 'No backup root folder is configured -- nothing to delete.';
      return;
    }
    if (count === 0) {
      statusEl.textContent = 'No backups found.';
      return;
    }
    $g('settingsDeleteBackupsModalText').textContent =
      `This permanently deletes ${count} backup${count === 1 ? '' : 's'}.`;
    $g('settingsDeleteBackupsModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsDeleteBackupsCancelBtn').addEventListener('click', () => {
  $g('settingsDeleteBackupsModal').classList.add('hidden');
});
$g('settingsDeleteBackupsConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteBackupsStatus');
  $g('settingsDeleteBackupsModal').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  await settingsRunWithProgress('/api/settings/delete-backups', '/api/settings/delete-backups/events', statusEl, {
    onPhase: (frame) => { statusEl.textContent = frame.message; },
    onDone: (frame) => {
      statusEl.textContent = frame.deletedCount > 0 ? `Deleted ${frame.deletedCount} backup${frame.deletedCount === 1 ? '' : 's'}.` : 'Nothing to delete.';
    },
  });
});

// ---------- Logs (Open Logs Folder / Delete Logs) ----------
function fmtBytes(bytes) {
  if (!bytes && bytes !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

async function loadLogsInfo() {
  const el = $g('settingsLogsInfoText');
  try {
    const { count, totalBytes } = await settingsApi('GET', '/api/settings/logs-info');
    el.textContent = count > 0 ? `${count} file${count === 1 ? '' : 's'} · ${fmtBytes(totalBytes)}` : 'No logs saved yet.';
  } catch {
    el.textContent = '';
  }
}

$g('settingsOpenLogsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteLogsStatus');
  try {
    const { noFolder } = await settingsApi('POST', '/api/settings/open-logs-folder');
    if (noFolder) statusEl.textContent = 'No logs found.';
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsDeleteLogsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteLogsStatus');
  try {
    const { count } = await settingsApi('GET', '/api/settings/logs-info');
    if (count === 0) {
      statusEl.textContent = 'No logs found.';
      return;
    }
    $g('settingsDeleteLogsModalText').textContent =
      `This permanently deletes ${count} log file${count === 1 ? '' : 's'}.`;
    $g('settingsDeleteLogsModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsDeleteLogsCancelBtn').addEventListener('click', () => {
  $g('settingsDeleteLogsModal').classList.add('hidden');
});
$g('settingsDeleteLogsConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteLogsStatus');
  $g('settingsDeleteLogsModal').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  await settingsRunWithProgress('/api/settings/delete-logs', '/api/settings/delete-logs/events', statusEl, {
    onPhase: (frame) => { statusEl.textContent = frame.message; },
    onDone: (frame) => {
      statusEl.textContent = frame.deletedCount > 0 ? `Deleted ${frame.deletedCount} log file${frame.deletedCount === 1 ? '' : 's'}.` : 'Nothing to delete.';
      loadLogsInfo();
    },
  });
});

// ---------- App Data (2026-09-14, "split Logs from App Data") ----------
// A plain, generic delegated link -- any element with .settings-jump-link + data-cat jumps to that
// Settings category, same mechanism #settingsRail's own click handler already uses
// (showSettingsCategory). Used by the small cross-reference notes left behind on each retired
// per-tool folder field ("Saved under your App Data folder").
document.addEventListener('click', (e) => {
  const link = e.target.closest('.settings-jump-link');
  if (!link) return;
  e.preventDefault();
  showSettingsCategory(link.dataset.cat);
});

let appDataGroups = []; // [{tool, type, lose, listWarn, items: [{id, name, createdAt, changedAt, sizeBytes, deletePath, isDir}]}]
const appDataSelected = new Set(); // item ids
const appDataFilter = new Set(); // tool names; empty = show all
const appDataOpenGroups = new Set(); // "tool::type" keys currently expanded

function appDataGroupKey(g) { return `${g.tool}::${g.type}`; }
function appDataAllItems() { return appDataGroups.flatMap((g) => g.items); }
function appDataVisibleGroups() { return appDataGroups.filter((g) => appDataFilter.size === 0 || appDataFilter.has(g.tool)); }
function appDataVisibleItems() { return appDataVisibleGroups().flatMap((g) => g.items); }

async function loadAppDataInfo() {
  let info;
  try {
    info = await settingsApi('GET', '/api/settings/app-data-info');
  } catch {
    info = { configured: false, count: 0, sizeBytes: 0 };
  }
  $g('settingsAppDataNotConfigured').classList.toggle('hidden', info.configured);
  $g('settingsAppDataManager').classList.toggle('hidden', !info.configured);
  if (!info.configured) return;
  $g('settingsAppDataInfoText').textContent = info.count > 0 ? `${info.count} item${info.count === 1 ? '' : 's'} · ${fmtBytes(info.sizeBytes)}` : '';
  await loadAppDataItems();
}

async function loadAppDataItems() {
  let data;
  try {
    data = await settingsApi('GET', '/api/settings/app-data-items');
  } catch {
    data = { groups: [] };
  }
  appDataGroups = data.groups || [];
  const allIds = new Set(appDataAllItems().map((it) => it.id));
  for (const id of Array.from(appDataSelected)) if (!allIds.has(id)) appDataSelected.delete(id);
  renderAppDataChips();
  renderAppDataTable();
}

// Same Set-based multi-select filter-badge convention as every other filter row in this app
// (DESIGN.md's "Filter badges are multi-select toggles" -- e.g. file-retriever-app.js's own
// frRenderCategoryFilters): a "Show all" badge plus one per-tool badge, each independently
// toggleable, empty Set = show everything.
function renderAppDataChips() {
  const container = $g('settingsAppDataChips');
  container.className = 'summary-badges';
  const tools = Array.from(new Set(appDataGroups.map((g) => g.tool)));
  const countFor = (tool) => appDataGroups.filter((g) => g.tool === tool).reduce((n, g) => n + g.items.length, 0);
  container.innerHTML = [
    `<span class="badge badge--clickable badge--show-all${appDataFilter.size === 0 ? ' badge--filter-active' : ''}" data-tool="__all">Show all</span>`,
    ...tools.map((tool) => `<span class="badge badge--clickable badge--info${appDataFilter.has(tool) ? ' badge--filter-active' : ''}" data-tool="${escHtml(tool)}">${escHtml(tool)} (${countFor(tool)})</span>`),
  ].join('');
  container.querySelectorAll('.badge').forEach((elm) => {
    elm.addEventListener('click', () => {
      const tool = elm.dataset.tool;
      if (tool === '__all') appDataFilter.clear();
      else if (appDataFilter.has(tool)) appDataFilter.delete(tool);
      else appDataFilter.add(tool);
      renderAppDataChips();
      renderAppDataTable();
    });
  });
}

function renderAppDataTable() {
  const visibleGroups = appDataVisibleGroups();
  $g('settingsAppDataEmpty').classList.toggle('hidden', appDataGroups.length > 0);
  $g('settingsAppDataTableWrap').classList.toggle('hidden', appDataGroups.length === 0);
  const tbody = $g('settingsAppDataTableBody');
  tbody.innerHTML = '';
  for (const g of visibleGroups) {
    const key = appDataGroupKey(g);
    const isOpen = appDataOpenGroups.has(key);
    const selectedCount = g.items.filter((it) => appDataSelected.has(it.id)).length;
    // Same grouped-table-rows-with-a-tri-state-checkbox pattern as Archive Finder's own file search
    // results (DESIGN.md's "Grouped table rows with a tri-state group checkbox") -- a toggle row
    // (.af-expander) whose own checkbox reflects the children's combined state, expanding to show
    // each real item underneath.
    const groupRow = document.createElement('tr');
    groupRow.className = 'ad-group-row';
    const groupCb = document.createElement('input');
    groupCb.type = 'checkbox';
    groupCb.checked = g.items.length > 0 && selectedCount === g.items.length;
    groupCb.indeterminate = selectedCount > 0 && selectedCount < g.items.length;
    const cbTd = document.createElement('td');
    cbTd.className = 'col-check';
    cbTd.appendChild(groupCb);
    const labelTd = document.createElement('td');
    labelTd.colSpan = 5;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'af-expander';
    toggleBtn.textContent = `${isOpen ? '▾' : '▸'} ${g.tool} — ${g.type} (${g.items.length} item${g.items.length === 1 ? '' : 's'}${selectedCount ? `, ${selectedCount} selected` : ''})`;
    toggleBtn.addEventListener('click', () => {
      if (isOpen) appDataOpenGroups.delete(key); else appDataOpenGroups.add(key);
      renderAppDataTable();
    });
    labelTd.appendChild(toggleBtn);
    groupRow.append(cbTd, labelTd);
    groupCb.addEventListener('click', (e) => {
      e.stopPropagation();
      const shouldSelect = selectedCount !== g.items.length;
      for (const it of g.items) { if (shouldSelect) appDataSelected.add(it.id); else appDataSelected.delete(it.id); }
      renderAppDataTable();
      updateAppDataSelectionBar();
    });
    tbody.appendChild(groupRow);
    if (!isOpen) continue;
    for (const it of g.items) {
      const tr = document.createElement('tr');
      tr.className = 'ad-child-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = appDataSelected.has(it.id);
      const cbTd2 = document.createElement('td');
      cbTd2.className = 'col-check';
      cbTd2.appendChild(cb);
      cb.addEventListener('click', () => {
        if (cb.checked) appDataSelected.add(it.id); else appDataSelected.delete(it.id);
        renderAppDataTable();
        updateAppDataSelectionBar();
      });
      const nameTd = document.createElement('td');
      nameTd.className = 'ad-item-name';
      nameTd.textContent = it.name;
      const typeTd = document.createElement('td');
      typeTd.innerHTML = `<span class="badge ${it.listWarn ? 'badge--warning' : 'badge--neutral'}">${escHtml(it.type)}</span>`;
      const createdTd = document.createElement('td');
      createdTd.className = 'muted';
      createdTd.textContent = it.createdAt ? new Date(it.createdAt).toLocaleString() : '—';
      const changedTd = document.createElement('td');
      changedTd.className = 'muted';
      changedTd.innerHTML = it.changedAt ? `<b>${new Date(it.changedAt).toLocaleString()}</b>` : '—';
      const sizeTd = document.createElement('td');
      sizeTd.className = 'muted';
      sizeTd.style.textAlign = 'right';
      sizeTd.textContent = fmtBytes(it.sizeBytes);
      tr.append(cbTd2, nameTd, typeTd, createdTd, changedTd, sizeTd);
      tbody.appendChild(tr);
    }
  }
  updateAppDataSelectionBar();
}

function updateAppDataSelectionBar() {
  const visible = appDataVisibleItems();
  const selectedVisible = visible.filter((it) => appDataSelected.has(it.id)).length;
  $g('settingsAppDataSelCount').textContent = `${selectedVisible} of ${visible.length} selected`;
  $g('settingsAppDataDeleteBtn').disabled = appDataSelected.size === 0;
}

$g('settingsAppDataSelectAllBtn').addEventListener('click', () => {
  for (const it of appDataVisibleItems()) appDataSelected.add(it.id);
  renderAppDataTable();
});
$g('settingsAppDataInvertBtn').addEventListener('click', () => {
  for (const it of appDataVisibleItems()) {
    if (appDataSelected.has(it.id)) appDataSelected.delete(it.id); else appDataSelected.add(it.id);
  }
  renderAppDataTable();
});
$g('settingsAppDataClearBtn').addEventListener('click', () => {
  appDataSelected.clear();
  renderAppDataTable();
});

$g('settingsOpenAppDataBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteAppDataStatus');
  try {
    await settingsApi('POST', '/api/settings/open-app-data-folder');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});

$g('settingsAppDataDeleteBtn').addEventListener('click', () => {
  const selectedItems = appDataAllItems().filter((it) => appDataSelected.has(it.id));
  if (selectedItems.length === 0) return;
  $g('settingsDeleteAppDataModalCount').textContent = `${selectedItems.length} item${selectedItems.length === 1 ? '' : 's'}`;
  // One <li> per GROUP represented in the selection, not per item -- "{tool} ({n}): you'll lose
  // {what}." (queue: logs-vs-app-data, copy #6). A group is identified by tool+type since two
  // groups can share a tool name (Rebuild Collection's reports vs. its off-site imports).
  const byGroup = new Map();
  for (const it of selectedItems) {
    const key = `${it.tool}::${it.type}`;
    if (!byGroup.has(key)) byGroup.set(key, { tool: it.tool, lose: it.lose, listWarn: it.listWarn, count: 0 });
    byGroup.get(key).count++;
  }
  const list = $g('settingsDeleteAppDataModalList');
  list.innerHTML = '';
  let anyListWarn = false;
  for (const { tool, lose, listWarn, count } of byGroup.values()) {
    const li = document.createElement('li');
    li.innerHTML = `<b>${tool}</b> (${count}): you'll lose ${lose}.`;
    list.appendChild(li);
    if (listWarn) anyListWarn = true;
  }
  const warnEl = $g('settingsDeleteAppDataModalWarn');
  // Generic enough to cover both hand-built lists this can apply to (Mod Exceptions, Mod Scrub) --
  // names the specific one(s) actually selected rather than a fixed "Mod Exceptions" mention.
  const warnedTools = Array.from(byGroup.values()).filter((g) => g.listWarn).map((g) => g.tool);
  warnEl.classList.toggle('hidden', !anyListWarn);
  if (anyListWarn) {
    warnEl.textContent = `⚠️ Your ${warnedTools.join(' and ')} list${warnedTools.length > 1 ? 's were' : ' was'} built by hand. Once deleted, you'll have to add each ${warnedTools.length > 1 ? 'item' : 'mod'} back yourself.`;
  }
  $g('settingsDeleteAppDataModal').classList.remove('hidden');
});
$g('settingsDeleteAppDataCancelBtn').addEventListener('click', () => {
  $g('settingsDeleteAppDataModal').classList.add('hidden');
});
$g('settingsDeleteAppDataConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsDeleteAppDataStatus');
  const selectedItems = appDataAllItems().filter((it) => appDataSelected.has(it.id));
  $g('settingsDeleteAppDataModal').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  try {
    await settingsApi('POST', '/api/settings/delete-app-data-items', { deletePaths: selectedItems.map((it) => it.deletePath) });
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
    return;
  }
  const es = new EventSource('/api/settings/delete-app-data-items/events');
  es.onmessage = async (msg) => {
    const frame = JSON.parse(msg.data);
    if (frame.type === 'phase') {
      statusEl.textContent = frame.message;
    } else if (frame.type === 'done') {
      es.close();
      statusEl.textContent = frame.deletedCount > 0 ? `Deleted ${frame.deletedCount} item${frame.deletedCount === 1 ? '' : 's'}.` : 'Nothing to delete.';
      appDataSelected.clear();
      await loadAppDataInfo();
    } else if (frame.type === 'error') {
      es.close();
      if (!handleSettingsApiError(new Error(frame.message))) statusEl.textContent = `Failed: ${frame.message || 'Something went wrong.'}`;
    }
  };
});

// ---------- Delete all Update Collection backups (two separate stores, same pattern as above) ----------
$g('settingsSyncDeleteBackupsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSyncDeleteBackupsStatus');
  try {
    const { backupRoot, count } = await settingsApi('GET', '/api/sync/backups-info');
    if (!backupRoot) {
      statusEl.textContent = `No ${themedName('sync', 'Update Collection')} backups folder is configured -- nothing to delete.`;
      return;
    }
    if (count === 0) {
      statusEl.textContent = 'No backups found.';
      return;
    }
    $g('settingsSyncDeleteBackupsModalText').textContent =
      `This permanently deletes ${count} backup${count === 1 ? '' : 's'}.`;
    $g('settingsSyncDeleteBackupsModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsSyncDeleteBackupsCancelBtn').addEventListener('click', () => {
  $g('settingsSyncDeleteBackupsModal').classList.add('hidden');
});
$g('settingsSyncDeleteBackupsConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSyncDeleteBackupsStatus');
  $g('settingsSyncDeleteBackupsModal').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  await settingsRunWithProgress('/api/sync/delete-backups', '/api/sync/delete-backups/events', statusEl, {
    onPhase: (frame) => { statusEl.textContent = frame.message; },
    onDone: (frame) => {
      statusEl.textContent = frame.deletedCount > 0 ? `Deleted ${frame.deletedCount} backup${frame.deletedCount === 1 ? '' : 's'}.` : 'Nothing to delete.';
    },
  });
});

$g('settingsStateDeleteBackupsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsStateDeleteBackupsStatus');
  try {
    const { count } = await settingsApi('GET', '/api/sync/state-backups-info');
    if (count === 0) {
      statusEl.textContent = 'No backups found.';
      return;
    }
    $g('settingsStateDeleteBackupsModalText').textContent =
      `This permanently deletes ${count} Vortex backup${count === 1 ? '' : 's'}.`;
    $g('settingsStateDeleteBackupsModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsStateDeleteBackupsCancelBtn').addEventListener('click', () => {
  $g('settingsStateDeleteBackupsModal').classList.add('hidden');
});
$g('settingsStateDeleteBackupsConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsStateDeleteBackupsStatus');
  $g('settingsStateDeleteBackupsModal').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  await settingsRunWithProgress('/api/sync/delete-state-backups', '/api/sync/delete-state-backups/events', statusEl, {
    onPhase: (frame) => { statusEl.textContent = frame.message; },
    onDone: (frame) => {
      statusEl.textContent = frame.deletedCount > 0 ? `Deleted ${frame.deletedCount} backup${frame.deletedCount === 1 ? '' : 's'}.` : 'Nothing to delete.';
    },
  });
});

// ---------- Backup ratio warning: "Remind me for all collections again" ----------
// No confirm modal -- unlike the destructive backup/log deletes above, this only clears a preference
// (see lib/backup-ratio-dismiss-state.js's own comment); re-dismissing a still-normal collection
// later costs one click.
$g('settingsBackupRatioResetBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsBackupRatioResetStatus');
  statusEl.textContent = 'Resetting…';
  try {
    await settingsApi('POST', '/api/sync/backup-ratio-dismiss-reset');
    renderBackupRatioDismissBody(0);
    statusEl.textContent = 'Done -- every collection will get the nudge again if it qualifies.';
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});

// ---------- Restore a Vortex database backup ----------
// GET /api/sync/state-backups and POST /api/sync/restore-state already existed server-side (built
// during an earlier session's stability audit) with no UI ever wired up to them -- this was the
// standing "backend ready, UI missing" gap noted in TECHNICAL.md's Future Work.
$g('settingsStateRestoreBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsStateDeleteBackupsStatus');
  const select = $g('settingsStateRestoreSelect');
  try {
    const { backups } = await settingsApi('GET', '/api/sync/state-backups');
    select.innerHTML = '';
    for (const b of backups) {
      const opt = document.createElement('option');
      opt.value = b.dir;
      opt.textContent = new Date(b.createdAt).toLocaleString();
      select.appendChild(opt);
    }
    const hasBackups = backups.length > 0;
    select.classList.toggle('hidden', !hasBackups);
    $g('settingsStateRestoreEmpty').classList.toggle('hidden', hasBackups);
    $g('settingsStateRestoreConfirmBtn').disabled = !hasBackups;
    $g('settingsStateRestoreModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsStateRestoreCancelBtn').addEventListener('click', () => {
  $g('settingsStateRestoreModal').classList.add('hidden');
});
$g('settingsStateRestoreConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsStateDeleteBackupsStatus');
  const backupDir = $g('settingsStateRestoreSelect').value;
  if (!backupDir) return;
  $g('settingsStateRestoreModal').classList.add('hidden');
  $g('settingsStateRestoreResultActions').classList.add('hidden');
  statusEl.textContent = 'Starting…';
  // No real per-item count for a restore (a single opaque file-copy of Vortex's whole state.v2
  // directory) -- onPhase ticks with real elapsed time instead, same "prove it's still alive"
  // technique Rules Generator's own Analyze/Apply now use, matched on the server side by
  // sync-routes.js's own tickingPhase.
  try {
    await settingsApi('POST', '/api/sync/restore-state', { backupDir });
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
    return;
  }
  const es = new EventSource('/api/sync/restore-state/events');
  es.onmessage = (msg) => {
    const frame = JSON.parse(msg.data);
    if (frame.type === 'phase') {
      statusEl.textContent = `${frame.message}${frame.seconds ? ` (${frame.seconds}s)` : ''}`;
    } else if (frame.type === 'done') {
      es.close();
      // No raw paths in the status text -- the Reveal buttons below represent each location instead.
      statusEl.textContent = 'Restored successfully. A safety backup from right before this restore was also saved.';
      $g('settingsStateRevealRestoredBtn').dataset.path = frame.restoredFrom;
      $g('settingsStateRevealPreRestoreBtn').dataset.path = frame.preRestoreBackupDir;
      $g('settingsStateRestoreResultActions').classList.remove('hidden');
    } else if (frame.type === 'error') {
      es.close();
      // Server already returns a clear, complete message either way (including the
      // vortex-running case) -- no special-casing needed here.
      if (!handleSettingsApiError(new Error(frame.message))) statusEl.textContent = `Failed: ${frame.message}`;
    }
  };
});
$g('settingsStateRevealRestoredBtn').addEventListener('click', () => {
  const p = $g('settingsStateRevealRestoredBtn').dataset.path;
  if (p) settingsApi('POST', '/api/rebuild/reveal', { targetPath: p }).catch(() => {});
});
$g('settingsStateRevealPreRestoreBtn').addEventListener('click', () => {
  const p = $g('settingsStateRevealPreRestoreBtn').dataset.path;
  if (p) settingsApi('POST', '/api/rebuild/reveal', { targetPath: p }).catch(() => {});
});

// ---------- Save Cleaner backups -- plain request/response, no SSE ----------
// Unlike the Vortex-state backups above (a whole-directory copy, seconds-scale), a Save Cleaner
// backup is one save's .ess+.skse pair -- lib/save-cleaner-backups.js's own delete/restore are
// synchronous fs calls, done well under what a progress channel would be worth building for.
$g('settingsSaveCleanerDeleteBackupsBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSaveCleanerDeleteBackupsStatus');
  try {
    const { count } = await settingsApi('GET', '/api/save-cleaner/backups-info');
    if (count === 0) {
      statusEl.textContent = 'No backups found.';
      return;
    }
    $g('settingsSaveCleanerDeleteBackupsModalText').textContent =
      `This permanently deletes ${count} save backup${count === 1 ? '' : 's'}.`;
    $g('settingsSaveCleanerDeleteBackupsModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsSaveCleanerDeleteBackupsCancelBtn').addEventListener('click', () => {
  $g('settingsSaveCleanerDeleteBackupsModal').classList.add('hidden');
});
$g('settingsSaveCleanerDeleteBackupsConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSaveCleanerDeleteBackupsStatus');
  $g('settingsSaveCleanerDeleteBackupsModal').classList.add('hidden');
  statusEl.textContent = 'Deleting…';
  try {
    const { deleted } = await settingsApi('POST', '/api/save-cleaner/delete-backups');
    statusEl.textContent = deleted.length > 0 ? `Deleted ${deleted.length} backup${deleted.length === 1 ? '' : 's'}.` : 'Nothing to delete.';
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});

$g('settingsSaveCleanerRestoreBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSaveCleanerDeleteBackupsStatus');
  const select = $g('settingsSaveCleanerRestoreSelect');
  try {
    const { backups } = await settingsApi('GET', '/api/save-cleaner/backups');
    select.innerHTML = '';
    for (const b of backups) {
      const opt = document.createElement('option');
      opt.value = b.name;
      opt.textContent = `${b.originalEssPath ? b.originalEssPath.split(/[\\/]/).pop() : b.name} — ${new Date(b.createdAt).toLocaleString()}`;
      select.appendChild(opt);
    }
    const hasBackups = backups.length > 0;
    select.classList.toggle('hidden', !hasBackups);
    $g('settingsSaveCleanerRestoreEmpty').classList.toggle('hidden', hasBackups);
    $g('settingsSaveCleanerRestoreConfirmBtn').disabled = !hasBackups;
    $g('settingsSaveCleanerRestoreModal').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsSaveCleanerRestoreCancelBtn').addEventListener('click', () => {
  $g('settingsSaveCleanerRestoreModal').classList.add('hidden');
});
$g('settingsSaveCleanerRestoreConfirmBtn').addEventListener('click', async () => {
  const statusEl = $g('settingsSaveCleanerDeleteBackupsStatus');
  const backupDir = $g('settingsSaveCleanerRestoreSelect').value;
  if (!backupDir) return;
  $g('settingsSaveCleanerRestoreModal').classList.add('hidden');
  $g('settingsSaveCleanerRestoreResultActions').classList.add('hidden');
  statusEl.textContent = 'Restoring…';
  try {
    const result = await settingsApi('POST', '/api/save-cleaner/restore-backup', { backupDir });
    statusEl.textContent = 'Restored successfully.';
    $g('settingsSaveCleanerRevealRestoredBtn').dataset.path = result.restoredEssPath;
    $g('settingsSaveCleanerRestoreResultActions').classList.remove('hidden');
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
});
$g('settingsSaveCleanerRevealRestoredBtn').addEventListener('click', () => {
  const p = $g('settingsSaveCleanerRevealRestoredBtn').dataset.path;
  if (p) settingsApi('POST', '/api/rebuild/reveal', { targetPath: p }).catch(() => {});
});

// ---------- Mod Scrub exclude list ----------
// Lets the user maintain (view/remove/manually add) the "known-safe, don't ask again" list that
// Mod Scrub's (Utilities area) needsReview "Exclude" actions write to
// (lib/cleanup-exclude-store.js). Same checkbox + bulk-action convention as Mod Scrub's own
// exception lists, for consistency (confirmed 2026-07-27: a lone Remove button per row wasn't
// wanted -- checkboxes + Remove Selected/Remove All instead), inside a <details> disclosure so a
// long-since-grown list doesn't dominate the Settings page by default. Immediate actions, same as
// Delete all backups -- no Save Settings needed.

// "Select all" checkbox: removed 2026-07-27 as redundant with Remove All, then put back the same
// day once the user actually tried a large list -- select-all-then-uncheck-a-few beats checking 20
// boxes individually when you want most-but-not-all removed. Same reasoning applied back to Vortex
// Scrub's own lists.
const CLEANUP_IGNORED_IDS = {
  staging: {
    list: 'settingsCleanupIgnoredStagingList', empty: 'settingsCleanupIgnoredStagingEmpty',
    count: 'settingsCleanupIgnoredStagingCount', selectAll: 'settingsCleanupIgnoredStagingSelectAllInput',
    removeSelected: 'settingsCleanupIgnoredStagingRemoveSelectedBtn', removeAll: 'settingsCleanupIgnoredStagingRemoveAllBtn',
  },
  archives: {
    list: 'settingsCleanupIgnoredArchivesList', empty: 'settingsCleanupIgnoredArchivesEmpty',
    count: 'settingsCleanupIgnoredArchivesCount', selectAll: 'settingsCleanupIgnoredArchivesSelectAllInput',
    removeSelected: 'settingsCleanupIgnoredArchivesRemoveSelectedBtn', removeAll: 'settingsCleanupIgnoredArchivesRemoveAllBtn',
  },
};
let cleanupIgnoredNames = { staging: [], archives: [] };

function updateCleanupRemoveSelectedEnabled(kind) {
  const ids = CLEANUP_IGNORED_IDS[kind];
  const anyChecked = !!document.querySelector(`#${ids.list} .cleanup-ignored-check:checked`);
  $g(ids.removeSelected).disabled = !anyChecked;
}

function renderCleanupIgnoredList(kind, names) {
  cleanupIgnoredNames[kind] = names;
  const ids = CLEANUP_IGNORED_IDS[kind];
  const listEl = $g(ids.list);
  listEl.innerHTML = '';
  $g(ids.empty).classList.toggle('hidden', names.length > 0);
  $g(ids.count).textContent = names.length;
  for (const name of names) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'cleanup-ignored-check';
    checkbox.dataset.name = name;
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(' ' + name));
    li.appendChild(label);
    listEl.appendChild(li);
  }
  $g(ids.selectAll).checked = false;
  updateCleanupRemoveSelectedEnabled(kind);
}

async function removeCleanupIgnored(kind, names) {
  if (names.length === 0) return;
  const statusEl = $g('settingsCleanupStatus');
  try {
    const { list } = await settingsApi('POST', '/api/cleanup/ignored/remove', { kind, names });
    renderCleanupIgnoredList(kind, list);
    statusEl.textContent = `Removed ${names.length} item${names.length === 1 ? '' : 's'} -- they'll be re-evaluated on the next scan.`;
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
}

for (const kind of ['staging', 'archives']) {
  const ids = CLEANUP_IGNORED_IDS[kind];
  $g(ids.selectAll).addEventListener('change', (ev) => {
    document.querySelectorAll(`#${ids.list} .cleanup-ignored-check`).forEach((cb) => { cb.checked = ev.target.checked; });
    updateCleanupRemoveSelectedEnabled(kind);
  });
  $g(ids.list).addEventListener('change', (ev) => {
    if (ev.target.classList.contains('cleanup-ignored-check')) updateCleanupRemoveSelectedEnabled(kind);
  });
  $g(ids.removeSelected).addEventListener('click', () => {
    const names = [...document.querySelectorAll(`#${ids.list} .cleanup-ignored-check:checked`)].map((cb) => cb.dataset.name);
    removeCleanupIgnored(kind, names);
  });
  $g(ids.removeAll).addEventListener('click', () => removeCleanupIgnored(kind, cleanupIgnoredNames[kind]));
}

async function addCleanupIgnored(kind, inputId) {
  const input = $g(inputId);
  const name = input.value.trim();
  if (!name) return;
  const statusEl = $g('settingsCleanupStatus');
  try {
    const { list } = await settingsApi('POST', '/api/cleanup/exclude', { kind, names: [name] });
    renderCleanupIgnoredList(kind, list);
    input.value = '';
    statusEl.textContent = `Added "${name}" to the exclude list.`;
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
}
// ---------- Armor & Clothing Cleaner exclude list ----------
// The mods marked Exclude on that tool's list (lib/armor-clothing-exclude-store.js), kept by Vortex mod id. Same
// checkbox + Select all + Remove Selected/Remove All shape as Mod Scrub's lists just above; immediate, no Save.
let accExcludedMods = [];

function updateAccRemoveSelectedEnabled() {
  $g('settingsAccExcludedRemoveSelectedBtn').disabled = !document.querySelector('#settingsAccExcludedList .acc-excluded-check:checked');
}

function renderAccExcluded(mods) {
  accExcludedMods = mods;
  const listEl = $g('settingsAccExcludedList');
  listEl.innerHTML = '';
  $g('settingsAccExcludedEmpty').classList.toggle('hidden', mods.length > 0);
  $g('settingsAccExcludedCount').textContent = mods.length;
  for (const mod of mods) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'acc-excluded-check';
    checkbox.dataset.id = mod.id;
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(' ' + mod.name));
    li.appendChild(label);
    listEl.appendChild(li);
  }
  $g('settingsAccExcludedSelectAllInput').checked = false;
  updateAccRemoveSelectedEnabled();
}

async function loadAccExcluded() {
  try {
    const data = await settingsApi('GET', '/api/armor-clothing-cleaner/excluded');
    renderAccExcluded(data.mods || []);
  } catch {
    renderAccExcluded([]);
  }
}

async function removeAccExcluded(ids) {
  if (ids.length === 0) return;
  const statusEl = $g('settingsAccExcludedStatus');
  try {
    const { mods } = await settingsApi('POST', '/api/armor-clothing-cleaner/excluded/remove', { ids });
    renderAccExcluded(mods);
    statusEl.textContent = `Removed ${ids.length} mod${ids.length === 1 ? '' : 's'}. They'll show up again in the list.`;
  } catch (e) {
    if (!handleSettingsApiError(e)) statusEl.textContent = `Failed: ${e.message}`;
  }
}

$g('settingsAccExcludedSelectAllInput').addEventListener('change', (ev) => {
  document.querySelectorAll('#settingsAccExcludedList .acc-excluded-check').forEach((cb) => { cb.checked = ev.target.checked; });
  updateAccRemoveSelectedEnabled();
});
$g('settingsAccExcludedList').addEventListener('change', (ev) => {
  if (ev.target.classList.contains('acc-excluded-check')) updateAccRemoveSelectedEnabled();
});
$g('settingsAccExcludedRemoveSelectedBtn').addEventListener('click', () => {
  removeAccExcluded([...document.querySelectorAll('#settingsAccExcludedList .acc-excluded-check:checked')].map((cb) => cb.dataset.id));
});
$g('settingsAccExcludedRemoveAllBtn').addEventListener('click', () => removeAccExcluded(accExcludedMods.map((m) => m.id)));
window.loadAccExcluded = loadAccExcluded;

$g('settingsCleanupAddStagingBtn').addEventListener('click', () => addCleanupIgnored('staging', 'settingsCleanupAddStagingInput'));
$g('settingsCleanupAddArchiveBtn').addEventListener('click', () => addCleanupIgnored('archives', 'settingsCleanupAddArchiveInput'));
