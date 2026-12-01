'use strict';
// "Ignore means ignore completely" (director, 2026-11-28): which entry of a new revision is a mod the person ignored in
// Vortex. Pure: no I/O. The caller hands in the collection's live rules, the new revision's own mod list and a way to
// ask whether a file is installed.
//
// A real report (Gate To Sovngarde 119 -> 120): the only test was "an ignored rule names exactly this modId:fileId", so
// a rule naming an OLDER file of the mod matched nothing, the listed file showed as New and an apply would have
// installed and enabled it (Helios, powerofthree's Tweaks, Kaidan Revoiced - Community Expansion).
//
// Tried in order, over the listed file and (for an update) the old one:
//   1. modId:fileId   2. md5   3. collection tag   (and, for a rule with no repo, the Vortex mod id it names)
//   4. the same Nexus mod page TOGETHER WITH the same logical file name or file expression; first as written, then with
//      the version text taken out ("... v1.2.0" and "... v2.0.0"). A mod page number alone is never a match: one page
//      holds many different files (97490 in that collection).
// A rule with no repo has no page number to confirm a name with, so a name match on it is "uncertain"; so is a rule
// whose name fits more than one listed file. Uncertain still means: do not install.
//
// Step 4 only, two limits:
//   - a rule that names a file the new revision itself lists (1-3) belongs to that file and is never matched by name
//     to another one;
//   - the same name does not stop the update of a copy the collection manages: installed, with a rule of its own that
//     is NOT ignored. (The real list had older ignored rules for SKSE Menu Framework, FSMP and others whose newer
//     copies are installed and enabled.)

// Only the player's own ignore counts (lib/player-ignore.js: an optional rule's flag is not the player's choice). The
// same matching also finds Vortex's "not picked" optional rules when asked for them (counts: isNotPicked).

const { repeatKey } = require('./collection-diff');
const { isPlayersIgnore } = require('./player-ignore');

const MEMBER_TYPES = ['requires', 'recommends'];
const MIN_NAME_LETTERS = 3;

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const has = (v) => v !== undefined && v !== null && v !== '';

const isFlagged = (r) => !!(r && r.ignored === true && r.reference);
const ruleName = (r) => (r.extra && r.extra.name) || r.reference.description || r.reference.logicalFileName
    || r.reference.fileExpression || '(unnamed rule)';

function repoKey(rule) {
    const repo = rule && rule.reference && rule.reference.repo;
    return repo && has(repo.modId) && has(repo.fileId) ? `${repo.modId}:${repo.fileId}` : null;
}
const sourceKey = (s) => (s && has(s.modId) && has(s.fileId) ? `${s.modId}:${s.fileId}` : null);
const ruleMd5s = (rule) => [rule.reference.fileMD5, rule.reference.md5Hint].filter(Boolean).map(lc);

// A rule that pins exactly this file: its Nexus modId:fileId or its file hash.
function namesFile(rule, source) {
    if (!rule || !rule.reference || !source) return false;
    const key = sourceKey(source);
    if (key && repoKey(rule) === key) return true;
    return !!source.md5 && ruleMd5s(rule).includes(lc(source.md5));
}

// A file name with the version text, archive ending and Nexus download suffix taken out. Bare whole numbers stay
// ("Part 2", "4K"), and so do sizes like "1.5K". Returns '' when too little is left to identify anything.
function withoutVersion(name) {
    const s = lc(name)
        .replace(/\.(7z|zip|rar)$/, '')
        .replace(/-\d{1,7}(-[0-9a-z]+)*-\d{9,11}$/, '')
        .replace(/(^|[^a-z0-9])(?:version|ver\.?|v)[\s._]*\d+(?:\.\d+)*[a-jl-z]?(?![a-z0-9])/g, '$1 ')
        .replace(/(^|[^a-z0-9.])\d+(?:\.\d+)+[a-jl-z]?(?![a-z0-9])/g, '$1 ')
        .replace(/[\s\-_.()[\]]+/g, ' ')
        .trim();
    return s.replace(/[^a-zÀ-￿]/g, '').length >= MIN_NAME_LETTERS ? s : '';
}

function ruleNames(rule) {
    const ref = rule.reference;
    const names = [ref.logicalFileName, ref.fileExpression].filter(Boolean);
    // Nothing else at all to go on (no repo, hash, tag, id or file name): its description is all there is.
    if (!names.length && !ref.repo && !ref.fileMD5 && !ref.tag && !ref.id && !ref.idHint && ref.description) names.push(ref.description);
    return names;
}

