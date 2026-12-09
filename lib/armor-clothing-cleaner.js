'use strict';
// Armor & Clothing Cleaner, Step 1: the read-only list. Every armor, clothing and shield mod the player has, grouped
// as a "family" (the main mod and its add-ons, in layers) with the collections each one came from. Nothing here
// writes to Vortex, the mods or the downloads. Approved mockup: design/mockup-armor-and-clothing.html, Version 5.
//
// How a family is built:
//   - A MAIN mod is one whose Vortex category (or a category above it) is Armour, Armour - Shields or Clothing and
//     Accessories, matched by name (`categoryKindOf`, names from the Bridge's GET /categories, 0.35.0). Only main
//     mods start families; a mod with no category is never one. (Until 2026-12-02 any mod whose plugin added an
//     armor record counted, which listed nearly every follower and quest mod.) The plugins are still read
//     (lib/esp-armo-reader.js), but only for "What it adds" and the Type filter; a plugin that cannot be read falls
//     back to the mod's name and the plugin's file name (keywords), see `guessKindFromName`.
//   - Each mod is TIED to (a) the mods it loads after (its own `after` rule, or the other mod's `before` rule) and
//     (b) the mods that hold a plugin its plugins need as a master. Nexus requirements are not used: Vortex does not
//     keep them in its state (lib/nexus-mod-requirements.js was removed 2026-10-24).
//   - An ADD-ON (any category) joins a family when everything it is tied to that is in a family is in that ONE
//     family, followed in chains (Main > add-on 1 > add-on 2). A mod tied to two or more families is a catch-all
//     (a BodySlide output, a big compatibility patch) and joins none: one BodySlide output with a load-after rule
//     on every armor mod used to chain every family together.
//   - A main mod with its own Nexus page stays its own family even when a rule points at another armor mod; one
//     with no page of its own (or the same page: an optional file) joins the main mod it hangs from.
//   - Excluded mods (the player's Exclude list, lib/armor-clothing-exclude-store.js) are treated as not installed.
//   - The game's own files (the base game masters and every Creation Club / Anniversary Edition plugin, `isGameFile`)
//     are never listed: not as rows of their own, not as a mod's plugin, and a mod that holds nothing else (a cleaned
//     copy of a game master) is left out. They are masters that are always there, so they tie nothing together and
//     never cause "Will cause missing master." (Until 2026-12-02 they were listed as base game / AE families.)
// Collections come from the shared "which collections really hold this mod" helpers (lib/sync-runner.js:
// dropGhostCollections, liveMembersOfCollection), so a deleted collection's leftover folder never counts.
// Everything that reads Vortex or the disk goes through `deps`, so the tests run on stand-ins.

const fs = require('fs');
const path = require('path');
const rg = require('./rules-generator');

const PLUGIN_EXT = /\.(esp|esm|esl)$/i;
const BASE_GAME_FILES = ['skyrim.esm', 'update.esm', 'dawnguard.esm', 'hearthfires.esm', 'dragonborn.esm'];
const CREATION_CLUB = /^cc.*\.(esm|esl)$/i;

const NEXUS_DOMAIN = 'skyrimspecialedition';
// Files that do not count against "Textures only": the installer's own folder and the readme/picture files at the top.
const TEXTURE_ONLY_IGNORED_TOP = /\.(txt|md|pdf|html?|url|jpe?g|png|webp|gif|ini)$/i;

function realDeps() {
    const bridge = require('./vortex-bridge-client');
    const syncRunner = require('./sync-runner');
    const matcherLib = require('./vortex-live-fomod-choices');
    const { readArmorSummary } = require('./esp-armo-reader');
    const { countActivePluginSlots } = require('./load-order-slot-count');
    return {
        getAllMods: () => bridge.getAllMods(),
        getCategories: () => bridge.getCategories(),
        listInstalledCollections: (staging) => syncRunner.listInstalledCollections(staging),
        dropGhostCollections: syncRunner.dropGhostCollections,
        liveMembersOfCollection: syncRunner.liveMembersOfCollection,
        buildLiveIdentityIndex: matcherLib.buildLiveIdentityIndex,
        resolveLiveModId: matcherLib.resolveLiveModId,
        readArmorSummary,
        countActivePluginSlots,
    };
}

