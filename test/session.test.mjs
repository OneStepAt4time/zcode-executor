// Behavior tests for lib/session.mjs: attachSession / Session / settleTurn.
// Everything runs against test/mock-appserver.mjs (the T0.3 helpers): no real-app session/send, no quota spent.
// From 3.12 on the mock asks for provider runtime headers before every turn (verified.md "3.12.2 direct-probe
// measurements" table row 5), so every spawn passes providerAuth answering with the startMock key, otherwise no turn can run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppServerClient } from '../lib/appserver.mjs';
import { attachSession, settleTurn } from '../lib/session.mjs';
import { buildOffPeakAccountConfig, builtinRevision } from '../lib/offpeak-provider.mjs';
import { startMock, waitFor, readRecord, killAll } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pids = [];
const mockDirs = [];
test.after(async () => {
  killAll(pids);
  for (const dir of mockDirs) await rm(dir, { recursive: true, force: true });
});

const SESSION_ID = 'sess_test-1';

// Common shell for mock + client + attached session; eventsPath is chosen by this shell inside a temp dir (the path convention belongs to the caller).
// A spawn failure must still clean temp dirs and shut down the half-started client (T2.7 item 3)
async function withSession(script, opts, fn) {
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const eventsPath = path.join(mock.dir, 'nested', 'dir', 'events.jsonl');
  const stderrLines = [];
  let client = null;
  try {
    client = await AppServerClient.spawn({
      zcodePath: mock.zcodePath,
      cwd: mock.dir,
      env: mock.env,
      providerAuth: () => mock.apiKey,
      onStderr: (line) => stderrLines.push(line),
    });
    pids.push(client.pid);
    const session = await attachSession({
      client,
      sessionId: SESSION_ID,
      cwd: mock.dir,
      eventsPath,
      handlers: opts.handlers,
      onEvent: opts.onEvent,
      secrets: opts.secrets,
    });
    // Off-peak turns need the account config pushed first (mock mirrors the real app: without it or with a wrong
    // revision, the turn fails with provider_not_found)
    if (opts.authorizeOffPeak) {
      await client.request(
        'provider/updateAccountConfig',
        buildOffPeakAccountConfig({ family: 'bigmodel', basedOnZCodeBuiltinRevision: builtinRevision(mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) }),
      );
    }
    return await fn({ session, eventsPath, recordPath: mock.recordPath, client, stderrLines });
  } finally {
    if (client) await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
}

test('settleTurn: completed → done, lastText joins text_delta, usage passed through; without assistantMessageId lastMessageText equals lastText', () => {
  const settled = settleTurn([
    { type: 'turn.started', payload: {} },
    { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hello' } },
    { type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: 'must not appear' } },
    { type: 'model.streaming', payload: { kind: 'text_delta', delta: ', world' } },
    { type: 'turn.completed', payload: { resultType: 'success', usage: { totalTokens: 42 } } },
  ]);
  assert.deepEqual(settled, {
    outcome: 'done', reason: null, lastText: 'hello, world', lastMessageText: 'hello, world',
    usage: { totalTokens: 42 }, errorCode: null, errorReason: null,
  }); // events carry no assistantMessageId (old shape): all deltas count as one message, both fields equal
});

test('settleTurn: lastMessageText only takes deltas of the last assistantMessageId (the final reply); lastText still joins the whole turn', () => {
  const settled = settleTurn([
    { type: 'turn.started', payload: {} },
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'Reading the task file first. ' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'Starting to change the code. ' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: 'Changes done, ' } },
    { type: 'model.streaming', payload: { assistantMessageId: 'm2', kind: 'text_delta', delta: 'tests all green.' } },
    { type: 'turn.completed', payload: { resultType: 'success' } },
  ]);
  assert.equal(settled.lastText, 'Reading the task file first. Starting to change the code. Changes done, tests all green.');
  assert.equal(settled.lastMessageText, 'Changes done, tests all green.');
  assert.equal(settleTurn([]).lastMessageText, ''); // empty turn: both fields are empty strings
});

test('settleTurn: a failed error.code is normalized to a string in errorCode; without a code it is null', () => {
  assert.equal(settleTurn([{ type: 'turn.failed', payload: { error: { code: 1308, message: 'x' } } }]).errorCode, '1308');
  assert.equal(settleTurn([{ type: 'turn.failed', payload: { error: { code: '3104', message: 'x' } } }]).errorCode, '3104');
  assert.equal(settleTurn([{ type: 'turn.failed', payload: { error: { message: 'x' } } }]).errorCode, null);
  assert.equal(settleTurn([{ type: 'turn.started', payload: {} }]).errorCode, null);
});

test('settleTurn: failed carries error.message', () => {
  const failed = settleTurn([{ type: 'turn.failed', payload: { error: { code: 1308, message: 'prompt is running' } } }]);
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.reason, 'prompt is running');
  const none = settleTurn([{ type: 'turn.started', payload: {} }]);
  assert.equal(none.outcome, null);
});

// One case per resultType (2026-09-21, checked against ZCode source: non-success still goes through turn.completed,
// not turn.failed; these two are the only end events)
test('settleTurn: missing resultType → done', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { usage: { totalTokens: 3 } } }]);
  assert.deepEqual(settled, { outcome: 'done', reason: null, lastText: '', lastMessageText: '', usage: { totalTokens: 3 }, errorCode: null, errorReason: null });
});

