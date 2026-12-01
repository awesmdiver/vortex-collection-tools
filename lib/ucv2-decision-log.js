'use strict';
// Update Collection decision log (2026-11-28): why each mod was New, Updated, Removed, Optional or Ignored in a
// review, which ignored rules the collection has, and what an apply then did to them. A user reported ignored mods
// being updated and enabled, and nothing in the logs could say why.
//
// LOGGING ONLY. Nothing here decides anything: it is handed what the review and the apply already worked out. The only
// Vortex calls it makes are reads (health, mod list, the collection's rules). Every exported entry point swallows its
// own errors, notes them once in the app log, and lets the review or apply carry on.
//
// Output: JSON lines through lib/update-trace.js's writer, plus one readable text file beside each trace
// (`<trace name>-summary.txt`). Mod names, Nexus ids, hashes, tags and rule text only: no keys, no account details.

const { isPlayersIgnore } = require('./player-ignore');
const fs = require('fs');
const path = require('path');
const trace = require('./update-trace');

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const has = (v) => v !== undefined && v !== null && v !== '';
const MAX_NAMES_IN_APP_LOG = 20;

function note(step, e) {
    try { console.warn(`[ucv2-decision-log] ${step} failed (${(e && e.message) || e}); the update carries on without it`); } catch { /* nothing */ }
}

// ---------- the facts about one mod and one rule ----------

function modFacts(mod) {
    const s = (mod && mod.source) || {};
    return {
        name: (mod && mod.name) || null, version: (mod && mod.version) || null, optional: !!(mod && mod.optional === true),
        sourceType: s.type || null, modId: has(s.modId) ? String(s.modId) : null, fileId: has(s.fileId) ? String(s.fileId) : null,
        md5: s.md5 || null, tag: s.tag || null, logicalFileName: s.logicalFilename || null, fileExpression: s.fileExpression || null,
    };
}

function ruleFacts(rule) {
    const ref = (rule && rule.reference) || {};
    const repo = ref.repo || {};
    const ex = (rule && rule.extra) || {};
    return {
        name: ex.name || ref.description || ref.logicalFileName || ref.fileExpression || ref.id || ref.idHint || '(unnamed rule)',
        version: ex.version || null,
        modId: has(repo.modId) ? String(repo.modId) : null, fileId: has(repo.fileId) ? String(repo.fileId) : null,
        md5: ref.fileMD5 || ref.md5Hint || null, tag: ref.tag || null,
        logicalFileName: ref.logicalFileName || null, fileExpression: ref.fileExpression || null,
        versionMatch: ref.versionMatch || null, id: ref.id || null, idHint: ref.idHint || null, description: ref.description || null,
    };
}

// The player's own ignores (lib/player-ignore.js): an optional rule's flag is Vortex's, and installing the mod clears it.
const isIgnoredRule = (r) => !!(isPlayersIgnore(r) && r.reference);
const idKey = (f) => (f.modId && f.fileId ? `${f.modId}:${f.fileId}` : null);

function push(map, key, value) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
}

// ---------- what is installed right now ----------

function buildLiveLookup(liveMods, enabledKeys, skipId) {
    const by = { md5: new Map(), id: new Map(), tag: new Map(), logical: new Map(), nexus: new Map() };
    for (const [key, mod] of Object.entries(liveMods || {})) {
        if (key === skipId) continue;
        const a = (mod && mod.attributes) || {};
        push(by.md5, lc(a.fileMD5), key);
        if (has(a.modId) && has(a.fileId)) push(by.id, `${a.modId}:${a.fileId}`, key);
        for (const tag of new Set([a.referenceTag, ...(a.referenceTags || [])])) push(by.tag, tag, key);
        push(by.logical, lc(a.logicalFileName), key);
        push(by.logical, lc(a.fileName), key);
        if (has(a.modId)) push(by.nexus, String(a.modId), key);
    }
    return { by, mods: liveMods || null, enabled: new Set(enabledKeys || []) };
}

function describeLive(live, key) {
    const mod = live.mods && live.mods[key];
    if (!mod) return { vortexModId: key, state: 'not installed' };
    const a = mod.attributes || {};
    return {
        vortexModId: key, state: live.enabled.has(key) ? 'enabled' : 'disabled',
        name: a.customFileName || a.modName || a.name || key, version: a.version || null,
        modId: has(a.modId) ? String(a.modId) : null, fileId: has(a.fileId) ? String(a.fileId) : null,
    };
}

// 'enabled' | 'disabled' | 'not installed' | 'unknown' for one Vortex mod id.
function stateOf(live, key) {
    if (!live || !live.mods) return 'unknown';
    if (!key || !live.mods[key]) return 'not installed';
    return live.enabled.has(key) ? 'enabled' : 'disabled';
}

