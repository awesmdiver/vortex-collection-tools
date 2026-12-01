'use strict';
// A game name from a collection file (`domainName`) was written by someone else. It may pick a neighbouring downloads
// folder or become part of a Nexus address only when it is a plain game name: letters and digits. So never a path,
// "." or "..", a drive, a network name or a Windows device name. Anything else counts as no name at all.
//
// Checked against Nexus's public games list (2026-11-30): 5 of 5,854 names have another character, none of them a
// Skyrim, Fallout or Starfield game. Those get the same fallback as an unknown name.

const PLAIN = /^[a-z0-9]+$/i;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

function plainGameDomain(value) {
    return typeof value === 'string' && PLAIN.test(value) && !DEVICE.test(value) ? value : null;
}

module.exports = { plainGameDomain };