const yieldToLoop = () => new Promise((r) => setImmediate(r));
const lower = (s) => String(s || '').toLowerCase();
// The game's own plugin files: base game masters and Creation Club / Anniversary Edition content.
const isGameFile = (name) => BASE_GAME_FILES.includes(lower(name)) || CREATION_CLUB.test(String(name || ''));

// The name Vortex shows in its Mods table.
function modDisplayName(key, mod) {
    const a = (mod && mod.attributes) || {};
    return a.customFileName || a.logicalFileName || a.name || a.modName || key;
}

function nexusModIdOf(mod) {
    const a = (mod && mod.attributes) || {};
    if (a.source && a.source !== 'nexus') return null;
    const id = Number(a.modId);
    return Number.isInteger(id) && id > 0 ? id : null;
}

// Fallback when a plugin cannot be read: going by the mod's name and the plugin's file name. Order matters: a
// "Shield and Armor Pack" is armor, a "Shield of ..." is a shield.
function guessKindFromName(...names) {
    const text = names.filter(Boolean).join(' ').replace(/[_\-.]+/g, ' ');
    if (/\b(armou?rs?|cuirass(es)?|helm(et)?s?|gauntlets?)\b/i.test(text)) return 'armor';
    if (/\b(cloth(es|ing)?|outfits?|dress(es)?|robes?|lingerie)\b/i.test(text)) return 'clothing';
    if (/\bshields?\b/i.test(text)) return 'shields';
    return null;
}

function listPluginFiles(folder) {
    try {
        return fs.readdirSync(folder, { withFileTypes: true })
            .filter((e) => e.isFile() && PLUGIN_EXT.test(e.name))
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b));
    } catch {
        return [];
    }
}

// True when the mod's folder holds textures and nothing else that matters (the fomod folder and readme files at the
// top are ignored). An empty or missing folder is not "textures only".
function isTexturesOnly(folder) {
    let textures = 0;
    const stack = [{ dir: folder, rel: '' }];
    while (stack.length) {
        const { dir, rel } = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
        for (const e of entries) {
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            const top = lower(relPath.split('/')[0]);
            if (e.isDirectory()) {
                if (!(rel === '' && top === 'fomod')) stack.push({ dir: path.join(dir, e.name), rel: relPath });
                continue;
            }
            if (top === 'textures' || /\.dds$/i.test(e.name)) { textures++; continue; }
            if (!rel && TEXTURE_ONLY_IGNORED_TOP.test(e.name)) continue;
            return false;
        }
    }
    return textures > 0;
}

// Resolves a Vortex rule reference to a live mod key, the way Rules Generator does (rg.refMatchesEntry is the same
// AND-chain as Vortex's testModReference), with indexes so thousands of rules do not each scan every mod.
function makeRefResolver(index) {
    const byMd5 = new Map();
    const byNexus = new Map();
    const byLogical = new Map();
    const push = (m, k, v) => { if (k == null || k === '') return; const key = String(k); if (!m.has(key)) m.set(key, []); m.get(key).push(v); };
    for (const [key, e] of index) {
        push(byMd5, e.fileMD5, key);
        push(byNexus, e.modId, key);
        push(byLogical, e.logicalFileName, key);
        push(byLogical, e.customFileName, key);
    }
    const slow = new Map();
    return (ref) => {
        if (!ref || typeof ref !== 'object') return null;
        if (ref.id != null) return rg.resolveRefToModKey(index, ref) || null;
        const candidates = (ref.fileMD5 && byMd5.get(String(ref.fileMD5)))
            || (ref.repo && ref.repo.modId != null && byNexus.get(String(ref.repo.modId)))
            || (ref.logicalFileName != null && byLogical.get(String(ref.logicalFileName)))
            || [];
        for (const k of candidates) if (rg.refMatchesEntry(ref, index.get(k))) return k;
        const cacheKey = JSON.stringify(ref);
        if (!slow.has(cacheKey)) slow.set(cacheKey, rg.resolveRefToModKey(index, ref) || null);
        return slow.get(cacheKey);
    };
}

// ---- the pure part: mods in, families out (tested directly) ----

