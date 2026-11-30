// test/snapshot.test.mjs — cases for the session snapshot and current-turn event readers (SPEC-watch-pane D).
// mkdtemp builds the ZCODE_EXECUTOR_HOME structure (sessions.json + runs/<id>/); functions are called directly,
// no child processes.
// Live pids use the test process itself (process.pid is guaranteed alive); dead pids follow the existing test/ recipe with 999999999;
// times are all ISO 8601 UTC strings (RULES §6) and can be compared as plain strings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, appendFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readLast, readState } from '../lib/runs.mjs';
import { createTurnReader, findTurnStart, snapshotOf } from '../lib/snapshot.mjs';

const dirs = [];
test.after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const T = (n) => `2026-10-02T00:0${n}:00Z`;
const DEAD_PID = 999999999; // same stale recipe as run.test.mjs: a pid that definitely does not exist
// A task path or a summary inside cwd comes back from path.relative in the host platform's separator ("/" on POSIX,
// "\" on Windows): the expectations are assembled with path.join instead of being written as literals
const rel = (...parts) => path.join(...parts);
const mkEntry = (id, cwd, extra = {}) => ({ id, sessionId: null, title: 't', cwd, ...extra });
const telemetry = (n) => ({ type: 'v4/telemetry/event', seq: n, payload: { name: 'tick' } });
const SEND = { type: 'executor.send', at: T(0), text: 'do the work', task: null };
// One completed call: scheduled + started + result lines (verified.md 2026-10-02 shape; success is read from result)
const doneCall = (id, toolName, input) => [
  { type: 'tool.updated', payload: { toolCallId: id, toolName, kind: 'scheduled', input } },
  { type: 'tool.updated', payload: { toolCallId: id, kind: 'started' } },
  { type: 'tool.updated', payload: { toolCallId: id, kind: 'result', result: { success: true } } },
];

async function makeHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-snap-home-'));
  dirs.push(home);
  await writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: {} }));
  return home;
}

/** Builds the files under runs/<id>/; events is an event array (line-per JSON), string values are written verbatim (for bad JSON). */
const SESSION_FILES = { state: 'state.json', last: 'last.json', pending: 'pending.json', offpeak: 'offpeak.json', lock: 'lock', events: 'events.jsonl' };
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

const linesOffset = (lines) => {
  let off = 0;
  for (const l of lines) off += Buffer.byteLength(`${JSON.stringify(l)}\n`);
  return off;
};

// ---------- findTurnStart ----------

test('findTurnStart: no send returns 0, missing file returns 0', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-snap-find-'));
  dirs.push(dir);
  const noSend = path.join(dir, 'no-send.jsonl');
  await writeFile(noSend, [telemetry(1), { type: 'tool.updated', payload: {} }].map((e) => `${JSON.stringify(e)}\n`).join(''));
  assert.equal(findTurnStart(noSend), 0);
  assert.equal(findTurnStart(path.join(dir, 'missing.jsonl')), 0);
});

test('findTurnStart: a send in the middle of the file gives the offset of that line, and it is the last send', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-snap-mid-'));
  dirs.push(dir);
  const file = path.join(dir, 'events.jsonl');
  const lines = [telemetry(1), SEND, { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'x' } }, SEND, telemetry(2)];
  await writeFile(file, lines.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const secondSend = linesOffset(lines.slice(0, 3));
  assert.equal(findTurnStart(file), secondSend);
});

// findTurnStart chops the file backwards from the end in 64KB blocks: first pin down the bytes from the send line
// start to EOF, then pad telemetry lines forward so the send line start sits near the last block boundary.
// tailBase is the skeleton around the boundary; padLen is filled in to be geometrically exact.
function straddleFile(file, distanceToEof) {
  const head = [telemetry(1), SEND, telemetry(2)].map((e) => `${JSON.stringify(e)}\n`).join('');
  const straddle = `${JSON.stringify(SEND)}\n`;
  const closer = `${JSON.stringify({ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ok' } })}\n`;
  const base = JSON.stringify({ type: 'v4/telemetry/event', seq: 9, payload: { pad: '' } });
  const padLen = distanceToEof - Buffer.byteLength(straddle) - Buffer.byteLength(closer) - Buffer.byteLength(base) - 1;
  assert.ok(padLen > 0, 'geometry is wrong: the pad line length came out negative');
  const text = head + straddle + `${JSON.stringify({ type: 'v4/telemetry/event', seq: 9, payload: { pad: 'x'.repeat(padLen) } })}\n` + closer;
  return writeFile(file, text).then(() => Buffer.byteLength(head)); // offset of the send line start
}