// Which installed mods one ignored rule could mean. Exact signals (rule id, file hash, Nexus file, tag) decide
// `state`; a shared file name is only listed.
function installedForRule(rule, live) {
    if (!live || !live.mods) return { state: 'unknown (Vortex\'s mod list was not read)', matches: [] };
    const f = ruleFacts(rule);
    const found = new Map(); // vortex mod id -> how it matched
    const add = (keys, how) => { for (const k of keys || []) push(found, k, how); };
    for (const id of [f.id, f.idHint]) if (id && live.mods[id]) add([id], id === f.id ? 'rule id' : 'rule idHint');
    add(f.md5 ? live.by.md5.get(lc(f.md5)) : null, 'md5');
    add(idKey(f) ? live.by.id.get(idKey(f)) : null, 'modId:fileId');
    add(f.tag ? live.by.tag.get(f.tag) : null, 'tag');
    for (const n of [f.logicalFileName, f.fileExpression]) add(n ? live.by.logical.get(lc(n)) : null, 'file name');
    const matches = [...found.entries()].map(([k, how]) => ({ ...describeLive(live, k), matchedBy: [...new Set(how)] }));
    const exact = matches.filter((m) => m.matchedBy.some((h) => h !== 'file name' && h !== 'rule idHint'));
    const state = exact.length > 0 ? `installed, ${[...new Set(exact.map((m) => m.state))].join(' and ')}`
        : (matches.length > 0 ? 'no exact match installed (only a weaker match, see matches)' : 'not installed');
    const sameNexusPage = f.modId ? (live.by.nexus.get(f.modId) || []).filter((k) => !found.has(k)).map((k) => describeLive(live, k)) : [];
    return { state, matches, sameNexusPage };
}

// ---------- near misses ----------

function buildRuleLookup(ignoredRules) {
    const by = { modId: new Map(), md5: new Map(), tag: new Map(), logical: new Map(), name: new Map() };
    ignoredRules.forEach((rule, i) => {
        const f = ruleFacts(rule);
        push(by.modId, f.modId, i);
        push(by.md5, lc(f.md5), i);
        push(by.tag, f.tag, i);
        for (const n of new Set([lc(f.logicalFileName), lc(f.fileExpression)])) push(by.logical, n, i);
        for (const n of new Set([lc(f.description), lc(rule.extra && rule.extra.name)])) push(by.name, n, i);
    });
    return { by, rules: ignoredRules };
}

// Every ignored rule sharing something with this mod: [{ ruleIndex, agrees[], exactFile }].
function relatedIgnored(lookup, mod) {
    const m = modFacts(mod);
    const hits = new Map();
    const add = (list, field) => { for (const i of list || []) { if (!hits.has(i)) hits.set(i, new Set()); hits.get(i).add(field); } };
    add(m.modId ? lookup.by.modId.get(m.modId) : null, 'Nexus mod number');
    add(m.md5 ? lookup.by.md5.get(lc(m.md5)) : null, 'md5');
    add(m.tag ? lookup.by.tag.get(m.tag) : null, 'tag');
    for (const n of [m.logicalFileName, m.fileExpression]) add(n ? lookup.by.logical.get(lc(n)) : null, 'logical file name');
    add(m.name ? lookup.by.name.get(lc(m.name)) : null, 'name');
    return [...hits.entries()].map(([ruleIndex, fields]) => {
        const f = ruleFacts(lookup.rules[ruleIndex]);
        // Today's exact test: the rule's repo modId AND fileId equal the mod's.
        const repo = (lookup.rules[ruleIndex].reference || {}).repo;
        const exactFile = !!(repo && m.modId && m.fileId && `${f.modId}:${f.fileId}` === `${m.modId}:${m.fileId}`);
        if (exactFile) fields.add('Nexus file number');
        return { ruleIndex, agrees: [...fields], exactFile };
    });
}

// Near misses of one New mod or one Updated pair. For an Updated pair the review tests the OLD file only.
function nearMissesFor(lookup, { bucket, mod, oldMod }) {
    const sides = oldMod ? [['old', oldMod], ['new', mod]] : [['new', mod]];
    const byRule = new Map();
    for (const [side, m] of sides) {
        for (const hit of relatedIgnored(lookup, m)) {
            if (!byRule.has(hit.ruleIndex)) byRule.set(hit.ruleIndex, []);
            byRule.get(hit.ruleIndex).push({ side, agrees: hit.agrees, exactFile: hit.exactFile, file: modFacts(m) });
        }
    }
    return [...byRule.entries()].map(([ruleIndex, hits]) => {
        const f = ruleFacts(lookup.rules[ruleIndex]);
        const tested = oldMod ? 'old' : 'new';
        const testedHit = hits.find((h) => h.side === tested);
        let why;
        if (testedHit && testedHit.exactFile) {
            why = mod.optional === true
                ? 'EXACT match, but the review does not apply the ignore test to optional mods'
                : 'exact match on the tested file, yet the mod was not treated as ignored';
        } else if (!(lookup.rules[ruleIndex].reference || {}).repo) {
            why = 'the ignored rule has no Nexus file numbers (repo), so the review\'s test can never match it';
        } else if (hits.some((h) => h.side === 'new' && h.exactFile)) {
            why = 'the rule matches the NEW file exactly, but the review tests the OLD file for an update';
        } else {
            why = 'the ignored rule names another file';
        }
        return {
            bucket, name: mod.name, optional: mod.optional === true, why,
            mod: modFacts(mod), oldFile: oldMod ? modFacts(oldMod) : null,
            rule: { type: lookup.rules[ruleIndex].type, ...f },
            agrees: [...new Set(hits.flatMap((h) => h.agrees.map((a) => (oldMod ? `${a} (${h.side} file)` : a))))],
        };
    });
}

