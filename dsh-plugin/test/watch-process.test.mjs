// Tests for the watch child-process manager (src/watch-process.ts). execPath points at the stub
// script test/fixtures/stub-watch.mjs (behavior driven by the STUB_PLAN / STUB_RUN_FILE /
// STUB_EXIT_FILE env vars); assertions only look at external behavior: whether lines entered the
// snapshot table, how the link state transitioned, how many times the process started / whether it
// died (marker files), and whether subscribers received verbatim forwards. The one exception is
// childPidForTest (a read-only probe) for the race regression: whether a stale exit cleared the new
// process, which marker files cannot show. The retry interval comes via the constructor option
// (millisecond scale) so tests never really wait 5 seconds. Restart semantics provenance:
// zcode-executor hooks/register.mjs keepWatching (dying before synced = failed, no retry; dying
// after synced = down, restart after 5 seconds).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WatchProcess } from '../src/watch-process.ts';

const STUB = fileURLToPath(new URL('./fixtures/stub-watch.mjs', import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(5);
  }
  throw new Error(`waitFor timed out (${ms}ms)`);
}

/** Prepare this run's stub plan and marker files, return probes counting starts / deaths; the test-end hook clears the env vars and directory. */
function scenario(t, plan) {
  const dir = mkdtempSync(path.join(tmpdir(), 'zexec-watch-'));
  const planFile = path.join(dir, 'plan.json');
  writeFileSync(planFile, JSON.stringify(plan));
  const runFile = path.join(dir, 'runs');
  const exitFile = path.join(dir, 'exits');
  process.env.STUB_PLAN = planFile;
  process.env.STUB_RUN_FILE = runFile;
  process.env.STUB_EXIT_FILE = exitFile;
  t.after(() => {
    delete process.env.STUB_PLAN;
    delete process.env.STUB_RUN_FILE;
    delete process.env.STUB_EXIT_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length : 0);
  const pids = () => (existsSync(runFile) ? readFileSync(runFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map(Number) : []);
  // Windows kill() is a hard terminate (no signal handler runs), so "died" is observed as "the recorded pid no longer exists".
  const dead = (pid) => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } };
  return { runs: () => lines(runFile), exited: () => pids().some(dead), exitLines: () => pids().filter(dead).length };
}

function makeWp(t, over = {}) {
  const wp = new WatchProcess({ execPath: STUB, cwd: homedir(), restartMs: 20, ...over });
  t.after(() => wp.dispose());
  return wp;
}

// Minimal plan for one "hello → session a → synced → stay up" run
const stayUp = [
  { line: { type: 'hello', repo: null } },
  { line: { type: 'session', session: { id: 'a', phase: 'running' } } },
  { line: { type: 'synced' } },
  { delayMs: 10000 },
];

