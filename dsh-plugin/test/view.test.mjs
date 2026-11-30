// Tests for the client pure-logic view functions (src/client/view.ts): filtering, the three
// sections, copy text, fold decisions. Snapshot shape matches watch --json (zcode-executor PRD
// section 4; field table in its lib/snapshot.mjs return value). Cases are adapted from
// zcode-executor's test/view.test.mjs, covering only the eight functions this plugin carried in;
// the sample snapshot values follow that precedent and the hand-made samples in mockup/pane.html.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cornerOf,
  elapsed,
  filterByRepo,
  headOf,
  outcomeOf,
  plainLine,
  replyFold,
  sectionsOf,
} from '../src/client/view.ts';

const NOW = Date.parse('2026-10-02T12:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
// Real-machine snapshot shape (a session line from the first round of `node bin/zcode-executor
// watch --json` in the zcode-executor repo on 2026-10-07, with the long reply trimmed; field
// table PRD section 4 watch part and its lib/snapshot.mjs:242-260).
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

test('filtering: only sessions with the same repo are kept, sessions with a null repo are hidden; querying all (repo null) keeps everything', () => {
  const list = [snap({ id: 'a', repo: '/repo/app' }), snap({ id: 'b', repo: '/repo/other' }), snap({ id: 'c', repo: null })];
  assert.deepEqual(filterByRepo(list, '/repo/app').map((s) => s.id), ['a']);
  assert.deepEqual(filterByRepo(list, null).map((s) => s.id), ['a', 'b', 'c']);
});

test('three-section classification and ordering: pending and interrupted go to todo, running includes off-peak queueing, ended sorts newest first and keeps only 5', () => {
  const list = [
    snap({ id: 'p', phase: 'pending', since: ago(3) }),
    snap({ id: 's', phase: 'stale', since: ago(30) }),
    snap({ id: 'r', phase: 'running', since: ago(12) }),
    snap({ id: 'q', phase: 'running', since: ago(40), offpeakQueue: { phase: 'queued', position: 3 } }),
    snap({ id: 'e1', phase: 'exited', lastOutcome: 'done', since: ago(2) }),
    snap({ id: 'e2', phase: 'exited', lastOutcome: 'failed', since: ago(90) }),
    snap({ id: 'e3', phase: 'idle', since: null }),
    snap({ id: 'e4', phase: 'exited', lastOutcome: 'cancelled', since: ago(200) }),
    snap({ id: 'e5', phase: 'exited', lastOutcome: 'timeout', since: ago(300) }),
    snap({ id: 'e6', phase: 'exited', lastOutcome: 'done', since: ago(400) }),
  ];
  const s = sectionsOf(list, NOW);
  assert.deepEqual(s.todo.map((x) => x.id), ['p', 's']);
  assert.deepEqual(s.doing.map((x) => x.id), ['r', 'q']);
  assert.deepEqual(s.recent.map((x) => x.id), ['e1']); // ended within 30 minutes becomes a card (spec changed by user request on 2026-10-07; was 10 minutes)
  assert.deepEqual(s.rows.map((x) => x.id), ['e2', 'e4', 'e5', 'e6']); // e3 without since sorts last and is squeezed out by the 5-item cap
  assert.deepEqual(s.counts, { todo: 2, doing: 2, done: 6 }); // counts.done is the total, not subject to the 5-item cap
});

test("sectionsOf's limit parameter: passing 20 shows all 6 ended sessions, the default still keeps 5", () => {
  // The pane (Task 5) widened the "ended" cap from the CC mod's 5 to 20: limit is an optional
  // third parameter, and the default behavior is unchanged verbatim when omitted (see the
  // "keeps only 5" case above for the same shape).
  const ended = Array.from({ length: 6 }, (_, i) =>
    snap({ id: `e${i}`, phase: 'exited', lastOutcome: 'done', since: ago(20 + i) }));
  const kept = sectionsOf(ended, NOW);
  assert.equal(kept.recent.length + kept.rows.length, 5);
  const wide = sectionsOf(ended, NOW, 20);
  assert.equal(wide.recent.length + wide.rows.length, 6);
  assert.equal(wide.counts.done, 6);
  // limit only bounds the "ended" section: todo and doing are unaffected
  const doing = snap({ id: 'r', phase: 'running', since: ago(1) });
  assert.deepEqual(sectionsOf([doing], NOW, 0).doing.map((x) => x.id), ['r']);
});

test('a just-ended card stays a card for exactly 30 minutes and shrinks to a row one minute later', () => {
  const ended = snap({ id: 'e', phase: 'exited', lastOutcome: 'done', since: ago(30) });
  assert.equal(sectionsOf([ended], NOW).recent.length, 1);
  assert.equal(sectionsOf([ended], NOW + 60000).rows.length, 1);
});

test('card head copy: approval request, question, interrupted, running, off-peak queued and ready', () => {
  // pendingDetail shape provenance: zcode-executor lib/snapshot.mjs:219-230
  assert.deepEqual(headOf(snap({ phase: 'pending', pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'rm -rf x', reason: '越界' } })),
    { kind: 'glyph', glyph: '⏸', label: 'Pending: approval request (Bash)', color: 'warning' });
  assert.equal(headOf(snap({ phase: 'pending', pendingDetail: { kind: 'question', questionTexts: ['a', 'b'] } })).label, 'Pending: 2 question(s)');
  assert.equal(headOf(snap({ phase: 'stale' })).label, 'Run interrupted');
  assert.deepEqual(headOf(snap({ phase: 'running' })), { kind: 'pulse', label: 'Running', color: 'success' });
  // offpeakQueue shape provenance: zcode-executor lib/snapshot.mjs:205-206
  assert.equal(headOf(snap({ phase: 'running', offpeakQueue: { phase: 'queued', position: 3 } })).label, 'Off-peak queued (#3)');
  assert.equal(headOf(snap({ phase: 'running', offpeakQueue: { phase: 'ready', position: null } })).label, 'Off-peak slot ready, waiting to start');
  assert.equal(headOf(snap({ phase: 'running', offpeakQueue: { phase: 'queued', position: null } })).label, 'Off-peak queued');
});