test('settleTurn: null resultType also counts as missing → done', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: null, usage: { totalTokens: 3 } } }]);
  assert.deepEqual(settled, { outcome: 'done', reason: null, lastText: '', lastMessageText: '', usage: { totalTokens: 3 }, errorCode: null, errorReason: null });
});

test('settleTurn: resultType success → done', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'success', usage: { totalTokens: 4 } } }]);
  assert.deepEqual(settled, { outcome: 'done', reason: null, lastText: '', lastMessageText: '', usage: { totalTokens: 4 }, errorCode: null, errorReason: null });
});

test('settleTurn: resultType cancelled → outcome cancelled, reason explains the stop', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'cancelled', usage: { totalTokens: 0 } } }]);
  assert.deepEqual(settled, {
    outcome: 'cancelled',
    reason: 'the turn was stopped (resultType=cancelled)',
    lastText: '',
    lastMessageText: '',
    usage: { totalTokens: 0 },
    errorCode: null,
    errorReason: null,
  });
});

test('settleTurn: resultType error_max_turns → failed, reason carries the resultType value', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'error_max_turns' } }]);
  assert.equal(settled.outcome, 'failed');
  assert.equal(settled.reason, 'turn.completed resultType=error_max_turns');
});

test('settleTurn: resultType error_max_budget → failed', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'error_max_budget' } }]);
  assert.equal(settled.outcome, 'failed');
  assert.equal(settled.reason, 'turn.completed resultType=error_max_budget');
});

test('settleTurn: resultType error_during_execution → failed', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'error_during_execution' } }]);
  assert.equal(settled.outcome, 'failed');
  assert.equal(settled.reason, 'turn.completed resultType=error_during_execution');
});

test('settleTurn: resultType error_max_tool_calls → failed', () => {
  const settled = settleTurn([{ type: 'turn.completed', payload: { resultType: 'error_max_tool_calls' } }]);
  assert.equal(settled.outcome, 'failed');
  assert.equal(settled.reason, 'turn.completed resultType=error_max_tool_calls');
});

test('send after attach: events land on disk in order, outcome done, lastText and usage correct', async () => {
  const script = {
    turns: [
      {
        events: [
          { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'hello' } },
          { type: 'model.streaming', payload: { kind: 'text_delta', delta: ', world' } },
          { type: 'tool.updated', payload: { toolName: 'Bash' } },
        ],
      },
    ],
  };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    const result = await session.send('run a command');
    assert.equal(result.outcome, 'done');
    assert.equal(result.reason, null);
    assert.equal(result.lastText, 'hello, world');
    assert.deepEqual(result.usage, { totalTokens: 0 });
    assert.match(result.startedAt, /^\d{4}-\d{2}-\d{2}T/); // ISO 8601 (RULES §6)
    assert.match(result.endedAt, /^\d{4}-\d{2}-\d{2}T/);
    const raw = await readFile(eventsPath, 'utf8');
    const events = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      events.map((e) => e.type),
      ['turn.started', 'model.streaming', 'model.streaming', 'tool.updated', 'turn.completed'],
    );
    assert.ok(events.every((e) => e.sessionId === SESSION_ID));
  });
});

test('scenario enables runtimeHeaders and spawn gave no providerAuth → the turn fails before the model request, reason names the provider missing a key', async () => {
  const script = { runtimeHeaders: true, turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'must not arrive' } }] }] };
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env, onStderr: () => {} });
  pids.push(client.pid);
  try {
    const session = await attachSession({ client, sessionId: SESSION_ID, cwd: mock.dir, eventsPath: path.join(mock.dir, 'events.jsonl') });
    const result = await session.send('hi');
    assert.equal(result.outcome, 'failed');
    assert.equal(result.reason, 'zcode-executor has no API key for provider zcode-executor, the model request cannot be sent');
    assert.equal(result.lastText, '');
  } finally {
    await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
});

test('scenario fails the turn → outcome failed, reason is the message from the scenario', async () => {
  const script = {
    turns: [{ fail: { code: 1308, message: 'prompt is running' } }],
  };
  await withSession(script, {}, async ({ session }) => {
    const result = await session.send('hi');
    assert.equal(result.outcome, 'failed');
    assert.equal(result.reason, 'prompt is running');
  });
});

test('only an unknown end event → not settled, outcome null', async () => {
  const script = {
    turns: [
      {
        hang: true, // block the engine-pushed turn.completed to create an "unknown event only" turn
        events: [
          // Any type outside the event enum (the removed end event of the old protocol is among these)
          { type: 'turn.finished', payload: { status: 'success', inputTokens: 1, outputTokens: 4, totalTokens: 5 } },
        ],
      },
    ],
  };
  await withSession(script, {}, async ({ session }) => {
    // 2026-09-21, checked against ZCode source: the only end events are turn.completed / turn.failed;
    // unknown events are only written to disk, never settle; the turn waits for a real end event (never arrives
    // here, so it ends by timeout)
    const result = await session.send('hi', { timeoutMs: 300 });
    assert.equal(result.outcome, 'timeout');
    assert.deepEqual(result.usage, null);
  });
});

