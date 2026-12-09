'use strict';
// Reads a plugin's armor records (the top-level ARMO group) and counts what it adds. Built for the Armor & Clothing
// Cleaner (lib/armor-clothing-cleaner.js). Same "read only what we need" approach as lib/esp-header.js, whose TES4
// reader gives the master list: after the TES4 record, only the 24-byte header of each top-level group is read, and
// only the ARMO group's own bytes are loaded. A 250 MB Skyrim.esm costs a few hundred small reads.
//
// Format facts used here (UESP "Mod File Format", Skyrim SE):
//   - Group header, 24 bytes: "GRUP", groupSize (uint32, header included), label (4 bytes: the record type for a
//     top-level group), groupType (int32, 0 = top), then stamp/version fields.
//   - Record header, 24 bytes: type(4), dataSize(4), flags(4), formId(4), then version fields. Flag 0x00040000 =
//     compressed: the data is uint32 decompressed size + a zlib stream. Flag 0x4 on ARMO = Non-Playable.
//   - Subrecord: type(4) + size(uint16) + data. An XXXX subrecord (4-byte uint32) gives the real size of the next one.
//   - ARMO body data: BOD2 (SSE) = first-person slot flags (uint32, bit 0 = slot 30) + armor type (uint32: 0 light,
//     1 heavy, 2 clothing). Older BODT = slot flags (uint32) + general flags (uint8, 0x10 = non-playable) + 3 unused
//     bytes + armor type (uint32, missing in the oldest 8-byte form). Slot 39 (bit 9) is the shield slot.
//   - New vs changed: a FormID's top byte is its master index. Index >= the plugin's own master count = a record the
//     plugin adds; below it = a change to a master's record. True for light (ESL-flagged) plugins as well.

const fs = require('fs');
const zlib = require('zlib');
const { readPluginHeader, TES4_HEADER_SIZE, FLAG_LIGHT_MASTER } = require('./esp-header');

const GROUP_HEADER_SIZE = 24;
const RECORD_HEADER_SIZE = 24;
const FLAG_COMPRESSED = 0x00040000;
const FLAG_NON_PLAYABLE = 0x4;
const BODT_NON_PLAYABLE = 0x10;
const SHIELD_SLOT_BIT = 1 << 9; // slot 39
const ARMOR_TYPE_CLOTHING = 2;
// Ceilings so a damaged plugin cannot make the tool run out of memory. Real armor records are a few KB and
// Skyrim.esm's whole ARMO group is a few MB at most, so both are far above anything a real plugin holds.
const MAX_ARMO_GROUP_BYTES = 64 * 1024 * 1024;
const MAX_RECORD_UNPACKED_BYTES = 16 * 1024 * 1024;

// Reads `length` bytes at `position`; throws when the file ends early (a cut-off plugin is unreadable, not empty).
function readExact(fd, position, length) {
    const buf = Buffer.alloc(length);
    const got = fs.readSync(fd, buf, 0, length, position);
    if (got < length) throw new Error('The plugin ends early.');
    return buf;
}

// The body data of one ARMO record's subrecords: { slots, armorType, nonPlayable } (slots/armorType null when absent).
function readBodyData(data) {
    let offset = 0;
    let bigSize = null;
    while (offset + 6 <= data.length) {
        const sig = data.toString('ascii', offset, offset + 4);
        let size = data.readUInt16LE(offset + 4);
        const start = offset + 6;
        if (bigSize !== null) { size = bigSize; bigSize = null; }
        if (start + size > data.length) break;
        if (sig === 'XXXX' && size === 4) {
            bigSize = data.readUInt32LE(start);
        } else if (sig === 'BOD2' && size >= 8) {
            return { slots: data.readUInt32LE(start), armorType: data.readUInt32LE(start + 4), nonPlayable: false };
        } else if (sig === 'BODT' && size >= 8) {
            const nonPlayable = (data.readUInt8(start + 4) & BODT_NON_PLAYABLE) !== 0;
            return { slots: data.readUInt32LE(start), armorType: size >= 12 ? data.readUInt32LE(start + 8) : null, nonPlayable };
        }
        offset = start + size;
    }
    return { slots: null, armorType: null, nonPlayable: false };
}

