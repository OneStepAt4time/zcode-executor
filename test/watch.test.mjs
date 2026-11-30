// test/watch.test.mjs — behavior tests for the watch subcommand (SPEC-watch-pane D): a node bin/zcode-executor
// watch subprocess is started (ZCODE_EXECUTOR_HOME points at an mkdtemp temp dir; polling/debounce sped up via env vars),
// stdout is collected per line until the wanted line appears; the protocol layer is never touched, no quota is spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killAll, waitFor } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const watchPids = [];
test.after(async () => {
  killAll(watchPids);
  // maxRetries: on Windows process.kill returns before the child is really gone, and until then it still holds its
  // cwd (the temp repo under zcode-watch-cwd-/zcode-watch-repo-) — rm retries the EBUSY instead of failing the file
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

const T = (n) => `2026-10-02T00:0${n}:00Z`;
const DEAD_PID = 999999999; // built the same way as run.test.mjs: a pid that certainly does not exist
const SEND = { type: 'executor.send', at: T(0), text: 'do the work', task: null };
const delta = (text) => ({ type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: `${text}\n` } });
const SESSION_FILES = { state: 'state.json', last: 'last.json', pending: 'pending.json', offpeak: 'offpeak.json', lock: 'lock', events: 'events.jsonl' };
const EXITED_STATE = { sessionId: 's', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(0), current: null };
const EXITED_LAST = (endedAt) => ({ outcome: 'done', lastText: null, startedAt: T(0), endedAt, task: null });

async function makeHome(entries = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-watch-home-'));
  dirs.push(home);
  await writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: entries }));
  return home;
}

const entryOf = (id) => ({ id, sessionId: null, title: 't', cwd: null });

/** Builds files under runs/<id>/; events is an array of events (one JSON per line), string values are written verbatim (for making broken JSON). */
async function makeSession(home, id, files = {}) {
  const dir = path.join(home, 'runs', id);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (content === undefined) continue;
    const target = path.join(dir, SESSION_FILES[name] ?? name);
    if (name === 'events') {
      await writeFile(target, content.map((e) => `${JSON.stringify(e)}\n`).join(''));
    } else if (typeof content === 'string') {
      await writeFile(target, content);
    } else {
      await writeFile(target, JSON.stringify(content));
    }
  }
  return dir;
}

const exitedSession = (id, endedAt = T(1)) => ({
  [id]: entryOf(id),
  __files: async (home) => makeSession(home, id, { state: { ...EXITED_STATE, sessionId: id }, last: EXITED_LAST(endedAt) }),
});

/**
 * Starts the watch subprocess: stdout and stderr are collected per line, and waitForLine waits for the wanted line
 * (with a timeout, checking the already-seen lines first).
 * Returns { child, lines, stderrLines, exited, waitForLine }; exited is a Promise for the exit code.
 */
function startWatch(home, { json = true, cwd } = {}) {
  const child = spawn(process.execPath, [BIN, 'watch', ...(json ? ['--json'] : [])], {
    cwd: cwd ?? home, // hello's repo follows the repo owning the process cwd
    env: {
      ...process.env,
      ZCODE_EXECUTOR_HOME: home,
      ZCODE_EXECUTOR_WATCH_POLL_MS: '50',
      ZCODE_EXECUTOR_WATCH_IDLE_MS: '100',
      ZCODE_EXECUTOR_WATCH_DEBOUNCE_MS: '150',
    },
    stdio: ['ignore', 'pipe', 'pipe'], // when mod spawns a subprocess its stdin starts out closed; watch does not look at it either
  });
  watchPids.push(child.pid);
  const lines = [];
  const stderrLines = [];
  const waiters = [];
  let outBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, idx);
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      lines.push(line);
      let obj = null;
      try {
        obj = JSON.parse(line);
      } catch {
        // a human-readable line is not JSON
      }
      for (const w of [...waiters]) {
        let hit = false;
        try {
          hit = w.test(obj, line);
        } catch {
          hit = false; // a throwing matcher counts as no match
        }
        if (hit) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve({ obj, line });
        }
      }
    }
  });
  let errBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    errBuf += chunk;
    let idx;
    while ((idx = errBuf.indexOf('\n')) !== -1) {
      stderrLines.push(errBuf.slice(0, idx));
      errBuf = errBuf.slice(idx + 1);
    }
  });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const waitForLine = (matches, { timeoutMs = 5000 } = {}) => {
    const parse = (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    };
    for (const line of lines) {
      const obj = parse(line);
      if (matches(obj, line)) return Promise.resolve({ obj, line });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`waitForLine timed out (${timeoutMs}ms). ${lines.length} lines so far, tail: ${lines.slice(-4).join(' | ').slice(0, 500)}`));
      }, timeoutMs);
      timer.unref(); // once the line arrives clearTimeout runs; if it never does, this timer must not hold the process open
      const waiter = {
        test: matches,
        resolve: (hit) => {
          clearTimeout(timer);
          resolve(hit);
        },
      };
      waiters.push(waiter);
    });
  };
  return { child, lines, stderrLines, exited, waitForLine };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Races a promise against a timeout: whichever lands first wins, and the winner clears the timer so the event loop keeps no tail (RULES §3). */