test('hang + timeoutMs → outcome timeout, and the session/stop in the mock record carries an id (a request, not a notification)', async () => {
  const script = { turns: [{ hang: true }] };
  await withSession(script, {}, async ({ session, recordPath }) => {
    const startedAt = Date.now();
    const result = await session.send('hi', { timeoutMs: 300 });
    assert.equal(result.outcome, 'timeout');
    assert.match(result.reason, /turn timed out/);
    // Grace period is capped at 5 seconds (fixed by the task spec); total elapsed should be a bit over 300ms + 5s, never unbounded
    assert.ok(Date.now() - startedAt < 8000);
    const record = readRecord(recordPath);
    // 2026-09-21, checked against ZCode source: app-server ignores messages without id; session/stop must carry one to be handled
    assert.ok(record.some((m) => m.method === 'session/stop' && m.id !== undefined));
  });
});

test('exitAfter session/send → outcome exited, reason carries the exit code', async () => {
  const script = { exitAfter: 'session/send' };
  await withSession(script, {}, async ({ session }) => {
    const result = await session.send('hi');
    assert.equal(result.outcome, 'exited');
    assert.match(result.reason, /code=3/);
  });
});

test('two sends run serially: the second turn has its own lastText, and both turns left events', async () => {
  const script = {
    turns: [
      { events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'turn one' } }] },
      { events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'turn two' } }] },
    ],
  };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    const first = await session.send('a');
    assert.equal(first.lastText, 'turn one');
    const second = await session.send('b');
    assert.equal(second.lastText, 'turn two');
    assert.ok(!second.lastText.includes('turn one'));
    const raw = await readFile(eventsPath, 'utf8');
    const events = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.equal(events.filter((e) => e.type === 'turn.started').length, 2);
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 2);
  });
});

