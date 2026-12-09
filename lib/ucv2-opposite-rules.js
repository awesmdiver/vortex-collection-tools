'use strict';

// Update Collection: the opposite rule. When a collection rule says "A loads after B" and B already
// carries "B loads after A" (or the "before" forms that mean the same), the pair is a cycle.
// Vortex's own collection install removes B's rules that point back at A before it adds the
// collection's rule (postprocessCollection.ts, collectionRuleActions: `exDestRules`). This is the
// same step, narrowed to the exact reverse pair. Pure: no I/O.
// See docs/plans/2026-12-05-gts-pbr-cycles.md.

const { ruleIsAbout } = require('./rules-generator');

const ORDER_TYPES = ['before', 'after'];

// [first, second]: first loads before second. `holder` is the mod carrying the rule.
function orderOf(holder, type, other) {
    return type === 'after' ? [other, holder] : [holder, other];
}

// By id or idHint, or (with `resolveRef`, see makeSavedRuleResolver) by the rule's file details.
function pointsAt(rule, modId, resolveRef) {
    const ref = (rule && rule.reference) || {};
    return ref.id === modId || ruleIsAbout(rule, modId, resolveRef);
}

// Where a rule on Vortex most likely came from, judged by the saved shape: Vortex's collection install
// copies the collection rule with its `source`; anything else may have been set by hand.
function ruleOrigin(rule) {
    return rule && (rule.source || rule.extra) ? 'collection' : 'unknown';
}

// The rules on `targetRules` (the rules of mod B) that are the exact reverse of the rule just written
// on mod A (`type`, pointing at B). A same-direction rule, a rule to a third mod, an "ignored" rule and
// a rule of any other type are never returned. `wantedOnTarget`: types of B's own rules toward A that the
// collection itself asks for; when B's own wanted rule is the reverse, it is the collection's call and is kept.
function findOppositeRules(sourceId, type, targetId, targetRules, wantedOnTarget = [], resolveRef = null) {
    if (!ORDER_TYPES.includes(type) || !Array.isArray(targetRules)) return [];
    const [first, second] = orderOf(sourceId, type, targetId);
    return targetRules.filter((r) => {
        if (!r || !ORDER_TYPES.includes(r.type) || r.ignored || !pointsAt(r, sourceId, resolveRef)) return false;
        const [f, s] = orderOf(targetId, r.type, sourceId);
        if (!(f === second && s === first)) return false; // not the exact reverse
        return !wantedOnTarget.some((w) => w === r.type);
    });
}

function ruleWords(type) { return type === 'after' ? 'after' : 'before'; }

// The report line. Names are the mods' display names.
function describeRemoval({ holderName, rule, targetName, newType, newHolderName, newTargetName, origin }) {
    const where = origin === 'collection'
        ? 'a collection'
        : 'a collection or by hand; it may have been your own rule';
    return `Removed "${holderName} ${ruleWords(rule.type)} ${targetName}" because this update says "${newHolderName} ${ruleWords(newType)} ${newTargetName}". `
        + `The old rule came from ${where}.`;
}

module.exports = { findOppositeRules, ruleOrigin, describeRemoval, orderOf };