function nearMissLine(n) {
    const mine = `${n.mod.modId || '-'}:${n.mod.fileId || '-'}`;
    const old = n.oldFile ? `, old file ${n.oldFile.modId || '-'}:${n.oldFile.fileId || '-'}` : '';
    return `  - [${n.bucket}${n.optional && n.bucket !== 'Optional' ? ', optional' : ''}] ${n.name} (${mine}${old})\n`
        + `      ignored rule: ${n.rule.name} (${n.rule.modId || '-'}:${n.rule.fileId || '-'}, ${n.rule.type})\n`
        + `      agrees on: ${n.agrees.join(', ')}\n`
        + `      ${n.why}`;
}

function writeText(file, lines) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
}

const summaryPathFor = (traceFile) => traceFile.replace(/\.jsonl$/i, '') + '-summary.txt';

function freeReviewFileName(dir, date) {
    const base = trace.traceFileName(date).replace(/\.jsonl$/, '-review');
    let name = `${base}.jsonl`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i += 1) name = `${base}-${i}.jsonl`;
    return name;
}

// ---------- why a mod landed in its bucket ----------

// The review moves mods between buckets in several steps; each step notes its reason here, keyed by the caller's
// own mod key. The reasons are kept in order, so a mod moved twice shows both.
function createWhy(keyOf) {
    const map = new Map();
    return {
        note(mods, reason) {
            try {
                for (const m of mods || []) {
                    const k = keyOf(m);
                    const list = map.get(k) || [];
                    if (!list.includes(reason)) list.push(reason);
                    map.set(k, list);
                }
            } catch (e) { note('noting a reason', e); }
        },
        get(m) { try { return (map.get(keyOf(m)) || []).join('; then ') || null; } catch { return null; } },
    };
}

// The last review's reasons per collection, so an apply can repeat them next to what it did.
const lastWhyByCollection = new Map(); // collectionModId -> Map(bucket|modId:fileId|name -> why)
const whyKey = (m) => `${(m.source && m.source.modId) ?? ''}:${(m.source && m.source.fileId) ?? ''}:${m.name}`;

// ---------- the review ----------