test('findTurnStart: the send line start sits 10 bytes before the last block boundary; the marker straddling blocks is still recognized', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-snap-edge-'));
  dirs.push(dir);
  const file = path.join(dir, 'events.jsonl');
  // send line start to EOF = 65536 + 10: the 23-byte marker straddles the boundary of the last two blocks, only its
  // first 10 bytes are inside one block, so it can only be recognized with the cross-block backfill; head also holds
  // one complete send, proving the last one was found
  const sendOffset = await straddleFile(file, 64 * 1024 + 10);
  const size = (await stat(file)).size;
  assert.equal(size - sendOffset, 64 * 1024 + 10); // precondition: geometry is measured from EOF
  assert.equal(findTurnStart(file), sendOffset);
});

test('findTurnStart: the send line start is exactly at the start of the last block (the look-at-previous-byte path)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-snap-edge0-'));
  dirs.push(dir);
  const file = path.join(dir, 'events.jsonl');
  const sendOffset = await straddleFile(file, 64 * 1024);
  const size = (await stat(file)).size;
  assert.equal(size - sendOffset, 64 * 1024); // precondition: the send line start sits exactly on the last block boundary
  assert.equal(findTurnStart(file), sendOffset);
});

// ---------- createTurnReader ----------

test('createTurnReader: the first read starts at the turn start, telemetry lines stay out of events, the send stays at the beginning', async (t) => {
  const home = await makeHome();
  const file = path.join(home, 'runs', 'x_00000001', 'events.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      telemetry(1),
      { type: 'tool.updated', payload: { toolCallId: 'old', toolName: 'Bash', kind: 'scheduled' } },
      SEND,
      { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'here' } },
      { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Write', kind: 'scheduled', inputOmitted: true } },
      telemetry(2),
    ]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(''),
  );
  const first = createTurnReader(file).read();
  assert.equal(first.changed, true);
  assert.deepEqual(first.events.map((e) => e.type), ['executor.send', 'model.streaming', 'tool.updated']);
  assert.equal(first.events[0].at, T(0)); // the send itself is kept; downstream uses turnEvents for what follows it
});

test('createTurnReader: after appending, the second read only reads the new lines; events are cumulative', async (t) => {
  const home = await makeHome();
  const file = path.join(home, 'events.jsonl');
  await writeFile(file, [SEND, { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'a' } }]
    .map((e) => `${JSON.stringify(e)}\n`)
    .join(''));
  const reader = createTurnReader(file);
  const first = reader.read();
  assert.equal(first.events.length, 2);
  await appendFile(
    file,
    [
      { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Bash', kind: 'result', result: { success: true } } },
      telemetry(9),
    ]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(''),
  );
  const second = reader.read();
  assert.equal(second.changed, true);
  assert.deepEqual(second.events.map((e) => e.type), ['executor.send', 'model.streaming', 'tool.updated']);
  assert.equal(second.events.length, 3); // telemetry lines filtered out; the tool result is the new arrival
});

test('createTurnReader: a new executor.send clears the accumulation and starts over', async (t) => {
  const home = await makeHome();
  const file = path.join(home, 'events.jsonl');
  await writeFile(file, [SEND, { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'old turn' } }]
    .map((e) => `${JSON.stringify(e)}\n`)
    .join(''));
  const reader = createTurnReader(file);
  reader.read();
  const send2 = { type: 'executor.send', at: T(5), text: 'new turn' };
  await appendFile(
    file,
    [send2, { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: 'new' } }]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(''),
  );
  const next = reader.read();
  assert.equal(next.changed, true);
  assert.deepEqual(next.events.map((e) => e.type), ['executor.send', 'model.streaming']); // the old turn is fully cleared
  assert.equal(next.events[0].at, T(5));
  assert.equal(next.events[0].text, 'new turn');
});