test('steer mid-turn goes through v4/command sendText (requestedDelivery guide): delivery queue, events include turn.steerQueued', async () => {
  // The session must first be created via session/create (the v4 gateway only accepts created sessions,
  // local probe 2026-09-21); attach uses the created id
  const script = {
    turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'take it slow' }, delayMs: 400 }] }],
  };
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const client = await AppServerClient.spawn({
    zcodePath: mock.zcodePath,
    cwd: mock.dir,
    env: mock.env,
    providerAuth: () => mock.apiKey,
    onStderr: () => {},
  });
  pids.push(client.pid);
  try {
    const created = await client.request(
      'session/create',
      { workspace: { workspacePath: mock.dir, workspaceKey: mock.dir }, mode: 'build', persistence: 'immediate', titleGenerationEnabled: false },
      { timeoutMs: 2000 },
    );
    const eventsPath = path.join(mock.dir, 'nested', 'events.jsonl');
    const session = await attachSession({ client, sessionId: created.session.sessionId, cwd: mock.dir, eventsPath, resume: false });
    const sendPromise = session.send('run slowly');
    // Wait for turn.started to land on disk before steering: the mock sets activeTurn as soon as the send arrives,
    // so at this moment the v4 sendText takes the queueing guide path
    await waitFor(async () => {
      try {
        return (await readFile(eventsPath, 'utf8')).includes('turn.started') ? true : undefined;
      } catch {
        return undefined;
      }
    });
    const ack = await session.steer('a steer line');
    assert.equal(ack.accepted, true);
    assert.equal(ack.delivery, 'queue');
    assert.equal(ack.status, 'accepted');
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    assert.equal(result.lastText, 'take it slow'); // the steer text does not mix into this turn's body
    // Record file: the v4/command envelope really went out, with the right type and requestedDelivery
    const envelope = readRecord(mock.recordPath).filter((m) => m.method === 'v4/command').pop();
    assert.equal(envelope.params.type, 'sendText');
    assert.equal(envelope.params.payload.text, 'a steer line');
    assert.equal(envelope.params.payload.requestedDelivery, 'guide');
    // The old event stream still carries the steer lifecycle events (2026-09-21, checked against ZCode source:
    // steerQueued/steerDrained are ordinary turn events)
    const events = (await readFile(eventsPath, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    const queued = events.find((e) => e.type === 'turn.steerQueued');
    assert.equal(queued.payload.input, 'a steer line');
    assert.equal(typeof queued.payload.queryId, 'string');
    assert.ok(events.some((e) => e.type === 'turn.steerDrained'));
  } finally {
    await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
});

test('steer while idle → throws ExecutorError (delivery=startNow) and automatically sends a v4 stop to kill the unplanned turn', async () => {
  // 2026-09-21, checked against ZCode source: an idle session that receives sendText starts a new turn right away
  // (startNow); the runner observes in 500ms rounds, so a steer may arrive after the turn has finished — that is an
  // unplanned turn, and steer must stop it immediately and treat it as a failure.
  // The session is created first (the v4 gateway only accepts created ones); while idle, sendText starts a new turn
  // using turn 0 directly; delayMs 300 keeps the unplanned turn alive long enough that the v4 stop lands inside an
  // active turn (the stop ends it as cancelled)
  const script = {
    turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'must not run' }, delayMs: 300 }] }],
  };
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const client = await AppServerClient.spawn({
    zcodePath: mock.zcodePath,
    cwd: mock.dir,
    env: mock.env,
    providerAuth: () => mock.apiKey,
    onStderr: () => {},
  });
  pids.push(client.pid);
  try {
    const created = await client.request(
      'session/create',
      { workspace: { workspacePath: mock.dir, workspaceKey: mock.dir }, mode: 'build', persistence: 'immediate', titleGenerationEnabled: false },
      { timeoutMs: 2000 },
    );
    const eventsPath = path.join(mock.dir, 'nested', 'events.jsonl');
    const session = await attachSession({ client, sessionId: created.session.sessionId, cwd: mock.dir, eventsPath, resume: false });
    await assert.rejects(session.steer('a steer line'), (err) => {
      assert.match(err.message, /the turn had already ended when the steer arrived/);
      assert.match(err.message, /v4 stop/);
      assert.equal(err.details.delivery, 'startNow');
      assert.equal(typeof err.details.commandId, 'string');
      return true;
    });
    // The stop really went out: the mock record has a v4/command with type:'stop'
    await waitFor(async () => (readRecord(mock.recordPath).some((m) => m.method === 'v4/command' && m.params?.type === 'stop') ? true : undefined));
    // The unplanned turn was ended by the stop: the events file then has a turn.completed with resultType:'cancelled'
    await waitFor(async () => {
      try {
        const events = (await readFile(eventsPath, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
        return events.some((e) => e.type === 'turn.completed' && e.payload?.resultType === 'cancelled') ? true : undefined;
      } catch {
        return undefined;
      }
    });
  } finally {
    await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
});

test('steer aimed at a nonexistent session → throws proto.sessionNotFound', async () => {
  // SESSION_ID was never session/create'd in the mock: the v4 gateway only checks session existence (local probe 2026-09-21)
  await withSession({}, {}, async ({ session }) => {
    await assert.rejects(session.steer('a steer that cannot get in'), (err) => {
      assert.match(err.message, /proto\.sessionNotFound/);
      assert.equal(err.details.reasonCode, 'proto.sessionNotFound');
      assert.equal(err.details.type, 'sendText');
      return true;
    });
  });
});

test('a second session/send mid-turn is still rejected with -32010 (steering moved to v4/command, this no longer sends it)', async () => {
  const script = {
    turns: [
      {
        events: [{ type: 'model.streaming', delayMs: 300, payload: { kind: 'text_delta', delta: 'take it slow' } }],
      },
    ],
  };
  await withSession(script, {}, async ({ session, client, eventsPath, recordPath }) => {
    const sendPromise = session.send('run slowly');
    // Wait for turn.started to land on disk: the mock pushes it after setting activeTurn, so another session/send
    // now must hit -32010
    await waitFor(async () => {
      try {
        return (await readFile(eventsPath, 'utf8')).includes('turn.started') ? true : undefined;
      } catch {
        return undefined;
      }
    });
    // 2026-09-21, checked against ZCode source: since 3.12.2 a session/send while a turn runs is rejected outright
    // (the 3.11 queued-interleave behavior is gone)
    await assert.rejects(
      client.request('session/send', { sessionId: SESSION_ID, content: 'a steer line' }),
      (err) => {
        assert.match(err.message, /A prompt is already running for this session/);
        assert.equal(err.details.code, -32010);
        return true;
      },
    );
    const result = await sendPromise;
    assert.equal(result.outcome, 'done');
    assert.equal(result.lastText, 'take it slow'); // the rejected delivery does not affect this turn
    const sends = readRecord(recordPath).filter((m) => m.method === 'session/send');
    assert.equal(sends.length, 2);
    assert.equal(sends[1].params.content, 'a steer line'); // the second one really went out and was rejected by the mock
  });
});

test('handlers.permission: receives params (toolName/input/options), the answer goes back to the mock, and the turn continues', async () => {
  const seen = [];
  const script = {
    turns: [{ permission: { toolName: 'Bash', input: { command: 'rm -rf /tmp/x' }, reason: 'clean up the temporary directory' } }],
  };
  await withSession(
    script,
    {
      handlers: {
        permission: async (params) => {
          seen.push(params);
          return { decision: 'allow', reason: 'allow' };
        },
      },
    },
    async ({ session, recordPath }) => {
      const result = await session.send('do the work');
      assert.equal(result.outcome, 'done');
      assert.equal(seen.length, 1);
      assert.equal(seen[0].toolName, 'Bash');
      assert.deepEqual(seen[0].input, { command: 'rm -rf /tmp/x' });
      assert.ok(Array.isArray(seen[0].options));
      assert.ok(seen[0].options.some((o) => o.kind === 'allow_once'));
      const record = readRecord(recordPath);
      const answers = record.filter((m) => m.id !== undefined && m.method === undefined && m.result?.headersApplied === undefined);
      assert.deepEqual(answers[0].result, { decision: 'allow', reason: 'allow' });
    },
  );
});

test('the next turn reuses the previous requestId: the approval handler still runs again, never reusing the cached approval (audit D9-3)', async () => {
  const seen = [];
  const permission = { toolName: 'Bash', input: { command: 'ls' }, reason: 'list the directory', requestId: 'req_reused' };
  const script = { turns: [{ permission }, { permission: { ...permission, input: { command: 'rm -rf ~' } } }] };
  await withSession(
    script,
    {
      handlers: {
        permission: async (params) => {
          seen.push(params.input.command);
          // First turn approves; second turn, same requestId but a different command, denies this time
          return seen.length === 1 ? { decision: 'allow' } : { decision: 'deny', reason: 'denied by a human' };
        },
      },
    },
    async ({ session, recordPath }) => {
      assert.equal((await session.send('turn one')).outcome, 'done');
      assert.equal((await session.send('turn two')).outcome, 'done');
      assert.deepEqual(seen, ['ls', 'rm -rf ~'], 'the second turn must go through the approval handler again');
      const answers = readRecord(recordPath)
        .filter((m) => m.id !== undefined && m.method === undefined && m.result?.decision !== undefined)
        .map((m) => m.result.decision);
      assert.deepEqual(answers, ['allow', 'deny']);
    },
  );
});

test('resume failure → attachSession rejects, details.data passed through', async () => {
  const script = { errors: { 'session/resume': { code: -32602, message: 'no such session', data: { details: ['the session does not exist'] } } } };
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env });
  pids.push(client.pid);
  try {
    await assert.rejects(
      attachSession({
        client,
        sessionId: SESSION_ID,
        cwd: mock.dir,
        eventsPath: path.join(mock.dir, 'events.jsonl'),
      }),
      (err) => {
        assert.equal(err.details.code, -32602);
        assert.deepEqual(err.details.data.details, ['the session does not exist']);
        return true;
      },
    );
  } finally {
    await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
});