function withinTimeout(promise, ms, onTimeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(onTimeout), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(onTimeout);
      },
    );
  });
}

// ---------- the skeleton of the output ----------

test('watch --json: the first line is hello (with the startup dir\'s owning repo), then one line per session in the first round, then synced', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-watch-cwd-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  const repoReal = realpathSync(repo); // macOS /var → /private/var
  const home = await makeHome({ x_00000001: entryOf('x_00000001'), x_00000002: entryOf('x_00000002') });
  await makeSession(home, 'x_00000001', { state: { ...EXITED_STATE, sessionId: 'x_00000001' }, last: EXITED_LAST(T(1)) });
  await makeSession(home, 'x_00000002', { state: { ...EXITED_STATE, sessionId: 'x_00000002' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home, { cwd: repoReal });
  const hello = await w.waitForLine((o) => o?.type === 'hello');
  assert.equal(hello.obj.repo, repoReal); // when the cwd is the main repo itself, repo is that same path
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000001');
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000002');
  const synced = await w.waitForLine((o) => o?.type === 'synced');
  assert.ok(w.lines.indexOf(hello.line) < w.lines.indexOf(synced.line));
  assert.equal(JSON.parse(w.lines[0]).type, 'hello'); // hello is the first line
});

// ---------- idle sessions ----------

test('watch --json: rewriting last.json of an idle session emits a new line; rewriting identical content emits none', async (t) => {
  const home = await makeHome({ x_00000001: entryOf('x_00000001') });
  const lastPath = path.join(home, 'runs', 'x_00000001', 'last.json');
  await makeSession(home, 'x_00000001', { state: { ...EXITED_STATE, sessionId: 'x_00000001' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  const afterSync = w.lines.length;
  const next = { ...EXITED_LAST(T(2)) };
  await writeFile(lastPath, JSON.stringify(next));
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000001' && o.session.lastEndedAt === T(2));
  const afterChange = w.lines.length;
  await writeFile(lastPath, JSON.stringify(next)); // identical content written again: the fingerprint changed, the snapshot did not
  await sleep(400); // give it a few polling rounds
  assert.equal(w.lines.length, afterChange); // no new line
  assert.ok(afterChange > afterSync);
});

// ---------- running sessions ----------

const runningSession = (home, id, extraEvents = []) =>
  makeSession(home, id, {
    lock: { pid: process.pid }, // a live pid: the test process itself
    state: { sessionId: id, pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    events: [SEND, delta('line one'), ...extraEvents],
  });

test('watch --json: appending events to a running session emits a new snapshot with a changed reply', async (t) => {
  const home = await makeHome({ x_00000002: entryOf('x_00000002') });
  const eventsPath = path.join(home, 'runs', 'x_00000002', 'events.jsonl');
  await runningSession(home, 'x_00000002');
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000002' && JSON.stringify(o.session.reply) === JSON.stringify(['line one']));
  await appendFile(eventsPath, `${JSON.stringify(delta('line two'))}\n`);
  await w.waitForLine(
    (o) => o?.type === 'session' && o.session.id === 'x_00000002' && JSON.stringify(o.session.reply) === JSON.stringify(['line one', 'line two']),
  );
});

test('watch --json: three writes within one debounce window produce one or two lines for the same session, the last line the newest', async (t) => {
  const home = await makeHome({ x_00000003: entryOf('x_00000003') });
  const eventsPath = path.join(home, 'runs', 'x_00000003', 'events.jsonl');
  await runningSession(home, 'x_00000003');
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000003'); // the first-round line
  const baseline = w.lines.length;
  for (const text of ['quick1', 'quick2', 'quick3']) {
    await appendFile(eventsPath, `${JSON.stringify(delta(text))}\n`);
    await sleep(40); // three writes inside the 150ms debounce window
  }
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000003' && o.session.reply.at(-1) === 'quick3');
  await sleep(300); // wait for any output that has not come due yet
  const burst = w.lines.slice(baseline).filter((l) => l.includes('"x_00000003"'));
  assert.ok(burst.length >= 1 && burst.length <= 2, `debounce failed: ${burst.length} lines came out`);
  assert.equal(JSON.parse(burst.at(-1)).session.reply.at(-1), 'quick3'); // the last line carries the newest content
});

// ---------- registry additions and removals ----------

test('watch --json: removing a session from the registry emits removed; adding one emits its snapshot', async (t) => {
  const home = await makeHome({ x_00000004: entryOf('x_00000004'), x_00000005: entryOf('x_00000005') });
  await makeSession(home, 'x_00000004', { state: { ...EXITED_STATE, sessionId: 'x_00000004' }, last: EXITED_LAST(T(1)) });
  await makeSession(home, 'x_00000005', { state: { ...EXITED_STATE, sessionId: 'x_00000005' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  await writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: { x_00000004: entryOf('x_00000004') } }));
  await w.waitForLine((o) => o?.type === 'removed' && o.id === 'x_00000005');
  await makeSession(home, 'x_00000006', { state: { ...EXITED_STATE, sessionId: 'x_00000006' }, last: EXITED_LAST(T(1)) });
  await writeFile(
    path.join(home, 'sessions.json'),
    JSON.stringify({ sessions: { x_00000004: entryOf('x_00000004'), x_00000006: entryOf('x_00000006') } }),
  );
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000006');
});

// ---------- stale ----------

test('watch --json: state says running while the lock holds an exited pid → phase stale', async (t) => {
  const home = await makeHome({ x_00000007: entryOf('x_00000007') });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise((resolve) => dead.once('exit', resolve)); // wait for a clean exit first, so the pid is truly dead
  await makeSession(home, 'x_00000007', {
    lock: { pid: dead.pid },
    state: { sessionId: 'x_00000007', pid: dead.pid, phase: 'running', startedAt: T(0), updatedAt: T(2), current: null },
  });
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000007' && o.session.phase === 'stale');
});

// ---------- errors and exiting ----------

test('watch --json: a broken registry JSON first goes to stderr without exiting, and after staying broken for about 10 rounds the process exits 1', async (t) => {
  const home = await makeHome({ x_00000001: entryOf('x_00000001') });
  await makeSession(home, 'x_00000001', { state: { ...EXITED_STATE, sessionId: 'x_00000001' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  await writeFile(path.join(home, 'sessions.json'), '{broken');
  await waitFor(() => (w.stderrLines.some((l) => l.startsWith('watch:')) ? w.stderrLines : undefined));
  const early = await withinTimeout(w.exited, 250, 'alive');
  assert.equal(early, 'alive'); // the first round reading broken JSON does not exit
  const code = await withinTimeout(w.exited, 8000, 'timeout');
  assert.equal(code, 1); // it stays broken: after 10 rounds the process exits 1
});

test('watch --json: the registry is broken at startup → no synced is emitted and the process exits 1', async (t) => {
  const home = await makeHome();
  await writeFile(path.join(home, 'sessions.json'), '{broken');
  const w = startWatch(home);
  const code = await withinTimeout(w.exited, 8000, 'timeout');
  assert.equal(code, 1);
  assert.equal(w.lines.some((l) => l.includes('"synced"')), false); // the first round never read cleanly: synced is never emitted
});

test('watch --json: a change triggered after the read end is closed makes the process exit 0 (EPIPE)', async (t) => {
  const home = await makeHome({ x_00000001: entryOf('x_00000001') });
  const lastPath = path.join(home, 'runs', 'x_00000001', 'last.json');
  await makeSession(home, 'x_00000001', { state: { ...EXITED_STATE, sessionId: 'x_00000001' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  w.child.stdout.destroy();
  await writeFile(lastPath, JSON.stringify(EXITED_LAST(T(3)))); // trigger a change, writing into the broken pipe
  const code = await withinTimeout(w.exited, 5000, 'timeout');
  assert.equal(code, 0);
});

// ---------- snapshot content ----------

test('watch --json: a session that ends while running keeps the reply lines computed from the events', async (t) => {
  const home = await makeHome({ x_00000008: entryOf('x_00000008') });
  const dir = path.join(home, 'runs', 'x_00000008');
  await runningSession(home, 'x_00000008');
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'synced');
  await appendFile(path.join(dir, 'events.jsonl'), `${JSON.stringify(delta('line two'))}\n`);
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000008' && o.session.reply.at(-1) === 'line two');
  // the turn ends: state flips to exited and last.json is written — its lastText differs from the events' reply
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({ sessionId: 'x_00000008', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null }));
  await writeFile(path.join(dir, 'last.json'), JSON.stringify({ outcome: 'done', lastText: 'the tail joined into one', startedAt: T(0), endedAt: T(2), task: null }));
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000008' && o.session.phase === 'exited');
  const finalLine = w.lines.filter((l) => l.includes('"x_00000008"')).at(-1);
  const finalSnap = JSON.parse(finalLine).session;
  assert.deepEqual(finalSnap.reply, ['line one', 'line two']); // the events' reply is kept, no fallback to lastText
  assert.equal(finalSnap.lastEndOutcome, 'done'); // a SPEC-added field: the ending outcome
});

test('watch --json: a session with a pending.json snapshots as phase pending', async (t) => {
  const home = await makeHome({ x_00000009: entryOf('x_00000009') });
  await makeSession(home, 'x_00000009', {
    lock: { pid: process.pid },
    state: { sessionId: 'x_00000009', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: { kind: 'permission', requestId: 'req_1', at: T(1), stage: 'hard', why: 'out of bounds', toolName: 'Write', input: { file_path: 'x' }, reason: 'has side effects', options: [] },
  });
  const w = startWatch(home);
  await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_00000009' && o.session.phase === 'pending');
});

test('watch --json: hello.repo equals the repo in a same-repo session snapshot (a real git repo)', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-watch-repo-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  const repoReal = realpathSync(repo);
  const home = await makeHome({ x_0000000a: { id: 'x_0000000a', sessionId: null, title: 't', cwd: repoReal } });
  await makeSession(home, 'x_0000000a', { state: { ...EXITED_STATE, sessionId: 'x_0000000a' }, last: EXITED_LAST(T(1)) });
  const w = startWatch(home, { cwd: repoReal });
  const hello = await w.waitForLine((o) => o?.type === 'hello');
  const snap = await w.waitForLine((o) => o?.type === 'session' && o.session.id === 'x_0000000a');
  assert.equal(hello.obj.repo, repoReal);
  assert.equal(snap.obj.session.repo, repoReal); // the session's owning repo matches hello's standard (both real paths)
});

// ---------- human-readable output ----------

test('watch without --json: a new line appears only when the human-readable text changes, and never contains JSON', async (t) => {
  const home = await makeHome({ x_00000001: entryOf('x_00000001') });
  const dir = path.join(home, 'runs', 'x_00000001');
  await makeSession(home, 'x_00000001', {}); // no state files at all: the first round is "idle"
  const w = startWatch(home, { json: false });
  const first = await w.waitForLine((o, line) => line.startsWith('x_00000001'));
  assert.ok(first.line.includes('idle'), `the first round should be idle: ${first.line}`);
  // the phase moves from idle to exited: the human-readable text really changed, so a new line is mandatory
  await makeSession(home, 'x_00000001', {
    state: { ...EXITED_STATE, sessionId: 'x_00000001' },
    last: EXITED_LAST(T(1)),
  });
  const next = await w.waitForLine((o, line) => line.startsWith('x_00000001') && line.includes('ended'));
  assert.notEqual(next.line, first.line);
  assert.ok(w.lines.every((l) => !l.trimStart().startsWith('{')), 'human-readable mode must not emit JSON lines');
  assert.ok(w.lines.every((l) => !l.includes('"type"')));
});
