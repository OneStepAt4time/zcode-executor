// Behavior tests for lib/pending.mjs: gate suspensions, queueing, answer conversion. Everything runs against
// test/mock-appserver.mjs — no real-app session/send is sent, no quota is spent. The real-send behavior lives in test/real-send.test.mjs.
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { AppServerClient } from '../lib/appserver.mjs';
import { attachSession } from '../lib/session.mjs';
import { createPendingGate, readPending, permissionResponse, questionResponse, planResponse, optionClass, PENDING_ABORTED } from '../lib/pending.mjs';
import { createGate } from '../lib/gate.mjs';
import { startMock, waitFor, readRecord, killAll } from './helpers.mjs';

const pids = [];
const mockDirs = [];
test.after(async () => {
  killAll(pids);
  for (const dir of mockDirs) await rm(dir, { recursive: true, force: true });
});

const SESSION_ID = 'sess_test-1';
// Answers in the record: since 3.12 the first item of every turn is requestProviderRuntimeHeaders's
// (headersApplied), so the gate's answers come after that in the filters

// Common shell that starts the mock + client + suspension gate: pendingPath goes into an mkdtemp directory
// cleaned up with the rest. A spawn failure must still clean the temp dir and collect the half-started client (T2.7 item 3)
async function withGateSession(script, opts, fn) {
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const pendingPath = path.join(mock.dir, 'pending.json');
  let client = null;
  try {
    // 3.12: before a turn the mock asks for provider runtime headers; providerAuth answers with startMock's key
    client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env, providerAuth: () => mock.apiKey });
    pids.push(client.pid);
    // opts.onPending's second argument hands the gate back: used by the cases that answer synchronously
    const gate = createPendingGate({ pendingPath, onPending: (pending) => opts.onPending?.(pending, gate) });
    const session = await attachSession({
      client,
      sessionId: SESSION_ID,
      cwd: mock.dir,
      eventsPath: path.join(mock.dir, 'events.jsonl'),
      handlers: gate.handlers,
    });
    return await fn({ gate, session, client, pendingPath, recordPath: mock.recordPath });
  } finally {
    if (client) await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
}

const PERMISSION_SCRIPT = {
  turns: [{ permission: { toolName: 'Bash', input: { command: 'ls' }, reason: 'list the directory' } }],
};

const QUESTION_SCRIPT = {
  turns: [
    {
      question: {
        questions: [
          { question: 'pick a mode', options: [{ label: 'fast' }, { label: 'safe' }] },
          { question: 'pick modules', multiSelect: true, options: [{ value: 'a', label: 'module A' }, { value: 'b', label: 'module B' }, { value: 'c', label: 'module C' }] },
        ],
      },
    },
  ],
};

test('permissionResponse: the shape of allow / deny, anything else throws', () => {
  const withAllow = { options: [{ optionId: 'allow', kind: 'allow_once' }] };
  assert.deepEqual(permissionResponse(withAllow, 'allow'), { decision: 'allow' });
  assert.deepEqual(permissionResponse({}, 'deny'), { decision: 'deny', reason: 'denied by a human' });
  assert.throws(() => permissionResponse({}, 'maybe'), (err) => err?.name === 'ExecutorError');
});

test('permissionResponse: allow throws when options have no allow_once (RULES §8)', () => {
  const pending = { options: [{ optionId: 'deny', kind: 'deny_once' }] };
  assert.throws(() => permissionResponse(pending, 'allow'), (err) => err?.name === 'ExecutorError');
  assert.doesNotThrow(() => permissionResponse(pending, 'deny')); // deny is not subject to the allow_once restriction
});

test('optionClass: the deny class recognizes deny and deny_once, the allow class only allow_once (task brief T1.3)', () => {
  assert.equal(optionClass({ kind: 'allow_once' }), 'allow');
  assert.equal(optionClass({ kind: 'allow_always' }), undefined); // "always allow" is not an approval basis
  assert.equal(optionClass({ kind: 'deny' }), 'deny'); // the real app's deny option has kind deny
  assert.equal(optionClass({ kind: 'deny_once' }), 'deny');
  assert.equal(optionClass({}), undefined);
  assert.equal(optionClass(undefined), undefined);
});