test('ended outcome copy: each outcome, idle, exited with no outcome record, unknown outcomes passed through as-is', () => {
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'done' })).label, 'Done');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'timeout' })).label, 'Timed out');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'failed' })).label, 'Failed');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'exited' })).label, 'Failed');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'cancelled' })).label, 'Cancelled');
  assert.equal(outcomeOf(snap({ phase: 'idle', lastOutcome: null })).label, 'Idle');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: null })).label, 'Exited');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'weird' })).label, 'weird');
});

test('card corner duration: the wording for running, pending, queued and interrupted; nothing shown without a since or when unparseable', () => {
  assert.equal(cornerOf(snap({ phase: 'running', since: ago(12) }), NOW), 'Running 12 min');
  assert.equal(cornerOf(snap({ phase: 'pending', since: ago(3) }), NOW), 'Waited 3 min');
  assert.equal(cornerOf(snap({ phase: 'running', since: ago(75), offpeakQueue: { phase: 'queued', position: 1 } }), NOW), 'Queued 1 h 15 min');
  assert.equal(cornerOf(snap({ phase: 'stale', since: ago(0) }), NOW), 'under 1 min');
  assert.equal(cornerOf(snap({ phase: 'running', since: null }), NOW), null);
  assert.equal(elapsed('not a timestamp', NOW), null);
});

test('reply fold decision: counted by lines with content, folds only past two lines, and the first two lines when collapsed (CC mod original values; switched back from the earlier one-line spec on the evening of 2026-10-07)', () => {
  // Assertions aligned item by item with CC mod's test/view.test.mjs:267-271 (equivalent rewrite).
  // The reply fixtures below are sample content mimicking real session replies and stay as-is.
  assert.deepEqual(replyFold('一句话就完'), { fold: false, lines: ['一句话就完'] });
  assert.deepEqual(replyFold('## 标题\n\n正文一行\n\n---'), { fold: false, lines: ['标题', '正文一行'] }); // blank lines and separators do not count; two content lines do not fold
  assert.deepEqual(replyFold('…\n\n第一\n第二\n第三'), { fold: true, lines: ['第一', '第二'] });
  assert.deepEqual(replyFold('```js\nconst a = 1;\nconst b = 2;\n```\n结束'), { fold: true, lines: ['const a = 1;', 'const b = 2;'] });
  assert.deepEqual(replyFold(''), { fold: false, lines: [] });
  // an explicit limit argument still takes effect
  assert.deepEqual(replyFold('第一\n第二\n第三', 3), { fold: false, lines: ['第一', '第二', '第三'] });
});

test('the one-line text used when collapsed: only pure typographic markers are stripped, symbols inside content stay; purely typographic lines become empty', () => {
  for (const [raw, want] of [
    ['## 完成情况', '完成情况'], ['**W4 完成**：加了字段', 'W4 完成：加了字段'], ['| 项 | 结果 |', '项 | 结果'],
    ['改了 `__init__.py` 与 `**kwargs`', '改了 `__init__.py` 与 `**kwargs`'], ['Python 的 __name__ 判断', 'Python 的 __name__ 判断'],
    ['**加粗** 与 `**代码里**`', '加粗 与 `**代码里**`'], ['1. 先读任务单', '1. 先读任务单'], ['a | b 两种写法', 'a | b 两种写法'],
    ['#123 已修', '#123 已修'], ['-1 度、->、*重要*、C++', '-1 度、->、*重要*、C++'], ['> 引用的话', '引用的话'], ['- 列表项', '列表项'],
    ['--- 之后的说明', '--- 之后的说明'],
    ['', ''], ['…', ''], ['```js', ''], ['| --- | :-: |', ''], ['---', ''], ['* * *', ''],
  ]) assert.equal(plainLine(raw), want, raw);
});

test('missing-field tolerance: a session without phase enters no section; a pending without pendingDetail names the unknown tool; a missing lastOutcome is treated as null', () => {
  // Old CLI snapshots may lack fields (SPEC user story 24): view functions treat them as "absent" without throwing
  const bare = { id: 'x_bare' };
  const s = sectionsOf([bare], NOW);
  assert.deepEqual(s.todo, []);
  assert.deepEqual(s.doing, []);
  assert.deepEqual(s.recent, []);
  assert.deepEqual(s.rows, []);
  assert.deepEqual(s.counts, { todo: 0, doing: 0, done: 0 });
  assert.equal(headOf(snap({ phase: 'pending' })).label, 'Pending: approval request (unknown tool)');
  assert.equal(outcomeOf({ id: 'x' }).label, 'Exited'); // both phase and lastOutcome missing
  assert.deepEqual(filterByRepo([{ id: 'a' }, snap({ id: 'b' })], '/repo/app').map((x) => x.id), ['b']); // sessions without a repo field are filtered out
  assert.equal(cornerOf({ id: 'x', phase: 'running' }, NOW), null);
});