// mods: Map key -> { key, name, nexusModId, categoryKind:'armor'|'clothing'|'shields'|null, plugins:[file names],
//                    masters:Set(lower), items:{armor,clothing,shields}, edits, fallbackKind,
//                    after:Set(keys it loads after), collections:[names], texturesOnly }
//   (excluded mods are left out of the map before this is called: for this tool they are not installed)
// Returns { families, roots, absorbed, catchAlls } where each family is
//   { id, kind:'mod', name, rows:[{ key, depth, parentKey }], warnings:[...] }
// and catchAlls is [{ key, families: n }] for the mods left out because they were tied to n >= 2 families.
function buildFamilies(mods) {
    const isMain = (m) => !!m.categoryKind;
    const byName = (a, b) => mods.get(a).name.localeCompare(mods.get(b).name, undefined, { sensitivity: 'base' });

    // Who is tied to whom: ties.get(child) = the mods it loads after or needs a plugin from.
    const pluginOwners = new Map(); // lower plugin name -> [mod keys]
    for (const m of mods.values()) {
        for (const p of m.plugins) {
            const k = lower(p);
            if (!pluginOwners.has(k)) pluginOwners.set(k, []);
            pluginOwners.get(k).push(m.key);
        }
    }
    const ties = new Map(); // child -> Set(parents)
    const children = new Map(); // parent -> Set(children)
    const addTie = (child, parent) => {
        if (child === parent || !mods.has(parent)) return;
        if (!ties.has(child)) ties.set(child, new Set());
        ties.get(child).add(parent);
        if (!children.has(parent)) children.set(parent, new Set());
        children.get(parent).add(child);
    };
    for (const m of mods.values()) {
        for (const t of m.after) addTie(m.key, t);
        for (const master of m.masters) for (const owner of pluginOwners.get(master) || []) addTie(m.key, owner);
    }
    const tiesOf = (key) => ties.get(key) || new Set();

    // Every mod that is not a main mod: it is an add-on of a family only when everything it is tied to that is in a
    // family is in the SAME family. Tied to two or more families, it is a catch-all (a BodySlide output, a big
    // patch): in no family. A mod is decided once everything it is tied to is decided (loops are broken by deciding
    // with what is known). rootOf: main mod -> the family it is in (itself, unless it joined another).
    const mains = [...mods.values()].filter(isMain).map((m) => m.key).sort(byName);
    const others = [...mods.keys()].filter((k) => !isMain(mods.get(k))).sort(byName);
    const rootOf = new Map(mains.map((k) => [k, k]));
    let famOf; // key -> root key, or null (no family)
    let catchAll; // key -> number of families
    const decideAll = () => {
        famOf = new Map();
        catchAll = new Map();
        for (const key of mains) famOf.set(key, rootOf.get(key));
        const decide = (key) => {
            const fams = new Set();
            for (const t of tiesOf(key)) {
                const f = famOf.get(t);
                if (f) fams.add(f);
            }
            if (fams.size >= 2) { catchAll.set(key, fams.size); famOf.set(key, null); } else famOf.set(key, fams.size ? [...fams][0] : null);
        };
        const waiting = new Map(); // key -> number of ties not decided yet
        const queue = [];
        for (const key of others) {
            let n = 0;
            for (const t of tiesOf(key)) if (!famOf.has(t)) n++;
            waiting.set(key, n);
            if (n === 0) queue.push(key);
        }
        let head = 0;
        let next = 0;
        while (famOf.size < mods.size) {
            let key = head < queue.length ? queue[head++] : undefined;
            if (key === undefined) {
                while (next < others.length && famOf.has(others[next])) next++;
                key = others[next];
            }
            if (famOf.has(key)) continue;
            decide(key);
            for (const kid of children.get(key) || []) {
                if (famOf.has(kid) || !waiting.has(kid)) continue;
                const n = waiting.get(kid) - 1;
                waiting.set(kid, n);
                if (n === 0) queue.push(kid);
            }
        }
    };

    // A main mod joins another family when it has no Nexus page of its own (none at all, or the same page as that
    // family's main mod: an optional file) and everything it is tied to that is in a family is in that one family,
    // directly or through add-ons. Joining changes which add-ons are shared, so the add-ons are decided again.
    // Two (or more) main mods that would join each other all stay families.
    for (;;) {
        decideAll();
        const moves = new Map();
        for (const key of mains) {
            if (rootOf.get(key) !== key) continue;
            const fams = new Set();
            for (const t of tiesOf(key)) { const f = famOf.get(t); if (f && f !== key) fams.add(f); }
            if (fams.size !== 1) continue;
            const target = [...fams][0];
            const own = mods.get(key).nexusModId;
            if (own == null || own === mods.get(target).nexusModId) moves.set(key, target);
        }
        const finalTarget = new Map();
        for (const key of moves.keys()) {
            const seen = new Set([key]);
            let cur = moves.get(key);
            while (moves.has(cur) && !seen.has(cur)) { seen.add(cur); cur = moves.get(cur); }
            if (!seen.has(cur)) finalTarget.set(key, cur); // a loop: they all stay
        }
        if (!finalTarget.size) break;
        for (const m of mains) if (finalTarget.has(rootOf.get(m))) rootOf.set(m, finalTarget.get(rootOf.get(m)));
    }
    const absorbed = mains.filter((k) => rootOf.get(k) !== k);
    const roots = mains.filter((k) => rootOf.get(k) === k);

    // A mod that is tied to nothing but catch-alls has no family. Now the rows of each family, as a tree: each member
    // hangs from the closest mod it is tied to in the same family.
    const families = roots.map((root) => {
        const members = new Map([[root, { depth: 0, parentKey: null }]]);
        const queueRows = [root];
        while (queueRows.length) {
            const cur = queueRows.shift();
            for (const kid of [...(children.get(cur) || [])].sort(byName)) {
                if (members.has(kid) || famOf.get(kid) !== root) continue;
                members.set(kid, { depth: members.get(cur).depth + 1, parentKey: cur });
                queueRows.push(kid);
            }
        }
        const kidsOf = new Map();
        for (const [key, info] of members) {
            if (!info.parentKey) continue;
            if (!kidsOf.has(info.parentKey)) kidsOf.set(info.parentKey, []);
            kidsOf.get(info.parentKey).push(key);
        }
        const rows = [];
        const walk = (key) => {
            rows.push({ key, depth: members.get(key).depth, parentKey: members.get(key).parentKey });
            for (const kid of (kidsOf.get(key) || []).sort(byName)) walk(kid);
        };
        walk(root);

        // A mod outside the family (and not a catch-all) needs one of the family's plugins, which no mod outside the
        // family has too. The game's own files were taken out of the masters before this.
        const warnings = [];
        const familyPlugins = new Set();
        for (const key of members.keys()) for (const p of mods.get(key).plugins) {
            const lp = lower(p);
            if ((pluginOwners.get(lp) || []).every((owner) => members.has(owner))) familyPlugins.add(lp);
        }
        if (familyPlugins.size) {
            for (const m of mods.values()) {
                if (members.has(m.key) || catchAll.has(m.key)) continue;
                if ([...m.masters].some((mm) => familyPlugins.has(mm))) { warnings.push({ kind: 'missingMaster' }); break; }
            }
        }
        return { id: root, kind: 'mod', name: mods.get(root).name, rows, warnings };
    });

    families.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    const catchAlls = [...catchAll].map(([key, n]) => ({ key, families: n }))
        .sort((a, b) => b.families - a.families || byName(a.key, b.key));
    return { families, roots, absorbed, catchAlls };
}