test('createTurnReader: a partial line waits for the next read; bad lines are skipped and never enter events', async (t) => {
  const home = await makeHome();
  const file = path.join(home, 'events.jsonl');
  await writeFile(file, `${JSON.stringify(SEND)}\n`);
  const reader = createTurnReader(file);
  reader.read();
  // One complete line + one line containing the marker but bad JSON + one partial line
  await appendFile(
    file,
    `${JSON.stringify({ type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Read', kind: 'started' } })}\n` +
      '{"type":"tool.updated","payload":\n' +
      '{"type":"model.streaming","payload":{"kind":"text_de',
  );
  const second = reader.read();
  assert.equal(second.changed, true);
  assert.deepEqual(second.events.map((e) => e.type ?? e.payload?.kind), ['executor.send', 'tool.updated']); // bad line gone, partial not in
  await appendFile(file, `lta","delta":"completed"}}\n${JSON.stringify({ type: 'tool.updated', payload: { toolCallId: 't2', toolName: 'Grep', kind: 'scheduled' } })}\n`);
  const third = reader.read();
  assert.equal(third.changed, true);
  const kinds = third.events.filter((e) => e.type === 'model.streaming').map((e) => e.payload.kind);
  assert.deepEqual(kinds, ['text_delta']); // last read's partial line completed and read this time
  assert.equal(third.events.at(-1).payload.toolCallId, 't2');
});

test('createTurnReader: a wholesale replacement by a shorter file clears the accumulation; old events do not linger', async (t) => {
  const home = await makeHome();
  const file = path.join(home, 'events.jsonl');
  await writeFile(
    file,
    [SEND, { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'old' } }]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(''),
  );
  const reader = createTurnReader(file);
  assert.equal(reader.read().events.length, 2);
  // Wholesale replace with a shorter file that has no send: offset and accumulated events must reset
  await writeFile(file, `${JSON.stringify({ type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: 'new' } })}\n`);
  const next = reader.read();
  assert.equal(next.changed, true);
  assert.deepEqual(next.events.map((e) => e.payload.delta), ['new']); // the old turn's send and delta are both gone
});

// ---------- snapshotOf ----------

test('snapshotOf: running gives reply/activeTool/recentTools/task, since takes current.startedAt', async (t) => {
  const home = await makeHome();
  const cwd = home; // phaseOf only looks at runs/<id>/; cwd can be anything, the path summary is relative to it
  const runsDir = await makeSession(home, 'x_00000001', {
    lock: { pid: process.pid },
    state: {
      sessionId: 'sess_1',
      pid: process.pid, // live pid: the test process itself
      phase: 'running',
      startedAt: T(0),
      updatedAt: T(0),
      // The real app stores the absolute task file path after path.resolve
      current: { text: 'redo the board', task: path.join(cwd, 'docs/tasks/t.md'), startedAt: T(1) },
    },
    events: [
      SEND,
      { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'line one\n\nline two\n' } },
      ...doneCall('c1', 'Write', { file_path: path.join(cwd, 'src/a.mjs') }),
      ...['r1', 'r2', 'r3', 'r4', 'r5'].flatMap((id, i) => doneCall(id, 'Read', { file_path: path.join(cwd, `docs/r${i + 1}.md`) })),
      { type: 'tool.updated', payload: { toolCallId: 'c2', toolName: 'Bash', kind: 'started', input: { command: 'npm test\nls' } } },
    ],
  });
  const { events } = createTurnReader(path.join(runsDir, 'events.jsonl')).read();
  const snap = snapshotOf({
    home,
    entry: mkEntry('x_00000001', cwd, { sessionId: 'sess_1' }),
    repo: '/repo',
    turnEvents: events,
  });
  assert.equal(snap.phase, 'running');
  assert.equal(snap.repo, '/repo');
  assert.equal(snap.task, rel('docs', 'tasks', 't.md')); // absolute task path made relative to cwd
  assert.deepEqual(snap.reply, ['line one', 'line two']);
  assert.deepEqual(snap.activeTool, { toolName: 'Bash', summary: 'npm test' }); // the last still-running call
  assert.deepEqual(
    snap.recentTools,
    [1, 2, 3, 4, 5].map((n) => ({ toolName: 'Read', summary: rel('docs', `r${n}.md`), ok: true })),
  ); // of 6 completed only the last 5 stay (Write c1 is dropped), newest last
  assert.equal(snap.since, T(1)); // current.startedAt wins over state.startedAt
  assert.equal(snap.lastEndedAt, null);
  assert.equal(snap.lastEndOutcome, null); // no last.json yet: end result is null
  assert.equal(snap.offpeakQueue, null);
  assert.equal(snap.pendingDetail, null);
});