// input: { collectionModId, collectionName, fromRevision, toRevision, light, logsDir, bridge, rules (null = unreadable),
//   liveMods (null = unreadable), enabledModKeys, resolve(source) -> vortex mod id,
//   buckets: { added[], updated[pair], removed[], optional[], ignored[{ mod, from, testedMod }], leftAlone[] },
//   replacedIgnores[{ mod, rules[] }] (old ignore rules an update of the player's own copy will clear),
//   why(mod) -> text, applyWouldSkip(oldSource) -> boolean, unchangedCount }
function writeReviewLog(input, { now = Date.now } = {}) {
    const {
        collectionModId, collectionName, fromRevision, toRevision, light, logsDir, bridge, rules, liveMods, enabledModKeys,
        resolve, buckets, why, applyWouldSkip, unchangedCount,
    } = input;
    const keptDespiteName = input.keptDespiteName || (() => null);
    const fileName = freeReviewFileName(logsDir, new Date(now()));
    const t = trace.createTrace({ dir: logsDir, fileName, now });
    const live = liveMods ? buildLiveLookup(liveMods, enabledModKeys, collectionModId) : null;
    const rulesRead = Array.isArray(rules);
    const ignoredRules = rulesRead ? rules.filter(isIgnoredRule) : [];
    const lookup = buildRuleLookup(ignoredRules);

    const status = (mod) => {
        if (!live) return { installedNow: 'unknown', vortexModId: null, sameNexusPageInstalled: [] };
        const key = resolve(mod.source) || null;
        const nexusId = modFacts(mod).modId;
        return {
            installedNow: stateOf(live, key), vortexModId: key,
            sameNexusPageInstalled: nexusId ? (live.by.nexus.get(nexusId) || []).filter((k) => k !== key).map((k) => describeLive(live, k)) : [],
        };
    };

    const newMods = buckets.added;
    const notInstalledTurnedNew = newMods.filter((m) => /not installed|no copy installed/i.test(why(m) || ''));
    const counts = {
        ignored: buckets.ignored.length, ignoredRules: ignoredRules.length,
        ignoredRulesWithoutRepo: ignoredRules.filter((r) => !r.reference.repo).length,
        collectionRules: rulesRead ? rules.length : null,
        new: newMods.length, newBecauseNotInstalled: notInstalledTurnedNew.length,
        updated: buckets.updated.length, removed: buckets.removed.length, optional: buckets.optional.length,
        unchanged: unchangedCount,
        ownCopiesLeftAlone: (buckets.leftAlone || []).length,
        ownCopiesUpdated: buckets.updated.filter((u) => u.ownCopy).length,
    };
    const leftAlone = buckets.leftAlone || [];
    const replaced = input.replacedIgnores || [];

    t.event('review-start', {
        collectionModId, collectionName, fromRevision, toRevision, lightReview: !!light, bridge,
        liveModListRead: !!live, liveRulesRead: rulesRead,
        warning: rulesRead ? undefined : 'THE COLLECTION\'S LIVE RULES COULD NOT BE READ: no mod can be recognised as ignored in this review.',
        counts,
    });

    for (const rule of ignoredRules) {
        t.event('review-ignored-rule', {
            ruleType: rule.type, phase: rule.phase ?? null, ...ruleFacts(rule), reference: rule.reference,
            usableByExactTest: !!rule.reference.repo, installedNow: installedForRule(rule, live),
        });
    }

    const nearMisses = [];
    const lastWhy = new Map();
    const logMod = (bucket, mod, extra = {}) => {
        const reason = extra.why || why(mod);
        lastWhy.set(whyKey(mod), reason);
        t.event('review-mod', { bucket, ...modFacts(mod), ...status(mod), ...extra, why: reason });
    };
    const checkNear = (entry) => {
        const kept = keptDespiteName(entry.mod, entry.oldMod || null);
        for (const n of nearMissesFor(lookup, entry)) {
            if (kept) n.why = `${n.why}; ${kept}`;
            nearMisses.push(n); t.event('review-near-miss', n);
        }
    };

    for (const m of newMods) {
        logMod('New', m, { reinstallForChoices: m.reinstallForChoices || undefined });
        checkNear({ bucket: 'New', mod: m });
    }
    for (const m of notInstalledTurnedNew) t.event('review-mod', { bucket: 'TurnedNewBecauseNotInstalled', ...modFacts(m), ...status(m), why: why(m) });
    for (const u of buckets.updated) {
        logMod('Updated', u.new, {
            old: { ...modFacts(u.old), ...status(u.old) },
            // The apply has its own, wider ignore test (md5, tag or modId:fileId of the OLD file).
            applyWouldSkipAsIgnored: u.ownCopy || u.ignoreReplaced ? false : (rulesRead ? !!applyWouldSkip(u.old.source) : null),
            yourOwnCopy: u.ownCopy || undefined,
        });
        checkNear({ bucket: 'Updated', mod: u.new, oldMod: u.old });
    }
    for (const l of leftAlone) {
        logMod('LeftAlone', { name: l.name, version: l.listedVersion, source: l.source, optional: l.optional }, {
            reason: l.reason, yourCopy: { vortexModId: l.vortexModId, version: l.installedVersion },
        });
    }
    for (const r of replaced) {
        t.event('review-replaced-ignore', { name: r.mod.name, listedFile: modFacts(r.mod), rules: r.rules.map((x) => ({ ruleType: x.type, ...ruleFacts(x) })) });
    }
    for (const m of buckets.removed) logMod('Removed', m, { why: why(m) || 'in the installed revision\'s list, not in the new one' });
    for (const m of buckets.optional) logMod('Optional', m, { why: why(m) || 'optional in the new revision and not a member of this collection in Vortex\'s rules' });
    for (const entry of buckets.ignored) {
        const tested = modFacts(entry.testedMod);
        const m = entry.match || null;
        const matched = m ? [m.rule]
            : ignoredRules.filter((r) => r.reference.repo && `${r.reference.repo.modId}:${r.reference.repo.fileId}` === `${tested.modId}:${tested.fileId}`);
        const f = m ? ruleFacts(m.rule) : null;
        const matchedHow = m ? `ignored rule "${f.name}" (${f.modId || '-'}:${f.fileId || '-'}) matched by ${m.how} on the ${m.side === 'old' ? 'old' : 'listed'} file`
            + (m.uncertain ? `; UNCERTAIN (${m.uncertain}), left alone to be safe` : '')
            : `an ignored rule names exactly this file (${tested.modId}:${tested.fileId})`;
        logMod('Ignored', entry.mod, {
            cameFrom: entry.from, testedFile: tested, matchedRules: matched.map((r) => ({ ruleType: r.type, ...ruleFacts(r) })),
            testedFileStatus: status(entry.testedMod),
            matchedBy: m ? m.how : 'modId:fileId', uncertain: m ? m.uncertain : null,
            why: `${why(entry.mod) ? why(entry.mod) + '; then ' : ''}was in ${entry.from}; ${matchedHow}`,
        });
    }
    t.event('review-end', { counts, nearMisses: nearMisses.length });
    lastWhyByCollection.set(collectionModId, lastWhy);

    const nearNames = [...new Set(nearMisses.map((n) => n.name))];
    const text = [
        'Update Collection: review log',
        `Collection: ${collectionName}   Revision ${fromRevision ?? '?'} -> ${toRevision ?? '?'}${light ? '   (short review made by Apply)' : ''}`,
        `Written: ${new Date(now()).toISOString()}`,
        `Full details: ${path.basename(t.file)}`,
        `Vortex Bridge: ${bridge && bridge.answering ? `answering (version ${bridge.version})` : 'did not answer the version check'}; mod list ${live ? 'read' : 'NOT READ'}`,
        '',
        ...(rulesRead ? [] : [
            '*** THE COLLECTION\'S LIVE RULES COULD NOT BE READ. ***',
            '*** No mod can be recognised as ignored in this review. ***',
            '',
        ]),
        `Ignored: ${counts.ignored}   (ignored rules in Vortex: ${rulesRead ? counts.ignoredRules : 'unknown'}, of which without Nexus file numbers: ${rulesRead ? counts.ignoredRulesWithoutRepo : 'unknown'})`,
        `New: ${counts.new}   (of which listed before but not installed: ${counts.newBecauseNotInstalled})`,
        `Updated: ${counts.updated}`,
        `Removed: ${counts.removed}`,
        `Optional: ${counts.optional}`,
        `Unchanged: ${counts.unchanged}`,
        '',
        `Near misses (New or Updated mods that look like an ignored rule): ${nearNames.length} mod(s)`,
        ...nearMisses.map(nearMissLine),
        '',
        'Ignored in this review:',
        ...(buckets.ignored.length ? buckets.ignored.map((e) => `  - ${e.mod.name} (from ${e.from}${e.match ? `; by ${e.match.how}${e.match.byName || e.match.side === 'old' ? `, rule "${ruleFacts(e.match.rule).name}"` : ''}${e.match.uncertain ? `, uncertain: ${e.match.uncertain}` : ''}` : ''})`) : ['  (none)']),
        '',
        'Ignored rules in Vortex:',
        ...(ignoredRules.length ? ignoredRules.map((r) => {
            const f = ruleFacts(r);
            return `  - ${f.name} (${f.modId || '-'}:${f.fileId || '-'}, ${r.type}${r.reference.repo ? '' : ', no Nexus file numbers'}): ${installedForRule(r, live).state}`;
        }) : [rulesRead ? '  (none)' : '  (not read)']),
        '',
        'Your own copies left as they are (nothing is installed for them):',
        ...(leftAlone.length ? leftAlone.map((l) => `  - ${l.name}: installed ${l.installedVersion || '?'}, listed ${l.listedVersion || '?'} [${l.reason}]`) : ['  (none)']),
        '',
        'Old ignore rules that updating your own copy will clear:',
        ...(replaced.length ? replaced.map((r) => `  - ${r.mod.name}: ${r.rules.map((x) => { const f = ruleFacts(x); return `${f.name} (${f.modId || '-'}:${f.fileId || '-'})`; }).join(', ')}`) : ['  (none)']),
        '',
        'New:',
        ...(newMods.length ? newMods.map((m) => `  - ${m.name}: ${status(m).installedNow}; ${why(m) || ''}`) : ['  (none)']),
        '',
        'Updated:',
        ...(buckets.updated.length ? buckets.updated.map((u) => `  - ${u.new.name}: ${modFacts(u.old).fileId || u.old.version} -> ${modFacts(u.new).fileId || u.new.version}; old file ${status(u.old).installedNow}${u.ownCopy ? `; your own copy (${u.ownCopy.reason})` : ''}`) : ['  (none)']),
    ];
    let summaryFile = null;
    if (!t.broken) { summaryFile = summaryPathFor(t.file); writeText(summaryFile, text); }

    if (!t.broken) {
        console.log(`[ucv2-decision-log] review "${collectionName}" rev ${fromRevision ?? '?'} -> ${toRevision ?? '?'}: ignored=${counts.ignored} (rules ${rulesRead ? counts.ignoredRules : 'NOT READ'}) `
            + `new=${counts.new} updated=${counts.updated} removed=${counts.removed} optional=${counts.optional} nearMisses=${nearNames.length}; details in ${path.basename(t.file)} and its summary file (Logs folder)`);
        if (nearNames.length) console.log(`[ucv2-decision-log] near misses: ${nearNames.slice(0, MAX_NAMES_IN_APP_LOG).join(' | ')}${nearNames.length > MAX_NAMES_IN_APP_LOG ? ` | and ${nearNames.length - MAX_NAMES_IN_APP_LOG} more` : ''}`);
    }
    if (!rulesRead) console.warn('[ucv2-decision-log] THE COLLECTION\'S LIVE RULES COULD NOT BE READ: no mod can be recognised as ignored in this review');
    return { file: t.file, summaryFile, counts, nearMisses };
}

