// Pure computation for the watch pane (hooks/view.mjs): filtering, sections, labels, toast decisions, status bar. Snapshot shape same as watch --json (PRD section 4).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_PANEL,
  applyLine,
  cornerOf,
  elapsed,
  filterByRepo,
  headOf,
  outcomeOf,
  repoName,
  plainLine,
  replyFold,
  scopeNote,
  sectionsOf,
  startFailure,
  statusLine,
  toastsFor,
} from '../hooks/view.mjs';

const NOW = Date.parse('2026-10-02T12:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const snap = (over) => ({
  id: 'x_00000001',
  title: 'T1',
  cwd: '/wt/app',
  repo: '/repo/app',
  phase: 'idle',
  lastOutcome: null,
  since: null,
  lastEndedAt: null,
  reply: [],
  activeTool: null,
  recentTools: [],
  pendingDetail: null,
  offpeakQueue: null,
  ...over,
});

test('keeps only sessions of the same owning repo, hides those with no owning repo; keeps all when not in a git repository', () => {
  const list = [snap({ id: 'a', repo: '/repo/app' }), snap({ id: 'b', repo: '/repo/other' }), snap({ id: 'c', repo: null })];
  assert.deepEqual(filterByRepo(list, '/repo/app').map((s) => s.id), ['a']);
  assert.deepEqual(filterByRepo(list, null).map((s) => s.id), ['a', 'b', 'c']);
  assert.equal(scopeNote(null), 'Not in a git repository; showing all projects');
  assert.equal(scopeNote('/repo/app'), null);
});

test('three sections: pending and interrupted go to todo, running includes off-peak queued, ended sort newest-first and keep only 5', () => {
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
  assert.deepEqual(s.recent.map((x) => x.id), ['e1']); // ended within 10 minutes become cards
  assert.deepEqual(s.rows.map((x) => x.id), ['e2', 'e4', 'e5', 'e6']); // e3 without since sorts last and is pushed out by the 5-item cap
  assert.deepEqual(s.counts, { todo: 2, doing: 2, done: 6 });
});

test('a just-ended card shrinks to one line after 10 minutes', () => {
  const ended = snap({ id: 'e', phase: 'exited', lastOutcome: 'done', since: ago(10) });
  assert.equal(sectionsOf([ended], NOW).recent.length, 1);
  assert.equal(sectionsOf([ended], NOW + 60000).rows.length, 1);
});

test('card head labels: approval request, question, interrupted, running, off-peak queued and ready', () => {
  assert.deepEqual(headOf(snap({ phase: 'pending', pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'rm -rf x', reason: 'out of bounds' } })),
    { kind: 'glyph', glyph: '⏸', label: 'Pending: approval request (Bash)', color: 'warning' });
  assert.equal(headOf(snap({ phase: 'pending', pendingDetail: { kind: 'question', questionTexts: ['a', 'b'] } })).label, 'Pending: 2 question(s)');
  assert.equal(headOf(snap({ phase: 'stale' })).label, 'Process interrupted');
  assert.deepEqual(headOf(snap({ phase: 'running' })), { kind: 'pulse', label: 'Running', color: 'success' });
  assert.equal(headOf(snap({ phase: 'running', offpeakQueue: { phase: 'queued', position: 3 } })).label, 'In off-peak queue, position 3');
  assert.equal(headOf(snap({ phase: 'running', offpeakQueue: { phase: 'ready', position: null } })).label, 'Off-peak ready, waiting to start');
});

test('outcome labels for ended cards: each outcome, idle, and exited with no outcome record', () => {
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'done' })).label, 'Completed');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'timeout' })).label, 'Timed out');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'failed' })).label, 'Failed');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'exited' })).label, 'Failed');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: 'cancelled' })).label, 'Cancelled');
  assert.equal(outcomeOf(snap({ phase: 'idle', lastOutcome: null })).label, 'Idle');
  assert.equal(outcomeOf(snap({ phase: 'exited', lastOutcome: null })).label, 'Exited');
});