// ---- Vortex's categories ----

// The category names (Vortex's own Nexus list for Skyrim) that make a mod an armor, clothing or shield mod. A mod
// counts when its category, or any category above it, has one of these names. Names, never ids: a player can add,
// renumber or move categories. "Armor" is taken as well as "Armour", for a list someone typed themselves.
const CATEGORY_KINDS = new Map([
    ['armour - shields', 'shields'], ['armor - shields', 'shields'],
    ['clothing and accessories', 'clothing'],
    ['armour', 'armor'], ['armor', 'armor'],
]);

// categories: { id: { name, parentCategory } } as GET /categories gives it. Returns the kind, or null.
function categoryKindOf(categoryId, categories) {
    if (categoryId == null || categoryId === '' || !categories) return null;
    const seen = new Set();
    let id = String(categoryId);
    while (id && !seen.has(id)) {
        seen.add(id);
        const c = categories[id];
        if (!c) return null; // a category Vortex no longer has
        const kind = CATEGORY_KINDS.get(lower(c.name).trim());
        if (kind) return kind;
        id = c.parentCategory != null && c.parentCategory !== '' ? String(c.parentCategory) : null;
    }
    return null;
}

const CATEGORY_TRIES = 10;
const CATEGORY_WAIT_MS = 1000;