function modNames(mod, rule) {
    const s = (mod && mod.source) || {};
    const names = [s.logicalFilename, s.fileExpression].filter(Boolean);
    const ref = rule.reference;
    if (!ref.logicalFileName && !ref.fileExpression && mod && mod.name) names.push(mod.name);
    return names;
}

// 'name' | 'versionless' | null: how the rule's file name and the mod's agree. A rule with a repo must be on the same page.
function nameAgreement(rule, mod) {
    const repo = rule.reference.repo;
    if (repo && has(repo.modId)) {
        const s = (mod && mod.source) || {};
        if (!has(s.modId) || String(s.modId) !== String(repo.modId)) return null;
    }
    const mine = ruleNames(rule);
    const theirs = modNames(mod, rule);
    if (!mine.length || !theirs.length) return null;
    const a = new Set(mine.map(lc));
    if (theirs.some((n) => a.has(lc(n)))) return 'name';
    const b = new Set(mine.map(withoutVersion).filter(Boolean));
    return theirs.some((n) => b.has(withoutVersion(n))) ? 'versionless' : null;
}

// rules: the collection's live rules. listedMods: the new revision's own mods[]. resolve(source) -> vortex mod id | null.
function createIgnoreCheck({ rules, listedMods = [], resolve = () => null, counts = isPlayersIgnore }) {
    const all = Array.isArray(rules) ? rules.filter((r) => r && r.reference) : [];
    const ignored = all.filter((r) => isFlagged(r) && counts(r));
    const managed = all.filter((r) => !isPlayersIgnore(r) && MEMBER_TYPES.includes(r.type));
    const listedKeys = new Set(listedMods.map((m) => sourceKey(m.source)).filter(Boolean));
    const listedMd5 = new Set(listedMods.map((m) => lc(m.source && m.source.md5)).filter(Boolean));
    const listedTags = new Set(listedMods.map((m) => m.source && m.source.tag).filter(Boolean));
    const claimed = (r) => (repoKey(r) && listedKeys.has(repoKey(r)))
        || ruleMd5s(r).some((h) => listedMd5.has(h))
        || (!!r.reference.tag && listedTags.has(r.reference.tag));

    const EXACT_TIERS = [
        ['modId:fileId', (r, s) => !!sourceKey(s) && repoKey(r) === sourceKey(s)],
        ['md5', (r, s) => !!s.md5 && ruleMd5s(r).includes(lc(s.md5))],
        ['tag', (r, s) => !!s.tag && r.reference.tag === s.tag],
        ['Vortex mod id', (r, s) => {
            if (r.reference.repo || !(r.reference.id || r.reference.idHint)) return false;
            const id = resolve(s);
            return !!id && (r.reference.id === id || r.reference.idHint === id);
        }],
    ];

    const isManagedCopy = (mod) => !!(mod && mod.source && resolve(mod.source) && managed.some((r) => namesFile(r, mod.source)));

    // How many different listed files this rule's name fits at the given strength.
    function filesFitting(rule, strength) {
        return new Set(listedMods.filter((m) => nameAgreement(rule, m) === strength).map(repeatKey)).size;
    }

    function byName(sides) {
        for (const strength of ['name', 'versionless']) {
            for (const [side, m] of sides) {
                for (const rule of ignored) {
                    if (claimed(rule) || nameAgreement(rule, m) !== strength) continue;
                    // Another listed file carries the rule's name as written: the rule is about that one.
                    if (strength === 'versionless' && filesFitting(rule, 'name') > 0) continue;
                    const uncertain = !rule.reference.repo ? 'no-mod-page' : (filesFitting(rule, strength) > 1 ? 'several-files' : null);
                    return { rule, how: strength === 'name' ? 'mod page and file name' : 'mod page and file name without the version', byName: true, side, uncertain };
                }
            }
        }
        return null;
    }

    // mod: the listed (new) entry; oldMod: the old side of an update. -> null, or
    // { rule, how, byName, side: 'listed' | 'old', uncertain: null | 'no-mod-page' | 'several-files' }
    function find(mod, oldMod = null) {
        if (!mod || !mod.source) return null;
        const sides = [['listed', mod], ...(oldMod && oldMod.source ? [['old', oldMod]] : [])];
        for (const [how, test] of EXACT_TIERS) {
            for (const [side, m] of sides) {
                const rule = ignored.find((r) => test(r, m.source));
                if (rule) return { rule, how, byName: false, side, uncertain: null };
            }
        }
        if (sides.some(([, m]) => isManagedCopy(m))) return null;
        return byName(sides);
    }

    // For the log only: why a name match did not count.
    function keptDespiteName(mod, oldMod = null) {
        if (find(mod, oldMod)) return null;
        const sides = [['listed', mod], ...(oldMod ? [['old', oldMod]] : [])];
        if (!sides.some(([, m]) => isManagedCopy(m))) return null;
        const hit = byName(sides);
        return hit ? `an ignored rule ("${ruleName(hit.rule)}") shares its file name, but the installed copy has a rule of its own that is not ignored` : null;
    }

    // Every ignored rule that is surely about this entry (any exact tier, or a certain name match). For clearing the
    // old entries once the player's own copy has been moved to the listed file.
    function allAbout(mod, oldMod = null) {
        if (!mod || !mod.source) return [];
        const sides = [mod, ...(oldMod && oldMod.source ? [oldMod] : [])];
        return ignored.filter((rule) => sides.some((m) => {
            if (EXACT_TIERS.some(([, test]) => test(rule, m.source))) return true;
            if (claimed(rule) || !rule.reference.repo) return false;
            const strength = nameAgreement(rule, m);
            if (!strength || (strength === 'versionless' && filesFitting(rule, 'name') > 0)) return false;
            return filesFitting(rule, strength) <= 1;
        }));
    }

    return { find, keptDespiteName, allAbout };
}

