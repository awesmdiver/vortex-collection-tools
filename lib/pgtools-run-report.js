'use strict';
// What a pgtools.exe run means, in words a player can act on (PGPatcher Load Order tool).
// Its one require of ours is the shared definition of a tool's log; every part can be tested with fake text and stand-in
// folders.
//
// pgtools logs everything to stdout, one `[time] [level] message` line each. A crash is one critical
// entry that spans many lines: a sentence, `Exception type: "..." / Message: "..."`, then the stack.
// The page shows the message; the stack stays in the saved log.

const fs = require('fs');
const path = require('path');
const { LOG_FILES } = require('./log-cleanup');

// pgtools' exit code for "the old output cannot be cleared" (PGTools/src/main.cpp, EXIT_OUTPUT_BLOCKED).
const EXIT_OUTPUT_BLOCKED = 3;
const MAX_REASON_LINES = 3;
const MAX_NAMES_SHOWN = 5;

// The arguments a run is started with. With logging off the engine writes no log file of its own
// either. The switch is a top-level pgtools option, so it goes before the command name.
function pgtoolsRunArgs(args, loggingOn) {
    return loggingOn ? [...args] : ['--no-log-file', ...args];
}

const LOG_LINE_RE = /^\s*(?:\[[^\]]*\]\s*)?(?:\[[^\]]*\]\s*)?\[(trace|debug|info|warning|error|critical)\]\s?(.*)$/;

function logEntries(text, level) {
    const found = [];
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(LOG_LINE_RE);
        if (m && m[1] === level && m[2].trim()) found.push(m[2].trim());
    }
    return found;
}

// The engine's own reason(s) for failing, without any stack. Empty when it logged none.
function errorReasons(stdout, stderr = '') {
    const text = `${stdout || ''}\n${stderr || ''}`;
    const crash = text.match(/Exception type: ".*?" \/ Message: "([\s\S]*?)"\s*(?:\r?\n|$)/);
    if (crash) return [crash[1].trim()];
    const pick = (list) => [...new Set(list.filter((l) => !l.startsWith('PGOUTPUT ')))].slice(-MAX_REASON_LINES);
    const critical = pick(logEntries(text, 'critical'));
    if (critical.length) return critical;
    return pick(logEntries(text, 'error'));
}

function failureReasonText(code, stdout, stderr) {
    const reasons = errorReasons(stdout, stderr);
    if (reasons.length) return `PGPatcher's engine said: ${reasons.join('\n')}`;
    return `PGPatcher's engine stopped without saying why (exit code ${code}).`;
}

// The `PGOUTPUT ...` lines of `pgtools checkoutput` (and of `patch` when it refuses).
function parseOutputBlockers(stdout) {
    const blockers = { newer: null, unknown: [], engine: null };
    for (const entry of logEntries(stdout, 'critical')) {
        let m = entry.match(/^PGOUTPUT newer (.+)$/);
        if (m) blockers.newer = m[1];
        m = entry.match(/^PGOUTPUT unknown (.+)$/);
        if (m) blockers.unknown.push(m[1]);
    }
    const welcome = String(stdout || '').match(/Welcome to PGTools version ([^!\s]+)!/);
    if (welcome) blockers.engine = welcome[1];
    return blockers;
}

// Why a build must not start, or null when the old output can be cleared. `result` is the finished
// `checkoutput` run. Anything but a clean "yes" stops the build: nothing is ever built on top of
// output the engine might refuse to clear.
function outputBlockedMessage(outputDir, result, logPath) {
    if (result.code === 0 && /PGOUTPUT ok/.test(result.stdout)) return null;
    const head = '🛑 Nothing was built, and nothing was deleted.';
    const blockers = parseOutputBlockers(result.stdout);
    if (result.code === EXIT_OUTPUT_BLOCKED && blockers.newer) {
        const engine = blockers.engine ? ` (version ${blockers.engine})` : '';
        return `${head}\nThe output in \`${outputDir}\` was made by PGPatcher ${blockers.newer}. That is newer than this tool's build engine${engine}.\nBuild with the PGPatcher program instead, or check for a newer version of Vortex Collection Tools.`;
    }
    if (result.code === EXIT_OUTPUT_BLOCKED && blockers.unknown.length) {
        const shown = blockers.unknown.slice(0, MAX_NAMES_SHOWN).map((n) => `\`${n}\``).join(', ');
        const more = blockers.unknown.length > MAX_NAMES_SHOWN ? ` and ${blockers.unknown.length - MAX_NAMES_SHOWN} more` : '';
        return `${head}\nYour output folder \`${outputDir}\` holds items the build engine doesn't recognize: ${shown}${more}.\nThe engine clears a folder only if everything in it is PGPatcher output. Move those items somewhere else, then click **Build** again.`;
    }
    const where = logPath ? `\nThe full details are saved in \`${logPath}\`.` : '';
    return `${head}\nThe tool couldn't check whether the old output in \`${outputDir}\` can be cleared, so it stopped.\n${failureReasonText(result.code, result.stdout, result.stderr)}${where}`;
}

