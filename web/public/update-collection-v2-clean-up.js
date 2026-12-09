// "Review and clean up", Update Collection's last step: the words and the pure parts (the screen is wired in
// update-collection-v2-app.js). Spec: design/mockup-update-collection-review-and-clean-up.html.
const UCV2_CLEAN_UP_STEP = 'Review and clean up';
const UCV2_CLEAN_UP_WAITING = 'Waiting for Vortex…';
const UCV2_CLEAN_UP_CHECKS = {
  details: 'Updated mods have the right version and files',
  links: 'Mods linked to new downloads',
  oldDownloads: 'Old downloads deleted',
  removed: 'Removed mods are gone',
  onOff: 'Mods and plugins on or off as before',
  rules: 'Collection rules saved',
  leftovers: 'No leftover folders or update arrows',
};
const UCV2_CLEAN_UP_TOLD = {
  duplicate: 'Two installed copies. Use Cleanup Duplicates to remove one.',
  'files-missing': 'Files missing.',
  'download-missing': 'Download missing.',
};
// Entries in the "still wrong" list that are not mods.
const UCV2_CLEAN_UP_NOT_MODS = ['Collection membership rules', "The collection's own record", 'Review and clean up'];

function ucv2CleanUpPhaseText(frame) {
  if (frame.waiting) return UCV2_CLEAN_UP_WAITING;
  return `Check ${frame.checked.length} of ${frame.checks.length}`;
}

function ucv2CleanUpChecksHtml(frame) {
  const done = new Set(frame.checked);
  return frame.checks.map((id) => {
    const mark = done.has(id) ? '✓' : id === frame.current ? '…' : ' ';
    return `<li><span style="display:inline-block;width:1.4em">${mark}</span>${UCV2_CLEAN_UP_CHECKS[id] || id}</li>`;
  }).join('');
}

function ucv2CleanUpHeadline(wrong) {
  const n = new Set(wrong.map((w) => w.name)).size;
  const noun = wrong.some((w) => w.code === 'no-answer' || UCV2_CLEAN_UP_NOT_MODS.includes(w.name)) ? 'item' : 'mod';
  return `Collection updated — ${n} ${noun}${n === 1 ? '' : 's'} left to clean up.`;
}

// words: Continue Update's own reason lines (UCV2_REASON_TEXT); cycle(text): the themed rule-cycle message.
function ucv2CleanUpReason(item, words, cycle) {
  if (item.code === 'cycle') return cycle ? cycle(item.text) : item.text;
  if (item.code === 'no-answer') return "Vortex didn't answer.";
  return item.text || UCV2_CLEAN_UP_TOLD[item.code] || words[item.code] || words.unconfirmed;
}

// The result as the success screen shows it after Continue anyway or Skip: what the clean-up could not finish
// is left to Continue Update. A mod that failed to update or install stays a problem, as before.
function ucv2WithoutCleanUpLeftovers(result) {
  const ok = (list) => (list || []).filter((r) => r.ok !== false);
  const confirmed = (list) => (list || []).map((r) => (r.attributesRefreshed === false ? { ...r, attributesRefreshed: true } : r));
  const rules = result.modRulesResult;
  const updatedResults = confirmed(result.updatedResults);
  const addedResults = confirmed(result.addedResults);
  return {
    ...result,
    updatedResults, addedResults,
    removedResults: ok(result.removedResults),
    disabledResults: ok(result.disabledResults),
    dependencyBreakResults: ok(result.dependencyBreakResults),
    deletedArchiveResults: ok(result.deletedArchiveResults),
    unconfirmedLinks: [],
    modRulesResult: rules ? { ...rules, error: undefined, modsChanged: ok(rules.modsChanged) } : rules,
    collectionAttributesUpdated: true,
    removedMembershipCleanup: null,
    updatedMembershipRefresh: null,
    coreApplyClean: [...updatedResults, ...addedResults].every((r) => r.ok !== false),
  };
}

if (typeof module !== 'undefined') {
  module.exports = {
    UCV2_CLEAN_UP_STEP, UCV2_CLEAN_UP_WAITING, UCV2_CLEAN_UP_CHECKS, UCV2_CLEAN_UP_TOLD,
    ucv2CleanUpPhaseText, ucv2CleanUpChecksHtml, ucv2CleanUpHeadline, ucv2CleanUpReason, ucv2WithoutCleanUpLeftovers,
  };
}
