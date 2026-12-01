'use strict';
// "Your own newer copy stays until the collection catches up" (director, 2026-11-28). Pure: no I/O.
//
// For a listed file that is not installed, Vortex may hold the player's OWN ENABLED copy of the same mod file (another
// file id of it):
//   the collection's version is older than the copy -> leave the copy alone, install nothing
//   the same version, another file                  -> update the copy to the listed file
//   the collection's version is newer               -> update the copy, even if an older file of the mod is ignored
//   cannot tell (version, match, or which copy)     -> leave it alone, install nothing, and say so
// With no enabled copy of their own nothing here applies: ignored mods and switched-off copies are handled as before.
//
// "Same mod file" is lib/ucv2-ignore-match.js's rule (same Nexus mod page AND the same file name, also without the
// version text); a mod page number alone is never a match. Two weaker signs make a match "uncertain" (left alone):
//   - the file names agree once bracketed text ("(legacy)", "(BETA)") is taken out too;
//   - the one installed mod of that page carries exactly the listed entry's name, and the collection lists only one file
//     from that page.
//
// NOT the player's own copy: the exact file of another listed entry, the exact file the installed revision had here or
// is removing (the collection's own copy, handled as before), and a copy an ignored rule names.

const { namesFile, nameAgreement, withoutVersion } = require('./ucv2-ignore-match');
const { repeatKey } = require('./collection-diff');
const { isPlayersIgnore } = require('./player-ignore');

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const has = (v) => v !== undefined && v !== null && v !== '';

const isNexusFile = (s) => !!(s && has(s.modId) && has(s.fileId));
const attrsOf = (m) => (m && m.attributes) || {};
const liveSource = (a) => ({ modId: a.modId, fileId: a.fileId, md5: a.fileMD5 });
// Strictly the same file: Nexus modId:fileId or the file hash (never the collection tag, which survives revisions).
function sameFile(a, source) {
    if (!source) return false;
    if (isNexusFile(source) && String(a.modId) === String(source.modId) && String(a.fileId) === String(source.fileId)) return true;
    return !!(source.md5 && a.fileMD5 && lc(source.md5) === lc(a.fileMD5));
}
const plainName = (n) => withoutVersion(String(n || '').replace(/\([^()]*\)|\[[^[\]]*\]/g, ' '));

// The installed mod written as a rule reference, so the ignore matcher's own name test can be used on it.
function asReference(a) {
    return { reference: { repo: { modId: a.modId }, logicalFileName: a.logicalFileName || undefined, fileExpression: a.logicalFileName ? undefined : (a.fileName || undefined) } };
}

const listedFilesOfPage = (listedMods, page) => new Set(listedMods.filter((m) => m.source && String(m.source.modId) === page).map(repeatKey)).size;

// 'sure' | 'uncertain' | null: is this installed mod (its attributes `a`) the same mod file as the listed entry?
// installedOnPage: how many installed mods come from the listed entry's Nexus page. The one test for "another version
// of this file" against "another file on this page": the rebuild tools use it too (lib/rebuild-own-copy.js).
function matchStrength(a, mod, listedMods, installedOnPage) {
    const rule = asReference(a);
    const agreement = nameAgreement(rule, mod);
    if (agreement) {
        const fitting = (strength) => new Set(listedMods.filter((m) => nameAgreement(rule, m) === strength).map(repeatKey)).size;
        // Another listed file carries this copy's name as written: the copy belongs to that one.
        if (agreement === 'versionless' && fitting('name') > 0) return null;
        return fitting(agreement) > 1 ? 'uncertain' : 'sure';
    }
    const mine = plainName(a.logicalFileName || a.fileName);
    if (mine && mine === plainName(mod.source.logicalFilename || mod.source.fileExpression)) return 'uncertain';
    const display = lc(a.customFileName || a.modName || a.name);
    if (display && display === lc(mod.name) && installedOnPage === 1 && listedFilesOfPage(listedMods, String(mod.source.modId)) === 1) return 'uncertain';
    return null;
}

