// Pure-function tests for the transcript builder in lib/transcript.mjs: buildTranscript turns a
// session's parsed events into chat blocks. Offline: literal event fixtures and literal expected
// values, no files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscript } from '../lib/transcript.mjs';

test('user message and assistant text: same id concatenates, new id starts a new block', () => {
  const events = [
    { type: 'executor.send', at: '2026-01-01T00:00:00.000Z', text: 'Go' },
    { type: 'model.streaming', payload: { kind: 'text_delta', assistantMessageId: 'm1', delta: 'Hello ' } },
    { type: 'model.streaming', payload: { kind: 'text_delta', assistantMessageId: 'm1', delta: 'world' } },
    { type: 'model.streaming', payload: { kind: 'text_delta', assistantMessageId: 'm2', delta: 'Next' } },
  ];
  const { blocks, omitted } = buildTranscript(events);
  assert.equal(omitted, 0);
  assert.deepEqual(blocks, [
    { kind: 'user', at: '2026-01-01T00:00:00.000Z', text: 'Go', steer: false },
    { kind: 'assistant', text: 'Hello world' },
    { kind: 'assistant', text: 'Next' },
  ]);
});

test('tool lifecycle: one block per toolCallId, state done and ok from the result line', () => {
  const events = [
    {
      type: 'model.streaming',
      payload: { kind: 'tool_call', toolCallId: 'c1', toolName: 'Read', input: { file_path: '/r/a.txt' } },
    },
    { type: 'tool.updated', payload: { kind: 'scheduled', toolCallId: 'c1' } },
    { type: 'tool.updated', payload: { kind: 'started', toolCallId: 'c1' } },
    { type: 'tool.updated', payload: { kind: 'result', toolCallId: 'c1', result: { success: true } } },
  ];
  const { blocks, omitted } = buildTranscript(events, { cwd: '/r' });
  assert.equal(omitted, 0);
  assert.deepEqual(blocks, [
    { kind: 'tool', toolName: 'Read', summary: 'a.txt', state: 'done', ok: true },
  ]);
});

test('approval blocks: toolName from the matching permission.requested, null when unknown', () => {
  const events = [
    {
      type: 'permission.requested',
      at: '2026-01-01T00:00:01.000Z',
      payload: { requestId: 'perm_1', toolName: 'Bash', input: { command: 'ls' } },
    },
    { type: 'executor.approve', at: '2026-01-01T00:00:02.000Z', decision: 'allow', payload: { requestId: 'perm_1' } },
    { type: 'executor.deny', at: '2026-01-01T00:00:03.000Z', decision: 'deny', payload: { requestId: 'perm_1' } },
    { type: 'executor.approve', at: '2026-01-01T00:00:04.000Z', decision: 'allow', payload: { requestId: 'perm_unknown' } },
  ];
  const { blocks } = buildTranscript(events);
  assert.deepEqual(blocks, [
    { kind: 'approval', toolName: 'Bash', decision: 'allow', at: '2026-01-01T00:00:02.000Z' },
    { kind: 'approval', toolName: 'Bash', decision: 'deny', at: '2026-01-01T00:00:03.000Z' },
    { kind: 'approval', toolName: null, decision: 'allow', at: '2026-01-01T00:00:04.000Z' },
  ]);
});

test('steer is a user block with steer true; executor.result becomes a result block', () => {
  const events = [
    { type: 'executor.steer', at: '2026-01-01T00:00:05.000Z', text: 'Hold on' },
    {
      type: 'executor.result',
      at: '2026-01-01T00:00:06.000Z',
      outcome: 'success',
      reason: 'task slip done',
    },
  ];
  const { blocks } = buildTranscript(events);
  assert.deepEqual(blocks, [
    { kind: 'user', at: '2026-01-01T00:00:05.000Z', text: 'Hold on', steer: true },
    { kind: 'result', outcome: 'success', reason: 'task slip done', at: '2026-01-01T00:00:06.000Z' },
  ]);
});

test('assistant text longer than maxText is cut with a trailing ellipsis', () => {
  const events = [
    {
      type: 'model.streaming',
      payload: { kind: 'text_delta', assistantMessageId: 'm1', delta: 'abcdefghijklmnopqrstuvwxy' },
    },
  ];
  const { blocks } = buildTranscript(events, { maxText: 10 });
  assert.deepEqual(blocks, [{ kind: 'assistant', text: 'abcdefghij…' }]);
});

test('more than maxBlocks: keep the last maxBlocks and count the dropped ones', () => {
  const events = [1, 2, 3, 4, 5].map((i) => ({
    type: 'executor.send',
    at: `2026-01-01T00:00:0${i}.000Z`,
    text: `msg${i}`,
  }));
  const { blocks, omitted } = buildTranscript(events, { maxBlocks: 3 });
  assert.equal(omitted, 2);
  assert.deepEqual(blocks.map((b) => b.text), ['msg3', 'msg4', 'msg5']);
});

test('noise lines produce no blocks', () => {
  const events = [
    { method: 'state.updated', params: {} },
    { type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: 'hmm' } },
    { type: 'session.updated', payload: {} },
  ];
  const { blocks, omitted } = buildTranscript(events);
  assert.equal(omitted, 0);
  assert.deepEqual(blocks, []);
});