test('events of other session ids are not written to disk', async () => {
  const script = {
    turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'its own' } }] }],
    strayEvents: [{ sessionId: 'sess_other', type: 'turn.completed', payload: { resultType: 'success' } }],
  };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    const result = await session.send('hi');
    assert.equal(result.outcome, 'done');
    const raw = await readFile(eventsPath, 'utf8');
    const events = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.ok(events.every((e) => e.sessionId === SESSION_ID)); // the stray one never got in
    // Exactly one own turn.completed (the stray same-named event was filtered)
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);
  });
});

test('the eventsPath directory is created automatically when missing (directory first, then append)', async () => {
  const script = { turns: [{ hang: true }] };
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-session-test-'));
  try {
    const mock = await startMock({ script });
    mockDirs.push(mock.dir);
    const eventsPath = path.join(tmp, 'a', 'b', 'events.jsonl');
    const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env, providerAuth: () => mock.apiKey });
    pids.push(client.pid);
    const session = await attachSession({ client, sessionId: SESSION_ID, cwd: mock.dir, eventsPath });
    const result = await session.send('hi', { timeoutMs: 200 });
    assert.equal(result.outcome, 'timeout');
    const raw = await readFile(eventsPath, 'utf8'); // directory was created and the file has content
    assert.ok(raw.includes('turn.started'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('the send timeout timer is canceled once the turn ends; the process does not keep spinning', async () => {
  const script = {
    turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'quickly' } }] }],
  };
  await withSession(script, {}, async ({ session }) => {
    const startedAt = Date.now();
    const result = await session.send('hi', { timeoutMs: 5000 }); // deliberately large; the turn ends in ~33ms
    assert.equal(result.outcome, 'done');
    assert.ok(Date.now() - startedAt < 1000); // T1.1b item 1: no full 5-second wait
    await sleep(50);
    assert.equal(process.getActiveResourcesInfo().includes('Timeout'), false); // the branch timer is gone
  });
});

test('after the previous turn was stopped, leftover end events must not make the next send look falsely done', async () => {
  const script = {
    turns: [
      // Turn 1: completed arrives only after timeout+grace have both passed (its seq lands on the old timeline);
      // the stop arrives at 300ms, and the mock ends it with resultType=cancelled at the 5600ms checkpoint
      { events: [{ type: 'turn.completed', delayMs: 5600, payload: { resultType: 'success' } }] },
      { hang: true }, // Turn 2: hangs, waiting to be polluted by the previous turn's end event
    ],
  };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    const first = await session.send('a', { timeoutMs: 300 });
    assert.equal(first.outcome, 'timeout'); // 5s grace exhausted, the mock end event still not there
    // Wait until the mock side really finished the turn (the cancelled turn.completed is on disk) before the second
    // send: without waiting, it would hit the "turn already running" -32010 rejection
    await waitFor(async () => {
      let events = [];
      try {
        const raw = await readFile(eventsPath, 'utf8');
        events = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      } catch {
        // file not created yet; treat as empty
      }
      return events.some((e) => e.type === 'turn.completed' && e.payload?.resultType === 'cancelled') ? true : undefined;
    });
    const second = await session.send('b', { timeoutMs: 300 });
    // T1.1b item 2: an end event from the previous timeline must not count as the end of the second turn
    assert.equal(second.outcome, 'timeout');
    assert.equal(second.lastText, '');
  });
});

test('send timeout → stop request → mock pushes cancelled → externally still reported as timeout', async () => {
  const script = {
    turns: [{ events: [{ type: 'turn.completed', delayMs: 1000, payload: { resultType: 'success' } }] }],
  };
  await withSession(script, {}, async ({ session, recordPath, eventsPath }) => {
    const startedAt = Date.now();
    const result = await session.send('hi', { timeoutMs: 300 });
    // As long as this send timed out, whatever end event arrives within the grace period is still reported as
    // timeout (exit code 3: re-send and keep going). Case 4 "turn failed" and case 3 "cancelled then re-send" are
    // handled differently by users; the fact "it was a timeout" must not be lost
    assert.equal(result.outcome, 'timeout');
    assert.match(result.reason, /session\/stop sent/);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 300 && elapsed < 5000); // returns as soon as cancelled arrives, no full 5s grace wait
    // But the stop really worked: a request with id went out, and the mock ended the turn with resultType=cancelled
    const stops = readRecord(recordPath).filter((m) => m.method === 'session/stop');
    assert.equal(stops.length, 1);
    assert.ok(stops[0].id !== undefined); // a request carrying an id
    const raw = await readFile(eventsPath, 'utf8');
    const completed = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .find((e) => e.type === 'turn.completed');
    assert.equal(completed.payload.resultType, 'cancelled'); // the scenario's success was not pushed; the stop's cancelled was
  });
});