// Never throws and never delays the review by more than one version check. `build()` returns writeReviewLog's input,
// so a problem while gathering it is caught here too.
async function recordReview({ bridgeClient, build }) {
    try {
        let bridge = { answering: false, version: null };
        try {
            const h = bridgeClient.getBridgeHealth ? await bridgeClient.getBridgeHealth() : null;
            if (h && h.version) bridge = { answering: true, version: String(h.version) };
        } catch { /* stays "did not answer" */ }
        const input = build();
        input.bridge = { ...bridge, failureTotals: bridgeClient.getBridgeFailureTotals ? bridgeClient.getBridgeFailureTotals() : null };
        return writeReviewLog(input);
    } catch (e) {
        note('writing the review log', e);
        return null;
    }
}

// ---------- the apply ----------

// Key order does not matter; a missing field and an undefined one are the same.
function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    return JSON.stringify(v === undefined ? null : v);
}
const sameRule = (a, b) => !!(a && b && a.type === b.type && stable(a.reference) === stable(b.reference));

// Two rules for the same thing: same hash, Nexus file, tag or id; or (loose) the same Nexus page or name.
function sharedSignals(a, b) {
    const x = ruleFacts(a), y = ruleFacts(b);
    const strong = [], loose = [];
    if (x.md5 && lc(x.md5) === lc(y.md5)) strong.push('md5');
    if (idKey(x) && idKey(x) === idKey(y)) strong.push('modId:fileId');
    if (x.tag && x.tag === y.tag) strong.push('tag');
    if (x.id && x.id === y.id) strong.push('rule id');
    if (x.modId && x.modId === y.modId) loose.push('Nexus mod number');
    if (x.description && lc(x.description) === lc(y.description)) loose.push('name');
    return { strong, loose };
}

