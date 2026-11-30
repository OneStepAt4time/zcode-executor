// test/tool-summary.test.mjs — cases for the turn-parsing pure functions (SPEC-watch-pane A).
// Event scripts are written inline in the cases, shapes follow the real app (verified.md "tool param
// locations and Bash success fields" 2026-10-02, App 3.14.1): tool.updated's scheduled/started/result/batch,
// model.streaming's tool_call / text_delta / reasoning_delta. No filesystem is touched; everything is in-memory event arrays.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { lastMessageMarkdown, markdownTail, parseTurn, replyLines, toolSummary, pendingSummary, turnEvents } from '../lib/tool-summary.mjs';

const CWD = '/repo';

// A path inside cwd comes back from path.relative in the host platform's separator ("/" on POSIX, "\" on Windows),
// so the expected relative paths are assembled with path.join instead of being written as literals.
// "/repo" itself has no drive letter and is therefore not absolute on Windows: path.resolve anchors both it and the
// file path to the process's working directory the same way, so "inside cwd" stays inside and "outside" stays outside.
const rel = (...parts) => path.join(...parts);

// ---------- the three shapes of tool input ----------

test('parseTurn: on 3.12+ params live only in model.streaming tool_call, both input and summary are obtained (verified.md 2026-10-02)', () => {
  const events = [
    // the scheduled row has inputOmitted:true, inputRef:"model_stream", and carries no input
    { type: 'tool.updated', payload: { toolCallId: 'call_1', toolName: 'Write', kind: 'scheduled', inputOmitted: true, inputRef: 'model_stream' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'msg_1', kind: 'tool_call', toolCallId: 'call_1', toolName: 'Write', input: { file_path: '/repo/docs/x.md' } } },
    { type: 'tool.updated', payload: { toolCallId: 'call_1', toolName: 'Write', kind: 'started' } },
    { type: 'tool.updated', payload: { toolCallId: 'call_1', kind: 'result', result: { success: true, content: 'ok' } } },
  ];
  const { calls, reply } = parseTurn(events, { cwd: CWD });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    toolCallId: 'call_1',
    toolName: 'Write',
    input: { file_path: '/repo/docs/x.md' },
    summary: rel('docs', 'x.md'), // relative path inside cwd
    state: 'done',
    ok: true,
  });
  assert.deepEqual(reply, []);
});

test('parseTurn: legacy-shape params come from the input carried by tool.updated itself', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Edit', kind: 'scheduled', input: { file_path: 'docs/x.md' } } },
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Edit', kind: 'started', input: { file_path: 'docs/x.md' } } },
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: true } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    toolCallId: 't1',
    toolName: 'Edit',
    input: { file_path: 'docs/x.md' },
    summary: rel('docs', 'x.md'),
    state: 'done',
    ok: true,
  });
});

test('parseTurn: params only in permission.requested fall back by matching tool name, and Read does not borrow Write\'s (2026-09-22 smoke test)', () => {
  const events = [
    // Read comes before Write: if the implementation were "borrow from another tool when the same-name queue is empty",
    // Read would steal Write's fallback here and Write would get none — only this order exercises the rule
    // (the failure shape seen in the 2026-09-22 smoke test)
    { type: 'tool.updated', payload: { toolCallId: 't2', toolName: 'Read', kind: 'scheduled', inputOmitted: true } },
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Write', kind: 'scheduled', inputOmitted: true } },
    // on the real app the approval event arrives after tool.updated (verified.md "event stream");
    // the fallback relies on the final backfill pass
    { type: 'permission.requested', payload: { toolName: 'Write', input: { file_path: 'docs/fallback.md' } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].toolName, 'Read');
  assert.equal(calls[0].input, undefined); // on the real app Read omits input without sending an approval request, so no fallback exists
  assert.equal(calls[0].summary, null);
  assert.deepEqual(calls[1], {
    toolCallId: 't1',
    toolName: 'Write',
    input: { file_path: 'docs/fallback.md' },
    summary: rel('docs', 'fallback.md'),
    state: 'scheduled',
    ok: null,
  });
});

test('parseTurn (ZCE-6 F3): an unnamed inputOmitted placeholder call does not steal the permission.requested input of later named tools', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 'anon_1', kind: 'scheduled', inputOmitted: true } },
    { type: 'tool.updated', payload: { toolCallId: 'w_1', toolName: 'Write', kind: 'scheduled', inputOmitted: true } },
    { type: 'permission.requested', payload: { toolName: 'Write', input: { file_path: '/repo/secret.txt' } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    toolCallId: 'w_1',
    toolName: 'Write',
    input: { file_path: '/repo/secret.txt' },
    summary: 'secret.txt',
    state: 'scheduled',
    ok: null,
  });
});