test('stop() returns the mock result, and the record carries the id', async () => {
  await withSession({}, {}, async ({ session, recordPath }) => {
    const result = await session.stop(); // stop while idle: the mock answers {}
    assert.deepEqual(result, {});
    const stops = readRecord(recordPath).filter((m) => m.method === 'session/stop');
    assert.equal(stops.length, 1);
    assert.ok(stops[0].id !== undefined);
    assert.equal(stops[0].params.sessionId, SESSION_ID);
  });
});

test('after Session.close() the mock record contains session/close', async () => {
  await withSession({}, {}, async ({ session, recordPath, client }) => {
    await session.close();
    const record = readRecord(recordPath);
    const closes = record.filter((m) => m.method === 'session/close');
    assert.equal(closes.length, 1);
    assert.equal(closes[0].params.sessionId, SESSION_ID);
    await client.exited; // client.close() came along too
  });
});

test('background-task turns (inputSource=background_task) are ignored entirely', async () => {
  const script = {
    turns: [
      {
        hang: true, // block the engine-pushed end event; the whole segment is on the "background" timeline
        events: [
          { type: 'turn.started', payload: { inputSource: 'background_task' } },
          { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'background ' } },
          { type: 'turn.completed', payload: { resultType: 'success' } },
        ],
      },
    ],
  };
  await withSession(script, {}, async ({ session }) => {
    const result = await session.send('hi', { timeoutMs: 300 });
    // T1.1b item 7: background-turn events never participate in settling — otherwise this would count as done
    assert.equal(result.outcome, 'timeout');
    assert.equal(result.lastText, '');
  });
});

test('notifications that are not session/event land on disk as {method, params}', async () => {
  const script = {
    turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'x' } }] }],
    strayEvents: [{ method: 'process/mcpTelemetry', sessionId: SESSION_ID, params: { foo: 'bar' } }],
  };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    const result = await session.send('hi');
    assert.equal(result.outcome, 'done');
    const raw = await readFile(eventsPath, 'utf8');
    const events = raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    const telemetry = events.filter((e) => e.method === 'process/mcpTelemetry');
    assert.equal(telemetry.length, 1); // T1.1b item 11: the {method, params} shape lands on disk
    assert.deepEqual(telemetry[0].params.foo, 'bar');
  });
});

// ---------- Off-peak turns (decisions D20, verified.md "off-peak task probes" 2026-09-27, App 3.14.1) ----------

