'use strict';
// Checks a collection's own rules (its list of member mods) against the collection.json it should match, and finds the
// mods' own load-order rules that still point at an OLD version of an updated mod. Pure: no I/O, nothing is written here;
// it returns the rule changes (`items`, the shape POST /rules/apply-batch takes) and a plain list of what each one is for.
//
// What it will remove, and nothing else:
//   1. Repeats: more than one rule for the same file (same fileMD5, Nexus modId:fileId or tag). One is kept.
//   2. Old rules: a rule the collection.json does not list AND that points at nothing installed (an old version).
//   3. A mod's own before/after rule that points at an old version of an updated mod: repointed to the new version
//      (or just removed when the mod already has a rule to the new version).
// It never removes the only ignored rule for a file (2026-11-28: an ignored mod stays ignored, whatever file its rule
// names): among repeats the ignored one is the one kept, and an ignored rule for an old file is left where it is.
// It never removes a rule whose mod is installed, never removes a rule the collection.json lists, and never touches a
// rule between two different installed mods. Anything unclear is kept and listed in `kept`.

const { isDeepStrictEqual } = require('util');
const rulesGen = require('./rules-generator');
const { isPlayersIgnore } = require('./player-ignore');
const { allTags } = require('./vortex-sync/lib');

const MEMBER_TYPES = ['requires', 'recommends'];

const lc = (s) => String(s).toLowerCase();

// What Vortex's removeModRule counts as "this rule" (reducers/mods.ts ruleEqual): the type and the reference, without
// archiveId, description and instructions. `ignored` and `extra` are NOT compared, and EVERY rule that matches is removed.
function vortexRuleShape(rule) {
    const ref = {};
    for (const [k, v] of Object.entries((rule && rule.reference) || {})) {
        if (v !== undefined && k !== 'archiveId' && k !== 'description' && k !== 'instructions') ref[k] = v;
    }
    return { type: rule && rule.type, reference: ref };
}
const vortexSameRule = (a, b) => !!a && !!b && isDeepStrictEqual(vortexRuleShape(a), vortexRuleShape(b));

// The writes that take `going` off a mod and leave `staying` there. Where a rule that stays is "the same rule" to Vortex
// as one that goes, removing it takes both, so that one write removes them all and adds the kept one back (the Bridge
// does the remove then the add in the same request). Copies one write already covers get no write of their own.
function removalItems(modId, going, staying) {
    const items = [];
    const covered = [];
    for (const rule of going) {
        if (covered.some((c) => vortexSameRule(c, rule))) continue;
        covered.push(rule);
        const keep = staying.find((k) => vortexSameRule(k, rule));
        items.push(keep ? { modId, remove: rule, add: keep } : { modId, remove: rule });
    }
    return items;
}

// The writes that put `add` in the place of every rule in `going`: the first goes in the same write as the add, and no
// later removal can take the new rule with it (removalItems adds it back where Vortex sees the two as the same).
function replacementItems(modId, going, add) {
    if (going.length === 0) return [{ modId, add }];
    return [{ modId, remove: going[0], add }, ...removalItems(modId, going.slice(1), [add])];
}

// Identities a rule points at: file hash, Nexus modId:fileId, collection tag.
function ruleKeys(rule) {
    const ref = (rule && rule.reference) || {};
    const keys = [];
    if (ref.fileMD5) keys.push(`md5:${lc(ref.fileMD5)}`);
    if (ref.repo && ref.repo.modId != null && ref.repo.fileId != null) keys.push(`id:${ref.repo.modId}:${ref.repo.fileId}`);
    if (ref.tag) keys.push(`tag:${ref.tag}`);
    return keys;
}

function sourceKeys(source) {
    const s = source || {};
    const keys = [];
    if (s.md5 || s.fileMD5) keys.push(`md5:${lc(s.md5 || s.fileMD5)}`);
    if (s.modId != null && s.fileId != null && s.modId !== '' && s.fileId !== '') keys.push(`id:${s.modId}:${s.fileId}`);
    for (const tag of allTags(s)) keys.push(`tag:${tag}`);
    return keys;
}

function modName(mods, id) {
    const a = (mods[id] && mods[id].attributes) || {};
    return a.customFileName || a.modName || a.logicalFileName || id;
}

function ruleLabel(rule) {
    const ref = (rule && rule.reference) || {};
    const ex = (rule && rule.extra) || {};
    return {
        name: ex.name || ref.description || ref.logicalFileName || 'a mod',
        version: ex.version || (ref.versionMatch && ref.versionMatch !== '*' ? String(ref.versionMatch).split('+')[0].replace(/^[>=^~]+/, '') : ''),
    };
}

