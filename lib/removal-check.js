'use strict';
// After a removal, only Vortex's mod list says what is gone. A "yes" is not proof (Vortex's own removal logs and
// skips a mod that fails and still answers yes), and not every list is one to believe: just after it starts, Vortex
// can answer with an empty or partial one, where everything looks removed. Every tool that deletes something, or says
// something is gone, after asking Vortex to remove it asks here (TECHNICAL.md, "A yes is never proof of a removal").

// What a list must still agree with, taken from a list read before the removal.
//   chosen: the ids being removed (they may be missing). mustList: ids this job never removes, such as the collection
//   being updated: a loaded list has them.
function expectationFrom(before, { chosen = [], mustList = [] } = {}) {
    return { gameId: before.gameId, listedBefore: Object.keys(before.mods), chosen: [...chosen], mustList: [...mustList] };
}

// null when the list can be believed, otherwise why not.
function whyListNotTrusted(data, { gameId, listedBefore = [], chosen = [], mustList = [] } = {}) {
    if (!data || !data.mods) return "Vortex's list could not be read.";
    if (data.gameId !== gameId) return "Vortex's list is for another game.";
    if (mustList.some((id) => !data.mods[id])) return "Vortex's list is missing a collection that was not being removed.";
    const removing = new Set(chosen);
    const others = listedBefore.filter((id) => !removing.has(id));
    const missing = others.filter((id) => !data.mods[id]).length;
    if (others.length > 0 && (missing === others.length || (others.length >= 10 && missing > others.length / 2))) {
        return `Vortex's list is missing ${missing} of the ${others.length} other mods it had before.`;
    }
    return null;
}

// The list, or null when it cannot be believed. A list that was read but is not believed is said in the log.
function trustedList(data, expectation, say = (why) => console.warn(`[removal-check] ${why} Not trusted.`)) {
    const why = whyListNotTrusted(data, expectation);
    if (why && data && data.mods) say(why);
    return why ? null : data;
}

module.exports = { expectationFrom, whyListNotTrusted, trustedList };