// What became of one ignored rule, from the rules before and after.
function ruleOutcome(rule, before, after) {
    if (!after) return { outcome: 'unknown: the rules could not be read after the apply', ignoredAfter: null, now: [] };
    const brief = (r) => ({ ruleType: r.type, ignored: r.ignored === true, ...ruleFacts(r) });
    const same = after.filter((r) => sameRule(r, rule));
    if (same.length) {
        const ignored = same.some((r) => r.ignored === true);
        return { outcome: ignored ? 'kept, still ignored' : 'REWRITTEN WITHOUT THE IGNORE FLAG', ignoredAfter: ignored, now: same.map(brief) };
    }
    const strong = after.filter((r) => sharedSignals(rule, r).strong.length > 0);
    if (strong.length) {
        const ignored = strong.some((r) => r.ignored === true);
        return { outcome: ignored ? 'changed, still ignored' : 'REPLACED BY A RULE WITHOUT THE IGNORE FLAG', ignoredAfter: ignored, now: strong.map(brief) };
    }
    // Gone. A rule that is new since "before" and shares the Nexus page or the name is worth naming.
    const fresh = after.filter((r) => !before.some((b) => sameRule(b, r)) && sharedSignals(rule, r).loose.length > 0);
    return {
        outcome: fresh.length ? 'REMOVED (a new rule for the same mod page or name is there now)' : 'REMOVED',
        ignoredAfter: false, now: fresh.map(brief),
    };
}

// The rule and on/off writes the apply sent, from the Bridge observer: [{ step, route, ok, ... }].
function writesFromCalls(calls) {
    const rules = [], enables = [];
    for (const c of calls) {
        const b = c.body || {};
        const at = { step: c.step, route: c.path, ok: c.ok };
        if (c.path === '/rules/apply' || c.path === '/rules/apply-batch') {
            for (const item of (Array.isArray(b.items) ? b.items : [b])) rules.push({ ...at, modId: item.modId, remove: item.remove, add: item.add });
        } else if (c.path === '/mods/set-enabled' || c.path === '/mods/set-enabled-batch') {
            for (const item of (Array.isArray(b.items) ? b.items : [b])) enables.push({ ...at, modId: item.modId, enable: item.enable });
        }
    }
    return { rules, enables };
}

function enabledByTool(enables, vortexModId) {
    const mine = enables.filter((e) => e.modId === vortexModId);
    if (!vortexModId || mine.length === 0) return 'no on/off call was sent for it';
    return mine.map((e) => `${e.enable ? 'switched ON' : 'switched off'} by ${e.route} (${e.ok ? 'sent, Vortex answered' : 'no good answer'})`).join('; ');
}

async function readRules(bridgeClient, collectionModId) {
    try { const r = await bridgeClient.getLiveRulesForMod(collectionModId); return Array.isArray(r) ? r : null; } catch { return null; }
}