// One lookup of what is installed: content keys, and the mod ids themselves.
function buildInstalled(mods, skipId) {
    const keyToMod = new Map();
    for (const [id, mod] of Object.entries(mods)) {
        if (id === skipId) continue;
        const a = mod.attributes || {};
        const keys = sourceKeys({ md5: a.fileMD5, modId: a.modId, fileId: a.fileId, tag: a.referenceTag, tags: a.referenceTags });
        for (const k of keys) if (!keyToMod.has(k)) keyToMod.set(k, id);
    }
    return keyToMod;
}

function auditCollectionRules({ collectionModId, mods, wantedMods, supersede = [] }) {
    const empty = { ok: true, repeats: [], old: [], repoints: [], kept: [], items: [], counts: { repeated: 0, old: 0, repointed: 0, kept: 0 } };
    if (!mods || !collectionModId || !mods[collectionModId]) return { ...empty, ok: false, error: "Couldn't find this collection in Vortex." };
    if (!Array.isArray(wantedMods) || wantedMods.length === 0) return { ...empty, ok: false, error: "This collection's list of mods is empty, so there is nothing to compare the rules against." };

    const collectionRules = Array.isArray(mods[collectionModId].rules) ? mods[collectionModId].rules : [];
    const members = collectionRules.filter((r) => r && MEMBER_TYPES.includes(r.type) && r.reference);
    const wantedKeys = new Set();
    for (const m of wantedMods) for (const k of sourceKeys(m.source)) wantedKeys.add(k);
    const installed = buildInstalled(mods, collectionModId);
    const isInstalledRule = (r) => ruleKeys(r).some((k) => installed.has(k)) || !!(r.reference.id && mods[r.reference.id] && r.reference.id !== collectionModId);

    // Safety: if none of the collection's own rules match anything the collection.json lists, the data is not readable the
    // way this check expects, and "nothing matches" must not be mistaken for "everything is old".
    if (members.length > 3 && !members.some((r) => ruleKeys(r).some((k) => wantedKeys.has(k)))) {
        return { ...empty, ok: false, error: "The collection's rules don't match anything in its list of mods, so nothing was changed." };
    }

    // Group the member rules by file (rules sharing any key are for one file).
    const parent = members.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const owner = new Map();
    members.forEach((r, i) => {
        for (const k of ruleKeys(r)) {
            if (owner.has(k)) parent[find(i)] = find(owner.get(k)); else owner.set(k, i);
        }
    });
    const groups = new Map();
    members.forEach((r, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); });

    const repeats = [];
    const old = [];
    const kept = [];
    const items = [];
    const removedOld = []; // stale member rules: they name the old versions mod rules may still point at
    for (const rules of groups.values()) {
        const keyed = rules.filter((r) => ruleKeys(r).length > 0);
        if (keyed.length === 0) {
            // No content identity at all (an id-only rule): not judged here.
            rules.forEach((r) => { if (!isInstalledRule(r)) kept.push({ ...ruleLabel(r), why: "Can't tell what this rule points at, so it was left as it is." }); });
            continue;
        }
        const wanted = rules.some((r) => ruleKeys(r).some((k) => wantedKeys.has(k)));
        if (wanted) {
            // Among repeats: the player's ignore first. Then, for an installed file, a rule without Vortex's "not picked"
            // flag; for one that is not installed, the rule that has it (lib/player-ignore.js).
            const onDisk = rules.some(isInstalledRule);
            const keeper = rules.find(isPlayersIgnore) || rules.find((r) => (onDisk ? r.ignored !== true : r.ignored === true)) || rules.find((r) => ruleKeys(r).some((k) => k.startsWith('md5:') && wantedKeys.has(k))) || rules[0];
            // An ignore naming another file that IS installed (same collection tag) is not a repeat: it is what marks that
            // copy as the ignored one.
            const fileKeys = (r) => ruleKeys(r).filter((k) => !k.startsWith('tag:'));
            const marksAnotherCopy = (r) => isPlayersIgnore(r) && fileKeys(r).some((k) => installed.has(k)) && !fileKeys(r).some((k) => fileKeys(keeper).includes(k));
            const going = rules.filter((r) => r !== keeper && !marksAnotherCopy(r));
            going.forEach((r) => repeats.push({ ...ruleLabel(r), why: 'listed more than once' }));
            // The keeper comes first, so it is the one put back when another kept rule is the same to Vortex.
            const staying = [keeper, ...rules.filter((r) => r !== keeper && !going.includes(r))];
            items.push(...removalItems(collectionModId, going, staying));
        } else if (rules.some(isInstalledRule)) {
            rules.forEach((r) => kept.push({ ...ruleLabel(r), why: "Installed, but this collection's list doesn't have it, so it was left as it is." }));
        } else {
            const going = rules.filter((r) => r.ignored !== true);
            going.forEach((r) => {
                old.push({ ...ruleLabel(r), why: 'an old version, not installed' });
                removedOld.push(r);
            });
            items.push(...removalItems(collectionModId, going, rules.filter((r) => r.ignored === true)));
        }
    }

    // Old versions: from the stale member rules above, and from pairs the caller already knows (an update just replaced them).
    const wantedByModId = new Map();
    for (const m of wantedMods) {
        const mid = m.source && m.source.modId;
        if (mid == null || mid === '') continue;
        if (!wantedByModId.has(String(mid))) wantedByModId.set(String(mid), []);
        wantedByModId.get(String(mid)).push(m);
    }
    const liveFor = (source) => { for (const k of sourceKeys(source)) if (installed.has(k)) return installed.get(k); return null; };
    const oldTargets = []; // {keys:Set, nexusModId, successor}
    for (const r of removedOld) {
        const nexusModId = r.reference.repo && r.reference.repo.modId != null ? String(r.reference.repo.modId) : null;
        const cands = nexusModId ? (wantedByModId.get(nexusModId) || []) : [];
        const successor = cands.length === 1 ? liveFor(cands[0].source) : null;
        if (successor) oldTargets.push({ keys: new Set(ruleKeys(r)), nexusModId, successor, label: ruleLabel(r) });
    }
    for (const p of supersede) {
        const successor = liveFor(p.newSource);
        const keys = new Set(sourceKeys(p.oldSource));
        if (successor && keys.size > 0) oldTargets.push({ keys, nexusModId: p.oldSource && p.oldSource.modId != null ? String(p.oldSource.modId) : null, successor, label: { name: p.name || 'a mod', version: p.oldVersion || '' } });
    }

    const repoints = [];
    if (oldTargets.length > 0) {
        for (const [modId, mod] of Object.entries(mods)) {
            if (modId === collectionModId || !Array.isArray(mod.rules) || mod.rules.length === 0) continue;
            const hits = []; // {rule, target}
            for (const r of mod.rules) {
                if (!r || !r.reference || isInstalledRule(r)) continue;
                const rk = ruleKeys(r);
                const rid = r.reference.id;
                const target = oldTargets.find((t) => rk.some((k) => t.keys.has(k))
                    || (rid && !mods[rid] && t.nexusModId && String(rid).includes(`-${t.nexusModId}-`)));
                if (target) hits.push({ rule: r, target });
            }
            if (hits.length === 0) continue;
            const owned = new Set();
            for (const { rule, target } of hits) {
                const S = target.successor;
                const group = rulesGen.ruleGroup(rule.type);
                const isConflict = rulesGen.CONFLICT_RULE_TYPES.includes(rule.type);
                // For an ordering or conflict rule, one in the same group counts too (before/after are one group): the
                // rule that is already there wins and is never turned around.
                const sameKind = (x) => (isConflict ? rulesGen.ruleGroup(x.type) === group : x.type === rule.type);
                const toNew = mod.rules.filter((x) => x && x.reference && !hits.some((h) => h.rule === x)
                    && (x.reference.id === S || ruleKeys(x).some((k) => installed.get(k) === S)));
                const hasNew = toNew.some(sameKind);
                const name = modName(mods, modId);
                const label = { mod: name, name: target.label.name, version: target.label.version };
                if (S === modId) { // a mod "after" its own old version: just drop it
                    items.push({ modId, remove: rule });
                    repoints.push({ ...label, why: 'pointed at an old version of itself' });
                    continue;
                }
                if (hasNew) {
                    items.push({ modId, remove: rule });
                    repoints.push({ ...label, why: 'pointed at an old version; the rule for the new one is already there' });
                } else if (isConflict && toNew.some((x) => x.reference.id === S)) {
                    // Adding a rule for S would replace this other kind of rule for S (Vortex matches an id-only rule by id).
                    kept.push({ mod: name, name: target.label.name, version: target.label.version, why: 'Points at an old version. The mod has another kind of rule for the new one, so it was left as it is.' });
                } else if (isConflict) {
                    const addKey = S;
                    if (owned.has(addKey)) { items.push({ modId, remove: rule }); repoints.push({ ...label, why: 'pointed at an old version (repeated)' }); continue; }
                    owned.add(addKey);
                    items.push({ modId, remove: rule, add: { type: rule.type, reference: rulesGen.buildRuleReference(S) } });
                    repoints.push({ ...label, why: 'pointed at an old version; now points at the new one' });
                } else {
                    kept.push({ mod: name, name: target.label.name, version: target.label.version, why: 'A "requires" or "recommends" rule points at an old version. Left as it is.' });
                }
            }
        }
    }

    return {
        ok: true, repeats, old, repoints, kept, items,
        counts: { repeated: repeats.length, old: old.length, repointed: repoints.length, kept: kept.length },
    };
}

module.exports = { auditCollectionRules, ruleKeys, sourceKeys, vortexSameRule, removalItems, replacementItems };