test('permissionResponse: allow throws when there is only allow_always and no allow_once, deny works as usual', () => {
  // Real-app shape (task brief T1.3): allow_project is allow_always; the only approval basis is allow_once
  const pending = {
    options: [
      { optionId: 'allow_once', kind: 'allow_once', response: { decision: 'allow' } },
      { optionId: 'allow_project', kind: 'allow_always', response: { decision: 'allow' } },
      { optionId: 'deny', kind: 'deny', response: { decision: 'deny' } },
    ],
  };
  assert.deepEqual(permissionResponse(pending, 'allow'), { decision: 'allow' });
  const alwaysOnly = { options: [{ optionId: 'allow_project', kind: 'allow_always' }, { optionId: 'deny', kind: 'deny' }] };
  assert.throws(() => permissionResponse(alwaysOnly, 'allow'), (err) => err?.name === 'ExecutorError');
  assert.deepEqual(permissionResponse(alwaysOnly, 'deny'), { decision: 'deny', reason: 'denied by a human' });
});

test('questionResponse: three kinds of matching — by index, by option.value, by free text', () => {
  const pending = {
    questions: [
      { question: 'pick a mode', options: [{ label: 'fast' }, { label: 'safe' }] },
      { question: 'pick modules', multiSelect: true, options: [{ value: 'a', label: 'module A' }, { value: 'b', label: 'module B' }] },
      { question: 'any other requests' },
    ],
  };
  const out = questionResponse(pending, ['2', ['a', 'b'], 'do not delete .git']);
  assert.deepEqual(out, {
    action: 'accept',
    content: { answers: { 'pick a mode': 'safe', 'pick modules': 'module A, module B', 'any other requests': 'do not delete .git' } },
  });
  // matching by label
  const byLabel = questionResponse(pending, ['fast', 'module A', 'none']);
  assert.equal(byLabel.content.answers['pick a mode'], 'fast');
  // wrong count / an array given for a non-multi question / no match — all throw ExecutorError
  assert.throws(() => questionResponse(pending, ['fast', 'module A']), (e) => e?.name === 'ExecutorError');
  assert.throws(() => questionResponse(pending, [['fast', 'safe'], 'module A', 'none']), (e) => e?.name === 'ExecutorError');
  assert.throws(() => questionResponse(pending, ['nonexistent', 'module A', 'none']), (e) => e?.name === 'ExecutorError');
});

// A plan proposal (zcode's ExitPlanMode): requestUserInput with schema.interaction "plan_approval" and the plan
// in input.plan, no questions (docs/reference/zcode-app-server-protocol.md, interaction/requestUserInput)
const PLAN_SCRIPT = {
  turns: [{ questions: [{ schema: { interaction: 'plan_approval' }, input: { plan: '1. Implement login\n2. Implement signup' } }] }],
};
// What zcode.cjs reads as an approval: `approve` under the one key it compares by exact value (docs/verified.md)
const PLAN_APPROVAL_ACCEPT = { action: 'accept', content: { answers: { 'Review this implementation plan.': 'approve' } } };

test('planResponse: approve is the fixed plan_approval accept shape, decline keeps its reason, feedback is the decline reason, anything else throws', () => {
  assert.deepEqual(planResponse({ decision: 'allow' }), PLAN_APPROVAL_ACCEPT);
  assert.deepEqual(planResponse({ action: 'decline', reason: 'task cancelled' }), { action: 'decline', reason: 'task cancelled' });
  assert.deepEqual(planResponse({ action: 'decline' }), { action: 'decline', reason: 'cancelled' });
  assert.deepEqual(planResponse({ values: ['step 2 should reuse the existing queue helper'] }), { action: 'decline', reason: 'step 2 should reuse the existing queue helper' });
  // A tool-style deny, an empty answer, several or blank feedback values: none of them is an answer to a plan
  for (const bad of [{}, { decision: 'deny' }, { values: [] }, { values: ['a', 'b'] }, { values: ['  '] }, { values: [42] }, undefined, null]) {
    assert.throws(() => planResponse(bad), (e) => e?.name === 'ExecutorError', JSON.stringify(bad));
  }
});