test('snapshotOf: a pending approval gives pendingDetail and since=pending.at, the summary is relative to cwd', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000002', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_2', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: {
      kind: 'permission',
      requestId: 'req_1',
      at: T(3),
      stage: 'hard',
      why: 'out of bounds',
      toolName: 'Write',
      input: { file_path: path.join(home, 'src/b.mjs') },
      reason: 'side effects',
      options: [],
    },
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_00000002', home), repo: null, turnEvents: null });
  assert.equal(snap.phase, 'pending');
  assert.equal(snap.since, T(3));
  assert.deepEqual(snap.pendingDetail, { kind: 'permission', toolName: 'Write', summary: rel('src', 'b.mjs'), reason: 'side effects' });
});

test('snapshotOf: a pending question takes the question field of each item as questionTexts', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000003', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_3', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: {
      kind: 'question',
      requestId: 'req_2',
      at: T(4),
      questions: [{ question: 'Which plan?', options: [{ label: 'quick' }] }, { question: 'Continue?' }],
    },
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_00000003', home), repo: null, turnEvents: null });
  assert.equal(snap.phase, 'pending');
  assert.deepEqual(snap.pendingDetail, { kind: 'question', questionTexts: ['Which plan?', 'Continue?'] });
  assert.equal(snap.since, T(4));
});

test('snapshotOf: a pending plan approval is projected as a question whose text is the plan (the panes only know permission and question)', async () => {
  const home = await makeHome();
  await makeSession(home, 'x_00000005', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_5', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: { kind: 'plan', requestId: 'req_5', at: T(5), stage: 'pending', why: 'waiting for a human', plan: '1. Add the helper\n2. Use it from send.mjs' },
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_00000005', home), repo: null, turnEvents: null });
  assert.equal(snap.phase, 'pending');
  assert.equal(snap.since, T(5));
  assert.deepEqual(snap.pendingDetail, { kind: 'question', questionTexts: ['1. Add the helper\n2. Use it from send.mjs'] });

  // No plan text from zcode: still a question, with nothing to show for it, never an approval of an unknown tool
  await makeSession(home, 'x_00000006', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_6', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: { kind: 'plan', requestId: 'req_6', at: T(6), stage: 'pending', why: 'waiting for a human', plan: null },
  });
  assert.deepEqual(snapshotOf({ home, entry: mkEntry('x_00000006', home), repo: null, turnEvents: null }).pendingDetail, { kind: 'question', questionTexts: [null] });
});

test('snapshotOf: state says running but the pid is dead → stale, since takes state.updatedAt', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000004', {
    lock: { pid: DEAD_PID }, // phaseOf checks liveness via the pid in lock, not the one in state
    state: { sessionId: 'sess_4', pid: DEAD_PID, phase: 'running', startedAt: T(0), updatedAt: T(2), current: null },
    events: [SEND, { type: 'tool.updated', payload: { toolCallId: 'c1', toolName: 'Bash', kind: 'started', input: { command: 'ls' } } }],
  });
  const { events } = createTurnReader(path.join(home, 'runs', 'x_00000004', 'events.jsonl')).read();
  const snap = snapshotOf({ home, entry: mkEntry('x_00000004', home), repo: null, turnEvents: events });
  assert.equal(snap.phase, 'stale');
  assert.equal(snap.since, T(2));
  assert.equal(snap.activeTool, null); // the turn was interrupted: a call stuck at running still yields no activeTool
  assert.deepEqual(snap.recentTools, []);
});