test('card corner durations: the wording for running, pending, queued and interrupted; nothing shown without since', () => {
  assert.equal(cornerOf(snap({ phase: 'running', since: ago(12) }), NOW), 'Ran 12 min');
  assert.equal(cornerOf(snap({ phase: 'pending', since: ago(3) }), NOW), 'Waited 3 min');
  assert.equal(cornerOf(snap({ phase: 'running', since: ago(75), offpeakQueue: { phase: 'queued', position: 1 } }), NOW), 'Queued 1 hr 15 min');
  assert.equal(cornerOf(snap({ phase: 'stale', since: ago(0) }), NOW), 'under a minute');
  assert.equal(cornerOf(snap({ phase: 'running', since: null }), NOW), null);
  assert.equal(elapsed('not a time', NOW), null);
});

test('status bar: running count excludes off-peak queued, a single item renders alone, both zero clears it', () => {
  const running = snap({ phase: 'running' });
  const queued = snap({ phase: 'running', offpeakQueue: { phase: 'queued', position: 2 } });
  const pending = snap({ phase: 'pending' });
  assert.equal(statusLine([running, running, pending]), 'zcode: 2 turn(s) running, 1 pending');
  assert.equal(statusLine([pending]), 'zcode: 1 pending');
  assert.equal(statusLine([running, queued]), 'zcode: 1 turn(s) running');
  assert.equal(statusLine([queued, snap({ phase: 'exited' })]), undefined);
});

test('toasts: nothing fires for sessions missing from the baseline; entering pending, entering interrupted, and turn end each fire one', () => {
  const running = snap({ phase: 'running', title: 'W1' });
  assert.deepEqual(toastsFor(undefined, snap({ phase: 'pending' })), []);
  assert.deepEqual(toastsFor(running, { ...running, phase: 'pending', pendingDetail: { kind: 'permission', toolName: 'Bash' } }),
    ['zcode W1 Pending: approval request (Bash)']);
  assert.deepEqual(toastsFor(running, { ...running, phase: 'stale' }), ['zcode W1 process interrupted']);
  assert.deepEqual(toastsFor(running, { ...running, phase: 'idle', lastOutcome: 'done', lastEndedAt: ago(0) }), ['zcode W1 turn ended: Completed']);
  // back-to-back queue dispatches: the phase stays running the whole time, only lastEndedAt changes, still counts as a turn ended
  assert.deepEqual(toastsFor({ ...running, lastEndedAt: ago(5) }, { ...running, lastOutcome: 'done', lastEndedAt: ago(0) }), ['zcode W1 turn ended: Completed']);
  // the registry's lastOutcome has not caught up yet (the runner writes last.json first): the toast goes by lastEndOutcome
  assert.deepEqual(toastsFor(running, { ...running, phase: 'idle', lastOutcome: null, lastEndOutcome: 'failed', lastEndedAt: ago(0) }), ['zcode W1 turn ended: Failed']);
  // the snapshot changing again while pending (say the tool list) fires no duplicate toast
  const pending = { ...running, phase: 'pending', pendingDetail: { kind: 'question', questionTexts: ['a'] } };
  assert.deepEqual(toastsFor(pending, { ...pending, recentTools: [{ toolName: 'Read', summary: 'a', ok: true }] }), []);
});

test('repo name takes the last segment of the owning repo, falling back to cwd when there is none', () => {
  assert.equal(repoName(snap({ repo: '/Volumes/x/projects/graph-rig' })), 'graph-rig');
  assert.equal(repoName(snap({ repo: null, cwd: '/wt/zcode-executor-op6' })), 'zcode-executor-op6');
});