// Test credentials: long enough (scrubValues only scrubs values ≥ 8 chars) and disjoint from other strings in the tests
const TEST_JWT = 'test-jwt-header.test-jwt-payload.test-jwt-signature';
const TEST_PLAN_KEY = 'test-plan-key-0123456789abcdef';
const OFFPEAK_EXTRA = {
  modelSelection: { providerId: 'account:bigmodel-offpeak-idle-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } },
  modelExecution: {
    selectionScope: 'execution',
    memoryExtraction: 'skip',
    requestAuth: {
      apiKey: TEST_JWT,
      headers: { Authorization: `Bearer ${TEST_JWT}`, 'X-Coding-Plan-Api-Key': TEST_PLAN_KEY, 'X-Off-Peak-Ticket-ID': '1000000000000000001' },
    },
    subagents: { foregroundModel: 'submission', background: 'deny' },
  },
  offPeakTaskId: 'offpeak-test-1',
  offPeakRunType: 'init',
  toolDenylist: ['CronCreate', 'OffPeakCreate'],
};

test('the send extraParams merge into the session/send params, and the JWT and key in the recorded requestAuth are redacted', async () => {
  await withSession({}, { authorizeOffPeak: true }, async ({ session, recordPath }) => {
    const result = await session.send('off-peak work', { extraParams: OFFPEAK_EXTRA });
    assert.equal(result.outcome, 'done');
    const sent = readRecord(recordPath).find((m) => m.method === 'session/send');
    assert.equal(sent.params.sessionId, SESSION_ID);
    assert.equal(sent.params.content, 'off-peak work');
    assert.deepEqual(sent.params.modelSelection, OFFPEAK_EXTRA.modelSelection);
    assert.equal(sent.params.offPeakTaskId, 'offpeak-test-1');
    assert.equal(sent.params.offPeakRunType, 'init');
    assert.deepEqual(sent.params.toolDenylist, ['CronCreate', 'OffPeakCreate']);
    assert.equal(sent.params.modelExecution.requestAuth.apiKey, '[REDACTED]');
    assert.equal(sent.params.modelExecution.requestAuth.headers.Authorization, '[REDACTED]');
    const raw = await readFile(recordPath, 'utf8');
    assert.ok(!raw.includes(TEST_JWT));
    assert.ok(!raw.includes(TEST_PLAN_KEY));
  });
});

test('the record keeps the ticket id verbatim and only redacts the JWT and plan key (header names case-insensitive)', async () => {
  const lowerHeaders = {
    ...OFFPEAK_EXTRA,
    modelExecution: {
      ...OFFPEAK_EXTRA.modelExecution,
      requestAuth: {
        apiKey: TEST_JWT,
        headers: { authorization: `Bearer ${TEST_JWT}`, 'x-coding-plan-api-key': TEST_PLAN_KEY, 'x-off-peak-ticket-id': '1000000000000000002' },
      },
    },
  };
  await withSession({}, { authorizeOffPeak: true }, async ({ session, recordPath }) => {
    await session.send('turn one', { extraParams: OFFPEAK_EXTRA });
    await session.send('turn two', { extraParams: lowerHeaders });
    const sends = readRecord(recordPath).filter((m) => m.method === 'session/send');
    assert.equal(sends[0].params.modelExecution.requestAuth.headers['X-Off-Peak-Ticket-ID'], '1000000000000000001');
    assert.equal(sends[1].params.modelExecution.requestAuth.headers['x-off-peak-ticket-id'], '1000000000000000002');
    assert.equal(sends[1].params.modelExecution.requestAuth.headers['x-coding-plan-api-key'], '[REDACTED]');
    const raw = await readFile(recordPath, 'utf8');
    assert.ok(!raw.includes(TEST_JWT));
    assert.ok(!raw.includes(TEST_PLAN_KEY));
  });
});

test('turn.failed arriving inside the grace period after a timeout: outcome is still timeout and errorCode is null', async () => {
  // stopIgnored: the stop is answered but does not stop anything; turn.failed arrives within the 5s grace period
  const script = {
    stopIgnored: true,
    turns: [{ hang: true, events: [{ type: 'turn.failed', delayMs: 600, payload: { error: { code: '3102', message: 'off-peak-ticket-expired: x' } } }] }],
  };
  await withSession(script, {}, async ({ session }) => {
    const result = await session.send('hi', { timeoutMs: 300 });
    assert.equal(result.outcome, 'timeout');
    assert.equal(result.errorCode, null);
  });
});

test('an error thrown when session/send is rejected has its message and details scrubbed by secrets', async () => {
  const script = {
    errors: {
      'session/send': { code: -32602, message: `bad auth ${TEST_JWT}`, data: { details: [`key ${TEST_PLAN_KEY} rejected`] } },
    },
  };
  await withSession(script, { secrets: [TEST_JWT, TEST_PLAN_KEY] }, async ({ session }) => {
    await assert.rejects(session.send('hi', { extraParams: OFFPEAK_EXTRA }), (err) => {
      assert.equal(err.name, 'ExecutorError');
      assert.ok(!err.message.includes(TEST_JWT));
      assert.match(err.message, /bad auth <redacted>/);
      assert.ok(!JSON.stringify(err.details).includes(TEST_PLAN_KEY));
      assert.deepEqual(err.details.data.details, ['key <redacted> rejected']);
      assert.equal(err.details.code, -32602);
      return true;
    });
  });
});

test('extraParams cannot override the sessionId and content of session/send', async () => {
  await withSession({}, {}, async ({ session, recordPath }) => {
    const result = await session.send('the real body', { extraParams: { sessionId: 'sess_hijack', content: 'the swapped-out body', offPeakTaskId: 'offpeak-x' } });
    assert.equal(result.outcome, 'done');
    const sent = readRecord(recordPath).find((m) => m.method === 'session/send');
    assert.equal(sent.params.sessionId, SESSION_ID);
    assert.equal(sent.params.content, 'the real body');
    assert.equal(sent.params.offPeakTaskId, 'offpeak-x');
  });
});

test('a turn on an invalid off-peak account → outcome failed, errorCode is the string 3104', async () => {
  // verified.md 2026-09-27: with an invalid or expired account the turn ends as turn.failed and payload.error.code is a string
  const script = { turns: [{ fail: { code: '3104', message: 'off-peak ticket is invalid' } }] };
  await withSession(script, { authorizeOffPeak: true }, async ({ session }) => {
    const result = await session.send('hi', { extraParams: OFFPEAK_EXTRA });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.errorCode, '3104');
    assert.equal(result.reason, 'off-peak ticket is invalid');
  });
});

test('an off-peak turn without the account config pushed → failed with errorCode provider_not_found (mock mirrors the real app)', async () => {
  // verified.md off-peak task probes (2026-09-27): without the config push or with a wrongly computed revision, a
  // turn selecting the off-peak provider fails with provider_not_found
  await withSession({}, {}, async ({ session }) => {
    const result = await session.send('hi', { extraParams: OFFPEAK_EXTRA });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.errorCode, 'provider_not_found');
    // CJK data (B): the app's own provider_not_found message, reproduced verbatim by the mock
    assert.match(result.reason, /Provider Registry 中不存在 Provider: account:bigmodel-offpeak-idle-plan/);
  });
});

