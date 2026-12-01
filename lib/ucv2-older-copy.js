'use strict';
// A mod whose update did not finish is still an UPDATE of the installed old copy, in every later review (2026-11-28).
//
// The apply replaces collection.json even when some mods fail, so the saved list then names a file Vortex does not have,
// while the old copy is still installed. Read as it stands, a later review calls that mod "new" (or "not installed") and
// installs it BESIDE the old copy. So before anything is compared, the saved list is put back to what Vortex really
// holds: an entry whose file is not installed becomes the older copy's own file. Every comparison after that (required,
// optional, removed, Retry) sees an ordinary update of an installed mod.
//
// An installed mod is taken for the older copy only when ALL of this holds, and exactly one mod does:
//   * it is the same mod: the same Nexus mod page (no page number: the same logical file name);
//   * this collection's own rules still name that very file, by Nexus modId:fileId or file hash, never by the collection
//     tag alone (a finished update moves that rule, a failed one leaves it), so a copy someone installed separately, or
//     another collection's, is never taken for it (see lib/ucv2-own-copy.js for those);
//   * it is not the installed file of any entry in the saved or the new list;
//   * its file name agrees (as written, then without the version text). When no name agrees: only if it is the one
//     candidate and the saved list has just this one file from that page;
//   * it is not a switched-on copy NEWER than the listed version. That one stays as it is (lib/ucv2-own-copy.js, which
//     installs nothing for it); a collection's rules can name a copy the person updated themselves.
// Nothing is remembered between runs: it is all read from Vortex, so setups that failed before this existed are covered.
// Pure: no I/O.

const { repeatKey } = require('./collection-diff');
const { withoutVersion, namesFile } = require('./ucv2-ignore-match');
const { liveSourceOf } = require('./ucv2-older-installed');

const MEMBER_TYPES = ['requires', 'recommends'];
const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const hasPage = (s) => s.modId != null && s.modId !== '';

// The installed copy's own file, in the shape of a collection.json source. The listed logical file name is kept: it is
// what pairs this entry with the new revision's one.
function installedSource(attrs, listed) {
    const base = hasPage(listed)
        ? liveSourceOf(attrs, listed)
        : { type: listed.type, md5: attrs.fileMD5 || undefined, tag: attrs.referenceTag || undefined, ...(attrs.referenceTags ? { tags: attrs.referenceTags } : {}) };
    return { ...base, logicalFilename: listed.logicalFilename || base.logicalFilename || attrs.logicalFileName, fileSize: attrs.fileSize };
}

function sameModAs(listed, attrs) {
    if (hasPage(listed)) return String(attrs.modId) === String(listed.modId);
    return !!listed.logicalFilename && lc(attrs.logicalFileName) === lc(listed.logicalFilename);
}

function pickByName(listed, candidates, pageListedOnce) {
    const name = listed.logicalFilename;
    if (name) {
        for (const norm of [lc, withoutVersion]) {
            const hits = candidates.filter((c) => norm(c.attrs.logicalFileName || '') && norm(c.attrs.logicalFileName || '') === norm(name));
            if (hits.length > 0) return hits.length === 1 ? hits[0] : null;
        }
    }
    return candidates.length === 1 && pageListedOnce ? candidates[0] : null;
}

// savedMods: the local collection.json's mods. newMods: the new revision's. liveMods: Vortex's mods by key. rules: the
// collection's live rules (not read = nothing is changed). resolve(source) -> live key or null. staysAsItIs(key,
// installedVersion, listedVersion) -> true for a copy that must not be taken as the older one.
// -> { mods, restored: [{ listed, entry, vortexModId }] }; `mods` is savedMods with the restored entries swapped in.
function restoreOlderCopies({ savedMods, newMods, liveMods, rules, resolve, staysAsItIs = () => false }) {
    const saved = savedMods || [];
    if (!liveMods || !Array.isArray(rules)) return { mods: saved, restored: [] };
    const claimed = new Set([...saved, ...(newMods || [])].map((m) => m.source && resolve(m.source)).filter(Boolean));
    const memberRules = rules.filter((r) => r && r.reference && MEMBER_TYPES.includes(r.type));
    const ruled = (source) => memberRules.some((r) => namesFile(r, source));
    const filesPerPage = new Map();
    for (const m of saved) {
        if (!m.source || !hasPage(m.source)) continue;
        const page = String(m.source.modId);
        if (!filesPerPage.has(page)) filesPerPage.set(page, new Set());
        filesPerPage.get(page).add(repeatKey(m));
    }

    const mods = [];
    const restored = [];
    const takenBy = new Map(); // live key -> the file (repeatKey) it was restored for
    for (const m of saved) {
        const listed = m.source;
        if (!listed || resolve(listed)) { mods.push(m); continue; }
        const candidates = [];
        for (const [key, live] of Object.entries(liveMods)) {
            if (!live || live.type === 'collection' || claimed.has(key)) continue;
            const attrs = live.attributes || {};
            if (!sameModAs(listed, attrs)) continue;
            const source = installedSource(attrs, listed);
            if (resolve(source) !== key || !ruled(source)) continue;
            candidates.push({ key, attrs, source });
        }
        const pageListedOnce = !hasPage(listed) || filesPerPage.get(String(listed.modId)).size === 1;
        const older = pickByName(listed, candidates, pageListedOnce);
        if (!older || staysAsItIs(older.key, older.attrs.version, m.version)) { mods.push(m); continue; }
        if (takenBy.has(older.key)) {
            // The same file listed twice: one installed copy, so one entry. Another file wanting the same copy keeps its own.
            if (takenBy.get(older.key) !== repeatKey(m)) mods.push(m);
            continue;
        }
        takenBy.set(older.key, repeatKey(m));
        const entry = { ...m, source: older.source, version: older.attrs.version || m.version };
        mods.push(entry);
        restored.push({ listed: m, entry, vortexModId: older.key });
    }
    return { mods, restored };
}

module.exports = { restoreOlderCopies };