// pane.mjs builds elements with the global h (provided by the mod runtime); install a stub here that collapses the tree
// into plain objects so the test can check which texts are present.
test('layout: sample data renders under both the desktop and terminal element tables, with the key texts present in the tree', async () => {
  // The stub h checks property names and values against the per-engine type declarations (BoxProps, TextProps, SvgProps,
  // CodeProps): one unrecognized property and the engine refuses to draw the whole tree
  const ALLOWED = {
    Box: new Set(['key', 'flexDirection', 'flexGrow', 'flexShrink', 'alignItems', 'justifyContent', 'gap', 'width', 'height',
      'minWidth', 'margin', 'marginX', 'marginY', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'padding', 'paddingX', 'paddingY',
      'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'borderStyle', 'borderColor', 'borderDimColor', 'backgroundColor', 'overflow', 'display']),
    Text: new Set(['color', 'backgroundColor', 'dimColor', 'bold', 'italic', 'underline', 'strikethrough', 'inverse', 'wrap']),
    Svg: new Set(['source', 'alt', 'width', 'height', 'isInteractive']),
    Code: new Set(['source', 'language', 'path', 'startLine', 'format']),
    Markdown: new Set(['key', 'text', 'dimColor']),
    Button: new Set(['key', 'label', 'hotkey', 'action', 'plain', 'dimColor', 'variant', 'role', 'autoFocus', 'onPress']),
  };
  globalThis.h = (type, props, ...kids) => {
    for (const [k, v] of Object.entries(props ?? {})) {
      assert.ok(ALLOWED[type]?.has(k), `${type} does not recognize property ${k}`);
      if (k === 'onPress') assert.equal(typeof v, 'function');
      else assert.ok(['string', 'number', 'boolean'].includes(typeof v), `${type}.${k} is not a primitive value`);
    }
    if (type === 'Markdown') assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(props.text) && props.text.length <= 10000, 'Markdown content has forbidden control characters or is too long');
    if (type === 'Code') assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(props.source) && props.source.length <= 10000, 'Code content has forbidden control characters or is too long');
    assert.equal(props?.isInteractive, undefined, 'Svg must not enable interaction (it flickers on desktop)');
    return { type, props: props ?? {}, kids: kids.flat() };
  };
  const { drawPane, SPINNER } = await import('../hooks/pane.mjs');
  const texts = (node) => {
    if (node === null || node === undefined || node === false) return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    const own = node.props?.source && node.type === 'Code' ? [node.props.source] : [];
    return [...own, ...node.kids.flatMap(texts)];
  };
  const types = (node) => (node && typeof node === 'object' ? [node.type, ...node.kids.flatMap(types)] : []);
  const sessions = [
    snap({ id: 'p', title: 'T5', phase: 'pending', since: ago(3), pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'rm -rf ../dist\r\necho \x1b[31mdone', reason: 'task brief not authorized' } }),
    snap({ id: 'q1', title: 'T2', phase: 'pending', since: ago(1), pendingDetail: { kind: 'question', questionTexts: ['Keep backward compat?'] } }),
    snap({ id: 's', title: 'T7', phase: 'stale', since: ago(26) }),
    snap({ id: 'r', title: 'T4', phase: 'running', since: ago(12), task: 'docs/tasks/T4.md', reply: ['Finished reworking the projection-reading part of the board.'],
      activeTool: { toolName: 'Edit', summary: 'src/board/CardFlow.tsx' },
      recentTools: [{ toolName: 'Bash', summary: 'npm test', ok: true }, { toolName: 'Bash', summary: 'npx tsc', ok: false }] }),
    snap({ id: 'q', title: 'T8', phase: 'running', since: ago(40), offpeakQueue: { phase: 'queued', position: 3 } }),
    snap({ id: 'e1', title: 'T3', phase: 'exited', lastOutcome: 'done', since: ago(2), reply: ['Done, all tests green.'] }),
    snap({ id: 'e2', title: 'T1', phase: 'exited', lastOutcome: 'cancelled', since: ago(130) }),
  ];
  const desktop = { Box: 'Box', Text: 'Text', Code: 'Code', Svg: 'Svg' };
  const terminal = { Box: 'Box', Text: 'Text', Code: 'Code' };
  for (const el of [desktop, terminal]) {
    const tree = drawPane(el, { sessions, repo: '/repo/app', updatedAt: '17:32:44', now: NOW, frame: 3 });
    const all = texts(tree).join('\n');
    for (const want of ['Pending 3', 'Running 2', 'Ended 2', 'Pending: approval request (Bash)', 'rm -rf ../dist', 'Reason: task brief not authorized',
      'Pending: 1 question(s)', '1. Keep backward compat?', 'Process interrupted', 'Finished reworking the projection-reading part of the board.', '▸ Edit  ', 'src/board/CardFlow.tsx',
      '✕ Bash  ', 'In off-peak queue, position 3', 'Queued 40 min', 'Ran 12 min', 'Done, all tests green.', 'Cancelled', 'Live · 17:32:44']) {
      assert.ok(all.includes(want), `missing "${want}"`);
    }
    assert.equal(types(tree).includes('Svg'), el === desktop); // the terminal element table has no Svg, so it must not appear
    if (el === terminal) assert.ok(all.includes(SPINNER[3]));
  }
  const down = texts(drawPane(desktop, { sessions: [], repo: null, updatedAt: null, link: 'down', message: 'Live connection lost, reconnecting in 5 s', now: NOW })).join('\n');
  for (const want of ['Disconnected', 'Live connection lost, reconnecting in 5 s', 'Not in a git repository; showing all projects', 'No running turns']) assert.ok(down.includes(want), `missing "${want}"`);
  delete globalThis.h;
});