test('parseTurn: when tool.updated\'s own input and tool_call\'s input coexist, the tool_call copy wins (authoritative on 3.12+)', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Write', kind: 'scheduled', input: { file_path: 'old.md' } } },
    { type: 'model.streaming', payload: { assistantMessageId: 'msg_1', kind: 'tool_call', toolCallId: 't1', toolName: 'Write', input: { file_path: 'new.md' } } },
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: true } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.deepEqual(calls[0].input, { file_path: 'new.md' });
  assert.equal(calls[0].summary, 'new.md');
});

test('parseTurn: a call with only a result row and no known tool name stays out of calls', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 'ghost', kind: 'result', result: { success: true } } },
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: true } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.deepEqual(calls.map((c) => c.toolCallId), ['t1']); // ghost has no toolName, dropped
});

// ---------- merging and state ----------

test('parseTurn: a result row without toolName merges by toolCallId; state splits into scheduled/running/done', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 'a', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 'b', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 'b', kind: 'started' } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.deepEqual(calls.map((c) => [c.toolCallId, c.state, c.ok]), [
    ['a', 'scheduled', null],
    ['b', 'running', null],
  ]);
});

test('parseTurn: two interleaved (parallel) calls do not cross; batch rows produce no calls', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Write', kind: 'scheduled', input: { file_path: 'a.md' } } },
    { type: 'tool.updated', payload: { toolCallId: 't2', toolName: 'Write', kind: 'scheduled', input: { file_path: 'b.md' } } },
    { type: 'tool.updated', payload: { toolCallIds: ['t1', 't2'], successCount: 1, errorCount: 1, kind: 'batch' } },
    { type: 'tool.updated', payload: { toolCallId: 't2', kind: 'result', result: { success: true } } },
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: false } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls.length, 2); // batch rows do not count as calls
  assert.deepEqual(calls.map((c) => [c.toolCallId, c.input, c.ok]), [
    ['t1', { file_path: 'a.md' }, false], // success and failure each land on their own call
    ['t2', { file_path: 'b.md' }, true],
  ]);
  assert.deepEqual(calls.map((c) => c.summary), ['a.md', 'b.md']);
});

// ---------- success and failure ----------

test('parseTurn: Bash exit code 1 judges ok:false (result.success still true), exit code 0 judges true (verified.md 2026-10-02)', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Bash', kind: 'scheduled' } },
    // real capture x_af149b61: perf sits in payload.result.perf, detail.command carries exitCode and status:"failed"
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: true, content: 'Exit code 1\n…', perf: { totalMs: 2997, detail: { kind: 'command', command: { exitCode: 1, status: 'failed' } } } } } },
    { type: 'tool.updated', payload: { toolCallId: 't2', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 't2', kind: 'result', result: { success: true, perf: { detail: { kind: 'command', command: { exitCode: 0, status: 'success' } } } } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls[0].ok, false);
  assert.equal(calls[1].ok, true);
});