test('snapshotOf: for exited/idle, since falls back last.endedAt → state.updatedAt → null', async (t) => {
  const home = await makeHome();
  // endedAt not earlier than startedAt: use endedAt
  await makeSession(home, 'x_00000005', {
    state: { sessionId: 'sess_5', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: null, startedAt: T(0), endedAt: T(1), task: 'docs/from-last.md' },
  });
  const done = snapshotOf({ home, entry: mkEntry('x_00000005', home, { lastOutcome: 'done' }), repo: null, turnEvents: null });
  assert.equal(done.phase, 'exited');
  assert.equal(done.since, T(1));
  assert.equal(done.lastEndedAt, T(1));
  assert.equal(done.lastEndOutcome, 'done'); // new row in the SPEC snapshot table: end result follows last.json
  assert.equal(done.lastOutcome, 'done');
  assert.equal(done.task, rel('docs', 'from-last.md')); // without current, take last.task

  // endedAt earlier than startedAt (settling of the previous turn): use state.updatedAt instead
  await makeSession(home, 'x_00000006', {
    state: { sessionId: 'sess_6', pid: DEAD_PID, phase: 'exited', startedAt: T(5), updatedAt: T(6), current: null },
    last: { outcome: 'done', lastText: null, startedAt: T(0), endedAt: T(1), task: null },
  });
  const staleLast = snapshotOf({ home, entry: mkEntry('x_00000006', home), repo: null, turnEvents: null });
  assert.equal(staleLast.since, T(6));

  // idle: no files at all → null
  const bare = snapshotOf({ home, entry: mkEntry('x_00000007', home), repo: null, turnEvents: null });
  assert.equal(bare.phase, 'idle');
  assert.equal(bare.since, null);
  assert.equal(bare.lastEndedAt, null);
  assert.equal(bare.task, null);
});

test('snapshotOf: while queuing off-peak, offpeakQueue is set and since takes the at of the taken event; the ticket id stays out of the snapshot', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000008', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_8', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    offpeak: { phase: 'queued', position: 3, ticketId: 'tk_1', offPeakId: 'op_1', updatedAt: T(0) },
  });
  // taken is written before the send (during ticketing the turn's send is not written yet); here it is passed in
  // directly as caller-provided events; two taken plus one retaken: take the last one's at, retaken also counts
  const taken = (at, position, ticketId) => ({ type: 'executor.offpeak.taken', at, offPeakId: 'op_1', ticketId, position });
  const retaken = { type: 'executor.offpeak.retaken', at: T(3), offPeakId: 'op_1', ticketId: 'tk_9', position: 5 };
  const snap = snapshotOf({ home, entry: mkEntry('x_00000008', home), repo: null, turnEvents: [taken(T(1), 3, 'tk_1'), taken(T(2), 4, 'tk_2'), retaken] });
  assert.equal(snap.phase, 'running');
  assert.deepEqual(snap.offpeakQueue, { phase: 'queued', position: 3 }); // only phase and position (from offpeak.json)
  assert.equal(snap.since, T(3)); // at of the last ticket event (retaken)
  assert.equal(JSON.stringify(snap).includes('tk_'), false); // ticket ids never enter the snapshot
});

test('snapshotOf: off-peak ready gives position null; when done, offpeakQueue is null and since ignores taken', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000009', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_9', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: { text: 'x', task: null, startedAt: T(2) } },
    offpeak: { phase: 'ready', position: null, ticketId: 'tk_2', offPeakId: 'op_2', updatedAt: T(0) },
  });
  const ready = snapshotOf({ home, entry: mkEntry('x_00000009', home), repo: null, turnEvents: null });
  assert.deepEqual(ready.offpeakQueue, { phase: 'ready', position: null });
  assert.equal(ready.since, T(0)); // the queue row has no taken, fall back to state.startedAt (when the ticket became ready the turn had not started; current is empty)

  await makeSession(home, 'x_0000000a', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_a', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: { text: 'x', task: null, startedAt: T(2) } },
    offpeak: { phase: 'done', position: 1, ticketId: 'tk_2', offPeakId: 'op_2', updatedAt: T(0) },
  });
  const taken = { type: 'executor.offpeak.taken', at: T(1), offPeakId: 'op_2', ticketId: 'tk_2', position: 1 };
  const done = snapshotOf({ home, entry: mkEntry('x_0000000a', home), repo: null, turnEvents: [taken] });
  assert.equal(done.offpeakQueue, null);
  assert.equal(done.since, T(2)); // the queue is settled: do not use taken's at
});