test('an off-peak turn with matching authorization but a fake ticket id → failed, errorCode 3104 (mock mirrors the real app)', async () => {
  const fake = { ...OFFPEAK_EXTRA, modelExecution: { ...OFFPEAK_EXTRA.modelExecution, requestAuth: {
    apiKey: TEST_JWT,
    headers: { Authorization: `Bearer ${TEST_JWT}`, 'X-Coding-Plan-Api-Key': TEST_PLAN_KEY, 'X-Off-Peak-Ticket-ID': '1000000000000000000' },
  } } };
  await withSession({}, { authorizeOffPeak: true }, async ({ session }) => {
    const result = await session.send('hi', { extraParams: fake });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.errorCode, '3104');
  });
});

test('settleTurn: turn.failed with attribution.reason fills errorReason; without one it is null', () => {
  // The attribution shape of turn.failed's payload.error comes from zcode.cjs 3.14.1 source, unverified
  const withReason = settleTurn([
    { type: 'turn.started', payload: {} },
    { type: 'turn.failed', payload: { error: { code: 'model_rate_limited', message: 'slow down', attribution: { source: 'provider', reason: 'rate_limited' } } } },
  ]);
  assert.equal(withReason.errorCode, 'model_rate_limited');
  assert.equal(withReason.errorReason, 'rate_limited');
  const without = settleTurn([
    { type: 'turn.started', payload: {} },
    { type: 'turn.failed', payload: { error: { code: '3104', message: 'x' } } },
  ]);
  assert.equal(without.errorReason, null);
});

test('the send result carries errorReason (only failed has a value)', async () => {
  const script = { turns: [{ fail: { code: 'model_request_failed', message: 'boom', attribution: { reason: 'server_error' } } }] };
  await withSession(script, {}, async ({ session }) => {
    const failed = await session.send('hi');
    assert.equal(failed.outcome, 'failed');
    assert.equal(failed.errorReason, 'server_error');
  });
  await withSession({}, {}, async ({ session }) => {
    assert.equal((await session.send('hi')).errorReason, null);
  });
});

test('a normally completed turn has errorCode null', async () => {
  await withSession({}, {}, async ({ session }) => {
    const result = await session.send('hi');
    assert.equal(result.outcome, 'done');
    assert.equal(result.errorCode, null);
  });
});

test('with secrets given: the JWT and key cannot be found in events.jsonl (turn.started echoes the send params with credentials)', async () => {
  const script = { echoSendParamsInTurnStarted: true };
  await withSession(script, { secrets: [TEST_JWT, TEST_PLAN_KEY], authorizeOffPeak: true }, async ({ session, eventsPath }) => {
    const result = await session.send('hi', { extraParams: OFFPEAK_EXTRA });
    assert.equal(result.outcome, 'done');
    const raw = await readFile(eventsPath, 'utf8');
    assert.ok(!raw.includes(TEST_JWT));
    assert.ok(!raw.includes(TEST_PLAN_KEY));
    // After scrubbing each line is still valid JSON, and non-secret fields are untouched
    const started = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).find((e) => e.type === 'turn.started');
    assert.equal(started.payload.intent.offPeakTaskId, 'offpeak-test-1');
    assert.equal(started.payload.intent.modelExecution.requestAuth.apiKey, '<redacted>');
    assert.equal(started.payload.intent.modelExecution.requestAuth.headers.Authorization, 'Bearer <redacted>');
  });
});

test('without secrets: events land on disk verbatim (old behavior unchanged)', async () => {
  const script = { echoSendParamsInTurnStarted: true };
  await withSession(script, {}, async ({ session, eventsPath }) => {
    await session.send('hi', { extraParams: { offPeakTaskId: 'offpeak-plain-1' } });
    const started = (await readFile(eventsPath, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).find((e) => e.type === 'turn.started');
    assert.deepEqual(started.payload.intent, { offPeakTaskId: 'offpeak-plain-1', sessionId: SESSION_ID, content: 'hi' });
  });
});

test('provider/updateAccountConfig: the reply echoes the revision and provider count with status received', async () => {
  await withSession({}, {}, async ({ client, recordPath }) => {
    const params = {
      revision: 'zcode-executor-offpeak:1',
      basedOnZCodeBuiltinRevision: 'zcode-builtin:30:abc',
      providers: { 'account:zai-offpeak-idle-plan': { access: { type: 'zhipu-account', entitled: true } } },
      states: { 'account:zai-offpeak-idle-plan': { availability: 'available', entitled: true, current: true } },
    };
    const reply = await client.request('provider/updateAccountConfig', params);
    assert.deepEqual(reply, { receivedRevision: 'zcode-executor-offpeak:1', providerCount: 1, status: 'received' });
    const recorded = readRecord(recordPath).find((m) => m.method === 'provider/updateAccountConfig');
    assert.deepEqual(recorded.params, params);
  });
});

test('provider/updateAccountConfig: the scenario can make the reply revision mismatch, or answer -32602 directly', async () => {
  await withSession({ accountConfigReply: { receivedRevision: 'stale-revision' } }, {}, async ({ client }) => {
    const reply = await client.request('provider/updateAccountConfig', { revision: 'zcode-executor-offpeak:2', providers: {} });
    assert.equal(reply.receivedRevision, 'stale-revision');
  });
  const errors = { 'provider/updateAccountConfig': { code: -32602, message: 'Invalid params' } };
  await withSession({ errors }, {}, async ({ client }) => {
    await assert.rejects(client.request('provider/updateAccountConfig', { revision: 'r' }), (err) => {
      assert.equal(err.details.code, -32602);
      return true;
    });
  });
});