// GET /categories, waiting while Vortex is still loading the game (503): that is never "no armor mods".
async function readCategories(deps) {
    for (let i = 0; i < CATEGORY_TRIES; i++) {
        const r = await deps.getCategories();
        if (r && r.state === 'ok') return r.categories;
        if (!r || r.state !== 'not-ready') break;
        if (i < CATEGORY_TRIES - 1) await deps.sleep(CATEGORY_WAIT_MS);
    }
    throw Object.assign(new Error('Vortex could not be read.'), { code: 'BRIDGE' });
}

// ---- the whole read ----

// The slow part: Vortex's mod list and categories, the collections, and every plugin. Returns what `assemble`
// needs, kept by the route so an Exclude redraws the list without reading anything again.
// Throws { code: 'BRIDGE' } when Vortex could not be read.
async function gather({ staging, skyrimDataDir, pluginsListDir, onProgress = () => {}, deps: given } = {}) {
    const deps = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...realDeps(), ...(given || {}) };
    onProgress({ phase: 'vortex', message: 'Reading your mod list from Vortex' });
    const live = await deps.getAllMods();
    if (!live || !live.mods) throw Object.assign(new Error('Vortex could not be read.'), { code: 'BRIDGE' });
    const liveMods = live.mods;
    const categories = await readCategories(deps);

    // Which collections each mod really belongs to.
    const collectionsOf = new Map();
    const collectionNames = new Set();
    const installed = staging ? deps.listInstalledCollections(staging) : [];
    const real = deps.dropGhostCollections(installed, liveMods, { log: () => {} });
    const matcher = deps.buildLiveIdentityIndex(liveMods);
    for (const c of real) {
        const members = deps.liveMembersOfCollection(c, liveMods, {
            readMods: () => {
                try { const raw = JSON.parse(fs.readFileSync(c.collectionJsonPath, 'utf8')); return Array.isArray(raw.mods) ? raw.mods : []; } catch { return []; }
            },
            resolveKey: (s) => deps.resolveLiveModId(matcher, s),
        });
        collectionNames.add(c.name);
        for (const m of members) {
            const key = deps.resolveLiveModId(matcher, m && m.source);
            if (!key) continue;
            if (!collectionsOf.has(key)) collectionsOf.set(key, new Set());
            collectionsOf.get(key).add(c.name);
        }
    }

    // Every installed mod and the plugins in its staging folder.
    // The game's own files are never listed: a mod's copy of one is dropped from its plugins, and a mod that holds
    // nothing else is left out.
    const mods = new Map();
    let gameOnlyMods = 0;
    for (const [key, mod] of Object.entries(liveMods)) {
        if (!mod || mod.type === 'collection' || !mod.installationPath) continue;
        if (mod.state && mod.state !== 'installed') continue;
        const folder = staging ? path.join(staging, mod.installationPath) : null;
        const allPlugins = folder ? listPluginFiles(folder) : [];
        const plugins = allPlugins.filter((p) => !isGameFile(p));
        if (allPlugins.length && !plugins.length) { gameOnlyMods++; continue; }
        mods.set(key, {
            key, name: modDisplayName(key, mod), nexusModId: nexusModIdOf(mod), folder,
            categoryKind: categoryKindOf(mod.attributes && mod.attributes.category, categories),
            plugins,
            masters: new Set(), items: { armor: 0, clothing: 0, shields: 0 }, edits: 0, fallbackKind: null,
            after: new Set(), collections: [...(collectionsOf.get(key) || [])].sort((a, b) => a.localeCompare(b)),
            texturesOnly: null, unreadable: 0,
        });
    }

    // Read every plugin, with a real count.
    const jobs = [];
    for (const m of mods.values()) for (const p of m.plugins) jobs.push({ mod: m, file: path.join(m.folder, p), name: p });
    const total = jobs.length;
    let unreadable = 0;
    let lastSent = 0;
    onProgress({ phase: 'reading', current: 0, total });
    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        let summary = null;
        try { summary = deps.readArmorSummary(job.file); } catch { summary = null; }
        if (summary) {
            const m = job.mod;
            m.items.armor += summary.armor;
            m.items.clothing += summary.clothing;
            m.items.shields += summary.shields;
            m.edits += summary.edits;
            for (const master of summary.masters) m.masters.add(lower(master));
        } else {
            unreadable++;
            job.mod.unreadable++;
            const guess = guessKindFromName(job.mod.name, job.name);
            if (guess && !job.mod.fallbackKind) job.mod.fallbackKind = guess;
        }
        const now = Date.now();
        if (i + 1 === total || now - lastSent > 150) {
            lastSent = now;
            onProgress({ phase: 'reading', current: i + 1, total });
        }
        if (i % 25 === 24) await yieldToLoop();
    }
    // A mod whose plugins were all read keeps no name guess; a guess only stands when nothing readable said otherwise.
    for (const m of mods.values()) {
        if (m.fallbackKind && m.items.armor + m.items.clothing + m.items.shields > 0) m.fallbackKind = null;
    }
    // The game's own files link nothing: they are always there.
    for (const m of mods.values()) for (const mm of [...m.masters]) if (isGameFile(mm)) m.masters.delete(mm);

    // Load-after rules: a mod's own `after` rules, and other mods' `before` rules that point at it.
    onProgress({ phase: 'grouping', message: 'Grouping mods into families' });
    const index = rg.buildModIndexFromLiveData(liveMods, live.enabledModKeys);
    const resolve = makeRefResolver(index);
    for (const [key, mod] of Object.entries(liveMods)) {
        if (!mod || mod.type === 'collection') continue;
        for (const r of mod.rules || []) {
            if (!r || (r.type !== 'after' && r.type !== 'before')) continue;
            const target = resolve(r.reference);
            if (!target || target === key) continue;
            if (r.type === 'after' && mods.has(key)) mods.get(key).after.add(target);
            if (r.type === 'before' && mods.has(target)) mods.get(target).after.add(key);
        }
    }

    let lightSlots = null;
    if (skyrimDataDir && pluginsListDir) {
        try {
            const s = deps.countActivePluginSlots({ skyrimDataDir, pluginsListDir });
            lightSlots = { light: s.light, lightLimit: s.lightLimit };
        } catch { lightSlots = null; }
    }

    return {
        mods, lightSlots,
        collections: [...collectionNames].sort((a, b) => a.localeCompare(b)),
        stats: { plugins: total, unreadable, mods: mods.size, gameOnlyMods },
    };
}