test('snapshotOf: with turnEvents null, reply takes the last 800 characters of lastText; blank text gives []', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_0000000b', {
    state: { sessionId: 'sess_b', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: `x${'y'.repeat(900)}`, startedAt: T(0), endedAt: T(1), task: null },
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_0000000b', home), repo: null, turnEvents: null });
  assert.deepEqual(snap.reply, ['y'.repeat(800)]); // only the last 800 characters stay
  assert.deepEqual(snap.activeTool, null);
  assert.deepEqual(snap.recentTools, []);

  await makeSession(home, 'x_0000000c', {
    state: { sessionId: 'sess_c', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: '  \n\t', startedAt: T(0), endedAt: T(1), task: null },
  });
  const blank = snapshotOf({ home, entry: mkEntry('x_0000000c', home), repo: null, turnEvents: null });
  assert.deepEqual(blank.reply, []);

  // lastMessageText (the final reply verbatim, new field) wins over lastText: lastText is the whole-turn join, the
  // pane wants the final reply
  await makeSession(home, 'x_0000000d2', {
    state: { sessionId: 'sess_d2', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: 'Mid-turn talk. Changes done, tests all green.', lastMessageText: 'Changes done, tests all green.', startedAt: T(0), endedAt: T(1), task: null },
  });
  const final = snapshotOf({ home, entry: mkEntry('x_0000000d2', home), repo: null, turnEvents: null });
  assert.deepEqual(final.reply, ['Changes done, tests all green.']);
  assert.equal(final.replyMarkdown, 'Changes done, tests all green.');
});

test('snapshotOf: replyMarkdown takes the last message from turnEvents, lastText when null, empty string when neither', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_00000011', {
    state: { sessionId: 'sess_11', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    events: [
      SEND,
      { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: '# first item' } },
      { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: '## second item\n\nbody' } },
    ],
  });
  const { events } = createTurnReader(path.join(home, 'runs', 'x_00000011', 'events.jsonl')).read();
  const withTurn = snapshotOf({ home, entry: mkEntry('x_00000011', home), repo: null, turnEvents: events });
  assert.equal(withTurn.replyMarkdown, '## second item\n\nbody'); // only the last message verbatim

  await makeSession(home, 'x_00000012', {
    state: { sessionId: 'sess_12', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: '# Heading\n\nclosing words', startedAt: T(0), endedAt: T(1), task: null },
  });
  const fromLast = snapshotOf({ home, entry: mkEntry('x_00000012', home), repo: null, turnEvents: null });
  assert.equal(fromLast.replyMarkdown, '# Heading\n\nclosing words'); // lastText whole block as one message

  const bare = snapshotOf({ home, entry: mkEntry('x_00000013', home), repo: null, turnEvents: null });
  assert.equal(bare.replyMarkdown, ''); // nothing at all
});

test('snapshotOf: with broken JSON in pending.json the snapshot still comes out, pendingDetail is null', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_0000000d', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_d', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: '{broken',
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_0000000d', home), repo: null, turnEvents: null });
  assert.equal(snap.phase, 'pending'); // file present, pid alive: the phase is still decided
  assert.equal(snap.pendingDetail, null); // content unreadable: treated as nothing pending
  assert.equal(snap.since, null); // at is unavailable: treated as nothing pending, no invented time
});