// Counts the ARMO records inside one top-level ARMO group's body (the bytes after its 24-byte header).
function countArmoGroup(body, masterCount, counts) {
    let offset = 0;
    while (offset + RECORD_HEADER_SIZE <= body.length) {
        const sig = body.toString('ascii', offset, offset + 4);
        const size = body.readUInt32LE(offset + 4);
        if (sig === 'GRUP') { // ARMO has no sub-groups in practice; step over one safely if it is there
            if (size < GROUP_HEADER_SIZE) throw new Error('A group in the plugin has a broken size.');
            offset += size;
            continue;
        }
        const flags = body.readUInt32LE(offset + 8);
        const formId = body.readUInt32LE(offset + 12);
        const start = offset + RECORD_HEADER_SIZE;
        if (start + size > body.length) throw new Error('A record in the plugin is cut off.');
        offset = start + size;
        if (sig !== 'ARMO') continue;

        const isNew = (formId >>> 24) >= masterCount;
        if (!isNew) { counts.edits++; continue; }
        if (flags & FLAG_NON_PLAYABLE) { counts.nonPlayable++; continue; }

        let data = body.subarray(start, start + size);
        if (flags & FLAG_COMPRESSED) {
            if (data.length < 4) throw new Error('A compressed record in the plugin is cut off.');
            data = zlib.inflateSync(data.subarray(4), { maxOutputLength: MAX_RECORD_UNPACKED_BYTES });
        }
        const bodyData = readBodyData(data);
        if (bodyData.nonPlayable) { counts.nonPlayable++; continue; }
        if (bodyData.slots !== null && (bodyData.slots & SHIELD_SLOT_BIT)) counts.shields++;
        else if (bodyData.armorType === ARMOR_TYPE_CLOTHING) counts.clothing++;
        else counts.armor++;
    }
}

// Returns { masters, light, armor, clothing, shields, edits, nonPlayable }. Throws when the file is not a readable
// plugin (no TES4 record, a compressed TES4, a broken group or record size, a bad zlib stream, an ARMO group or an
// unpacked record over the ceilings above): the caller falls back.
//   armor / clothing / shields: playable items the plugin adds (shields first, then clothing by armor type)
//   edits: ARMO records that change an item from one of its masters
//   nonPlayable: added ARMO records flagged non-playable (body skins, creature parts): not counted as items
function readArmorSummary(filePath) {
    const header = readPluginHeader(filePath);
    if (!header) throw new Error('Not a plugin file.');
    if (header.compressed || !Array.isArray(header.masters)) throw new Error('The plugin header is compressed.');
    const masterCount = header.masters.length;
    const counts = { masters: header.masters, light: (header.flags & FLAG_LIGHT_MASTER) !== 0, armor: 0, clothing: 0, shields: 0, edits: 0, nonPlayable: 0 };

    const fd = fs.openSync(filePath, 'r');
    try {
        const fileSize = fs.fstatSync(fd).size;
        let pos = TES4_HEADER_SIZE + header.dataSize;
        if (pos > fileSize) throw new Error('The plugin ends early.');
        while (pos + GROUP_HEADER_SIZE <= fileSize) {
            const gh = readExact(fd, pos, GROUP_HEADER_SIZE);
            if (gh.toString('ascii', 0, 4) !== 'GRUP') throw new Error('Expected a group in the plugin.');
            const groupSize = gh.readUInt32LE(4);
            if (groupSize < GROUP_HEADER_SIZE) throw new Error('A group in the plugin has a broken size.');
            if (gh.toString('ascii', 8, 12) === 'ARMO') {
                // Checked before readExact, which reserves the memory first.
                if (groupSize > fileSize - pos) throw new Error('The plugin ends early.');
                if (groupSize - GROUP_HEADER_SIZE > MAX_ARMO_GROUP_BYTES) throw new Error('The armor group in the plugin is too big.');
                countArmoGroup(readExact(fd, pos + GROUP_HEADER_SIZE, groupSize - GROUP_HEADER_SIZE), masterCount, counts);
            }
            pos += groupSize;
        }
    } finally {
        fs.closeSync(fd);
    }
    return counts;
}

module.exports = { readArmorSummary, SHIELD_SLOT_BIT };