// liveMods: Vortex's mods (null = not read). rules: the collection's live rules (null = unreadable). listedMods: the new
// revision's mods[]. collectionSources: the `source` of each removed entry and of each update pair's old file.
// resolve(source) -> live key or null. compareVersions(installed, listed) -> 'newer' | 'same' | 'older' | 'unknown'.
function createOwnCopyCheck({ liveMods, enabledKeys, rules, listedMods = [], collectionSources = [], resolve = () => null, compareVersions }) {
    const idle = !liveMods || !Array.isArray(rules);
    const enabled = new Set(enabledKeys || []);
    const ignoredRules = idle ? [] : rules.filter((r) => isPlayersIgnore(r) && r.reference);
    const entries = idle ? [] : Object.entries(liveMods).filter(([, m]) => m && m.type !== 'collection');

    const byPage = new Map();
    for (const [key, m] of entries) {
        const page = attrsOf(m).modId;
        if (!has(page)) continue;
        if (!byPage.has(String(page))) byPage.set(String(page), []);
        byPage.get(String(page)).push(key);
    }
    const spokenFor = [...listedMods.map((m) => m.source), ...collectionSources].filter(Boolean);

    // The copy the player's own ignore names (lib/player-ignore.js).
    function isIgnoredCopy(key, a) {
        return ignoredRules.some((r) => namesFile(r, liveSource(a)) || r.reference.id === key);
    }

    function ownCopies(mod) {
        const out = [];
        const onPage = byPage.get(String(mod.source.modId)) || [];
        for (const key of onPage) {
            const a = attrsOf(liveMods[key]);
            if (spokenFor.some((s) => sameFile(a, s))) continue;
            if (isIgnoredCopy(key, a)) continue;
            const match = matchStrength(a, mod, listedMods, onPage.length);
            if (match) out.push({ vortexModId: key, version: has(a.version) ? String(a.version) : null, attributes: a, match, enabled: enabled.has(key) });
        }
        return out;
    }

    // mod: the listed entry; oldMod: the old side of an update (as the two revisions have it).
    // null = this rule does not apply. Else { action: 'update' | 'leave', reason, copy }, reason being
    // 'newer-copy' | 'uncertain-match' | 'unknown-version' | 'several-copies' (leave), 'older-copy' | 'same-version' (update).
    function decide(mod, oldMod = null) {
        if (idle || !mod || !isNexusFile(mod.source) || resolve(mod.source)) return null;
        const mine = ownCopies(mod).filter((c) => c.enabled);
        if (!mine.length) return null;
        const sure = mine.filter((c) => c.match === 'sure');
        const collectionCopyInstalled = !!(oldMod && entries.some(([, m]) => sameFile(attrsOf(m), oldMod.source)));
        if (!sure.length) {
            // The collection's own copy is there to be updated: an unsure second copy does not stop that.
            return collectionCopyInstalled ? null : { action: 'leave', reason: 'uncertain-match', copy: mine[0] };
        }
        const compared = sure.map((c) => ({ c, how: compareVersions(c.version, mod.version) }));
        const newer = compared.find((x) => x.how === 'newer');
        if (newer) return { action: 'leave', reason: 'newer-copy', copy: newer.c };
        if (collectionCopyInstalled) return null;
        const unknown = compared.find((x) => x.how === 'unknown');
        if (unknown) return { action: 'leave', reason: 'unknown-version', copy: unknown.c };
        if (sure.length > 1) return { action: 'leave', reason: 'several-copies', copy: sure[0] };
        return { action: 'update', reason: compared[0].how === 'same' ? 'same-version' : 'older-copy', copy: sure[0] };
    }

    // The listed file itself is installed and switched on, and the ignore that was found is about ANOTHER file (a
    // name match, or the old side of an update): the player's copy is the collection's mod, so it is not ignored.
    function listedCopyWins(mod, ignore) {
        if (idle || !ignore || !(ignore.byName || ignore.side === 'old') || !mod || !mod.source) return false;
        const key = resolve(mod.source);
        if (!key || !enabled.has(key) || !liveMods[key]) return false;
        return !namesFile(ignore.rule, mod.source) && !isIgnoredCopy(key, attrsOf(liveMods[key]));
    }

    return { decide, listedCopyWins };
}

// A left-alone copy that is surely the same mod file stands in for the listed file when the collection's load-order
// rules are written: lookup entries for vortex-sync's identity matcher, put AFTER the real ones (the real file wins).
const STANDS_IN = new Set(['newer-copy', 'unknown-version']);
function standInRefs(leftAlone, liveMods) {
    return (leftAlone || [])
        .filter((l) => STANDS_IN.has(l.reason) && l.source && liveMods && liveMods[l.vortexModId])
        .map((l) => ({ vortexModId: l.vortexModId, fileMD5: l.source.md5, tag: l.source.tag, modId: l.source.modId, fileId: l.source.fileId }));
}

module.exports = { createOwnCopyCheck, standInRefs, sameFile, matchStrength };