test('line-by-line handling: hello starts a new baseline, snapshots before synced fire no toasts, changes after synced do, and only for this project', () => {
  let panel = { ...EMPTY_PANEL, sessions: { old: snap({ id: 'old' }) } };
  let baseline = {};
  const step = (msg) => {
    const r = applyLine(panel, baseline, msg, '12:00:00');
    panel = r.panel;
    baseline = r.baseline;
    return r;
  };
  step({ type: 'hello', repo: '/repo/app' });
  assert.equal(panel.synced, false);
  const before = step({ type: 'session', session: snap({ id: 'a', phase: 'pending', pendingDetail: { kind: 'question', questionTexts: ['x'] } }) });
  assert.deepEqual(before.toasts, []); // the first round after a reconnect only builds the baseline
  assert.equal(before.status, null);
  step({ type: 'session', session: snap({ id: 'b', phase: 'running', repo: '/repo/other' }) });
  step({ type: 'session', session: snap({ id: 'gone', phase: 'running' }) });
  step({ type: 'removed', id: 'gone' }); // a session that vanished before synced is not carried into the panel
  const synced = step({ type: 'synced' });
  assert.deepEqual(Object.keys(panel.sessions).sort(), ['a', 'b']); // the old entry is replaced wholesale by the new baseline
  assert.equal(panel.link, 'live');
  assert.equal(synced.status, 'zcode: 1 pending'); // b is not this project's, so it does not count into the status bar
  const other = step({ type: 'session', session: snap({ id: 'b', phase: 'pending', repo: '/repo/other', pendingDetail: { kind: 'question', questionTexts: ['y'] } }) });
  assert.deepEqual(other.toasts, []); // other projects fire nothing
  const mine = step({ type: 'session', session: snap({ id: 'a', phase: 'idle', lastOutcome: 'done', lastEndedAt: ago(0), title: 'W1' }) });
  assert.deepEqual(mine.toasts, ['zcode W1 turn ended: Completed']);
  assert.equal(mine.status, undefined); // nothing left, so the status bar clears
  const removed = step({ type: 'removed', id: 'a' });
  assert.deepEqual(Object.keys(panel.sessions), ['b']);
  assert.equal(removed.status, undefined); // after removal the status bar is recomputed all the same
  assert.equal(step({ type: 'never-seen' }).panel, panel); // unrecognized lines pass through untouched
});

test('watch start-failure explanation: nodePath is mentioned only when the text clearly points at a missing node', () => {
  assert.equal(startFailure('env: node: No such file or directory'), 'Failed to start watch: env: node: No such file or directory. You can set the node path (nodePath) in the plugin settings');
  assert.equal(startFailure('zcode-executor: unknown command watch'), 'Failed to start watch: zcode-executor: unknown command watch');
  assert.equal(startFailure(''), 'Failed to start watch: watch exited without any output');
});

test('layout: with replyMarkdown the reply renders as Markdown, without it the line-by-line fallback; terminal same as desktop', async () => {
  globalThis.h = (type, props, ...kids) => ({ type, props: props ?? {}, kids: kids.flat() });
  const { drawPane } = await import('../hooks/pane.mjs');
  const find = (node, type) => (node && typeof node === 'object'
    ? (node.type === type ? [node] : []).concat(node.kids.flatMap((k) => find(k, type))) : []);
  const md = '## Progress\n\n- changed `a.mjs`\r\n- tests **707** all pass\x1b';
  const running = snap({ id: 'r', phase: 'running', since: ago(1), reply: ['old line-by-line reply'], replyMarkdown: md });
  const ended = snap({ id: 'e', phase: 'exited', lastOutcome: 'done', since: ago(2), reply: ['one', 'two', 'three', 'four', 'five'] });
  for (const el of [{ Box: 'Box', Text: 'Text', Code: 'Code', Svg: 'Svg', Markdown: 'Markdown' }, { Box: 'Box', Text: 'Text', Code: 'Code', Markdown: 'Markdown' }]) {
    const tree = drawPane(el, { sessions: [running, ended], repo: '/repo/app', updatedAt: '12:00:00', now: NOW });
    const mds = find(tree, 'Markdown');
    assert.equal(mds.length, 1); // only the running card that carries replyMarkdown
    assert.equal(mds[0].props.text, '## Progress\n\n- changed `a.mjs`\n- tests **707** all pass'); // CR and control characters stripped
    const texts = JSON.stringify(tree);
    assert.ok(!texts.includes('old line-by-line reply')); // with Markdown the line-by-line fallback is not drawn
    assert.ok(texts.includes('two') && !texts.includes('"one"')); // the just-ended card falls back line-by-line, keeping only the last 4 lines
  }
  delete globalThis.h;
});

