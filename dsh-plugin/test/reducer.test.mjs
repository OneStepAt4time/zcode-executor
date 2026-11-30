// Tests for the client state reducer (src/client/reducer.ts): watch line events
// (hello/session/synced/removed) and connection events go into { table, baseline, synced } and
// produce the next state. Semantics correspond to the toast-free version of zcode-executor CC
// mod hooks/view.mjs applyLine (no toasts, no status-line math; link state is driven by
// connection events instead). Line shape provenance: zcode-executor PRD section 4 watch part;
// the sample lines come from the first round of real-machine `node bin/zcode-executor watch
// --json` output on 2026-10-07 (hello → session×N → synced, fields per its
// lib/snapshot.mjs:242-260); the pending and off-peak snapshot shapes come from
// lib/snapshot.mjs:205-206 and 219-230.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, emptyState } from '../src/client/reducer.ts';
import { headOf, cornerOf, sectionsOf, outcomeOf } from '../src/client/view.ts';

const NOW = Date.parse('2026-10-02T12:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
// Real-machine snapshot shape (same snap as test/view.test.mjs; field table PRD section 4 and its lib/snapshot.mjs:242-260)
const snap = (over) => ({
  id: 'x_00000001',
  sessionId: 'sess_2b195e9f-4a10-40d1-bb00-3f5278864ef2',
  title: 'T1',
  cwd: '/wt/app',
  lastOutcome: null,
  repo: '/repo/app',
  phase: 'idle',
  task: null,
  since: null,
  lastEndOutcome: null,
  lastEndedAt: null,
  reply: [],
  replyMarkdown: null,
  activeTool: null,
  recentTools: [],
  pendingDetail: null,
  offpeakQueue: null,
  ...over,
});
const sessionLine = (over) => ({ type: 'session', session: snap(over) });

test('hello resets: baseline cleared, back to unsynced; the old table is kept until synced swaps it wholesale', () => {
  const state = { table: { old: snap({ id: 'old' }) }, baseline: { stale: snap({ id: 'stale' }) }, synced: true };
  const next = applyEvent(state, { type: 'hello', repo: null });
  assert.equal(next.synced, false);
  assert.deepEqual(next.baseline, {});
  assert.deepEqual(Object.keys(next.table), ['old']); // the pane keeps showing old data while disconnected (same semantics as the CC mod)
});

test('while unsynced, session only enters the baseline and removed only deletes from it; the official table is untouched', () => {
  let state = emptyState();
  state = applyEvent(state, { type: 'hello', repo: null });
  state = applyEvent(state, sessionLine({ id: 'a', phase: 'pending', pendingDetail: { kind: 'question', questionTexts: ['x'] } }));
  state = applyEvent(state, sessionLine({ id: 'b', phase: 'running' }));
  assert.deepEqual(Object.keys(state.baseline).sort(), ['a', 'b']);
  assert.deepEqual(state.table, {});
  state = applyEvent(state, { type: 'removed', id: 'b' }); // sessions that vanish before synced are not carried into the pane
  assert.deepEqual(Object.keys(state.baseline), ['a']);
});

test('synced swaps the baseline in as the official table, clears the baseline and marks synced', () => {
  let state = emptyState();
  state = applyEvent(state, { type: 'hello', repo: '/repo/app' });
  state = applyEvent(state, sessionLine({ id: 'a', phase: 'running' }));
  state = applyEvent(state, sessionLine({ id: 'b', phase: 'idle' }));
  state = applyEvent(state, { type: 'synced' });
  assert.equal(state.synced, true);
  assert.deepEqual(Object.keys(state.table).sort(), ['a', 'b']); // the pre-hello content is wholesale-replaced by the new baseline
  assert.deepEqual(state.baseline, {});
});

test('while synced, session enters the table and removed deletes from it', () => {
  let state = emptyState();
  state = applyEvent(state, { type: 'hello', repo: null });
  state = applyEvent(state, sessionLine({ id: 'a', phase: 'running' }));
  state = applyEvent(state, { type: 'synced' });
  state = applyEvent(state, sessionLine({ id: 'a', phase: 'pending', pendingDetail: { kind: 'permission', toolName: 'Bash' } }));
  assert.equal(state.table.a.phase, 'pending'); // a line with the same id overwrites wholesale
  state = applyEvent(state, sessionLine({ id: 'c', phase: 'exited', lastOutcome: 'done' }));
  assert.deepEqual(Object.keys(state.table).sort(), ['a', 'c']);
  state = applyEvent(state, { type: 'removed', id: 'a' });
  assert.deepEqual(Object.keys(state.table), ['c']);
});

test('connection events: down/starting return to unsynced with later lines only entering the baseline; live/failed leave sync state alone', () => {
  let state = emptyState();
  state = applyEvent(state, { type: 'hello', repo: null });
  state = applyEvent(state, sessionLine({ id: 'a', phase: 'running' }));
  state = applyEvent(state, { type: 'synced' });
  state = applyEvent(state, { type: 'connection', link: 'down' });
  assert.equal(state.synced, false);
  assert.deepEqual(Object.keys(state.table), ['a']); // a disconnection does not clear the pane
  state = applyEvent(state, sessionLine({ id: 'b', phase: 'running' }));
  assert.deepEqual(Object.keys(state.baseline), ['b']); // later lines only enter the baseline
  assert.deepEqual(Object.keys(state.table), ['a']);
  state = applyEvent(state, { type: 'connection', link: 'starting' });
  assert.equal(state.synced, false);
  state = applyEvent(state, { type: 'connection', link: 'live' });
  state = applyEvent(state, { type: 'connection', link: 'failed' });
  assert.equal(state.synced, false); // neither live nor failed flips unsynced to synced; wait for the synced line
  // in the synced state, live/failed do not interrupt sync either
  let live = emptyState();
  live = applyEvent(live, { type: 'synced' });
  assert.equal(applyEvent(live, { type: 'connection', link: 'live' }).synced, true);
});

test('repeated lines are idempotent: sending the same session line twice equals once; removing an already-removed id changes nothing', () => {
  let once = emptyState();
  once = applyEvent(once, { type: 'synced' });
  const line = sessionLine({ id: 'a', phase: 'running', since: ago(1) });
  once = applyEvent(once, line);
  let twice = applyEvent(once, line);
  assert.deepEqual(twice, once);
  const removedOnce = applyEvent(once, { type: 'removed', id: 'a' });
  assert.deepEqual(applyEvent(removedOnce, { type: 'removed', id: 'a' }), removedOnce);
});

test('tolerance: lines without session/id or with an unknown type return as-is; snapshots with missing fields still enter the table', () => {
  const state = emptyState();
  const before = { table: { a: snap({ id: 'a' }) }, baseline: { b: snap({ id: 'b' }) }, synced: true };
  for (const bad of [
    { type: 'session' }, // no session
    { type: 'session', session: {} }, // snapshot without id
    { type: 'session', session: null },
    { type: 'removed' }, // no id
    { type: 'removed', id: '' },
    { type: 'never-seen' }, // an unknown type token fed as data
    null,
  ]) {
    assert.deepEqual(applyEvent(before, bad), before, JSON.stringify(bad));
  }
  assert.deepEqual(applyEvent(state, null), state);
  // old CLIs lack replyMarkdown / reply / recentTools and so on (SPEC user story 24): they still enter the table
  let live = emptyState();
  live = applyEvent(live, { type: 'synced' });
  const sparse = applyEvent(live, { type: 'session', session: { id: 'x_sparse', phase: 'running' } });
  assert.equal(sparse.table.x_sparse.id, 'x_sparse');
  assert.equal(sparse.table.x_sparse.replyMarkdown, undefined);
});

test('pure function: neither the input state nor the event object is mutated', () => {
  const deepFreeze = (v) => {
    if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) deepFreeze(v[k]);
    return Object.freeze(v);
  };
  const state = deepFreeze({ table: { a: snap({ id: 'a', phase: 'running' }) }, baseline: {}, synced: true });
  const event = deepFreeze(sessionLine({ id: 'a', phase: 'pending', pendingDetail: { kind: 'permission', toolName: 'Bash' } }));
  const next = applyEvent(state, event);
  assert.equal(next.synced, true);
  assert.equal(next.table.a.phase, 'pending');
  assert.equal(state.table.a.phase, 'running'); // the input was not mutated
  assert.deepEqual(Object.keys(next.table), ['a']);
});