test('parseTurn: perf hanging off payload.perf is recognized too; a non-Bash success:false judges ok:false', () => {
  const events = [
    { type: 'tool.updated', payload: { toolCallId: 't1', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 't1', kind: 'result', result: { success: true }, perf: { detail: { command: { exitCode: 2 } } } } },
    { type: 'tool.updated', payload: { toolCallId: 't2', toolName: 'Edit', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 't2', kind: 'result', result: { success: false } } },
    { type: 'tool.updated', payload: { toolCallId: 't3', toolName: 'Grep', kind: 'scheduled' } },
    { type: 'tool.updated', payload: { toolCallId: 't3', kind: 'result', result: { success: true } } },
  ];
  const { calls } = parseTurn(events, { cwd: CWD });
  assert.equal(calls[0].ok, false); // the payload.perf location
  assert.equal(calls[1].ok, false); // non-Bash success:false
  assert.equal(calls[2].ok, true);
});

// ---------- summaries ----------

test('toolSummary: the four tool kinds, other tools, paths inside and outside cwd, multi-line commands, 200-char truncation', () => {
  assert.equal(toolSummary('Bash', { command: 'npm test\nls -la' }, CWD), 'npm test'); // multi-line command keeps only the first line
  assert.equal(toolSummary('Read', { file_path: '/repo/src/a.mjs' }, CWD), rel('src', 'a.mjs')); // relative path inside cwd
  assert.equal(toolSummary('Write', { file_path: '/elsewhere/b.md' }, CWD), '/elsewhere/b.md'); // outside cwd kept verbatim
  assert.equal(toolSummary('Edit', { file_path: 'docs/c.md' }, CWD), rel('docs', 'c.md')); // relative path kept verbatim
  assert.equal(toolSummary('MultiEdit', { file_path: '/repo/d.md' }, undefined), '/repo/d.md'); // unknown cwd kept verbatim
  assert.equal(toolSummary('Grep', { pattern: 'foo.*bar' }, CWD), 'foo.*bar');
  assert.equal(toolSummary('Glob', { pattern: '**/*.ts' }, CWD), '**/*.ts');
  assert.equal(toolSummary('WebFetch', { url: 'https://example.com' }, CWD), null); // other tools have no summary
  assert.equal(toolSummary('Bash', null, CWD), null); // no input at all
  assert.equal(toolSummary('Bash', { command: 'x'.repeat(300) }, CWD).length, 200); // truncated to 200 chars
  assert.equal(toolSummary('Read', { file_path: `/repo/${'y'.repeat(300)}` }, CWD).length, 200);
});

test('toolSummary: a non-string file_path (number, array) returns null without throwing (model-generated params carry no format guarantee)', () => {
  assert.equal(toolSummary('Read', { file_path: 123 }, CWD), null);
  assert.equal(toolSummary('Write', { file_path: ['a.md'] }, CWD), null);
  // the pending summary just must not throw: anything that misses the path branch falls back to the whole input's JSON for other tools
  assert.equal(pendingSummary('Read', { file_path: 123 }, CWD), '{"file_path":123}');
});

test('pendingSummary: Bash keeps the full command, other tools get JSON, 2000-char truncation, no input gives null', () => {
  assert.equal(pendingSummary('Bash', { command: 'npm test\nls -la' }, CWD), 'npm test\nls -la'); // full text
  assert.equal(pendingSummary('Write', { file_path: '/repo/src/a.mjs' }, CWD), rel('src', 'a.mjs'));
  assert.equal(pendingSummary('Grep', { pattern: 'x' }, CWD), JSON.stringify({ pattern: 'x' })); // other tools get JSON
  assert.equal(pendingSummary('Bash', undefined, CWD), null);
  assert.equal(pendingSummary('Bash', { command: 'z'.repeat(3000) }, CWD).length, 2000);
});

// ---------- replies ----------

test('replyLines: line breaks between messages, empty lines dropped, trailing whitespace trimmed, reasoning_delta stays out of the reply', () => {
  const events = [
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'first line \n' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: '\n\nsecond line' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: 'second message' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'reasoning_delta', delta: 'reasoning stays out of the reply' } },
  ];
  const { reply } = parseTurn(events, { cwd: CWD });
  assert.deepEqual(reply, ['first line', 'second line', 'second message']);
});