test('collapsed one-line text: strips only purely typographic markers, symbols inside content stay; purely typographic lines become empty', () => {
  for (const [raw, want] of [
    ['## Progress', 'Progress'], ['**W4 done**: added a field', 'W4 done: added a field'], ['| Item | Result |', 'Item | Result'],
    ['changed `__init__.py` and `**kwargs`', 'changed `__init__.py` and `**kwargs`'], ['the __name__ check in Python', 'the __name__ check in Python'],
    ['**bold** and `**inside code**`', 'bold and `**inside code**`'], ['1. Read the task brief first', '1. Read the task brief first'], ['a | b both spellings', 'a | b both spellings'],
    ['#123 fixed', '#123 fixed'], ['-1 degree, ->, *important*, C++', '-1 degree, ->, *important*, C++'], ['> quoted words', 'quoted words'], ['- list item', 'list item'],
    ['--- notes after the rule', '--- notes after the rule'],
    ['', ''], ['…', ''], ['```js', ''], ['| --- | :-: |', ''], ['---', ''], ['* * *', ''],
  ]) assert.equal(plainLine(raw), want, raw);
});

test('folding applies only when more than two content-bearing lines; collapsed shows the first two', () => {
  assert.deepEqual(replyFold('one line and done'), { fold: false, lines: ['one line and done'] });
  assert.deepEqual(replyFold('## Title\n\none body line\n\n---'), { fold: false, lines: ['Title', 'one body line'] }); // empty lines and rules do not count
  assert.deepEqual(replyFold('…\n\nFirst\nSecond\nThird'), { fold: true, lines: ['First', 'Second'] });
  assert.deepEqual(replyFold('```js\nconst a = 1;\nconst b = 2;\n```\nend'), { fold: true, lines: ['const a = 1;', 'const b = 2;'] });
  assert.deepEqual(replyFold(''), { fold: false, lines: [] });
});

test('replies past two lines collapse by default to the first two lines plus "Expand reply"; pressing it shows the full text plus "Collapse"; two lines or fewer render directly with no button', async () => {
  globalThis.h = (type, props, ...kids) => ({ type, props: props ?? {}, kids: kids.flat() });
  const { drawPane } = await import('../hooks/pane.mjs');
  const find = (node, type) => (node && typeof node === 'object'
    ? (node.type === type ? [node] : []).concat(node.kids.flatMap((k) => find(k, type))) : []);
  const long = snap({ id: 'r', phase: 'running', since: ago(1), replyMarkdown: '## Done\n\n- first item\n- second item' });
  const short = snap({ id: 's', phase: 'running', since: ago(1), replyMarkdown: '**Done**, everything passes.' });
  const el = { Box: 'Box', Text: 'Text', Code: 'Code', Markdown: 'Markdown', Button: 'Button' };
  const toggled = [];
  const onToggle = (id) => toggled.push(id);
  const draw = (sessions, expanded) => drawPane(el, { sessions, repo: '/repo/app', updatedAt: null, now: NOW, onToggle, expanded });
  const closed = draw([long]);
  assert.equal(find(closed, 'Markdown').length, 0);
  const all = JSON.stringify(closed);
  assert.ok(all.includes('"Done"') && all.includes('"first item …"') && !all.includes('second item')); // first two lines, extra lines become an ellipsis
  const [open] = find(closed, 'Button');
  assert.equal(open.props.label, 'Expand reply');
  open.props.onPress();
  assert.deepEqual(toggled, ['r']);
  const opened = draw([long], { r: true });
  assert.equal(find(opened, 'Markdown')[0].props.text, '## Done\n\n- first item\n- second item');
  assert.equal(find(opened, 'Button')[0].props.label, 'Collapse');
  const plain = draw([short]);
  assert.equal(find(plain, 'Button').length, 0); // two lines or fewer: no folding, no button
  assert.equal(find(plain, 'Markdown')[0].props.text, '**Done**, everything passes.');
  delete globalThis.h;
});