test('plan approval: pending kind plan with the plan text; answer(allow) is the plan_approval accept shape', async () => {
  await withGateSession(PLAN_SCRIPT, {}, async ({ gate, session, pendingPath, recordPath }) => {
    const sendPromise = session.send('hi');
    const pending = await waitFor(() => gate.current());
    assert.equal(pending.kind, 'plan');
    assert.equal(pending.plan, '1. Implement login\n2. Implement signup');
    assert.equal(pending.stage, 'pending');
    assert.equal('questions' in pending, false); // it is not an AskUserQuestion with zero questions
    assert.equal(readPending(pendingPath).plan, pending.plan); // the file carries what the gate holds
    gate.answer({ decision: 'allow' });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    assert.equal(gate.current(), null);
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result, PLAN_APPROVAL_ACCEPT);
    // The mock applies the zcode.cjs rule and counts it as an approval (the session was never created here,
    // so its mode is unknown to the mock; an approval still ends in build)
    const settled = readRecord(recordPath).find((m) => m.recorded === 'planApproval');
    assert.deepEqual({ approved: settled.approved, modeBefore: settled.modeBefore, modeAfter: settled.modeAfter }, { approved: true, modeBefore: 'unknown', modeAfter: 'build' });
  });
});

test('plan approval with feedback: answer(values) declines with the feedback as the reason; a wrong answer throws and keeps it pending', async () => {
  await withGateSession(PLAN_SCRIPT, {}, async ({ gate, session, recordPath }) => {
    const sendPromise = session.send('hi');
    await waitFor(() => gate.current());
    assert.throws(() => gate.answer({ decision: 'deny' }), (e) => e?.name === 'ExecutorError'); // a plan is not denied like a tool
    assert.equal(gate.current().kind, 'plan'); // still pending, it can be answered again
    gate.answer({ values: ['step 2 must explain compatibility first'] });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result, { action: 'decline', reason: 'step 2 must explain compatibility first' });
    assert.equal(readRecord(recordPath).find((m) => m.recorded === 'planApproval').approved, false);
  });
});

test('permission suspension end to end: the pending shape, answer(allow), the turn done, the pending removed', async () => {
  await withGateSession(PERMISSION_SCRIPT, {}, async ({ gate, session, pendingPath, recordPath }) => {
    const sendPromise = session.send('hi');
    const pending = await waitFor(() => gate.current());
    assert.equal(pending.kind, 'permission');
    assert.equal(pending.stage, 'pending');
    assert.equal(pending.why, 'waiting for a human');
    assert.equal(pending.reason, 'list the directory'); // T1.2b item 9: the reason field
    assert.match(pending.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/); // UTC with a Z
    assert.equal(pending.toolName, 'Bash');
    assert.deepEqual(pending.input, { command: 'ls' });
    assert.ok(Array.isArray(pending.options) && pending.options.length >= 2);
    assert.ok(readPending(pendingPath)); // a pure read sees the same pending

    gate.answer({ decision: 'allow' });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    assert.equal(gate.current(), null); // after the answer the pending is gone
    assert.equal(readPending(pendingPath), null);
    // no leftover temp file either (rename consumed it)
    assert.equal(readPending(`${pendingPath}.${process.pid}.tmp`), null);
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result, { decision: 'allow' });
  });
});