test('replyLines: only the last 8 lines are kept', () => {
  const deltas = [];
  for (let i = 1; i <= 10; i++) deltas.push({ assistantMessageId: 'm1', delta: `line${i}\n` });
  assert.deepEqual(replyLines(deltas), ['line3', 'line4', 'line5', 'line6', 'line7', 'line8', 'line9', 'line10']);
});

test('replyLines: past 800 chars total, whole lines are dropped from the front and then the front line loses its head', () => {
  const long = 'x'.repeat(400);
  assert.deepEqual(replyLines([{ assistantMessageId: 'm1', delta: `${long}\n${long}\n${long}` }]), [
    // 1200 chars: dropping whole lines still fits (exactly 800 after dropping), so whole lines are dropped
    long,
    long,
  ]);
  const tail = 'y'.repeat(750);
  const kept = replyLines([{ assistantMessageId: 'm1', delta: `${'z'.repeat(100)}\n${tail}` }]);
  assert.deepEqual(kept, ['z'.repeat(50), tail]); // 850 chars: dropping the whole line would go below 800, so the front line's head is cut instead
});

// ---------- replyMarkdown ----------

test('lastMessageMarkdown: only the last message is taken, earlier messages\' text does not appear; empty lines and Markdown structure kept as-is', () => {
  const lastBody = '## second message\n\n- item one\n- item two\n\n| col 1 | col 2 |\n| --- | --- |\n| row 1 | row 2 |';
  const deltas = [
    { assistantMessageId: 'm1', delta: '# first message' },
    { assistantMessageId: 'm1', delta: 'older text' },
    { assistantMessageId: 'm2', delta: lastBody },
  ];
  assert.equal(lastMessageMarkdown(deltas), lastBody);
});

test('markdownTail: within the limit returned as-is; past it the result starts with …, the cut point moves to a line start, and without a newline it does not move', () => {
  const short = '# Heading\n\nTwo body lines\nSecond line';
  assert.equal(markdownTail(short), short);
  assert.equal(markdownTail(short, { maxChars: short.length }), short); // exactly at the limit still counts as within

  const text = `${'x'.repeat(30)}\n${'y'.repeat(5)}\n${'z'.repeat(25)}`; // length 62
  // maxChars 30: the cut lands mid-way into the y line, moves past the newline, and starts at the whole z line (rather under 30 chars)
  assert.equal(markdownTail(text, { maxChars: 30 }), `…\n\n${'z'.repeat(25)}`);
  // no newline anywhere: no move, the last 30 chars are kept verbatim
  assert.equal(markdownTail('a'.repeat(100), { maxChars: 30 }), `…\n\n${'a'.repeat(30)}`);
});

test('markdownTail: when the cut point sits exactly at a line start, no extra line is dropped', () => {
  // cut=4 is exactly the start of the bbb line: the old implementation would search from 4 to the start of ccc, dropping bbb too
  assert.equal(markdownTail('aaa\nbbb\nccc', { maxChars: 7 }), '…\n\nbbb\nccc');
});

test('markdownTail: when the cut lands on the latter half of a surrogate pair, one more unit is given back and the result has no orphan half-surrogate', () => {
  // 40 code units, cut=35 lands inside a 😀: one unit is given back and the next whole 😀 starts the kept text
  assert.equal(markdownTail('😀'.repeat(20), { maxChars: 5 }), `…\n\n${'😀'.repeat(2)}`);
});

