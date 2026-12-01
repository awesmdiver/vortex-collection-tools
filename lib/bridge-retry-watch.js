'use strict';
// What the apply screen's "trying Vortex again" lines are drawn from (2026-11-28). It only WATCHES: nothing here changes
// how long the Bridge client waits or how often it tries.
//
// THE TRY NUMBER: how many times this same request (same method, address and content) has been sent since Vortex last
// answered it, counting the one now waited for. Every layer that sends it again adds to it (the client's own second
// try, the runner's retry loops). It starts again for another request, after an answer, when a retry loop gives the
// request up, and when the run moves to another step. A removal counts by its address only: a retry sends a shorter list.
//
// Only calls made inside withWatch() are seen (AsyncLocalStorage follows the run's own work), so another page asking
// Vortex something never changes a running apply's lines.
//
// Frames: { state, try?, lastAnswerAt }  lastAnswerAt: epoch ms of Vortex's last answer in this run, or null.
//   waiting  the request will be sent again (a pause, the shared cool-down, or its place in line)
//   asking   that try is on its way
//   idle     nothing is being waited on any more, with no answer (clears waiting / asking only)
//   gave-up  a step went unanswered, the update carries on, and the result page will list what failed
//   answered Vortex answered: the waiting / asking lines go. gave-up stays (it would flash past at the very next answer)
//            until a new wait replaces it or the run ends.

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const runs = new AsyncLocalStorage();
const current = () => runs.getStore() || null;

function keyOf(method, path, body) {
    const base = `${method || 'GET'} ${path}`;
    if (body === undefined || /^\/(mods|downloads)\/remove/.test(path)) return base;
    return `${base} ${crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex')}`;
}

function send(run, state, extra = {}) {
    const frame = { state, ...extra, lastAnswerAt: run.lastAnswerAt };
    if (run.shown && run.shown.state === state && run.shown.try === frame.try) return;
    run.shown = state === 'answered' || state === 'idle' ? null : frame;
    try { run.onFrame(frame); } catch { /* a watcher never breaks a call */ }
}

// Runs fn with a fresh count. onFrame is told when what should be on screen changes.
function withWatch(onFrame, fn) {
    return runs.run({ onFrame, sends: new Map(), lastKey: null, lastAnswerAt: null, shown: null, step: null, unanswered: 0 }, fn);
}

// The client is about to queue this request (it may now wait in line or for the cool-down).
function queued(key) {
    const run = current();
    const before = run && run.sends.get(key);
    if (before) send(run, 'waiting', { try: before + 1 });
}
// It is going out now.
function sent(key) {
    const run = current();
    if (!run) return;
    const n = (run.sends.get(key) || 0) + 1;
    run.sends.set(key, n);
    if (n > 1) send(run, 'asking', { try: n });
}
function answered(key) {
    const run = current();
    if (!run) return;
    run.lastAnswerAt = Date.now();
    run.sends.delete(key);
    if (run.lastKey === key) run.lastKey = null;
    if (run.shown && run.shown.state !== 'gave-up') send(run, 'answered');
}
function unanswered(key) {
    const run = current();
    if (!run) return;
    run.lastKey = key;
    run.unanswered += 1;
}

// A pause has begun before the request that just got no answer is sent again.
function waiting() {
    const run = current();
    const before = run && run.lastKey && run.sends.get(run.lastKey);
    if (before) send(run, 'waiting', { try: before + 1 });
}
// No further try is on the way that this layer knows of.
function idle() {
    const run = current();
    if (run && run.shown && run.shown.state !== 'gave-up') send(run, 'idle');
}
// A retry loop gave the request up: the next time it is sent is a new count.
function endAction() {
    const run = current();
    if (!run) return;
    if (run.lastKey) run.sends.delete(run.lastKey);
    run.lastKey = null;
    idle();
}
function newStep(name) {
    const run = current();
    const step = String(name || '').replace(/\d+/g, 'N');
    if (!run || !step || step === run.step) return;
    run.step = step;
    run.sends.clear();
    run.lastKey = null;
}
// How many sends have gone unanswered in this run (to tell whether a step failed for that reason).
function unansweredCount() { const run = current(); return run ? run.unanswered : 0; }
function stepGivenUp() {
    const run = current();
    if (!run) return;
    if (run.lastKey) run.sends.delete(run.lastKey);
    run.lastKey = null;
    send(run, 'gave-up');
}

module.exports = { keyOf, withWatch, queued, sent, answered, unanswered, waiting, idle, endAction, newStep, unansweredCount, stepGivenUp };