test('layout: the glyph and tool name on the left of a tool row never shrink; long commands truncate only on the right (✓ Bash is not wrapped onto two lines)', async () => {
  globalThis.h = (type, props, ...kids) => ({ type, props: props ?? {}, kids: kids.flat() });
  const { drawPane } = await import('../hooks/pane.mjs');
  const long = 'cd /Volumes/MacData/Users/kyomio/.zcode-executor/worktrees/codex-executor && '.repeat(4);
  const s = snap({ id: 'r', phase: 'running', since: ago(1),
    activeTool: { toolName: 'Bash', summary: long }, recentTools: [{ toolName: 'Bash', summary: long, ok: false }] });
  const tree = drawPane({ Box: 'Box', Text: 'Text', Code: 'Code' }, { sessions: [s], repo: '/repo/app', updatedAt: null, now: NOW });
  const rows = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'Box' && n.props.flexDirection === 'row' && n.kids.length === 2 && JSON.stringify(n).includes(long.slice(0, 30))) rows.push(n);
    n.kids.forEach(walk);
  };
  walk(tree);
  assert.equal(rows.length, 2); // one row for the active tool, one for the recent tool
  for (const row of rows) {
    const [label, rest] = row.kids;
    assert.equal(label.props.flexShrink, 0, 'the tool name segment must not shrink');
    assert.match(JSON.stringify(label), /Bash/);
    assert.equal(rest.props.flexShrink, 1);
    assert.equal(rest.props.minWidth, 0, 'without minWidth 0 the flex item cannot shrink narrower than its content, and a long command breaks the border');
    assert.equal(rest.kids[0].props.wrap, 'truncate-end'); // overlong commands truncate
  }
  delete globalThis.h;
});

// Element table the engine accepts (the prop names it recognises); an unrecognised prop rejects the whole tree.
// Shared by the onOpen / drawChat tests below so a stray prop fails loudly instead of being silently ignored.
const VALID_ALLOWED = {
  Box: new Set(['key', 'flexDirection', 'flexGrow', 'flexShrink', 'alignItems', 'justifyContent', 'gap', 'width', 'height',
    'minWidth', 'margin', 'marginX', 'marginY', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'padding', 'paddingX', 'paddingY',
    'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'borderStyle', 'borderColor', 'borderDimColor', 'backgroundColor', 'overflow', 'display']),
  Text: new Set(['color', 'backgroundColor', 'dimColor', 'bold', 'italic', 'underline', 'strikethrough', 'inverse', 'wrap']),
  Svg: new Set(['source', 'alt', 'width', 'height', 'isInteractive']),
  Code: new Set(['source', 'language', 'path', 'startLine', 'format']),
  Markdown: new Set(['key', 'text', 'dimColor']),
  Button: new Set(['key', 'label', 'hotkey', 'action', 'plain', 'dimColor', 'variant', 'role', 'autoFocus', 'onPress']),
};
const validatingH = (type, props, ...kids) => {
  for (const [k, v] of Object.entries(props ?? {})) {
    assert.ok(VALID_ALLOWED[type]?.has(k), `${type} does not recognize property ${k}`);
    if (k === 'onPress') assert.equal(typeof v, 'function');
    else assert.ok(['string', 'number', 'boolean'].includes(typeof v), `${type}.${k} is not a primitive value`);
  }
  if (type === 'Markdown') assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(props.text) && props.text.length <= 10000, 'Markdown content has forbidden control characters or is too long');
  if (type === 'Code') assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(props.source) && props.source.length <= 10000, 'Code content has forbidden control characters or is too long');
  assert.equal(props?.isInteractive, undefined, 'Svg must not enable interaction (it flickers on desktop)');
  return { type, props: props ?? {}, kids: kids.flat() };
};
const findNode = (node, type) => (node && typeof node === 'object' ? (node.type === type ? [node] : []).concat(node.kids.flatMap((k) => findNode(k, type))) : []);
const nodeTexts = (node) => {
  if (node === null || node === undefined || node === false) return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  const own = node.props?.source && node.type === 'Code' ? [node.props.source] : [];
  return [...own, ...node.kids.flatMap(nodeTexts)];
};