test('answer(deny) → the mock receives {decision:deny, reason:denied by a human}', async () => {
  await withGateSession(PERMISSION_SCRIPT, {}, async ({ gate, session, recordPath }) => {
    const sendPromise = session.send('hi');
    await waitFor(() => gate.current());
    gate.answer({ decision: 'deny' });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result, { decision: 'deny', reason: 'denied by a human' });
  });
});

test('two questions: values match by index and option.value, multi-select joins', async () => {
  await withGateSession(QUESTION_SCRIPT, {}, async ({ gate, session, recordPath }) => {
    const sendPromise = session.send('hi');
    await waitFor(() => gate.current());
    gate.answer({ values: ['2', ['a', 'b']] });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result, {
      action: 'accept',
      content: { answers: { 'pick a mode': 'safe', 'pick modules': 'module A, module B' } },
    });
  });
});

test('matching by label also counts as correct', async () => {
  await withGateSession(QUESTION_SCRIPT, {}, async ({ gate, session, recordPath }) => {
    const sendPromise = session.send('hi');
    await waitFor(() => gate.current());
    gate.answer({ values: ['fast', 'module B'] });
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
    assert.deepEqual(answers[0].result.content.answers, { 'pick a mode': 'fast', 'pick modules': 'module B' });
  });
});

test('answers that do not match: answer throws ExecutorError and pending.json stays', async () => {
  await withGateSession(QUESTION_SCRIPT, {}, async ({ gate, session }) => {
    const sendPromise = session.send('hi');
    await waitFor(() => gate.current());
    assert.throws(() => gate.answer({ values: ['nonexistent', 'a'] }), (e) => e?.name === 'ExecutorError');
    assert.equal(gate.current().kind, 'question'); // the pending was not removed, it can be answered again
    gate.answer({ values: ['1', ['a']] }); // answer correctly this time, the turn continues
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
  });
});

test('answer throws ExecutorError when nothing is pending', () => {
  const gate = createPendingGate({ pendingPath: path.join(os.tmpdir(), `zcode-pending-none-${Date.now()}.json`) });
  assert.throws(() => gate.answer({ decision: 'allow' }), (e) => e?.name === 'ExecutorError');
  assert.equal(gate.current(), null);
});

test('answering synchronously inside onPending also works (no deadlock)', async () => {
  // T1.2b item 4: currentEntry is registered before the disk write and the onPending call
  await withGateSession(
    PERMISSION_SCRIPT,
    {
      onPending: (pending, gate) => {
        // answering synchronously inside onPending: if currentEntry were registered after onPending,
        // this would throw "nowhere to go"
        gate.answer({ decision: 'allow' });
      },
    },
    async ({ session, client, pendingPath, recordPath }) => {
      const result = await session.send('hi');
      assert.equal(result.outcome, 'done');
      assert.equal(readPending(pendingPath), null);
    },
  );
});

test('two reverse requests arriving back to back: the second queues, landing on disk only after the first is answered', async () => {
  const script = {
    serverRequestsDelayMs: 300,
    serverRequests: [
      {
        method: 'interaction/requestPermission',
        params: { requestId: 'rq1', toolName: 'Bash', input: { command: 'ls' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'deny_once' }] },
      },
      { method: 'interaction/requestUserInput', params: { requestId: 'rq2', questions: [{ question: 'continue?', options: [{ label: 'Continue' }] }] } },
    ],
  };
  await withGateSession(script, {}, async ({ gate, recordPath }) => {
    const first = await waitFor(() => gate.current());
    assert.equal(first.kind, 'permission'); // the second is queued; pendingPath holds only the first
    assert.equal(first.requestId, 'rq1');
    gate.answer({ decision: 'allow' });
    const second = await waitFor(() => (gate.current()?.kind === 'question' ? gate.current() : undefined));
    assert.equal(second.requestId, 'rq2');
    gate.answer({ values: ['Continue'] });
    const answers = await waitFor(() => {
      const list = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
      return list.length >= 2 ? list : undefined;
    });
    assert.deepEqual(answers[0].result, { decision: 'allow' });
    assert.deepEqual(answers[1].result, { action: 'accept', content: { answers: { 'continue?': 'Continue' } } });
    assert.equal(gate.current(), null);
  });
});