// Should the collection's ignored rule move to the listed file after the apply? Only for a sure match on another file
// than the listed one, when the listed file is not installed.
function movesToListedFile(match, mod, resolve) {
    if (!match || match.uncertain) return false;
    if (!(match.byName || match.side === 'old')) return false;
    if (namesFile(match.rule, mod.source)) return false;
    return !resolve(mod.source);
}

const ruleAsSaved = (r) => JSON.stringify([r.type, r.reference]);
const sameSavedRule = (a, b) => ruleAsSaved(a) === ruleAsSaved(b);

// carries: [{ mod, rule, keepOld }] from the review. keepOld: the file the old rule names is still installed, so the old
// rule stays too: it is what says that this installed copy is the ignored one (not the player's own copy,
// lib/ucv2-own-copy.js). -> { items, done } where items is the POST /rules/apply-batch list that
// leaves each listed file with an ignored rule. A carry whose old rule the person has since removed or un-ignored is
// left alone.
function planCarry({ collectionModId, liveRules, carries, buildRule }) {
    const items = [];
    const done = [];
    const removed = new Set();
    for (const { mod, rule, keepOld } of carries || []) {
        const onFile = liveRules.filter((r) => r && r.reference && MEMBER_TYPES.includes(r.type) && namesFile(r, mod.source));
        const old = liveRules.find((r) => isFlagged(r) && sameSavedRule(r, rule));
        if (!old) continue;
        // The moved ignore keeps the old rule's type: on an optional rule it would stop being the player's.
        const notIgnored = onFile.filter((r) => !(r.ignored === true && r.type === old.type));
        let add = null;
        if (notIgnored.length) {
            // The collection already has a rule for the listed file: that one is flagged.
            for (const r of notIgnored) items.push({ modId: collectionModId, remove: r, add: { ...r, type: old.type, ignored: true } });
            add = { ...notIgnored[0], type: old.type, ignored: true };
        } else if (!onFile.length) {
            add = { ...buildRule(mod), type: old.type };
        }
        const key = ruleAsSaved(old);
        const dropOld = !keepOld && !removed.has(key);
        removed.add(key);
        if (!notIgnored.length && add) items.push({ modId: collectionModId, ...(dropOld ? { remove: old } : {}), add });
        else if (dropOld) items.push({ modId: collectionModId, remove: old });
        done.push({ name: mod.name, from: old, to: add || onFile[0] });
    }
    return { items, done };
}

// After writing: every carried file has an ignored rule and no rule for it without the flag.
function carryConfirmed(liveRules, carries, done) {
    const names = new Set(done.map((d) => d.name));
    return carries.filter((c) => names.has(c.mod.name)).every(({ mod }) => {
        const onFile = liveRules.filter((r) => r && r.reference && MEMBER_TYPES.includes(r.type) && namesFile(r, mod.source));
        return onFile.length > 0 && onFile.every((r) => r.ignored === true);
    });
}

module.exports = {
    createIgnoreCheck, movesToListedFile, planCarry, carryConfirmed, withoutVersion, nameAgreement, namesFile, ruleName,
    sameSavedRule,
};