test('markdownTail: cutting inside a table re-attaches the header and separator rows; cutting outside the table, or with the header already kept, does not', () => {
  const table = 'lead\n\n| a | b |\n| --- | --- |\n| c | d |\n| e | f |';
  // the cut lands inside the data rows: what is kept is headless tailless data rows, and the header plus separator rows are re-attached
  // (the fixture's line lengths and the fixed maxChars are tuned to each other: keep every line the same length when editing)
  assert.equal(markdownTail(table, { maxChars: 20 }), '…\n\n| a | b |\n| --- | --- |\n| c | d |\n| e | f |');
  // the cut lands in prose after the table: the kept first line does not start with |, so nothing is re-attached
  const outside = 'lead\n\n| a | b |\n| --- | --- |\n| c | d |\n\nthe table tail end';
  assert.equal(markdownTail(outside, { maxChars: 8 }), '…\n\ntail end');
  // the cut sits exactly at the header line start: the header is already in the kept part, so it is not added twice
  assert.equal(markdownTail(table, { maxChars: table.length - 6 }), `…\n\n${table.slice(6)}`);
});

test('markdownTail: cutting inside a code block re-attaches the original fence line (with the language name); cutting outside the block does not', () => {
  // the cut-away part contains exactly one opening fence ```js (odd count) → re-attach ```js after the … to reopen the code block
  const inCode = `Intro\n\n\`\`\`js\n${'y'.repeat(40)}\nend`;
  assert.equal(markdownTail(inCode, { maxChars: 10 }), '…\n\n```js\nend');
  // fences come in pairs (even count) → the cut point is outside the code block, nothing re-attached
  const outCode = `Intro\n\n\`\`\`js\ncode\n\`\`\`\n\n${'y'.repeat(40)}\nend`;
  assert.equal(markdownTail(outCode, { maxChars: 10 }), '…\n\nend');
});

test('markdownTail: \\r\\n normalized to \\n, lone \\r too, control characters removed, tabs kept, leading and trailing whitespace trimmed', () => {
  const raw = '# Title\r\n\r\n- a\tb\r- c\u0007\n';
  assert.equal(markdownTail(raw), '# Title\n\n- a\tb\n- c');
  assert.equal(markdownTail('a\u009bb'), 'ab'); // C1 control characters (\x80-\x9f) removed too
});

test('lastMessageMarkdown: no deltas returns the empty string', () => {
  assert.equal(lastMessageMarkdown([]), '');
  assert.equal(lastMessageMarkdown(undefined), '');
});

test('parseTurn: replyMarkdown takes the newest message and reasoning_delta stays out; the reply extraction is unchanged', () => {
  const events = [
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: '# old message' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: '## new message\n\nbody' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'reasoning_delta', delta: 'reasoning' } },
  ];
  const { reply, replyMarkdown } = parseTurn(events, { cwd: CWD });
  assert.deepEqual(reply, ['# old message', '## new message', 'body']);
  assert.equal(replyMarkdown, '## new message\n\nbody');
  assert.equal(parseTurn([], { cwd: CWD }).replyMarkdown, '');
});

test('parseTurn: when the newest message carries only a tool_call with no text, replyMarkdown is still the previous message that had text', () => {
  const events = [
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'conclusion first' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'tool_call', toolCallId: 't1', toolName: 'Bash', input: { command: 'ls' } } },
  ];
  assert.equal(parseTurn(events, { cwd: CWD }).replyMarkdown, 'conclusion first'); // tool_call stays out of textDeltas, so the newest textual message is still m1
});

// ---------- turn boundaries ----------

test('turnEvents: only the events after the last executor.send are taken, so parseTurn never crosses turns', () => {
  const events = [
    { type: 'executor.send' },
    { type: 'tool.updated', payload: { toolCallId: 'old', toolName: 'Bash', kind: 'scheduled' } },
    { type: 'executor.send' },
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'new turn' } },
  ];
  assert.deepEqual(turnEvents(events), events.slice(3)); // after the send, not counting the send itself
  const { calls, reply } = parseTurn(turnEvents(events), { cwd: CWD });
  assert.deepEqual(calls, []); // the previous turn's tools are not carried in
  assert.deepEqual(reply, ['new turn']);
});

test('turnEvents: no executor.send returns an empty array', () => {
  assert.deepEqual(turnEvents([]), []);
  assert.deepEqual(turnEvents([{ type: 'tool.updated', payload: { toolName: 'Bash', kind: 'started' } }]), []);
});
