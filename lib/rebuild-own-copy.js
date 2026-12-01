'use strict';
// "Your own newer copy stays" for the tools that rebuild what a collection lists (Rebuild Collection, Rebuild Missing
// Files, Missing Masters Restore). Pure: no I/O.
//
// These tools never change a collection's versions, so of Update Collection's rule (lib/ucv2-own-copy.js, whose matching
// and version comparison this uses) only "leave it alone" applies: when it says so for a listed file that is not
// installed (a newer enabled copy, or it cannot tell), nothing is downloaded, created or extracted for that file. Its
// "update the copy" answers change nothing here: those mods are handled as before. A switched-off copy never counts.
//
// One thing more, for the folder a tool is about to write into: it is never the folder of an enabled copy of the same
// mod page that is newer than the listed file (or cannot be compared with it), even when the file names do not match
// (Vortex keeps a mod's old folder name when it updates it).

const { createOwnCopyCheck, sameFile, matchStrength } = require('./ucv2-own-copy');

// The comparison lives with Update Collection. Required late: that module loads these tools' own modules.
const compareVersions = (installed, listed) => require('./update-collection-v2-runner').compareCopyVersions(installed, listed);

// The approved words of Update Collection's own two lists (design/mockup-own-copy-words.html), said for one mod.
const OWN_NEWER_NOTE = 'Your copy is newer than the version in this collection. It stays as it is.';
const OWN_UNSURE_NOTE = "The tool can't tell for sure how your copy compares with the version in this collection. Your copy stays as it is. Nothing is installed for it.";

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const attrsOf = (m) => (m && m.attributes) || {};
// What the matching needs of an installed mod.
const KEPT_ATTRIBUTES = ['modId', 'fileId', 'fileMD5', 'version', 'logicalFileName', 'fileName', 'modName', 'customFileName', 'name'];

function verdict(why, installedVersion, listedVersion, vortexModId) {
    const note = why === 'newer-copy' ? OWN_NEWER_NOTE : OWN_UNSURE_NOTE;
    return {
        status: 'SKIP_OWN_COPY',
        reason: `${note}\nInstalled: ${installedVersion || 'unknown'} · In collection: ${listedVersion || 'unknown'}`,
        why, vortexModId, installedVersion: installedVersion || null, listedVersion: listedVersion || null,
    };
}

// The part of Vortex's mod list the check needs: the mods on a Nexus page the listed mods come from.
function installedOnPages(allMods, enabledModKeys, listedMods) {
    const pages = new Set((listedMods || []).map((m) => m.source && m.source.modId).filter((id) => id != null).map(String));
    const mods = {};
    for (const [key, m] of Object.entries(allMods || {})) {
        const a = attrsOf(m);
        if (m.type === 'collection' || a.modId == null || !pages.has(String(a.modId))) continue;
        mods[key] = { installationPath: m.installationPath, attributes: Object.fromEntries(KEPT_ATTRIBUTES.map((k) => [k, a[k]])) };
    }
    const enabled = new Set(enabledModKeys || []);
    return { mods, enabledKeys: Object.keys(mods).filter((k) => enabled.has(k)) };
}

// The "other versions" lists of both readers (otherVersionsByModId) hold every installed mod of a Nexus PAGE, and one
// page often holds many different files. This is the part of that list that is the listed mod's own file: the file
// itself, or another version of it (Update Collection's matching, an unsure match included). Never the exact file of
// another listed entry. Where there is nothing to compare (no file name recorded on the installed mod or on the listed
// entry) the entry stays: nothing is ruled out on a guess.
// entries: that page's list, each with the installed mod's attributes. listedMods: the collection.json mods.
function versionsOfListedFile(mod, otherVersionsByModId, listedMods = []) {
    const source = mod && mod.source;
    const entries = (source && source.modId != null && otherVersionsByModId && otherVersionsByModId[source.modId]) || [];
    return entries.filter((a) => {
        if (sameFile(a, source)) return true;
        if (listedMods.some((x) => sameFile(a, x.source))) return false;
        if (matchStrength(a, mod, listedMods, entries.length)) return true;
        return !(a.logicalFileName || a.fileName) || !(source.logicalFilename || source.fileExpression);
    });
}

// liveMods / enabledKeys: Vortex's mods (or installedOnPages' part). rules: this collection's rules. listedMods: its
// collection.json mods. -> check(mod, targetFolder = null) -> null | verdict. Without a mod list or rules: always null.
function createLeftAloneCheck({ liveMods, enabledKeys, rules, listedMods = [] }) {
    if (!liveMods || !Array.isArray(rules)) return () => null;
    const entries = Object.entries(liveMods).filter(([, m]) => m && m.type !== 'collection');
    const enabled = new Set(enabledKeys || []);
    // Only the very file counts as "installed" here. The collection tag does not: it stays on other versions of a mod.
    const exact = (source) => {
        const hit = entries.find(([, m]) => sameFile(attrsOf(m), source));
        return hit ? hit[0] : null;
    };
    const own = createOwnCopyCheck({ liveMods, enabledKeys, rules, listedMods, resolve: exact, compareVersions });
    return function check(mod, targetFolder = null) {
        if (!mod || !mod.source) return null;
        const d = own.decide(mod);
        if (d && d.action === 'leave') return verdict(d.reason, d.copy.version, mod.version, d.copy.vortexModId);
        if (!targetFolder || mod.source.modId == null) return null;
        for (const [key, m] of entries) {
            const a = attrsOf(m);
            if (!enabled.has(key) || lc(m.installationPath || key) !== lc(targetFolder)) continue;
            if (String(a.modId) !== String(mod.source.modId) || sameFile(a, mod.source)) continue;
            if (listedMods.some((x) => sameFile(a, x.source))) continue; // another listed file's own folder
            const how = compareVersions(a.version, mod.version);
            if (how === 'newer' || how === 'unknown') return verdict(how === 'newer' ? 'newer-copy' : 'unknown-version', a.version, mod.version, key);
        }
        return null;
    };
}

// Missing Masters' Restore writes one archive into one folder. Whatever else it knows about the file, a folder that
// holds another, enabled mod is only written when that mod is provably not newer than the file being restored.
function restoreFolderVerdict({ liveMods, enabledKeys, targetFolder, md5, version }) {
    const enabled = new Set(enabledKeys || []);
    for (const [key, m] of Object.entries(liveMods || {})) {
        if (!m || m.type === 'collection' || !enabled.has(key) || lc(m.installationPath || key) !== lc(targetFolder)) continue;
        const a = attrsOf(m);
        if (!a.fileMD5 || lc(a.fileMD5) === lc(md5)) continue;
        const how = compareVersions(a.version, version);
        if (how === 'newer' || how === 'unknown') return verdict(how === 'newer' ? 'newer-copy' : 'unknown-version', a.version, version, key);
    }
    return null;
}

module.exports = { createLeftAloneCheck, versionsOfListedFile,restoreFolderVerdict, installedOnPages, OWN_NEWER_NOTE, OWN_UNSURE_NOTE };
