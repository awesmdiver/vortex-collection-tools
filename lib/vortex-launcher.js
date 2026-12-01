'use strict';
// Finds and starts Vortex for Update Collection's "Vortex isn't open" question.
//
// Never stops or restarts a Vortex that is already running: startVortex refuses first.
// Search order for Vortex.exe: the path the person picked with "Choose Vortex..." (config `vortexExePath`),
// the Windows uninstall entry (Vortex's own installer writes InstallLocation / DisplayIcon there), then the
// usual install folders (per-user install, then Program Files). Everything the OS is asked goes through
// injectable functions so the checks run with stand-ins and never touch a real Vortex.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const EXE_NAME = 'Vortex.exe';

function isVortexExeName(p) {
    return typeof p === 'string' && path.win32.basename(p).toLowerCase() === 'vortex.exe';
}

// Reads Vortex's uninstall entries with `reg query`; returns candidate Vortex.exe paths. Best effort: any failure is "none".
function registryCandidates({ run = (args) => execFileSync('reg', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) } = {}) {
    const found = [];
    const hives = [
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ];
    for (const hive of hives) {
        let out = '';
        try { out = run(['query', hive, '/s', '/f', 'Vortex', '/d']); } catch { continue; }
        for (const line of String(out).split(/\r?\n/)) {
            const m = line.match(/^\s*(InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+?)\s*$/i);
            if (!m) continue;
            let value = m[2].replace(/,\d+$/, '').replace(/^"|"$/g, '');
            if (m[1].toLowerCase() === 'installlocation') value = path.win32.join(value, EXE_NAME);
            found.push(value);
        }
    }
    return found;
}

function standardCandidates(env = process.env) {
    const list = [];
    if (env.LOCALAPPDATA) list.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Vortex', EXE_NAME));
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) {
        list.push(path.win32.join(base, 'Vortex', EXE_NAME));
        list.push(path.win32.join(base, 'Black Tree Gaming Ltd', 'Vortex', EXE_NAME));
    }
    return list;
}

function findVortexExe({ savedPath, exists = fs.existsSync, registry = registryCandidates, standard = standardCandidates } = {}) {
    const candidates = [savedPath, ...registry(), ...standard()].filter(isVortexExeName);
    for (const p of candidates) {
        try { if (exists(p)) return p; } catch { /* next */ }
    }
    return null;
}

// Result: { ok:true } started | { ok:false, reason:'already-running' | 'needs-path' | 'spawn-failed', message? }
function startVortex({ isRunning, find, launch = defaultLaunch }) {
    if (isRunning()) return { ok: false, reason: 'already-running' };
    const exe = find();
    if (!exe) return { ok: false, reason: 'needs-path' };
    try {
        launch(exe);
    } catch (e) {
        return { ok: false, reason: 'spawn-failed', message: e.message };
    }
    return { ok: true };
}

function defaultLaunch(exe) {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) });
    child.on('error', () => {});
    child.unref();
}

module.exports = { findVortexExe, startVortex, registryCandidates, standardCandidates, isVortexExeName };
