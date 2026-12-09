'use strict';
// The Armor & Clothing Cleaner's exclude list: mods the player marked Exclude, which that tool then treats as not
// installed. Same shape as Mod Scrub's (lib/cleanup-exclude-store.js): a plain JSON file in the tool's own App Data
// folder (`getAppDataDir('armor-clothing-cleaner')`), read fresh on every request. Keyed by the mod's Vortex id;
// the name is kept only so Settings can show it.

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'exclude-list.json';

function filePath(dir) {
    return path.join(dir, FILE_NAME);
}

// { mods: [{ id, name }] }, sorted by name.
function load(dir) {
    if (!dir) return { mods: [] };
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath(dir), 'utf8'));
        const mods = Array.isArray(parsed.mods) ? parsed.mods.filter((m) => m && typeof m.id === 'string') : [];
        return { mods: mods.map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id })) };
    } catch {
        // No file yet (nothing excluded so far) or it is unreadable: an empty list covers both, as Mod Scrub's does.
        return { mods: [] };
    }
}

function save(dir, data) {
    if (!dir) throw new Error('Set the "App Data folder" in Settings before using this.');
    const mods = [...data.mods].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath(dir), JSON.stringify({ mods }, null, 2));
    return { mods };
}

function add(dir, entries) {
    const data = load(dir);
    const byId = new Map(data.mods.map((m) => [m.id, m]));
    for (const e of entries) byId.set(e.id, { id: e.id, name: e.name || e.id });
    return save(dir, { mods: [...byId.values()] });
}

function remove(dir, ids) {
    const drop = new Set(ids);
    const data = load(dir);
    return save(dir, { mods: data.mods.filter((m) => !drop.has(m.id)) });
}

const idsOf = (data) => new Set(data.mods.map((m) => m.id));

module.exports = { load, save, add, remove, idsOf, FILE_NAME };