// The quick part: families from what `gather` read, with the excluded mods (Vortex ids) treated as not installed.
// Returns { lightSlots, collections, families, mods, folders, excludedCount, stats } (the route sends
// everything but `folders` to the page).
function assemble(gathered, excludedIds = new Set()) {
    const excluded = excludedIds instanceof Set ? excludedIds : new Set(excludedIds || []);
    const mods = new Map([...gathered.mods].filter(([key]) => !excluded.has(key)));
    const { families, catchAlls } = buildFamilies(mods);

    // "Textures only" is looked up only for the mods that show (each one is a folder walk), once per read.
    const shown = new Set();
    for (const f of families) for (const r of f.rows) shown.add(r.key);
    for (const key of shown) {
        const m = mods.get(key);
        if (m.texturesOnly === null) m.texturesOnly = m.plugins.length === 0 && !!m.folder && isTexturesOnly(m.folder);
    }

    const modsOut = {};
    for (const key of shown) {
        const m = mods.get(key);
        const nexusUrl = m.nexusModId ? `https://www.nexusmods.com/${NEXUS_DOMAIN}/mods/${m.nexusModId}` : null;
        modsOut[key] = {
            name: m.name, plugins: m.plugins, items: m.items, edits: m.edits, fallbackKind: m.fallbackKind,
            categoryKind: m.categoryKind, texturesOnly: !!m.texturesOnly, collections: m.collections, nexusUrl, hasFolder: !!m.folder,
        };
    }

    return {
        lightSlots: gathered.lightSlots,
        collections: gathered.collections,
        families: families.map((f) => ({ id: f.id, kind: f.kind, name: f.name, rows: f.rows, warnings: f.warnings })),
        mods: modsOut,
        folders: Object.fromEntries([...shown].filter((k) => mods.get(k).folder).map((k) => [k, mods.get(k).folder])),
        excludedCount: excluded.size,
        stats: {
            ...gathered.stats,
            catchAll: catchAlls.length,
            biggestCatchAlls: catchAlls.slice(0, 10).map((c) => ({ name: mods.get(c.key).name, families: c.families })),
        },
    };
}

// Both in one go (the tests, and anything that does not need to redraw).
async function scan(opts = {}) {
    return assemble(await gather(opts), opts.excludedIds);
}

module.exports = {
    scan, gather, assemble, buildFamilies, categoryKindOf, isGameFile, guessKindFromName, isTexturesOnly, listPluginFiles, modDisplayName, makeRefResolver,
};
