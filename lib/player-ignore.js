'use strict';
// Whose "ignored" flag is it? (director, 2026-11-28: "the flag on an optional mod is not the player's choice")
//
// Vortex stores a clicked Ignore and its own "not picked" exactly alike (ignored: true, nothing else). When a collection
// install or update starts it sets that flag itself on every OPTIONAL ("recommends") rule that has none, installed or
// not. It never does that to a required rule. So the rule's own type decides:
//
//   requires   + ignored  -> the player ignored it: never touched.
//   recommends + ignored  -> installed: means nothing, handled like any installed mod.
//                            not installed: not picked, never installed unless the player picks it in the tool.
//
// When the rule and the listed entry disagree (the collection's author changed the mod between optional and required),
// the RULE's type still decides, because it says which kind of rule the flag was put on. "Not installed" is judged by
// the LISTED entry: a listed optional mod is never installed unasked.
//
// This is the one check for it. Pure: no I/O.

const isOptionalRule = (rule) => !!rule && rule.type === 'recommends';
const isPlayersIgnore = (rule) => !!rule && rule.ignored === true && !isOptionalRule(rule);
const isNotPicked = (rule) => !!rule && rule.ignored === true && isOptionalRule(rule);

module.exports = { isOptionalRule, isPlayersIgnore, isNotPicked };
