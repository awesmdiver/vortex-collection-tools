'use strict';
// "Rules Generator: match the FOMOD options after Apply to Vortex" -- the compare half.
//
// After Apply to Vortex copies the old collection's rules onto the matched mods of the new one, a
// matched mod's FOMOD options can still differ between the two collections (the old collection
// changed that mod's FOMOD since the new one was made, or the mod was added to the new one later).
// This module reads each collection's own collection.json -- the same `choices` block Update
// Collection reads -- and says which matched mods should be offered the FOMOD walk-through.
//
// Offered only when the OLD collection recorded real FOMOD options for the mod AND the new
// collection's differ (lib/collection-diff.js's own choicesEqual) or recorded none. Never offered: a
// mod with nothing recorded in the old collection, or with equal options. Pure functions plus one
// small file read -- no Vortex access here (the caller supplies the live mods map).

const path = require('path');
const { loadCollection } = require('./collection-parser');
const { choicesEqual } = require('./collection-diff');
const { isRealFomodChoices } = require('./vortex-live-fomod-choices');

// The staging folder name of a collection mod: the live record's own installationPath when Vortex
// has one (a Workshop collection's folder is not always its key), else the key itself.
function collectionFolderName(liveMods, collectionKey) {
    const live = liveMods && liveMods[collectionKey];
    return (live && live.installationPath) || collectionKey;
}

// Reads one collection's collection.json. Returns { collection, name } or { error }.
function readCollectionJson(stagingDir, folderName) {
    try {
        const collection = loadCollection(path.join(stagingDir, folderName, 'collection.json'));
        return { collection, name: (collection.info && collection.info.name) || folderName };
    } catch (e) {
        return { error: e.message };
    }
}

function findListedMod(collection, modId, fileId) {
    if (modId == null || fileId == null) return null;
    return (collection.mods || []).find((m) => m.source
        && String(m.source.modId) === String(modId) && String(m.source.fileId) === String(fileId)) || null;
}

// pairs: [{ newModKey, oldModKey }] (the Rules Generator's own matched pairs). liveMods: the Bridge's
// mods map (modKey -> { installationPath, attributes: { modId, fileId, name } }).
// Returns { ok:true, oldCollectionName, newCollectionName, candidates:[{ newModKey, name, modId, fileId,
// why:'differs'|'not-picked-yet' }], checked:[name] }, or { ok:false, error } when either collection.json
// cannot be read (never guesses). checked = the mods with FOMOD options recorded in BOTH files, by the new
// collection's name for them.
function findFomodCandidates({ stagingDir, liveMods, oldCollectionKey, newCollectionKey, pairs }) {
    const oldRead = readCollectionJson(stagingDir, collectionFolderName(liveMods, oldCollectionKey));
    const newRead = readCollectionJson(stagingDir, collectionFolderName(liveMods, newCollectionKey));
    if (oldRead.error || newRead.error) {
        return { ok: false, error: oldRead.error || newRead.error };
    }
    const candidates = [];
    const checked = [];
    const seen = new Set();
    // Counts only (never names or paths), for the quiet server log line: why a real run offered nothing.
    const stats = { pairs: (pairs || []).length, matchedInBoth: 0, oldRecorded: 0, newRecorded: 0, qualified: 0 };
    for (const pair of pairs || []) {
        if (!pair || seen.has(pair.newModKey)) continue;
        seen.add(pair.newModKey);
        const oldLive = liveMods && liveMods[pair.oldModKey];
        const newLive = liveMods && liveMods[pair.newModKey];
        if (!oldLive || !newLive) continue;
        const oldAttrs = oldLive.attributes || {};
        const newAttrs = newLive.attributes || {};
        const oldMod = findListedMod(oldRead.collection, oldAttrs.modId, oldAttrs.fileId);
        const newMod = findListedMod(newRead.collection, newAttrs.modId, newAttrs.fileId);
        if (!oldMod || !newMod) continue;
        stats.matchedInBoth += 1;
        const oldRecorded = isRealFomodChoices(oldMod.choices);
        const newRecorded = isRealFomodChoices(newMod.choices);
        if (oldRecorded) stats.oldRecorded += 1;
        if (newRecorded) stats.newRecorded += 1;
        const name = newMod.name || newAttrs.name || pair.newModKey;
        if (oldRecorded && newRecorded) checked.push(name);
        if (!oldRecorded) continue; // nothing recorded in the old one: never offered
        if (newRecorded && choicesEqual(oldMod.choices, newMod.choices)) continue; // same options: nothing to do
        candidates.push({
            newModKey: pair.newModKey,
            name,
            modId: newMod.source.modId,
            fileId: newMod.source.fileId,
            oldModId: oldMod.source.modId,
            oldFileId: oldMod.source.fileId,
            why: newRecorded ? 'differs' : 'not-picked-yet',
        });
    }
    stats.qualified = candidates.length;
    return { ok: true, oldCollectionName: oldRead.name, newCollectionName: newRead.name, candidates, checked, stats };
}

// Turns what detectFomodChoiceNeed returned for the NEW mod (asked as if it had no recorded options,
// so it always comes back 'open' with the real parsed installer) into the picker's own "options
// changed" case: the old collection's recorded picks come in as existingChoices, which the picker
// shows as (Preset). presetSourceName feeds the one extra intro sentence.
function toPresetNeed(need, oldChoices, presetSourceName) {
    if (!need || need.reason === 'invalid') return need;
    return { ...need, reason: 'mismatch', warnings: [], existingChoices: oldChoices, presetSourceName };
}

module.exports = { findFomodCandidates, toPresetNeed, readCollectionJson, collectionFolderName, findListedMod };