test('snapshotOf: with pending.questions not an array the snapshot still comes out, questionTexts is []', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_0000000e', {
    lock: { pid: process.pid },
    state: { sessionId: 'sess_e', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: null },
    pending: { kind: 'question', requestId: 'req_3', at: T(4), questions: { question: 'this is not an array' } },
  });
  const snap = snapshotOf({ home, entry: mkEntry('x_0000000e', home), repo: null, turnEvents: null });
  assert.equal(snap.phase, 'pending'); // even a bad shape must not blow up the whole snapshot
  assert.deepEqual(snap.pendingDetail, { kind: 'question', questionTexts: [] });
});

test('snapshotOf: with a current delivery, task only recognizes current.task (null for a plain-text delivery); last.task only without one', async (t) => {
  const home = await makeHome();
  await makeSession(home, 'x_0000000f', {
    state: { sessionId: 'sess_f', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: { text: 'a plain text delivery', task: null, startedAt: T(1) } },
    last: { outcome: 'done', lastText: null, startedAt: T(1), endedAt: T(2), task: 'docs/old-turn.md' },
  });
  const noTask = snapshotOf({ home, entry: mkEntry('x_0000000f', home), repo: null, turnEvents: null });
  assert.equal(noTask.task, null); // current exists but this delivery has no task file: no fallback to the previous turn

  await makeSession(home, 'x_00000010', {
    state: { sessionId: 'sess_10', pid: DEAD_PID, phase: 'exited', startedAt: T(0), updatedAt: T(2), current: null },
    last: { outcome: 'done', lastText: null, startedAt: T(1), endedAt: T(2), task: 'docs/old-turn.md' },
  });
  const fromLast = snapshotOf({ home, entry: mkEntry('x_00000010', home), repo: null, turnEvents: null });
  assert.equal(fromLast.task, rel('docs', 'old-turn.md')); // last.task only without a current delivery
});

test('snapshotOf: reading state/last before events in the watch order means a runner finishing the turn in between still avoids "already ended + old reply"', async (t) => {
  const home = await makeHome();
  const id = 'x_00000011';
  const entry = mkEntry(id, home);
  const running = { sessionId: 'sess_11', pid: process.pid, phase: 'running', startedAt: T(0), updatedAt: T(0), current: { text: 'do the work', task: null, startedAt: T(0) } };
  const delta = (text) => ({ type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: text } });
  const runsDir = await makeSession(home, id, { lock: { pid: process.pid }, state: running, events: [SEND, delta('old line\n')] });
  const eventsPath = path.join(runsDir, 'events.jsonl');
  const reader = createTurnReader(eventsPath);
  reader.read(); // the previous round already read the old events

  // This round: first read state and last...
  const state = readState(home, id);
  const last = readLast(home, id);
  // ...the runner finishes the turn at exactly this moment: append the final events → write last.json → update state
  await appendFile(eventsPath, `${JSON.stringify(delta('last line\n'))}\n`);
  await writeFile(path.join(runsDir, 'last.json'), JSON.stringify({ outcome: 'done', lastText: 'old line\nlast line', startedAt: T(0), endedAt: T(3), task: null }));
  await writeFile(path.join(runsDir, 'state.json'), JSON.stringify({ ...running, phase: 'exited', updatedAt: T(3), current: null }));
  // ...then read the events
  const mid = snapshotOf({ home, entry, repo: null, turnEvents: reader.read().events, state, last });
  assert.equal(mid.phase, 'running'); // phase follows the state read first, not overwritten by the exited now on disk
  assert.equal(mid.lastEndedAt, null); // last is likewise the one read first
  assert.equal(mid.since, T(0));
  assert.deepEqual(mid.reply, ['old line', 'last line']); // events newer than state: the reply is already complete

  // The next round reads the ended state: the reply is equally complete
  const next = snapshotOf({ home, entry, repo: null, turnEvents: reader.read().events, state: readState(home, id), last: readLast(home, id) });
  assert.equal(next.phase, 'exited');
  assert.equal(next.lastEndedAt, T(3));
  assert.deepEqual(next.reply, ['old line', 'last line']);

  // Passing explicit null also counts as provided; no rereading from disk
  assert.equal(snapshotOf({ home, entry, repo: null, turnEvents: null, state: null, last: null }).phase, 'idle');
});