// Writes the apply's records into the running trace `t`, and the summary beside it.
function writeApplyLog({ t, review, data, rulesBefore, rulesAfter, dataAfter, calls, out, error, resolverFor, collectionModId }) {
    const liveBefore = data && data.mods ? buildLiveLookup(data.mods, data.enabledModKeys, collectionModId) : null;
    const liveAfter = dataAfter && dataAfter.mods ? buildLiveLookup(dataAfter.mods, dataAfter.enabledModKeys, collectionModId) : null;
    const resolveBefore = liveBefore ? resolverFor(data.mods) : () => null;
    const resolveAfter = liveAfter ? resolverFor(dataAfter.mods) : () => null;
    const ignoredBefore = rulesBefore ? rulesBefore.filter(isIgnoredRule) : [];
    const lookup = buildRuleLookup(ignoredBefore);
    const writes = writesFromCalls(calls);
    const why = lastWhyByCollection.get(collectionModId) || new Map();

    // The collection's rules about one mod (old or new file), with their ignore flag.
    const flagsFor = (rules, mods) => {
        if (!rules) return null;
        const all = buildRuleLookup(rules);
        const found = new Map();
        for (const m of mods) {
            for (const hit of relatedIgnored(all, m)) {
                if (hit.exactFile || hit.agrees.some((a) => a === 'md5' || a === 'tag')) found.set(hit.ruleIndex, rules[hit.ruleIndex]);
            }
        }
        return [...found.values()].map((r) => ({ ruleType: r.type, name: ruleFacts(r).name, modId: ruleFacts(r).modId, fileId: ruleFacts(r).fileId, ignored: r.ignored === true }));
    };

    const modRows = [];
    const modRow = (bucket, mod, oldMod, result) => {
        const mods = oldMod ? [oldMod, mod] : [mod];
        const beforeKey = (oldMod && resolveBefore(oldMod.source)) || resolveBefore(mod.source) || null;
        const vortexModId = (result && result.vortexModId) || beforeKey || resolveAfter(mod.source) || null;
        // A reinstall or a new folder: the "before" copy can have another id than the "after" one.
        const row = {
            bucket, ...modFacts(mod), old: oldMod ? modFacts(oldMod) : undefined, vortexModId,
            result: result ? { ok: result.ok, action: result.action || null, status: result.status || null, error: result.error || null } : null,
            reviewWhy: why.get(whyKey(mod)) || null,
            stateBefore: liveBefore ? stateOf(liveBefore, beforeKey || vortexModId) : 'unknown',
            stateAfter: liveAfter ? stateOf(liveAfter, vortexModId) : 'unknown',
            toolEnabled: enabledByTool(writes.enables, vortexModId),
            ruleFlagsBefore: flagsFor(rulesBefore, mods), ruleFlagsAfter: flagsFor(rulesAfter, mods),
            nearMisses: nearMissesFor(lookup, { bucket, mod, oldMod }),
        };
        modRows.push(row);
        t.event('apply-mod', row);
    };

    (review.updated || []).forEach((u, i) => modRow(u.new.optional ? 'Updated (optional)' : 'Updated', u.new, u.old, out && out.updatedResults && out.updatedResults[i]));
    (review.added || []).forEach((m, i) => modRow(m.optional ? 'Optional' : 'New', m, null, out && out.addedResults && out.addedResults[i]));

    // Mods the review set aside as ignored: they should be exactly as they were.
    const ignoredModRows = (review.ignored || []).map((m) => {
        const beforeKey = resolveBefore(m.source);
        const afterKey = resolveAfter(m.source) || beforeKey;
        const row = {
            ...modFacts(m), vortexModId: afterKey || null,
            stateBefore: liveBefore ? stateOf(liveBefore, beforeKey) : 'unknown', stateAfter: liveAfter ? stateOf(liveAfter, afterKey) : 'unknown',
            toolEnabled: enabledByTool(writes.enables, afterKey),
        };
        t.event('apply-ignored-mod', row);
        return row;
    });

    // The player's own copies the review left alone: they should be exactly as they were.
    const leftAloneRows = (review.leftAlone || []).map((l) => {
        const row = {
            name: l.name, reason: l.reason, installedVersion: l.installedVersion, listedVersion: l.listedVersion, vortexModId: l.vortexModId,
            stateBefore: liveBefore ? stateOf(liveBefore, l.vortexModId) : 'unknown', stateAfter: liveAfter ? stateOf(liveAfter, l.vortexModId) : 'unknown',
            toolEnabled: enabledByTool(writes.enables, l.vortexModId),
        };
        t.event('apply-left-alone-mod', row);
        return row;
    });

    const ruleRows = ignoredBefore.map((rule) => {
        let result = ruleOutcome(rule, rulesBefore, rulesAfter);
        const move = ((out && out.ignoredKept) || []).find((k) => sameRule(k.from, rule));
        const movedTo = move && rulesAfter ? rulesAfter.filter((r) => sameRule(r, move.to)) : [];
        if (result.ignoredAfter === false && movedTo.some((r) => r.ignored === true)) {
            result = { outcome: 'moved to the new file, still ignored', ignoredAfter: true, now: movedTo.map((r) => ({ ruleType: r.type, ignored: true, ...ruleFacts(r) })) };
        }
        if (((out && out.ignoresDropped) || []).some((d) => sameRule(d.rule, rule))) {
            result = { outcome: 'removed on purpose: your own copy of this mod is now the listed file', ignoredAfter: null, now: [] };
        }
        // Which of the tool's own collection-rule writes touched it.
        const touchedBy = writes.rules
            .filter((w) => w.modId === collectionModId)
            .flatMap((w) => {
                const found = [];
                if (w.remove && sameRule(w.remove, rule)) found.push({ step: w.step, change: w.add && sameRule(w.add, rule) ? 'rewritten' : 'removed', ok: w.ok, addIgnored: w.add ? w.add.ignored === true : undefined });
                if (w.add) {
                    const s = sharedSignals(rule, w.add);
                    if (s.strong.length || s.loose.length) found.push({ step: w.step, change: 'a related rule was added', ok: w.ok, addIgnored: w.add.ignored === true, shares: [...s.strong, ...s.loose], added: ruleFacts(w.add) });
                }
                return found;
            });
        const row = { ruleType: rule.type, ...ruleFacts(rule), flagBefore: true, flagAfter: result.ignoredAfter, outcome: result.outcome, rulesNow: result.now, touchedBy };
        t.event('apply-ignored-rule', row);
        return row;
    });

    const lost = ruleRows.filter((r) => r.flagAfter === false);
    t.event('apply-decision-end', {
        rulesReadBefore: !!rulesBefore, rulesReadAfter: !!rulesAfter, modListReadAfter: !!liveAfter,
        ignoredRulesBefore: rulesBefore ? ignoredBefore.length : null, ignoredRulesLost: lost.length,
        applyError: error ? (error.message || String(error)) : null,
        note: 'Read right after the apply, before any Deploy.',
    });

    const nearMisses = modRows.flatMap((r) => r.nearMisses);
    const nearNames = [...new Set(nearMisses.map((n) => n.name))];
    const stepsOf = (r) => [...new Set(r.touchedBy.map((x) => `${x.step}: ${x.change}${x.addIgnored === false ? ' (without the ignore flag)' : ''}`))].join('; ');
    const text = [
        'Update Collection: apply log',
        `Collection: ${review.collectionName}   Revision ${review.installedRevision ?? '?'} -> ${review.newRevisionNumber ?? '?'}`,
        `Full details: ${path.basename(t.file)}`,
        'Read right after the apply, before any Deploy.',
        ...(error ? [`THE APPLY STOPPED WITH AN ERROR: ${error.message || error}`] : []),
        '',
        ...(rulesBefore ? [] : ['*** The collection\'s rules could not be read before the apply. ***']),
        ...(rulesAfter ? [] : ['*** The collection\'s rules could not be read after the apply. ***']),
        ...(liveAfter ? [] : ['*** Vortex\'s mod list could not be read after the apply. ***']),
        `Ignored: ${(review.ignored || []).length}   (ignored rules before the apply: ${rulesBefore ? ignoredBefore.length : 'unknown'}, lost or unflagged by the end: ${rulesAfter && rulesBefore ? lost.length : 'unknown'})`,
        '',
        `Near misses: ${nearNames.length} mod(s)`,
        ...nearMisses.map(nearMissLine),
        '',
        'Installed or updated by this apply (state before -> after):',
        ...(modRows.length ? modRows.map((r) => `  - [${r.bucket}] ${r.name}: ${r.stateBefore} -> ${r.stateAfter}; ${r.toolEnabled}; result ${r.result ? (r.result.ok === true ? 'ok' : (r.result.ok === false ? 'failed' : r.result.action || 'skipped')) : 'none'}`) : ['  (none)']),
        '',
        'Mods the review set aside as ignored (state before -> after):',
        ...(ignoredModRows.length ? ignoredModRows.map((r) => `  - ${r.name}: ${r.stateBefore} -> ${r.stateAfter}; ${r.toolEnabled}`) : ['  (none)']),
        '',
        'Your own copies left as they are (state before -> after):',
        ...(leftAloneRows.length ? leftAloneRows.map((r) => `  - ${r.name}: ${r.stateBefore} -> ${r.stateAfter}; ${r.toolEnabled}`) : ['  (none)']),
        '',
        'Ignored rules after the apply:',
        ...(ruleRows.length ? ruleRows.map((r) => `  - ${r.name} (${r.modId || '-'}:${r.fileId || '-'}): ${r.outcome}${stepsOf(r) ? `  [${stepsOf(r)}]` : ''}`) : [rulesBefore ? '  (none)' : '  (not read)']),
    ];
    if (!t.broken) writeText(summaryPathFor(t.file), text);
    console.log(`[ucv2-decision-log] apply "${review.collectionName}": ${modRows.length} mod(s) recorded, ignored rules ${rulesBefore ? ignoredBefore.length : 'NOT READ'}, lost or unflagged ${rulesAfter && rulesBefore ? lost.length : 'unknown'}, near misses ${nearNames.length}; summary beside ${path.basename(t.file)}`);
    return { modRows, ignoredModRows, leftAloneRows, ruleRows };
}