// Every file under dir as relative path -> "size:time". A missing folder is an empty one. Throws when
// something can't be read, so "couldn't check" is never mistaken for "unchanged".
async function snapshotFolder(dir) {
    const files = new Map();
    async function walk(current, rel) {
        let entries;
        try {
            entries = await fs.promises.readdir(current, { withFileTypes: true });
        } catch (e) {
            if (e.code === 'ENOENT' && rel === '') return;
            throw e;
        }
        for (let i = 0; i < entries.length; i += 64) {
            await Promise.all(entries.slice(i, i + 64).map(async (entry) => {
                const full = path.join(current, entry.name);
                const name = rel ? `${rel}/${entry.name}` : entry.name;
                if (entry.isDirectory()) return;
                const st = await fs.promises.stat(full);
                files.set(name, `${st.size}:${st.mtimeMs}`);
            }));
        }
        // Folders one at a time, so a deep tree never opens thousands of handles at once.
        for (const entry of entries) {
            if (entry.isDirectory()) await walk(path.join(current, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
        }
    }
    await walk(dir, '');
    return files;
}

// { written, removed } between two snapshots; written counts new and replaced files.
function compareSnapshots(before, after) {
    let written = 0;
    let removed = 0;
    for (const [name, stamp] of after) if (before.get(name) !== stamp) written += 1;
    for (const name of before.keys()) if (!after.has(name)) removed += 1;
    return { written, removed };
}

const count = (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'}`;

// What a run that did not finish left behind. `change` is compareSnapshots' answer, or null when the
// folder could not be checked. `incomplete` means: don't offer to deploy what is there.
function outputStateAfterFailure({ outputDir, backupPath, change }) {
    const moved = backupPath
        ? `Your previous output was moved to \`${backupPath}\` before this build, and it's safe there. `
        : '';
    const warn = "That output isn't complete, so don't deploy it or play with it.";
    if (!change) {
        return { incomplete: true, note: `${moved}The tool couldn't check whether this run changed \`${outputDir}\`. Don't deploy that folder or play with it until a build finishes.` };
    }
    if (!change.written && !change.removed) {
        if (backupPath) {
            return { incomplete: true, note: `${moved}This run wrote nothing new, so \`${outputDir}\` has no finished output. Fix the problem above, then click **Build** again.` };
        }
        return { incomplete: false, note: 'Your output folder was not changed.' };
    }
    const what = [change.removed ? `removed ${count(change.removed)}` : '', change.written ? `wrote ${count(change.written)}` : '']
        .filter(Boolean).join(' and ');
    return { incomplete: true, note: `${moved}This run changed \`${outputDir}\`: it ${what}.\n${warn} Fix the problem above, then click **Build** again. A new build replaces the incomplete files.` };
}

const KEPT_LOGS = 20;

// The whole run's output, saved every time. Returns the file's path, or null when it couldn't be
// written (a log problem never fails a run).
function saveRunLog(dir, kind, args, result, now = new Date()) {
    try {
        fs.mkdirSync(dir, { recursive: true });
        const stamp = now.toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `pgtools-${kind}-${stamp}.log`);
        const parts = [
            `pgtools ${args.join(' ')}`,
            `finished ${now.toISOString()}, exit code ${result.code}${result.cancelled ? ' (cancelled)' : ''}`,
            '',
            result.stdout || '',
        ];
        if (result.stderr && result.stderr.trim()) parts.push('----- error stream -----', result.stderr);
        fs.writeFileSync(file, parts.join('\n'));
        const old = fs.readdirSync(dir)
            .filter((f) => f.startsWith(`pgtools-${kind}-`) && LOG_FILES.pgpatcher.some((p) => p.test(f)))
            .sort()
            .slice(0, -KEPT_LOGS);
        for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
        return file;
    } catch (e) {
        console.error(`[pgpatcher] couldn't save the run log: ${e.message}`);
        return null;
    }
}

// undefined = logging is off, so there is nothing to say; null = saving failed.
function savedLogNote(logPath) {
    if (logPath === undefined) return '';
    return logPath ? `\nThe full log is saved in \`${logPath}\`.` : "\nThe run's log couldn't be saved.";
}

module.exports = {
    EXIT_OUTPUT_BLOCKED,
    pgtoolsRunArgs,
    errorReasons,
    failureReasonText,
    parseOutputBlockers,
    outputBlockedMessage,
    snapshotFolder,
    compareSnapshots,
    outputStateAfterFailure,
    saveRunLog,
    savedLogNote,
};
