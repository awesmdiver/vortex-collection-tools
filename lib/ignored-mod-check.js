'use strict';
// "Is this mod ignored?" for the tools outside Update Collection (Rebuild Collection, Rebuild Missing Files, Missing
// Masters, Duplicate Version Cleanup). Pure: no I/O. The matching is lib/ucv2-ignore-match.js, the same rules Update
// Collection uses. lib/rebuild-write-guard.js reads the rules and asks this just before anything is written.

const { createIgnoreCheck, namesFile, ruleName } = require('./ucv2-ignore-match');
const { isPlayersIgnore, isNotPicked } = require('./player-ignore');

// On-screen words. The "another file" and "to be safe" notes are the approved ignored-mod words, shared with Update
// Collection (design/mockup-ignored-mods-words.html). IGNORED_NOTE and the two "rules cannot be read" versions are
// approved in design/mockup-rebuild-ignored-words.html (Update Collection keeps its own version of that message).
// The pages recognise these by how they start (web/public/ignore-warning.js).
const IGNORED_NOTE = 'This mod is marked Ignored in Vortex, so it will not be changed.';
const IGNORED_OTHER_FILE_NOTE = 'You ignored another file of this mod in Vortex.\nThis file is skipped too.';
const ignoredUncertainNote = (name) => `Skipped to be safe.\nThis may be the mod you ignored in Vortex: "${String(name).replace(/\s+/g, ' ')}".`;
const WITHOUT_RULES = 'Without them, there is no way to tell which mods you ignored. Nothing can be changed until those rules can be read.';
// Read live (Vortex open, with or without an answer from the Bridge).
const RULES_UNREADABLE_OPEN = `Could not read collection rules from Vortex.\n${WITHOUT_RULES}\nMake sure Vortex is open and has finished loading. Then try again.`;
// Read from Vortex's saved data (Vortex closed).
const RULES_UNREADABLE_SAVED = `Could not read collection rules from Vortex's saved data.\n${WITHOUT_RULES}\n`
    + 'Check that Vortex has finished closing, then try again. If this keeps happening, open Vortex, let it finish loading and try again.';
// savedData: true when the read that failed was of the saved data. When in doubt, the open version.
const rulesUnreadableMessage = (savedData = false) => (savedData ? RULES_UNREADABLE_SAVED : RULES_UNREADABLE_OPEN);

const MEMBER_TYPES = ['requires', 'recommends'];
const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const has = (v) => v !== undefined && v !== null && v !== '';

// A match that is about this very file (not another file of the mod, and not a guess).
function isExact(match, mod) {
    if (match.byName || match.uncertain) return false;
    return !match.rule.reference.repo || namesFile(match.rule, mod.source);
}

function verdictOf(match, mod) {
    const exact = isExact(match, mod);
    const reason = match.uncertain ? ignoredUncertainNote(ruleName(match.rule)) : (exact ? IGNORED_NOTE : IGNORED_OTHER_FILE_NOTE);
    return { reason, exact, uncertain: !!match.uncertain, ruleName: ruleName(match.rule), how: match.how };
}

// One collection's rules against its own listed mods. resolve(source) -> the installed Vortex mod id, or null.
// Returns check(mod) -> null | { reason, exact, uncertain, ruleName, how }.
// Only the player's own ignore counts (lib/player-ignore.js). An optional mod Vortex marked "not picked" and that is not
// installed is a different thing: Rebuild and Missing Files leave it out through markNotPicked (lib/vortex-sync/lib.js).
function createCollectionCheck({ rules, listedMods = [], resolve = () => null }) {
    const check = createIgnoreCheck({ rules, listedMods, resolve });
    return (mod) => {
        const match = mod ? check.find(mod) : null;
        return match ? verdictOf(match, mod) : null;
    };
}

// Strictly the same file: file hash, or Nexus modId:fileId.
function sameFile(a, b) {
    if (!a || !b) return false;
    if (a.md5 && b.md5 && lc(a.md5) === lc(b.md5)) return true;
    return has(a.modId) && has(a.fileId) && String(a.modId) === String(b.modId) && String(a.fileId) === String(b.fileId);
}

// For the tools that start from ONE mod rather than from a collection (Missing Masters, Restore, Duplicate Version
// Cleanup). collections: [{ modId, name, rules[], listedMods[] }]. target: { vortexModId, source, installed }.
//   - a collection that has a normal (not ignored) rule for this very file still manages it: not ignored. For an
//     INSTALLED mod an optional rule's flag means nothing, so such a rule is a normal one;
//   - otherwise it is ignored when any collection has the player's ignore (lib/player-ignore.js) naming this file, or
//     lists this file and the shared matching says the listed entry is ignored (another file of the mod, or a guess).
function installedModVerdict({ collections, target }) {
    const { vortexModId, source, installed = false } = target;
    const names = (r) => namesFile(r, source) || (!!vortexModId && !!r.reference && r.reference.id === vortexModId);
    const members = (c) => (c.rules || []).filter((r) => r && r.reference && MEMBER_TYPES.includes(r.type));
    const normal = (r) => !isPlayersIgnore(r) && !(!installed && isNotPicked(r));
    if (collections.some((c) => members(c).some((r) => normal(r) && names(r)))) return null;
    for (const c of collections) {
        const direct = (c.rules || []).find((r) => r && r.reference && isPlayersIgnore(r) && names(r));
        if (direct) return { reason: IGNORED_NOTE, exact: true, uncertain: false, ruleName: ruleName(direct), collectionName: c.name };
        const entry = (c.listedMods || []).find((m) => sameFile(m.source, source));
        if (!entry) continue;
        const check = createCollectionCheck({
            rules: c.rules, listedMods: c.listedMods,
            resolve: (s) => (installed && sameFile(s, source) ? vortexModId : null),
        });
        const verdict = check(entry);
        if (verdict) return { ...verdict, collectionName: c.name };
    }
    return null;
}

module.exports = {
    createCollectionCheck, installedModVerdict, sameFile,
    IGNORED_NOTE, IGNORED_OTHER_FILE_NOTE, ignoredUncertainNote,
    RULES_UNREADABLE_OPEN, RULES_UNREADABLE_SAVED, rulesUnreadableMessage,
};