// Acceptance spot-check (tasks/todo.md Task 2 Verification): the hand-made sample data of
// mockup/pane.html is fed through the reducer and the sectioning must match the sample. The
// sample's session composition is given by the header counts at pane.html:380-382 (pending 1 /
// running 2 / ended 6) and the cards at 404-467 (pending approval Bash waited 3 minutes, running
// ran 6 minutes, off-peak queued #2 queued 12 minutes, the just-ended done card plus ended rows).
test('mockup sample spot-check: the line stream through the reducer sections, titles and corner durations match the mockup', () => {
  const repo = '/Volumes/MacData/projects/zcode-executor';
  const pending = { id: 'x_9f31c2a0', title: 'T4-board', task: 'tasks/T4-board.md', phase: 'pending', since: ago(3), repo,
    pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'rm -rf node_modules && npm ci',
      reason: 'Contains a delete, so the slow review escalates to a human: any write or delete outside the execution worktree always goes to a human.' } };
  const running = { id: 'x_a1b2c3d4', title: 'T2-auth-flow', task: 'tasks/T2-auth.md', phase: 'running', since: ago(6), repo,
    replyMarkdown: 'Found the session-expiry problem:\n\n`refresh()` does not retry after a 401, so the token is cut off.',
    activeTool: { toolName: 'Edit', summary: 'src/auth/session.ts' },
    recentTools: [
      { toolName: 'Bash', summary: 'npm test -- --runInBand', ok: true },
      { toolName: 'Edit', summary: 'src/auth/session.ts', ok: true },
      { toolName: 'Read', summary: 'docs/SPEC.md', ok: true },
      { toolName: 'Bash', summary: 'npm run lint', ok: false },
    ] };
  const queued = { id: 'x_77aa01ff', title: 'T5-rename', task: 'tasks/T5-rename.md', phase: 'running', since: ago(12), repo,
    offpeakQueue: { phase: 'queued', position: 2 } };
  const doneCard = { id: 'x_4e0b19cc', title: 'T1-api-client', task: 'tasks/T1-api.md', phase: 'exited', lastOutcome: 'done', since: ago(2), repo,
    reply: ['The client wrapper is done, all four endpoints have test coverage, npm test 41 cases all green.'] };
  // The five ended rows follow mockup/pane.html:494-520 (pane clock 14:32:08, each row's time
  // converted to minutes relative to NOW): Timed out T0-probe 14:02 / Failed T3-flaky-test 13:44 /
  // Cancelled T6-bench (repo zeta-base) 12:51 / Idle T9-scratch 11:20 / Exited (no title, the row
  // shows the local id) x_5f0d21ab 09:03.
  // T0-probe was originally 30 minutes; after the card window widened to 30 minutes on
  // 2026-10-07 it fell inside the window and became a card, so it was moved to 40 minutes to stay
  // a "row"; the rest are untouched. The real since shape is in zcode-executor lib/snapshot.mjs
  // sinceOf:183-187: exited/idle also get last.endedAt.
  const endedRows = [
    { id: 'x_11aaaaaa', title: 'T0-probe', phase: 'exited', lastOutcome: 'timeout', since: ago(40), repo },
    { id: 'x_22bbbbbb', title: 'T3-flaky-test', phase: 'exited', lastOutcome: 'failed', since: ago(48), repo },
    { id: 'x_33cccccc', title: 'T6-bench', phase: 'exited', lastOutcome: 'cancelled', since: ago(101), repo: '/Volumes/MacData/projects/zeta-base' },
    { id: 'x_44dddddd', title: 'T9-scratch', phase: 'idle', since: ago(192), repo },
    { id: 'x_5f0d21ab', title: '', phase: 'exited', lastOutcome: null, since: ago(329), repo },
  ];
  let state = emptyState();
  state = applyEvent(state, { type: 'hello', repo: null }); // the plugin spawns from the user home directory, so the scope repo is null (SPEC server half)
  for (const s of [pending, running, queued, doneCard, ...endedRows]) state = applyEvent(state, { type: 'session', session: s });
  state = applyEvent(state, { type: 'synced' });
  const s = sectionsOf(Object.values(state.table), NOW);
  assert.deepEqual(s.counts, { todo: 1, doing: 2, done: 6 }); // the mockup's header counts
  assert.deepEqual(s.todo.map((x) => x.id), ['x_9f31c2a0']);
  assert.deepEqual(s.doing.map((x) => x.id), ['x_a1b2c3d4', 'x_77aa01ff']); // newest first
  assert.deepEqual(s.recent.map((x) => x.id), ['x_4e0b19cc']); // a done outcome within the 30-minute window becomes a card (the only recent enough fixture)
  assert.equal(headOf(s.todo[0]).label, 'Pending: approval request (Bash)'); // pane.html:407
  assert.equal(headOf(s.doing[0]).label, 'Running');
  assert.equal(headOf(s.doing[1]).label, 'Off-peak queued (#2)'); // pane.html:463
  assert.equal(cornerOf(s.todo[0], NOW), 'Waited 3 min');
  assert.equal(cornerOf(s.doing[0], NOW), 'Running 6 min');
  assert.equal(cornerOf(s.doing[1], NOW), 'Queued 12 min');
  // Ended rows: 1 recent card + 5 rows = 6 entries, but sectionsOf's 5-entry cap (view.ts
  // DONE_LIMIT, same semantics as zcode-executor test/view.test.mjs:66) squeezes out the oldest
  // exited row (x_5f0d21ab, 09:03)
  assert.deepEqual(s.rows.map((x) => x.id), ['x_11aaaaaa', 'x_22bbbbbb', 'x_33cccccc', 'x_44dddddd']);
  assert.equal(outcomeOf(s.rows[0]).label, 'Timed out'); // pane.html:497
  assert.equal(outcomeOf(endedRows[4]).label, 'Exited'); // an exited with no outcome record (pane.html:517); the row is squeezed out by the cap, the copy is unit-tested against the fixture
});