test('ZCE-6 F4: gate.abort() aborts the current pending and deletes pending.json without blocking later queued requests', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-pending-abort-'));
  mockDirs.push(dir);
  const pendingPath = path.join(dir, 'pending.json');
  const gate = createPendingGate({ pendingPath });

  const p1 = gate.handlers.permission({
    requestId: 'rq_abort_1',
    toolName: 'Write',
    input: { file_path: 'a.txt' },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  });
  const p2 = gate.handlers.permission({
    requestId: 'rq_abort_2',
    toolName: 'Write',
    input: { file_path: 'b.txt' },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  });
  await waitFor(() => (gate.current()?.requestId === 'rq_abort_1' ? true : undefined));
  const p1Rejected = assert.rejects(p1, (err) => err?.name === 'ExecutorError');
  assert.equal(gate.abort('turn timed out, aborting the pending request'), true);
  await p1Rejected;

  const second = await waitFor(() => (gate.current()?.requestId === 'rq_abort_2' ? gate.current() : undefined));
  assert.equal(second.requestId, 'rq_abort_2');
  gate.answer({ decision: 'allow' });
  assert.deepEqual(await p2, { decision: 'allow' });
  assert.equal(gate.current(), null);
});

test('ZCE-6 F4: gate.close() rejects the current and queued pending requests, and after an in-flight review() falls back it still does not write pending.json', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-gate-close-'));
  mockDirs.push(dir);
  const pendingPath = path.join(dir, 'pending.json');
  const seenOnPending = [];
  const pendingGate = createPendingGate({
    pendingPath,
    onPending: (p) => seenOnPending.push(p.requestId),
  });

  const p1 = pendingGate.handlers.permission({
    requestId: 'rq_close_1',
    toolName: 'Write',
    input: { file_path: 'a.txt' },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  });
  const p2 = pendingGate.handlers.permission({
    requestId: 'rq_close_2',
    toolName: 'Write',
    input: { file_path: 'b.txt' },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  });
  await waitFor(() => (pendingGate.current()?.requestId === 'rq_close_1' ? true : undefined));
  const r1 = assert.rejects(p1, (err) => err?.code === PENDING_ABORTED);
  const r2 = assert.rejects(p2, (err) => err?.code === PENDING_ABORTED);
  assert.equal(pendingGate.close('turn already ended'), true);
  await Promise.all([r1, r2]);
  assert.deepEqual(seenOnPending, ['rq_close_1'], 'after close() the queued rq_close_2 must not hit disk or trigger onPending');
  assert.equal(readPending(pendingPath), null);

  // simulate an in-flight review() that throws and falls back only after the turn ended: after close() no pending.json
  // is written and no gate-error is recorded
  const events = [];
  let releaseReview;
  const fullGate = createGate({
    cwd: dir,
    config: { home: dir },
    pendingPath,
    onPending: () => seenOnPending.push('unexpected'),
    complete: () => new Promise((_, reject) => { releaseReview = () => reject(new Error('client closed')); }),
    evidenceProbe: { fileExists: () => false, commandExists: () => false },
    getIntent: () => [],
    getPriorActions: () => [],
    appendEvent: (e) => events.push(e),
  });
  const inflight = fullGate.handlers.permission({
    requestId: 'rq_inflight_review',
    toolName: 'Bash',
    input: { command: 'echo hi' },
    options: [{ optionId: 'allow', kind: 'allow_once' }],
  });
  await waitFor(() => (typeof releaseReview === 'function' ? true : undefined));
  fullGate.close('turn already ended');
  releaseReview();
  await assert.rejects(inflight, (err) => err?.code === PENDING_ABORTED);
  assert.equal(readPending(pendingPath), null);
  assert.deepEqual(events, []);
});