// Starts the apply's records: call after the trace has started and before the first write. Returns an object whose
// finish() writes everything; both swallow their own errors. `resolverFor(mods)` returns source -> vortex mod id.
async function beginApply({ prepared, collectionModId, bridgeClient, resolverFor }) {
    const idle = { finish: async () => null };
    try {
        const t = trace.getActive();
        if (!t || !t.file || !prepared || !prepared.review) return idle; // no file = logging is off
        const review = prepared.review;
        const calls = [];
        const rulesBefore = await readRules(bridgeClient, collectionModId);
        t.event('apply-decision-start', {
            liveRulesRead: !!rulesBefore,
            ignoredRulesBefore: rulesBefore ? rulesBefore.filter(isIgnoredRule).map((r) => ({ ruleType: r.type, ...ruleFacts(r), reference: r.reference })) : null,
        });
        // Every Bridge call from here on, with the step the apply says it is in (see lib/update-trace-run.js).
        t.ctx.onBridgeCall = (c) => {
            if (String(c.method).toUpperCase() !== 'GET') calls.push({ path: c.path, body: c.body, ok: c.ok, step: t.ctx.step || 'installing, updating or removing mods' });
        };
        return {
            async finish({ out = null, error = null } = {}) {
                try {
                    t.ctx.onBridgeCall = null;
                    const rulesAfter = await readRules(bridgeClient, collectionModId);
                    let dataAfter = null;
                    try { dataAfter = await bridgeClient.getAllMods(); } catch { dataAfter = null; }
                    return writeApplyLog({ t, review, data: prepared.data, rulesBefore, rulesAfter, dataAfter, calls, out, error, resolverFor, collectionModId });
                } catch (e) {
                    note('writing the apply log', e);
                    return null;
                }
            },
        };
    } catch (e) {
        note('starting the apply log', e);
        return idle;
    }
}

module.exports = {
    createWhy, recordReview, writeReviewLog, beginApply, writeApplyLog,
    modFacts, ruleFacts, nearMissesFor, buildRuleLookup, ruleOutcome, installedForRule, buildLiveLookup, summaryPathFor,
};