test('onOpen: each card and the done row grow an "Open chat" / "Chat" button that calls onOpen with the session id; without onOpen none appear', async () => {
  globalThis.h = validatingH;
  const { drawPane } = await import('../hooks/pane.mjs');
  const el = { Box: 'Box', Text: 'Text', Code: 'Code', Svg: 'Svg', Markdown: 'Markdown', Button: 'Button' };
  const sessions = [
    snap({ id: 'run', title: 'T4', phase: 'running', since: ago(5) }),
    snap({ id: 'pend', title: 'T5', phase: 'pending', since: ago(3), pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'ls' } }),
    snap({ id: 'end', title: 'T1', phase: 'exited', lastOutcome: 'cancelled', since: ago(30) }),
  ];
  const calls = [];
  const onOpen = (id) => calls.push(id);
  const tree = drawPane(el, { sessions, repo: '/repo/app', updatedAt: null, now: NOW, onOpen });
  const chat = findNode(tree, 'Button').filter((b) => b.props.label === 'Open chat' || b.props.label === 'Chat');
  assert.equal(chat.length, 3); // two cards (running, pending) plus the one done row
  assert.deepEqual(chat.filter((b) => b.props.label === 'Open chat').map((b) => b.props.key).sort(), ['chat-pend', 'chat-run']);
  assert.equal(chat.find((b) => b.props.label === 'Chat').props.key, 'chat-end');
  chat.find((b) => b.props.key === 'chat-run').props.onPress();
  assert.deepEqual(calls, ['run']);
  const plain = drawPane(el, { sessions, repo: '/repo/app', updatedAt: null, now: NOW }); // no onOpen
  assert.equal(findNode(plain, 'Button').filter((b) => b.props.label === 'Open chat' || b.props.label === 'Chat').length, 0);
  delete globalThis.h;
});

test('drawChat: messages render in order with tool, approval and result lines, and the Back button calls onBack', async () => {
  globalThis.h = validatingH;
  const { drawChat } = await import('../hooks/pane.mjs');
  const el = { Box: 'Box', Text: 'Text', Code: 'Code', Markdown: 'Markdown', Button: 'Button' };
  const messages = [
    { kind: 'user', at: ago(2), text: 'Fix the build', steer: false },
    { kind: 'assistant', text: 'On it.' },
    { kind: 'tool', toolName: 'Read', summary: 'src/app.ts', state: 'done', ok: true },
    { kind: 'tool', toolName: 'Bash', summary: 'npm test', state: 'error', ok: false },
    { kind: 'approval', toolName: 'Bash', decision: 'allow', at: ago(1) },
    { kind: 'result', outcome: 'done', reason: null, at: ago(0) },
  ];
  const backs = [];
  const onBack = () => backs.push(1);
  const tree = drawChat(el, { id: 'abc123', title: 'T4', messages, onBack });
  const all = nodeTexts(tree).join('\n');
  let last = -1;
  for (const marker of ['You', 'Assistant', '✓ Read', '✕ Bash', 'Approval: Bash → allow', 'Result: done']) {
    const i = all.indexOf(marker);
    assert.ok(i > last, `expected "${marker}" to come after the previous marker in the chat`);
    last = i;
  }
  findNode(tree, 'Button').find((b) => b.props.key === 'chat-back').props.onPress();
  assert.equal(backs.length, 1);
  delete globalThis.h;
});

test('drawChat states: loading, error, no messages, and omitted earlier messages', async () => {
  globalThis.h = validatingH;
  const { drawChat } = await import('../hooks/pane.mjs');
  const el = { Box: 'Box', Text: 'Text', Code: 'Code', Markdown: 'Markdown', Button: 'Button' };
  assert.ok(nodeTexts(drawChat(el, { id: 'x', title: 'T', loading: true })).join('\n').includes('Loading chat…'));
  assert.ok(nodeTexts(drawChat(el, { id: 'x', title: 'T', error: 'boom' })).join('\n').includes('boom'));
  assert.ok(nodeTexts(drawChat(el, { id: 'x', title: 'T' })).join('\n').includes('No messages yet'));
  assert.ok(nodeTexts(drawChat(el, { id: 'x', title: 'T', omitted: 7 })).join('\n').includes('7 earlier messages not shown'));
  delete globalThis.h;
});