test('stub lines are forwarded verbatim to subscribers and enter the snapshot table; link=live after synced', async (t) => {
  scenario(t, [
    { line: { type: 'hello', repo: '/repo/app' } },
    { line: { type: 'session', session: { id: 'a', phase: 'running' } } },
    { line: { type: 'session', session: { id: 'b', phase: 'idle' } } },
    { line: { type: 'synced' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t);
  assert.equal(wp.getSnapshot().link, 'starting'); // initial state before the process starts
  const seen = [];
  wp.subscribe((ev) => seen.push(ev));
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  const snap = wp.getSnapshot();
  assert.deepEqual(Object.keys(snap.table).sort(), ['a', 'b']);
  assert.equal(snap.link, 'live');
  const lines = seen.filter((ev) => ev.kind === 'line').map((ev) => ev.line);
  assert.deepEqual(lines[0], { type: 'hello', repo: '/repo/app' }); // line is verbatim, shape untouched
  assert.ok(lines.some((l) => l.type === 'session' && l.session.id === 'a'));
  assert.deepEqual(seen.filter((ev) => ev.kind === 'link').map((ev) => ev.link), ['starting', 'live']);
});

test('exit after synced: down with a reconnect note, restart after the short interval; the old table is kept until the restart syncs and new lines only form the new baseline', async (t) => {
  const s = scenario(t, {
    runs: [
      [
        { line: { type: 'hello', repo: null } },
        { line: { type: 'session', session: { id: 'a', phase: 'pending' } } },
        { line: { type: 'synced' } },
        { delayMs: 40 },
        { exitCode: 0 },
      ],
      [
        { line: { type: 'hello', repo: null } },
        { line: { type: 'session', session: { id: 'b', phase: 'running' } } },
        { delayMs: 120 },
        { line: { type: 'synced' } },
        { delayMs: 10000 },
      ],
    ],
  });
  const wp = makeWp(t);
  const links = [];
  wp.subscribe((ev) => { if (ev.kind === 'link') links.push(ev.link); });
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  await waitFor(() => wp.getSnapshot().link === 'down');
  assert.match(wp.getSnapshot().message, /Live stream connection lost/);
  await waitFor(() => wp.getSnapshot().link === 'starting'); // restart window: old table kept, back to unsynced
  assert.equal(wp.getSnapshot().synced, false);
  assert.deepEqual(Object.keys(wp.getSnapshot().table), ['a']);
  await waitFor(() => wp.getSnapshot().synced);
  assert.deepEqual(Object.keys(wp.getSnapshot().table), ['b']); // new baseline swapped in wholesale
  assert.equal(wp.getSnapshot().link, 'live');
  assert.ok(s.runs() >= 2);
  assert.ok(links.includes('down'));
});

test('exit before synced: failed with the start-failure reason and the stderr tail, no retry', async (t) => {
  const s = scenario(t, [{ line: { type: 'hello', repo: null } }, { stderr: 'cannot read the ledger' }, { exitCode: 1 }]);
  const wp = makeWp(t);
  wp.start();
  await waitFor(() => wp.getSnapshot().link === 'failed');
  assert.match(wp.getSnapshot().message, /Failed to start watch/);
  assert.match(wp.getSnapshot().message, /cannot read the ledger/);
  await sleep(80);
  assert.equal(s.runs(), 1); // failed does not restart
});

test('exiting with no output at all is still reported as failed (the reason falls back to the exit code)', async (t) => {
  scenario(t, [{ exitCode: 1 }]);
  const wp = makeWp(t);
  wp.start();
  await waitFor(() => wp.getSnapshot().link === 'failed');
  assert.match(wp.getSnapshot().message, /Failed to start watch: /);
  assert.match(wp.getSnapshot().message, /exit code 1/);
});

test('execPath points at a nonexistent path: failed with a readable reason that mentions the execPath setting, no retry', async (t) => {
  const s = scenario(t, []); // the stub never even starts
  const wp = makeWp(t, { execPath: '/nonexistent/zcode-executor-xyz' });
  wp.start();
  await waitFor(() => wp.getSnapshot().link === 'failed');
  assert.match(wp.getSnapshot().message, /ENOENT/);
  assert.match(wp.getSnapshot().message, /execPath/);
  await sleep(80);
  assert.equal(s.runs(), 0);
});

test('dispose kills the child; a later exit is not treated as a disconnection and does not restart', async (t) => {
  const s = scenario(t, stayUp);
  const wp = makeWp(t, { restartMs: 20 });
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  wp.dispose();
  await waitFor(() => s.exited());
  assert.equal(wp.getSnapshot().link, 'live'); // an intentional stop is not a disconnection (the plugin is unloading anyway)
  await sleep(60);
  assert.equal(s.runs(), 1); // no restart
});

test('on-demand: no process until the first connection; first connection starts it; count reaching zero kills it without restart; reconnecting starts it again', async (t) => {
  const s = scenario(t, stayUp);
  const wp = makeWp(t, { mode: 'on-demand' });
  await sleep(60);
  assert.equal(s.runs(), 0); // construction does not auto-start
  wp.addStreamClient();
  await waitFor(() => wp.getSnapshot().synced);
  assert.equal(s.runs(), 1);
  wp.removeStreamClient();
  await waitFor(() => s.exited());
  await sleep(60);
  assert.equal(s.runs(), 1); // an on-demand stop does not enter the restart loop
  wp.addStreamClient();
  await waitFor(() => s.runs() >= 2);
  await waitFor(() => wp.getSnapshot().synced);
  assert.equal(wp.getSnapshot().link, 'live');
  wp.removeStreamClient(); // cleanup: let the after-hook dispose cleanly
});

test('always: subscribe-count changes do not affect the process lifecycle', async (t) => {
  const s = scenario(t, stayUp);
  const wp = makeWp(t, { mode: 'always' });
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  wp.addStreamClient();
  wp.removeStreamClient();
  await sleep(80);
  assert.equal(wp.getSnapshot().link, 'live');
  assert.ok(!s.exited());
  assert.equal(s.runs(), 1);
});

test('removed line: deletes from the table and is forwarded verbatim (server and client reducers are two implementations; each needs this case)', async (t) => {
  scenario(t, [
    { line: { type: 'hello', repo: null } },
    { line: { type: 'session', session: { id: 'a', phase: 'running' } } },
    { line: { type: 'session', session: { id: 'b', phase: 'idle' } } },
    { line: { type: 'synced' } },
    { line: { type: 'removed', id: 'a' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t);
  const seen = [];
  wp.subscribe((ev) => seen.push(ev));
  wp.start();
  await waitFor(() => wp.getSnapshot().link === 'live');
  await waitFor(() => !('a' in wp.getSnapshot().table));
  assert.deepEqual(Object.keys(wp.getSnapshot().table), ['b']); // deleted from the table
  // applyLine updates the table before forwarding, so when a is gone from the table the same line's event has necessarily been emitted
  const removed = seen.filter((ev) => ev.kind === 'line').map((ev) => ev.line).find((l) => l.type === 'removed');
  assert.deepEqual(removed, { type: 'removed', id: 'a' }); // forwarded verbatim, shape untouched
});

test('removed during the unsynced phase: deletes a session already seen from the baseline (absent from the table after synced); an unseen id is a harmless no-op', async (t) => {
  // Real-machine scenario where the session ends during the first sweep: watch reports a session
  // and then removed before synced. The unsynced branch (baseline deletion) had no test pinning it;
  // a regression (e.g. mistakenly adding to the table instead) would explode here.
  scenario(t, [
    { line: { type: 'hello', repo: null } },
    { line: { type: 'session', session: { id: 'a', phase: 'running' } } },
    { line: { type: 'removed', id: 'a' } }, // a session already in the baseline is removed: no a in the table after synced
    { line: { type: 'removed', id: 'zz' } }, // unseen id: no-op, neither appears nor explodes
    { line: { type: 'session', session: { id: 'c', phase: 'idle' } } },
    { line: { type: 'synced' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t);
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  assert.equal(wp.getSnapshot().link, 'live');
  const table = wp.getSnapshot().table;
  assert.ok(!('a' in table), 'removed while unsynced deletes from the baseline: a is not in the table');
  assert.ok(!('zz' in table), 'removed for an unseen id is a no-op');
  assert.deepEqual(Object.keys(table), ['c']); // later sessions still enter the baseline and get swapped in at synced
});

test('non-JSON line: skipped, kept out of the stream, later lines unaffected', async (t) => {
  scenario(t, [
    { line: { type: 'hello', repo: null } },
    { raw: 'this line of output is not JSON' },
    { line: { type: 'session', session: { id: 'a', phase: 'running' } } },
    { line: { type: 'synced' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t);
  const seen = [];
  wp.subscribe((ev) => seen.push(ev));
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  const lines = seen.filter((ev) => ev.kind === 'line').map((ev) => ev.line);
  assert.deepEqual(lines.map((l) => l.type), ['hello', 'session', 'synced']); // the bad line stayed out of the stream
  assert.deepEqual(Object.keys(wp.getSnapshot().table), ['a']); // later lines still enter the table
  assert.equal(wp.getSnapshot().link, 'live');
});

test('a Chinese line split mid-UTF-8-byte across two chunks: multi-byte characters survive the chunk boundary', async (t) => {
  // CJK data (C): the line has to be multibyte so the split lands inside one of its characters
  // The split point falls inside the three bytes of 「中」: one byte arrives first, the remaining two after
  const splitAt = Buffer.byteLength('{"type":"session","session":{"id":"', 'utf8') + 1;
  scenario(t, [
    { line: { type: 'hello', repo: null } },
    { halfLine: { type: 'session', session: { id: '中文会话', phase: 'running' } }, splitAt },
    { line: { type: 'synced' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t);
  const seen = [];
  wp.subscribe((ev) => seen.push(ev));
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  const sess = seen.filter((ev) => ev.kind === 'line').map((ev) => ev.line).find((l) => l.type === 'session');
  assert.equal(sess?.session?.id, '中文会话'); // not garbled
  assert.equal(wp.getSnapshot().table['中文会话']?.phase, 'running'); // the key is intact too and still enters the table
  assert.ok(!JSON.stringify(seen).includes('\uFFFD')); // no U+FFFD replacement character anywhere in the stream
});

test('on-demand: reconnecting in the same tick after count reaches zero, the old process\'s late exit does not clear the new process (no orphan, no double spawn, kills cleanly)', async (t) => {
  const s = scenario(t, stayUp);
  const wp = makeWp(t, { mode: 'on-demand' });
  wp.addStreamClient();
  await waitFor(() => wp.getSnapshot().synced);
  const first = wp.childPidForTest;
  assert.ok(typeof first === 'number');
  // Race window: disconnect and reconnect within the same tick (no await in between). The kill
  // signal is already out, but the old process's exit event only arrives on the next event-loop
  // turn; start() sees this.child already nulled by stopForIdle and spawns a new process as usual.
  wp.removeStreamClient();
  wp.addStreamClient();
  const second = wp.childPidForTest;
  assert.ok(typeof second === 'number' && second !== first); // the new process is already up
  await waitFor(() => s.exitLines() >= 1); // the old process really exited (its recorded pid is observed dead before the parent receives the exit event)
  await sleep(50); // leave time for the old exit event to arrive and be handled
  assert.equal(wp.childPidForTest, second); // the old exit is a stale event: the new process is still there (old code cleared it to null here)
  await waitFor(() => s.runs() >= 2); // the second stub has started and recorded its pid
  wp.removeStreamClient(); // final disconnect: this stopForIdle must kill the new process
  await waitFor(() => s.exitLines() >= 2);
  assert.equal(s.runs(), 2); // only two runs total: no double spawn, no extra orphan run
  assert.equal(wp.childPidForTest, null); // killed cleanly
  await waitFor(() => wp.getSnapshot().link === 'down'); // an on-demand stop records down and did not enter the restart loop
  assert.equal(wp.getSnapshot().link, 'down');
});
const STUB_CMD = fileURLToPath(new URL('./fixtures/stub-watch.cmd', import.meta.url));

test('a .cmd launcher is spawned through cmd.exe: lines reach the snapshot table and the link goes live', { skip: process.platform !== 'win32' && 'a .cmd launcher only exists on Windows' }, async (t) => {
  scenario(t, [
    { line: { type: 'hello', repo: null } },
    { line: { type: 'session', session: { id: 'c', phase: 'running' } } },
    { line: { type: 'synced' } },
    { delayMs: 10000 },
  ]);
  const wp = makeWp(t, { execPath: STUB_CMD });
  wp.start();
  await waitFor(() => wp.getSnapshot().synced);
  assert.deepEqual(Object.keys(wp.getSnapshot().table), ['c']);
  assert.equal(wp.getSnapshot().link, 'live');
});
