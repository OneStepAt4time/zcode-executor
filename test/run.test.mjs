// Behavior tests for the runner and send (T2.3/T2.3b): everything runs against test/mock-appserver.mjs,
// with bin running in subprocesses and ZCODE_EXECUTOR_HOME pointing at a temp dir. The runner is detached:
// each case registers t.after at the top (review T2.3b item 10), and at the end the runner and mock
// processes found in the lock/log are SIGKILLed in one place, leaving no orphans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, readRecord, killAll, waitFor, tmpEnv, hasPosixFileModes, holdFileOpen } from './helpers.mjs';
import { createConfiguredFastScreen } from '../lib/run.mjs';
import { acquireSessionLock, releaseLockIfOwned } from '../lib/runs.mjs';
import { writeFileAtomic, writeJsonAtomic } from '../lib/config.mjs';
import { enqueue } from '../lib/queue.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const runnerPids = [];
const mockPids = [];
test.after(async () => {
  killAll(runnerPids);
  killAll(mockPids);
  // On Windows a child that was just killed lets go of its working directory a moment later; until then rmdir answers
  // EBUSY, so the removal retries those errors (with a linear backoff) instead of failing the whole file's epilogue
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('createConfiguredFastScreen: enabled only with a non-empty config key; disabled and keyless both keep the ZCode fallback', async () => {
  const calls = [];
  const ids = [
    'scope_conflict', 'outside_worktree_write', 'credential_or_exfiltration',
    'destructive_or_external', 'unrelated_or_gratuitous',
  ];
  const fetchImpl = async (_url, init) => {
    calls.push(init);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(ids.map((id) => [id, { type: 'noul', noul: 0.01 }])),
      }),
    };
  };
  assert.equal(createConfiguredFastScreen({ review: { enabled: true, jev: {} } }, { fetchImpl }), undefined);
  assert.equal(createConfiguredFastScreen({ review: { enabled: false, jev: { apiKey: 'never-use' } } }, { fetchImpl }), undefined);

  const screen = createConfiguredFastScreen(
    { review: { enabled: true, jev: { apiKey: 'jev_runner_secret' } } },
    { fetchImpl, knownSecrets: ['provider-secret'] },
  );
  const result = await screen(
    { toolName: 'Bash', args: { command: 'npm test' }, workspaceRoot: '/w' },
    { intent: [{ source: 'task', text: 'run provider-secret tests' }] },
  );
  assert.equal(result.decision, 'pass');
  assert.equal(calls.length, 1);
  assert.match(calls[0].headers.Authorization, /^Bearer /);
  assert.equal(calls[0].body.includes('jev_runner_secret'), false);
  assert.equal(calls[0].body.includes('provider-secret'), false);
});

test('createConfiguredFastScreen: the proxy takes effect only alongside a key; an explicit fetchImpl wins over the proxy (D24)', async () => {
  // Proxy configured without a key: not enabled, keep the ZCode fallback
  assert.equal(createConfiguredFastScreen({ review: { enabled: true, jev: { proxy: 'http://127.0.0.1:1' } } }), undefined);

  // key + proxy (pointing at a surely-dead port) + explicit fetchImpl: fetchImpl wins and the proxy
  // transport is never built; if the proxy were used this fetch would necessarily fail, so a pass
  // proves the explicit fetchImpl was used
  const ids = [
    'scope_conflict', 'outside_worktree_write', 'credential_or_exfiltration',
    'destructive_or_external', 'unrelated_or_gratuitous',
  ];
  const calls = [];
  const fetchImpl = async () => {
    calls.push(1);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(ids.map((id) => [id, { type: 'noul', noul: 0.01 }])),
      }),
    };
  };
  const screen = createConfiguredFastScreen(
    { review: { enabled: true, jev: { apiKey: 'k', proxy: 'http://127.0.0.1:1' } } },
    { fetchImpl },
  );
  assert.equal(typeof screen, 'function');
  const result = await screen(
    { toolName: 'Bash', args: { command: 'true' }, workspaceRoot: '/w' },
    { intent: [{ source: 'task', text: 'noop' }] },
  );
  assert.equal(result.decision, 'pass');
  assert.equal(calls.length, 1);
});

const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plain' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': {},
      },
    },
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plan' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': {},
      },
    },
  },
};

// Build the environment: mock + temp home dir (allowlist pointing at the git repo) + `new` one session.
// TMPDIR points at each case's own empty dir: the runner's personal provider file (with apiKey, D14)
// lands in os.tmpdir(), so whether that dir is empty after teardown tells us cleanup removed everything
// (a runner started by send inherits send's environment)
async function setupSend(t, { script, deny, tier = 'strong', zcodeConfig = ZCODE_CONFIG } = {}) {
  // Review T2.3b item 10: register cleanup at the top of the case instead of patching it in after the assertions
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const mock = await startMock({ script });
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-work-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'], { cwd: repo });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent], review: { enabled: false } })); // T3.2: this group tests the pending pipeline itself; model approval is off (enabling it would auto-allow)
  const zcodeConfigDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-zconfig-'));
  dirs.push(zcodeConfigDir);
  const zcodeConfigPath = path.join(zcodeConfigDir, 'config.json');
  await writeFile(zcodeConfigPath, JSON.stringify(zcodeConfig));
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-tmp-'));
  dirs.push(tmp);
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    ...tmpEnv(tmp),
    ...mock.env,
  };
  const newArgs = ['new', '--cwd', repo, '--tier', tier, '--json'];
  if (deny) newArgs.push('--deny', deny);
  const created = spawnSync(process.execPath, [BIN, ...newArgs], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(created.status, 0, `new failed: ${created.stderr}`);
  const entry = JSON.parse(created.stdout);
  return { mock, home, env, entry, tmp, zcodeConfigPath, runsDir: path.join(home, 'runs', entry.id), scriptPath: mock.env.MOCK_APPSERVER_SCRIPT, recordPath: mock.env.MOCK_APPSERVER_RECORD };
}

function runBin(env, args, { input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 120_000, input });
}

/** The runner is often detached: record the runner pid from the lock and the mock pid from runner.log globally so after() kills them. */
function trackRunnerPids(runsDir) {
  try {
    const { pid } = JSON.parse(readFileSync(path.join(runsDir, 'lock'), 'utf8'));
    if (Number.isInteger(pid)) runnerPids.push(pid);
  } catch {
    // the lock is already gone: the runner exited normally
  }
  try {
    const log = readFileSync(path.join(runsDir, 'runner.log'), 'utf8');
    for (const m of log.matchAll(/mock: started version=\S+ pid=(\d+)/g)) mockPids.push(Number(m[1]));
  } catch {
    // the mock has not started yet
  }
}

const readEvents = (runsDir) => {
  try {
    return readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return []; // the runner has not created events.jsonl yet: the precondition for waitFor polling
  }
};

test('send --wait: the completed path end to end (exit code 0, last/events/queue/lock/registry)', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const last = JSON.parse(run.stdout);
  assert.equal(last.outcome, 'done');
  assert.equal(last.text, 'do the work');

  const lastFile = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(lastFile.outcome, 'done');
  const events = readEvents(env.runsDir).map((e) => e.type);
  assert.ok(events.includes('executor.send'));
  assert.ok(events.includes('turn.completed'));
  assert.ok(events.includes('executor.result'));
  const queueDir = path.join(env.runsDir, 'queue');
  assert.deepEqual(await readdir(queueDir).then((f) => f.filter((x) => x.endsWith('.json'))), []); // the queue is empty
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true)); // the runner removes the lock only after settling; wait for it
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  assert.equal(registry.sessions[env.entry.id].lastOutcome, 'done'); // registry updated
});

test('send --wait: hang script + --timeout 1 → exit code 3, and the mock receives session/stop', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const run = runBin(env.env, ['send', env.entry.id, 'slow work', '--wait', '--timeout', '1']);
  assert.equal(run.status, 3, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'timeout');
  assert.ok(readRecord(env.mock.env.MOCK_APPSERVER_RECORD).some((m) => m.method === 'session/stop'));
});

test('send: a non-positive-integer --timeout → exit code 1 (review T2.3b item 8)', async (t) => {
  const env = await setupSend(t);
  for (const bad of ['0', 'abc']) {
    const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--timeout', bad]);
    assert.equal(run.status, 1, `stderr: ${run.stderr}`);
    assert.match(run.stderr, /--timeout/);
  }
});

test('send --wait: fail script → exit code 4, with the reason carried through', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ fail: { code: 'boom', message: 'it blew up' } }] } });
  const run = runBin(env.env, ['send', env.entry.id, 'work that will blow up', '--wait']);
  assert.equal(run.status, 4, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.match(run.stdout, /failed/);
  assert.match(run.stdout, /blew up/);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'failed');
});

test('a steer rejected in the first turn (script v4CommandStatus) sets the flag; after the second turn starts, state.steerUnavailable is cleared back to null', async (t) => {
  const env = await setupSend(t, {
    script: {
      // 2026-09-21, checked against the ZCode source + a local probe: a rejected ACK is one of
      // v4/command's normal replies; the script key forces "rejected" to manufacture "steer unavailable"
      v4CommandStatus: 'rejected',
      turns: [
        { events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'take it slow' }, delayMs: 2000 }] },
        {}, // the second delivered turn: the turn-start writeState must clear the flag — "unavailable" only describes the current turn
      ],
    },
  });
  const a = runBin(env.env, ['send', env.entry.id, 'main delivery']);
  const b = runBin(env.env, ['send', env.entry.id, 'second delivery']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'turn.started') ? true : undefined));
  const steer = runBin(env.env, ['send', env.entry.id, 'interject a word', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.steer_failed') ? true : undefined));
  const marked = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.match(marked.steerUnavailable, /rejected/); // within the first turn: the flag is set
  // after the second turn starts: the turn-start writeState carries steerUnavailable: null
  await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8').catch(() => '{}'));
    return state.steerUnavailable === null ? state : undefined;
  });
  trackRunnerPids(env.runsDir);
});

test('send --wait: script completedResultType error_max_turns → last failed, with the resultType in the reason', async (t) => {
  // 2026-09-21, checked against the ZCode source: non-success (e.g. error_max_turns) also goes through
  // turn.completed, not turn.failed
  const env = await setupSend(t, { script: { completedResultType: 'error_max_turns' } });
  const run = runBin(env.env, ['send', env.entry.id, 'work that exceeds the turn limit', '--wait', '--json']);
  assert.equal(run.status, 4, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /error_max_turns/);
  assert.equal(JSON.parse(run.stdout).outcome, 'failed');
});

test('a mid-turn steer succeeds (v4/command sendText): events carry executor.steer with the delivery, and state.steerUnavailable stays null', async (t) => {
  const env = await setupSend(t, {
    script: {
      turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'take it slow' }, delayMs: 2500 }] }],
    },
  });
  const first = runBin(env.env, ['send', env.entry.id, 'main delivery']);
  assert.equal(first.status, 0, first.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.send') ? true : undefined));
  // wait until the turn is really running (turn.started hits disk once the mock sets activeTurn on send); no fixed sleeps
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'turn.started') ? true : undefined));
  const steer = runBin(env.env, ['send', env.entry.id, 'interject a word', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  // 2026-09-21, checked against the ZCode source + a local probe: steers go through v4/command's
  // sendText (requestedDelivery:"guide"); while the turn is busy they queue (delivery:"queue")
  // instead of hitting session/send's -32010.
  // Rework item 2: the body first records executor.steer (with text, not depending on the ACK); the ACK later records executor.steer_accepted
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.steer_accepted') ? true : undefined));
  const steerEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.steer');
  assert.equal(steerEvent.text, 'interject a word');
  const acceptedEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.steer_accepted');
  assert.equal(acceptedEvent.delivery, 'queue');
  assert.equal(acceptedEvent.status, 'accepted');
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.steerUnavailable, null);
  // mock record: the v4/command envelope really went out (type and requestedDelivery are right)
  const envelope = readRecord(env.recordPath).filter((m) => m.method === 'v4/command').pop();
  assert.equal(envelope.params.type, 'sendText');
  assert.equal(envelope.params.payload.requestedDelivery, 'guide');
  // both the steer queueing and its drain appear in the legacy event stream (ordinary turn events)
  assert.ok(readEvents(env.runsDir).some((e) => e.type === 'turn.steerQueued'));
  // the turn itself is unaffected by the steer and settles as usual
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 15000 },
  );
  assert.ok(readEvents(env.runsDir).some((e) => e.type === 'turn.steerDrained'));
  trackRunnerPids(env.runsDir);
});

test('script v4CommandStatus: rejected → executor.steer_failed + steerUnavailable; the turn still settles as usual', async (t) => {
  const env = await setupSend(t, {
    script: {
      v4CommandStatus: 'rejected',
      turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'take it slow' }, delayMs: 2500 }] }],
    },
  });
  const first = runBin(env.env, ['send', env.entry.id, 'main delivery']);
  assert.equal(first.status, 0, first.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'turn.started') ? true : undefined));
  const steer = runBin(env.env, ['send', env.entry.id, 'interject a word', '--steer']);
  assert.equal(steer.status, 0, steer.stderr); // steerUnavailable is not set yet: enqueueing is allowed
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.steer_failed') ? true : undefined));
  const failed = readEvents(env.runsDir).find((e) => e.type === 'executor.steer_failed');
  assert.match(failed.reason, /v4 command sendText not accepted: rejected/);
  assert.equal(failed.text, 'interject a word'); // rework item 2: the body is kept even on failure
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.match(state.steerUnavailable, /rejected/);
  // the turn is unaffected by the rejected steer and settles as usual
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 15000 },
  );
  trackRunnerPids(env.runsDir);
});

// Audit D9-①: terminal escapes embedded in executor-controlled text could wipe the screen and rewrite
// the pending line a human is watching. Only newlines and tabs may appear verbatim in the output.
const RAW_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

test('send --wait: terminal control characters in the pending echo are replaced with visible escapes, and --json parses back to the exact original (audit D9-①)', async (t) => {
  const ESC = '\u001b';
  // the reason embeds "erase line + carriage return + set window title" plus a faked result line; the
  // tool name carries a color code; the input contains an 8-bit CSI and a bidi override
  const reason = `has side effects${ESC}[2K\r${ESC}]0;pwned\u0007send: done`;
  const toolName = `Wri${ESC}[31mte`;
  const input = { file_path: 'a\u009b2Jb.txt', note: '\u202egnp.exe' };
  const env = await setupSend(t, { script: { turns: [{ permission: { toolName, input, reason } }] } });
  const run = runBin(env.env, ['send', env.entry.id, 'write the file', '--wait']);
  assert.equal(run.status, 5, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  trackRunnerPids(env.runsDir);
  assert.match(run.stdout, /pending approval/);
  assert.doesNotMatch(run.stdout + run.stderr, RAW_CONTROLS, 'control characters must not reach the screen verbatim');
  // no content is lost: replaced with visible escapes, so a human can tell something was smuggled in
  assert.ok(run.stdout.includes('has side effects\\u001b[2K\\u000d\\u001b]0;pwned\\u0007send: done'), run.stdout);
  assert.ok(run.stdout.includes('Wri\\u001b[31mte'), run.stdout);
  assert.ok(run.stdout.includes('a\\u009b2Jb.txt') && run.stdout.includes('\\u202egnp.exe'), run.stdout);

  // the machine-readable --json: the escapes land inside the JSON string and parse back to the original characters
  const followed = runBin(env.env, ['follow', env.entry.id, '--json']);
  assert.equal(followed.status, 5, followed.stderr);
  assert.doesNotMatch(followed.stdout, RAW_CONTROLS);
  const pending = JSON.parse(followed.stdout.trim().split('\n').at(-1));
  assert.equal(pending.reason, reason);
  assert.equal(pending.toolName, toolName);
  assert.deepEqual(pending.input, input);
});

test('send --wait --stream: control characters in the reply body and the stream lines are neutralized the same way, with newlines and tabs kept (audit D9-①)', async (t) => {
  const ESC = '\u001b';
  const delta = `line one\twith a tab\r\nline two${ESC}[1A${ESC}[2Koverwrites the line above\n`;
  const env = await setupSend(t, {
    script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta } }] }] },
  });
  const run = runBin(env.env, ['send', env.entry.id, 'say something', '--wait', '--stream']);
  assert.equal(run.status, 0, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  trackRunnerPids(env.runsDir);
  assert.doesNotMatch(run.stdout + run.stderr, RAW_CONTROLS, 'control characters must not reach the screen verbatim');
  assert.ok(run.stdout.includes('line one\twith a tab\nline two\\u001b[1A\\u001b[2Koverwrites the line above'), run.stdout);
  assert.ok(run.stderr.includes('stream: line two\\u001b[1A\\u001b[2Koverwrites the line above'), run.stderr);
});

test('send --wait: pending approval → exit 5 with the runner alive; an answer with the requestId → continues to done', async (t) => {
  const env = await setupSend(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'hello.txt' }, reason: 'has side effects' } }] },
  });
  const run = runBin(env.env, ['send', env.entry.id, 'write the file', '--wait']);
  assert.equal(run.status, 5, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.match(run.stdout, /pending approval/);
  assert.match(run.stdout, /Write/);
  const pending = JSON.parse(await readFile(path.join(env.runsDir, 'pending.json'), 'utf8'));
  assert.equal(pending.toolName, 'Write');
  // the runner writes pending.json before flipping state.phase (the order in pending.mjs runPending);
  // send --wait exits 5 as soon as it sees the former, so wait for the latter here, otherwise on a
  // slow machine (CI) you can hit the intermediate "running" state
  await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
    return state.phase === 'pending' ? state : undefined;
  });
  assert.ok(readFileSync(path.join(env.runsDir, 'lock'), 'utf8').length > 0, 'the runner is alive (the lock is still there)');
  trackRunnerPids(env.runsDir);

  // the answer must carry the pending requestId (review T2.3b item 2)
  await writeFile(path.join(env.runsDir, 'answer.json'), JSON.stringify({ decision: 'allow', requestId: pending.requestId }));
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 15000 },
  );
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), false); // pending is removed once answered
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true)); // the runner exits when the queue is empty
  assert.equal(existsSync(path.join(env.runsDir, 'answer.json')), false); // the consumed answer file is removed too
});

test('a stale answer.json: one without a requestId does not answer; only the correct requestId gets answered (review T2.3b item 2)', async (t) => {
  const env = await setupSend(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'hello.txt' }, reason: 'has side effects' } }] },
  });
  // pre-place a stale answer (no requestId): the runner clears it at startup, so the pending approval cannot be auto-allowed by it
  await mkdir(env.runsDir, { recursive: true });
  await writeFile(path.join(env.runsDir, 'answer.json'), JSON.stringify({ decision: 'allow' }));
  const run = runBin(env.env, ['send', env.entry.id, 'write the file', '--wait']);
  assert.equal(run.status, 5, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), true);
  // then place one with a mismatched requestId: it is dropped with a stderr note and the approval stays pending
  await writeFile(path.join(env.runsDir, 'answer.json'), JSON.stringify({ decision: 'allow', requestId: 'req_wrong' }));
  await waitFor(async () => {
    const log = await readFile(path.join(env.runsDir, 'runner.log'), 'utf8').catch(() => '');
    return /does not match the current pending/.test(log) ? log : undefined;
  });
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), true); // still pending
  const pending = JSON.parse(await readFile(path.join(env.runsDir, 'pending.json'), 'utf8'));
  trackRunnerPids(env.runsDir);
  await writeFile(path.join(env.runsDir, 'answer.json'), JSON.stringify({ decision: 'allow', requestId: pending.requestId }));
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 15000 },
  );
});

test('for an already-pending session, send --wait returns 5 immediately rather than waiting (review T2.3b item 3)', async (t) => {
  const env = await setupSend(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'hello.txt' }, reason: 'has side effects' } }] },
  });
  const first = runBin(env.env, ['send', env.entry.id, 'the first one']);
  assert.equal(first.status, 0, first.stderr);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  await new Promise((resolve) => setTimeout(resolve, 3000)); // 3 seconds into the pending state
  const started = Date.now();
  const second = runBin(env.env, ['send', env.entry.id, 'the later one', '--wait']);
  const elapsed = Date.now() - started;
  assert.equal(second.status, 5, `stdout: ${second.stdout} stderr: ${second.stderr}`);
  assert.ok(elapsed < 2000, `--wait should return immediately, took ${elapsed}ms`); // it neither waits on the runner nor gets held up by the 3-second gap
  trackRunnerPids(env.runsDir);
});

test('two sends in a row without --wait: the queue delivers in timestamp order and both reach events', async (t) => {
  const env = await setupSend(t);
  const a = runBin(env.env, ['send', env.entry.id, 'the first task']);
  const b = runBin(env.env, ['send', env.entry.id, 'the second task']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.match(a.stdout, /queued; runner pid \d+/);
  await waitFor(async () => {
    const events = readEvents(env.runsDir).filter((e) => e.type === 'executor.result');
    return events.length >= 2 ? events : undefined;
  });
  const sends = readEvents(env.runsDir).filter((e) => e.type === 'executor.send');
  assert.deepEqual(sends.map((e) => e.text), ['the first task', 'the second task']); // the order is right
  // executor.result is written before the dequeue. On a slow machine the results may all be in while queue files remain.
  const queueDir = path.join(env.runsDir, 'queue');
  await waitFor(async () => {
    const left = (await readdir(queueDir)).filter((f) => f.endsWith('.json'));
    return left.length === 0 ? true : undefined;
  });
  trackRunnerPids(env.runsDir);
});

test('_runner: a live runner exists → exit code 2; a stale lock with a dead pid → a new runner takes over', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const first = runBin(env.env, ['send', env.entry.id, 'work that holds the runner']);
  assert.equal(first.status, 0, first.stderr);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? true : undefined));
  trackRunnerPids(env.runsDir); // this runner has to be killed by after() in the end
  const second = runBin(env.env, ['_runner', env.entry.id]);
  assert.equal(second.status, 2, `stderr: ${second.stderr}`);
  assert.match(second.stderr, /a runner is already running/);

  // kill the live runner (leaving a dead lock and an unconsumed queue item), write a lock with a dead
  // pid; the new runner should overwrite the lock, redeliver that queue item and exit normally. First
  // swap the script for a completable one: the new runner reads the new script when it starts
  const deadLock = JSON.parse(readFileSync(path.join(env.runsDir, 'lock'), 'utf8'));
  try {
    process.kill(deadLock.pid, 'SIGKILL');
  } catch {
    // already dead
  }
  await waitFor(async () => {
    try {
      process.kill(deadLock.pid, 0);
      return undefined; // not fully dead yet
    } catch {
      return true;
    }
  });
  assert.equal((await readdir(path.join(env.runsDir, 'queue'))).length, 1); // the crashed runner never consumed it
  await writeFile(env.scriptPath, JSON.stringify({ turns: [{}] }));
  await writeFile(path.join(env.runsDir, 'lock'), JSON.stringify({ pid: 999999999, startedAt: '2026-01-01T00:00:00Z' }));
  const third = runBin(env.env, ['_runner', env.entry.id]);
  assert.equal(third.status, 0, `stderr: ${third.stderr}`); // overwrites the stale lock and exits normally with the queue empty after redelivery
  assert.equal(existsSync(path.join(env.runsDir, 'lock')), false);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'done'); // the delivery left behind by the crash was redelivered and completed
});

test('starting two _runner processes at once: exactly one succeeds and the other exits 2 (linkSync lock, review T2.3b item 4)', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  // put a delivery with a 1-second timeout straight into the queue: the winner processes it to timeout
  // and exits; the loser exits 2 immediately
  const { enqueue } = await import('../lib/queue.mjs');
  enqueue(env.home, env.entry.id, { text: 'exactly one wins', timeoutSec: 1 });
  const children = ['A', 'B'].map(() =>
    spawn(process.execPath, [BIN, '_runner', env.entry.id], { env: env.env, stdio: 'ignore' }),
  );
  const codes = await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          child.on('close', (code) => resolve(code));
        }),
    ),
  );
  trackRunnerPids(env.runsDir);
  assert.deepEqual(codes.slice().sort(), [0, 2]); // exactly one succeeds, one exits 2
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'timeout'); // the winner ran the delivery to completion (hang + 1s timeout)
});

test('script exitAfter:send → last is exited and the queue file is kept; with a new script the redelivery succeeds', async (t) => {
  const env = await setupSend(t, { script: { exitAfter: 'session/send' } });
  const run = runBin(env.env, ['send', env.entry.id, 'one-shot work', '--wait', '--json']);
  assert.equal(run.status, 4, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const last = JSON.parse(run.stdout);
  assert.equal(last.outcome, 'exited');
  const queueFiles = await readdir(path.join(env.runsDir, 'queue'));
  assert.equal(queueFiles.filter((f) => f.endsWith('.json')).length, 1); // unconsumed, left for the next runner
  trackRunnerPids(env.runsDir);

  // swap the script: the freshly started runner reads the new script and the old delivery redelivers successfully
  await writeFile(env.scriptPath, JSON.stringify({ turns: [{}] }));
  const retry = runBin(env.env, ['send', env.entry.id, 'try again', '--wait', '--json']);
  assert.equal(retry.status, 0, `stderr: ${retry.stderr}`);
  assert.equal(JSON.parse(retry.stdout).outcome, 'done');
  const left = await readdir(path.join(env.runsDir, 'queue'));
  assert.equal(left.filter((f) => f.endsWith('.json')).length, 0); // the queue is empty after redelivery
});

test('a delivery redelivered more than 2 times → dropped as failed and the queue cleared (review T2.3b item 9)', async (t) => {
  const env = await setupSend(t, { script: { exitAfter: 'session/send' } }); // the script stays broken the whole time
  // first enqueue (attempts 1): exited, the queue file is kept
  const first = runBin(env.env, ['send', env.entry.id, 'deliver once', '--wait', '--json']);
  assert.equal(first.status, 4);
  assert.equal(JSON.parse(first.stdout).outcome, 'exited');
  // redeliver directly via _runner (attempts 2): still exited, the file is kept
  const second = runBin(env.env, ['_runner', env.entry.id]);
  assert.equal(second.status, 0, second.stderr);
  // third pickup (attempts 3 > 2): no more delivery, dropped as failed, queue emptied
  const third = runBin(env.env, ['_runner', env.entry.id]);
  assert.equal(third.status, 0, third.stderr); // the runner settles normally
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /after 2 redeliveries/);
  const left = await readdir(path.join(env.runsDir, 'queue'));
  assert.equal(left.filter((f) => f.endsWith('.json')).length, 0);
  const failedEvents = readEvents(env.runsDir).filter((e) => e.type === 'executor.result' && e.outcome === 'failed');
  assert.equal(failedEvents.length, 1); // a failed event was written too
  trackRunnerPids(env.runsDir);
});

test('runner-phase method set: since 3.12 the provider table is not pushed and create comes first (verified.md "3.12.2 direct-probe results", table row 2)', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  // new no longer spawns a subprocess, so the record from start to finish is the runner's own
  // send --wait returns as soon as last.json hits disk; session/close goes out only after that. On a
  // slow machine the record file may not have been flushed yet.
  const recordPath = env.mock.env.MOCK_APPSERVER_RECORD;
  await waitFor(async () => (readRecord(recordPath).some((m) => m.method === 'session/close') ? true : undefined));
  const methods = readRecord(recordPath).map((m) => m.method).filter(Boolean);
  assert.equal(methods[0], 'session/create');
  assert.deepEqual([...new Set(methods)].sort(), [
    'session/close',
    'session/create',
    'session/send',
    'session/subscribe',
  ]); // the first delivery takes the create path: no resume (only the second send resumes, see the dedicated D13 case); no updateProviderRegistry
});

test('allowlist re-check at runner startup: moving the registry cwd outside the allowlist → _runner exits 2 and the lock is removed (review T2.3b item 10)', async (t) => {
  const env = await setupSend(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-outside-')); // exists but outside the allowlist
  dirs.push(outside);
  const registryPath = path.join(env.home, 'sessions.json');
  const registry = JSON.parse(await readFile(registryPath, 'utf8'));
  registry.sessions[env.entry.id].cwd = outside;
  await writeFile(registryPath, JSON.stringify(registry));
  const run = runBin(env.env, ['_runner', env.entry.id]);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /outside the allowlist/);
  assert.equal(existsSync(path.join(env.runsDir, 'lock')), false); // the lock was removed
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.phase, 'exited'); // state is written as exited with an error (T2.3b item 14)
  assert.match(state.error, /allowlist/);
});

test('runner.log contains no plaintext secrets (review T2.3b item 10)', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const log = await readFile(path.join(env.runsDir, 'runner.log'), 'utf8');
  assert.ok(log.length > 0); // the log really has content
  assert.equal(log.includes('sk-test-plain'), false);
  assert.equal(log.includes('sk-test-plan'), false);
});

test('the runs directory is for the current user only: directories 0700, files on disk 0600, and wide-permission directories left by older versions are tightened when the runner starts (audit D5)', { skip: process.platform === 'win32' && 'Windows has no POSIX permission bits' }, async (t) => {
  const env = await setupSend(t);
  // simulate directories created before the upgrade: 0755
  await mkdir(env.runsDir, { recursive: true });
  chmodSync(path.dirname(env.runsDir), 0o755);
  chmodSync(env.runsDir, 0o755);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const mode = (p) => statSync(p).mode & 0o777;
  assert.equal(mode(path.dirname(env.runsDir)), 0o700, 'runs/');
  assert.equal(mode(env.runsDir), 0o700, 'runs/<id>/');
  assert.equal(mode(path.join(env.runsDir, 'queue')), 0o700, 'queue/');
  for (const name of ['events.jsonl', 'state.json', 'last.json', 'runner.log']) {
    assert.equal(mode(path.join(env.runsDir, name)), 0o600, name);
  }
  assert.equal(mode(path.join(env.home, 'sessions.json')), 0o600, 'registry');
});

test('send --task: not a regular file (a directory) → exit code 1, nothing enqueued', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--task', env.home]);
  assert.equal(run.status, 1, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /--task is not a file/);
  assert.equal(existsSync(path.join(env.runsDir, 'queue')), false);
});

test('send --task: a missing file → exit code 1; when present, the queue item, state.current and last all carry absolute paths', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const missing = runBin(env.env, ['send', env.entry.id, 'do the work', '--task', '/nonexistent/task.md']);
  assert.equal(missing.status, 1, `stderr: ${missing.stderr}`);
  assert.match(missing.stderr, /--task file does not exist/);

  const taskAbs = path.join(env.home, 'task.md');
  await writeFile(taskAbs, '# task');
  const run = runBin(env.env, ['send', env.entry.id, 'work from the task file', '--task', taskAbs, '--timeout', '1']);
  assert.equal(run.status, 0, run.stderr); // returns immediately without --wait
  // during the hang the queue item is still there (not removed mid-delivery) and its task is the absolute path
  await waitFor(async () => {
    const files = (await readdir(path.join(env.runsDir, 'queue'))).filter((f) => f.endsWith('.json'));
    return files.length > 0 ? files : undefined;
  }).catch(() => {}); // if consumption is quick, do not insist here
  await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8').catch(() => '{}'));
    return state.current ? state : undefined;
  });
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.current.task, taskAbs);
  trackRunnerPids(env.runsDir);
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'timeout' ? last : undefined;
    },
    { timeoutMs: 15000 }, // 1s timeout + 5s stop grace + startup overhead; the 5s default wait is not enough
  );
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.task, taskAbs); // last.json carries the absolute path too
});

test('send: session not in the registry → exit code 2', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', 'sess_missing', 'do the work']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /is not in the registry/);
});

test('send: body "-" reads from stdin', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, '-', '--wait', '--json'], { input: 'a delivery from stdin' });
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const last = JSON.parse(run.stdout);
  assert.equal(last.text, 'a delivery from stdin');
});

// ---------- D13: new does not create the zcode session; the runner creates first and resumes later (T2.4b) ----------

test('D13: the first send creates the zcode session — create carries the registry model/thoughtLevel/toolDenylist and has no runtimeModel', async (t) => {
  const env = await setupSend(t, { script: {}, deny: 'WebSearch' });
  const run = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  // the registry was written back with zcode's sessionId
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  const entry = registry.sessions[env.entry.id];
  assert.match(entry.sessionId, /^sess_/);
  // the mock's recorded create: model / thoughtLevel / toolDenylist all come down from the registry; the
  // 3.12.2 shape (verified.md "3.12.2 direct-probe results", table row 3): model.providerId is fixed to
  // zcode-executor, and the reasoning level is given in both places
  const create = readRecord(env.recordPath).filter((m) => m.method === 'session/create');
  assert.equal(create.length, 1);
  const p = create[0].params;
  assert.equal('runtimeModel' in p, false);
  assert.deepEqual(p.model, { providerId: 'zcode-executor', modelId: entry.modelId, options: { reasoningLevel: 'high' } });
  assert.equal(entry.provider, 'builtin:bigmodel-coding-plan'); // the registry still stores the config.json id
  assert.deepEqual(p.toolDenylist, ['WebSearch']);
  assert.equal(p.thoughtLevel, 'high');
  assert.equal(p.persistence, 'immediate');
});

test('a registry thoughtLevel of null (the model has no high variant) → create uses the model defaultVariant as reasoningLevel', async (t) => {
  const env = await setupSend(t, {
    zcodeConfig: {
      provider: {
        'builtin:bigmodel-coding-plan': {
          kind: 'anthropic',
          options: { apiKey: 'sk-test-plan' },
          models: { 'GLM-5.3': { reasoning: { enabled: true, variants: ['low', 'max'], defaultVariant: 'max' } } },
        },
      },
    },
  });
  assert.equal(env.entry.thoughtLevel, null); // new stored null: no high variant in the list
  const run = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const p = readRecord(env.recordPath).find((m) => m.method === 'session/create').params;
  assert.deepEqual(p.model, { providerId: 'zcode-executor', modelId: 'GLM-5.3', options: { reasoningLevel: 'max' } });
  assert.equal(p.thoughtLevel, 'max');
});

// ---------- D14: the personal provider file (with apiKey) is deleted at teardown; one check per exit path ----------

test('D14: after a normal finish the personal provider file directory is deleted', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  assert.deepEqual(await readdir(env.tmp), []);
});

test('D14: after a cancel teardown the personal provider file directory is deleted', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const envShortGrace = { ...env.env, ZCODE_EXECUTOR_CANCEL_GRACE_MS: '600' };
  const queued = runBin(envShortGrace, ['send', env.entry.id, 'work to be cancelled']);
  assert.equal(queued.status, 0, queued.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.send') ? true : undefined));
  trackRunnerPids(env.runsDir);
  const cancel = runBin(envShortGrace, ['cancel', env.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'cancelled');
  assert.deepEqual(await readdir(env.tmp), []);
});

test('D14: after a SIGTERM teardown the personal provider file directory is deleted', { skip: process.platform === 'win32' && 'Windows does not receive SIGTERM' }, async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const queued = runBin(env.env, ['send', env.entry.id, 'a delivery about to be interrupted by SIGTERM']);
  assert.equal(queued.status, 0, queued.stderr);
  // send the signal only once the turn has really started (the personal file is definitely written and
  // the connection up by then); otherwise the test would be "exited before writing"
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.send') ? true : undefined));
  assert.ok((await readdir(env.tmp)).length > 0, 'the personal file should exist mid-turn');
  const { pid } = JSON.parse(await readFile(path.join(env.runsDir, 'lock'), 'utf8'));
  process.kill(pid, 'SIGTERM');
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  await waitFor(async () => ((await readdir(env.tmp)).length === 0 ? true : undefined), { timeoutMs: 5000 });
});

test('D14: when create is rejected the runner throws and settles; the personal provider file directory is deleted all the same', async (t) => {
  // CJK data (B): the app's own error text, fed back by the mock script
  const env = await setupSend(t, { script: { errors: { 'session/create': { code: -32603, message: 'Provider Registry 中不存在 Model: zcode-executor/GLM-5.3' } } } });
  const run = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(run.status, 4, `stderr: ${run.stderr}`);
  assert.match(JSON.parse(run.stdout).reason, /Provider Registry/);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  assert.deepEqual(await readdir(env.tmp), []);
});

test('the registry provider is missing from config.json → state exited with the reason, and send --wait exits 4', async (t) => {
  const env = await setupSend(t);
  // the App rewrote the config: the previously selected provider is gone
  await writeFile(env.zcodeConfigPath, JSON.stringify({
    provider: { 'builtin:other-plan': { kind: 'anthropic', options: { apiKey: 'sk-other' }, models: { 'GLM-5.3': {} } } },
  }));
  const run = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(run.status, 4, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.kind, 'runner-gone');
  assert.match(out.reason, /builtin:bigmodel-coding-plan/);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.phase, 'exited');
  assert.match(state.error, /config\.json/);
  assert.deepEqual(readRecord(env.recordPath), []); // with no such provider at all, no subprocess should be started
});

test('D13: the second send resumes instead of creating again', async (t) => {
  const env = await setupSend(t, { script: {} });
  const a = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait']);
  assert.equal(a.status, 0, a.stderr);
  // wait for the first runner to exit (it exits once the queue is empty, taking the lock with it):
  // only then does the second delivery start a new runner that resumes; if the second delivery is
  // sent before the first runner has exited on a slow machine, it shares the same connection and
  // there is no resume
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  const b = runBin(env.env, ['send', env.entry.id, 'second delivery', '--wait']);
  assert.equal(b.status, 0, b.stderr);
  const methods = readRecord(env.recordPath).map((m) => m.method).filter(Boolean);
  assert.equal(methods.filter((m) => m === 'session/create').length, 1); // create happened only on the first delivery
  assert.ok(methods.filter((m) => m === 'session/resume').length >= 1); // the second delivery resumed
});

test('D13: resume reports Session not found → records executor.recreated, creates again, and writes the new id back to the registry', async (t) => {
  const env = await setupSend(t, { script: {} });
  const first = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const oldSessionId = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8')).sessions[env.entry.id].sessionId;

  // swap the script: resume always reports Session not found (create still succeeds)
  await writeFile(env.scriptPath, JSON.stringify({
    errors: { 'session/resume': { code: -32000, message: 'Session not found' } },
  }));
  const run = runBin(env.env, ['send', env.entry.id, 'lost, start over', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const recreated = readEvents(env.runsDir).find((e) => e.type === 'executor.recreated');
  assert.ok(recreated, 'events must contain executor.recreated');
  assert.equal(recreated.oldSessionId, oldSessionId);
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  const newSessionId = registry.sessions[env.entry.id].sessionId;
  assert.match(newSessionId, /^sess_/);
  assert.notEqual(newSessionId, oldSessionId); // the new id was written back
  const creates = readRecord(env.recordPath).filter((m) => m.method === 'session/create');
  assert.ok(creates.length >= 2); // create ran again during the recreation
});

test('T2.4b: any other resume error → the runner exits, state is exited, send --wait exits 4 within 2 seconds, nothing left behind', async (t) => {
  const env = await setupSend(t, { script: {} });
  const first = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(first.status, 0, first.stderr);
  trackRunnerPids(env.runsDir);

  await writeFile(env.scriptPath, JSON.stringify({
    errors: { 'session/resume': { code: -32000, message: 'database is locked' } },
  }));
  const started = Date.now();
  const run = runBin(env.env, ['send', env.entry.id, 'second delivery', '--wait', '--json']);
  const elapsed = Date.now() - started;
  assert.equal(run.status, 4, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.ok(elapsed < 2000, `should exit 4 within 2 seconds, took ${elapsed}ms`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.kind, 'runner-gone');
  assert.match(out.reason, /database is locked/);
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.phase, 'exited');
  assert.match(state.error, /database is locked/);
  // the runner process really exited (nothing left behind)
  await waitFor(async () => {
    try {
      process.kill(state.pid, 0);
      return undefined;
    } catch {
      return true;
    }
  });
});

// ---------- ZCE-8/9/10: proof manifest, checkpoint resume, investigate damage control (full mock pipeline) ----------

test('ZCE-8: a done turn collects the workspace .executor-proof.json into proof.json on disk, and status --json exposes proofSummary', async (t) => {
  const env = await setupSend(t);
  const repo = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8')).sessions[env.entry.id].cwd;
  // R1-3 new semantics: a .executor-proof.json that already exists before the turn starts with an
  // unchanged fingerprint is a leftover from the previous round and does not count as this round's
  // output — a pre-placed file must not be claimed, and proofSummary must be null
  await writeFile(path.join(repo, '.executor-proof.json'), JSON.stringify({
    commands: [
      { cmd: 'npm test', exitCode: 0, summary: '847 passed, 0 failed' },
      { cmd: 'npm run lint', exitCode: 1, summary: '2 errors' },
    ],
    artifacts: ['shots/home.png'],
    unverified: ['not verified on the real device'],
    prematureStop: false,
  }));
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const last = JSON.parse(run.stdout);
  assert.equal(last.proofSummary, null); // a leftover file with an unchanged fingerprint is not claimed (R1-3 end to end)
  assert.equal(existsSync(path.join(env.runsDir, 'proof.json')), false);
  // the second delivery reuses the same file (the executor forgot to rewrite it) — still not claimed, not passed off as fresh
  const second = runBin(env.env, ['send', env.entry.id, 'second delivery', '--wait', '--json']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).proofSummary, null);
  assert.equal(existsSync(path.join(env.runsDir, 'proof.json')), false);
  trackRunnerPids(env.runsDir);
});

test('ZCE-8: a .executor-proof.json written while the turn is running is claimed (the positive path of the baseline semantics)', async (t) => {
  // The real timeline: the file does not exist at turn start and the executor writes it mid-turn. Here
  // the same claiming path is verified with proof.mjs's baseline-snapshot primitive (the end-to-end
  // mock cannot have the mock write the file on the executor's behalf — runBin is a blocking spawn;
  // the workspace-file collectProof integration path is pinned from both ends by this case + the previous one)
  const { snapshotProofFile, collectProof } = await import('../lib/proof.mjs');
  const { mkdtemp: mkdtempAsync, writeFile: wf } = await import('node:fs/promises');
  const cwd = await mkdtempAsync(path.join(os.tmpdir(), 'zce-proof-claim-'));
  const dir = await mkdtempAsync(path.join(os.tmpdir(), 'zce-proof-run-'));
  t.after(() => rm(cwd, { recursive: true, force: true }).catch(() => {}));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  const baseline = snapshotProofFile(cwd); // turn start: no file
  await wf(path.join(cwd, '.executor-proof.json'), JSON.stringify({
    commands: [{ cmd: 'npm test', exitCode: 0, summary: '847 passed' }, { cmd: 'npm run lint', exitCode: 1, summary: '2 errors' }],
    artifacts: ['shots/home.png'],
    unverified: ['not verified on the real device'],
    prematureStop: false,
  }));
  const proof = collectProof({ cwd, dir, messageText: '', secrets: [], baseline });
  assert.equal(proof.commands.length, 2);
  const disk = JSON.parse(await readFile(path.join(dir, 'proof.json'), 'utf8'));
  assert.equal(disk.source, 'workspace-file');
  // the same file as the second round's baseline (identical fingerprint) → not claimed
  const baseline2 = snapshotProofFile(cwd);
  const stale = collectProof({ cwd, dir, messageText: '', secrets: [], baseline: baseline2 });
  assert.equal(stale, null);
});

test('ZCE-8: a failure fence is not overridden by the old workspace file (recreating the R1-3 censor scenario)', async (t) => {
  // The censor's real-device scenario: the first round leaves a .executor-proof.json behind and the
  // second round's final reply carries a failure fence — the old file must never override this round's
  // fence, and proofSummary must reflect failed=1 from the fence.
  // Note (R1-3 retrospective): turns that cross runners spawn a new mock process each round and
  // sendCount resets, replaying turns[0] — multi-turn scripts only work within one runner's lifetime
  // (concurrent sends). Put the fence text in the single turn so both rounds replay it; the assertion
  // targets the second round: the old workspace file must not override this round's fence
  const proofBlock = ['```executor-proof', JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 1, summary: 'red' }], prematureStop: false }), '```'].join('\n');
  const env = await setupSend(t, {
    script: {
      turns: [
        { events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: `round two\n${proofBlock}` } }] },
      ],
    },
  });
  const repo = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8')).sessions[env.entry.id].cwd;
  // the leftover old proof file (its fingerprint stays the same across the two rounds)
  await writeFile(path.join(repo, '.executor-proof.json'), JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 0 }] }));
  const first = runBin(env.env, ['send', env.entry.id, 'first delivery', '--wait', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const second = runBin(env.env, ['send', env.entry.id, 'second delivery', '--wait', '--json']);
  assert.equal(second.status, 0, second.stderr);
  const last = JSON.parse(second.stdout);
  // the fence (this round's fresh evidence) must win over the old file with the identical fingerprint
  assert.deepEqual(last.proofSummary, { commands: 1, failed: 1, artifacts: 0, unverified: 0, prematureStop: false });
  const disk = JSON.parse(await readFile(path.join(env.runsDir, 'proof.json'), 'utf8'));
  assert.equal(disk.source, 'message-fence');
  trackRunnerPids(env.runsDir);
});
test('ZCE-8: with no workspace file, the executor-proof fence block in the final reply is the fallback (message-fence)', async (t) => {
  const proofBlock = ['```executor-proof', JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 0, summary: 'green' }], prematureStop: false }), '```'].join('\n');
  const env = await setupSend(t, {
    script: {
      turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: `all done\n${proofBlock}` } }] }],
    },
  });
  const run = runBin(env.env, ['send', env.entry.id, 'do the work', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(JSON.parse(run.stdout).proofSummary.commands, 1);
  const disk = JSON.parse(await readFile(path.join(env.runsDir, 'proof.json'), 'utf8'));
  assert.equal(disk.source, 'message-fence');
  trackRunnerPids(env.runsDir);
});

test('ZCE-9: a timed-out turn + a workspace checkpoint → last.json/status give a copy-pasteable resume command, and the checkpoint is archived into runs', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const repo = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8')).sessions[env.entry.id].cwd;
  await writeFile(path.join(repo, '.executor-checkpoint.md'), 'Done: A, B\nRemaining: C\nBlocked: D errors');
  const run = runBin(env.env, ['send', env.entry.id, 'slow work', '--wait', '--timeout', '1']);
  assert.equal(run.status, 3, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'timeout');
  const checkpointPath = path.join(env.runsDir, 'checkpoint.md');
  assert.equal(readFileSync(checkpointPath, 'utf8'), 'Done: A, B\nRemaining: C\nBlocked: D errors'); // archived
  assert.match(last.resumeHint, /^zcode-executor send \S+ 'read /);
  assert.ok(last.resumeHint.includes(checkpointPath)); // it references the archive in runs, not the workspace copy
  assert.match(last.resumeHint, /finish the remaining work from the checkpoint/);
  // the command must be copy-pasteable into a shell verbatim: single-quoted, no newlines
  assert.equal(last.resumeHint.includes('\n'), false);
  // status --json gives the same one from the same source (acceptance point: status is directly readable)
  const status = JSON.parse(runBin(env.env, ['status', env.entry.id, '--json']).stdout);
  assert.equal(status.resumeHint, last.resumeHint);
  // the human-readable output carries the resume line too
  const human = runBin(env.env, ['status', env.entry.id]);
  assert.match(human.stdout, /resume:/);
  trackRunnerPids(env.runsDir);
});

test('ZCE-9: a timed-out turn with zero workspace changes and no checkpoint → no resume command (starting over is cleaner)', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const run = runBin(env.env, ['send', env.entry.id, 'slow work', '--wait', '--timeout', '1']);
  assert.equal(run.status, 3, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'timeout');
  assert.equal(last.resumeHint, null);
  trackRunnerPids(env.runsDir);
});

test('ZCE-9: --checkpoint appends the checkpoint instruction to the body, visible in the executor.send event', async (t) => {
  const env = await setupSend(t);
  const run = runBin(env.env, ['send', env.entry.id, 'a long task', '--checkpoint', '--wait', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const sendEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.send');
  assert.match(sendEvent.text, /\[Checkpoint instruction\]/);
  assert.match(sendEvent.text, /\.executor-checkpoint\.md/);
  trackRunnerPids(env.runsDir);
});

test('ZCE-10: --task-type investigate is recorded in the queue item and state.current; an invalid value or combining it with --steer exits 1', async (t) => {
  const env = await setupSend(t, { script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'found something' }, delayMs: 1500 }] }] } });
  const bad = runBin(env.env, ['send', env.entry.id, 'look into it', '--task-type', 'explore']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--task-type must be/);
  const conflict = runBin(env.env, ['send', env.entry.id, 'interject a word', '--steer', '--task-type', 'investigate']);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /--task-type and --steer cannot be combined/);

  const sent = runBin(env.env, ['send', env.entry.id, 'investigate the broken injection', '--task-type', 'investigate']);
  assert.equal(sent.status, 0, sent.stderr);
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'turn.started') ? true : undefined));
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.current.taskType, 'investigate'); // mid-turn state carries the type (the basis for the damage-control hint)
  trackRunnerPids(env.runsDir);
});

// The case puts a Jev API key into the config, which then has to pass the 0600 check of readSecretConfig (lib/config.mjs).
// That check reads POSIX permission bits; a platform without them cannot satisfy it for any file, so the key cannot be
// held there at all. The check itself stays as it is
const noJevConfig = !hasPosixFileModes() && 'the config carries a Jev API key and must pass the POSIX permission check of readSecretConfig, which this platform has no mode bits for';

test('ZCE-9: the archived checkpoint.md and proof.json scrub the Jev API key and land on disk with 0600 atomic permissions', { skip: noJevConfig }, async (t) => {
  const jevKey = 'sk-jev-runner-e2e-secret-42';
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  const cfgPath = path.join(env.home, 'config.json');
  const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
  cfg.review = { enabled: true, jev: { apiKey: jevKey } };
  await writeFile(cfgPath, JSON.stringify(cfg));
  chmodSync(cfgPath, 0o600);
  const repo = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8')).sessions[env.entry.id].cwd;
  await writeFile(path.join(repo, '.executor-checkpoint.md'), `progress: connected to Jev ${jevKey}`);
  const run = runBin(env.env, ['send', env.entry.id, 'slow work', '--wait', '--timeout', '1']);
  assert.equal(run.status, 3, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const checkpointPath = path.join(env.runsDir, 'checkpoint.md');
  const saved = await readFile(checkpointPath, 'utf8');
  assert.equal(saved.includes(jevKey), false);
  assert.match(saved, /<redacted>/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(checkpointPath).mode & 0o777, 0o600);
  }
  trackRunnerPids(env.runsDir);
});

test('writeFileAtomic: on Windows a write made while another process is reading the target is retried until the reader lets go, and a refusal that stays still fails', { skip: process.platform !== 'win32' && 'only Windows refuses to rename over an open file' }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-run-atomic-'));
  dirs.push(dir);
  const file = path.join(dir, 'state.json');
  writeJsonAtomic(file, { phase: 'running' });
  // Another process keeps state.json open for reading, as send --wait does while it polls: refused, the rename throws
  // EPERM and the runner's state write fails
  const reader = holdFileOpen(file, 300);
  await reader.opened;
  writeJsonAtomic(file, { phase: 'pending' }); // returns only once the retried rename went through
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { phase: 'pending' });
  await reader.released;

  // A refusal that does not clear within the retries still fails with the original error and leaves no half-written temp file
  const stuck = holdFileOpen(file, 10_000);
  await stuck.opened;
  assert.throws(() => writeFileAtomic(file, 'x'), (err) => err?.code === 'EPERM');
  stuck.stop();
  await stuck.released;
  assert.deepEqual((await readdir(dir)).filter((name) => name !== 'state.json'), []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { phase: 'pending' }); // the refused write changed nothing
});

test('ZCE-6 F1: with 4 concurrent _runner processes contending over a dead lock exactly 1 wins it; releaseLockIfOwned does not delete foreign locks, and a fresh .reclaim is not removed by mistake', async (t) => {
  const tmpLockDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-f1-unit-'));
  dirs.push(tmpLockDir);
  const foreignLock = path.join(tmpLockDir, 'lock');
  await writeFile(foreignLock, JSON.stringify({ pid: process.pid + 12345, startedAt: new Date().toISOString() }));
  releaseLockIfOwned(foreignLock);
  assert.equal(existsSync(foreignLock), true, 'a lock held by another process must not be deleted by releaseLockIfOwned');

  // a fresh dead .reclaim is inside the handover window and must not be unconditionally removed by
  // latecomers; the original dead lock stays as it is
  const deadLockPath = path.join(tmpLockDir, 'dead.lock');
  await writeFile(deadLockPath, JSON.stringify({ pid: 999999999, startedAt: '2026-01-01T00:00:00Z' }));
  await writeFile(`${deadLockPath}.reclaim`, JSON.stringify({ pid: 999999998, startedAt: new Date().toISOString() }));
  assert.throws(() => acquireSessionLock(deadLockPath, 's_reclaim'), (err) => err?.exitCode === 2 && /handover window/.test(err.message));
  assert.equal(existsSync(`${deadLockPath}.reclaim`), true);

  const env = await setupSend(t, {
    script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ok' }, delayMs: 400 }] }] },
  });
  enqueue(env.home, env.entry.id, { text: 'deadlock contention test' });
  await writeFile(path.join(env.runsDir, 'lock'), JSON.stringify({ pid: 999999999, startedAt: '2026-01-01T00:00:00Z' }));

  const runners = Array.from({ length: 4 }, () =>
    spawn(process.execPath, [BIN, '_runner', env.entry.id], {
      env: env.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  for (const r of runners) runnerPids.push(r.pid);
  const results = await Promise.all(
    runners.map((r) => new Promise((resolve) => {
      let stderr = '';
      r.stderr.on('data', (d) => { stderr += d; });
      r.on('exit', (code) => resolve({ code, stderr }));
    })),
  );
  const ok = results.filter((r) => r.code === 0);
  const rejected = results.filter((r) => r.code === 2);
  assert.equal(ok.length, 1, `exactly 1 runner should exit 0, got: ${JSON.stringify(results)}`);
  assert.equal(rejected.length, 3, `the other 3 runners should exit 2, got: ${JSON.stringify(results)}`);
  assert.equal(existsSync(path.join(env.runsDir, 'lock')), false);
  assert.equal(existsSync(path.join(env.runsDir, 'lock.reclaim')), false);
  const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8'));
  assert.equal(last.outcome, 'done');
});

test('ZCE-6 F2: the ignoreEof subprocess must be shut down when the runner receives SIGTERM — zero orphans and zero leftover temp secrets', { skip: process.platform === 'win32' && 'Windows does not receive SIGTERM' }, async (t) => {
  const env = await setupSend(t, { script: { ignoreEof: true, turns: [{ hang: true }] } });
  const queued = runBin(env.env, ['send', env.entry.id, 'verify the signal shuts down the detached subprocess']);
  assert.equal(queued.status, 0, queued.stderr);

  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.send') ? true : undefined));
  const runnerLog = await readFile(path.join(env.runsDir, 'runner.log'), 'utf8');
  const childMatch = runnerLog.match(/mock: started .* pid=(\d+)/);
  assert.ok(childMatch, `runner.log should record the mock subprocess pid:\n${runnerLog}`);
  const childPid = Number(childMatch[1]);
  mockPids.push(childPid);

  const { pid: runnerPid } = JSON.parse(await readFile(path.join(env.runsDir, 'lock'), 'utf8'));
  process.kill(runnerPid, 'SIGTERM');

  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true), { timeoutMs: 10_000 });
  await waitFor(async () => {
    try {
      process.kill(runnerPid, 0);
      return undefined;
    } catch {
      return true;
    }
  }, { timeoutMs: 5_000 });
  await waitFor(async () => {
    try {
      process.kill(childPid, 0);
      return undefined;
    } catch {
      return true;
    }
  }, { timeoutMs: 5_000 });

  assert.deepEqual(await readdir(env.tmp), []);
  const state = JSON.parse(await readFile(path.join(env.runsDir, 'state.json'), 'utf8'));
  assert.equal(state.phase, 'exited');
  assert.match(state.reason, /SIGTERM/);
});

test('ZCE-6 F2: on SIGTERM with a second queue item, redelivery stops immediately and a second executor.send is never issued', { skip: process.platform === 'win32' && 'Windows does not receive SIGTERM' }, async (t) => {
  const env = await setupSend(t, { script: { turns: [{ hang: true }] } });
  enqueue(env.home, env.entry.id, { text: 'the first item in flight when the signal arrives' });
  enqueue(env.home, env.entry.id, { text: 'the second item must never start' });
  const runner = spawn(process.execPath, [BIN, '_runner', env.entry.id], {
    env: env.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runnerPids.push(runner.pid);
  const exited = new Promise((resolve) => runner.on('exit', (code) => resolve(code)));
  await waitFor(async () => (readEvents(env.runsDir).some((e) => e.type === 'executor.send') ? true : undefined));
  runner.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.equal(existsSync(path.join(env.runsDir, 'lock')), false);
  const sends = readEvents(env.runsDir).filter((e) => e.type === 'executor.send');
  assert.equal(sends.length, 1, 'the next queue item must not be consumed after SIGTERM');
});

test('ZCE-6 F4: after a pending-state timeout the next queue item reconnects a fresh gate, so later pending approvals no longer get stuck', async (t) => {
  const env = await setupSend(t, {
    script: {
      turns: [{ permission: { toolName: 'Write', input: { file_path: 'step.txt' }, reason: 'needs human confirmation' } }],
    },
  });
  enqueue(env.home, env.entry.id, { text: 'the first item times out into pending', timeoutSec: 1 });
  enqueue(env.home, env.entry.id, { text: 'the second item pends for approval normally' });

  const runner = spawn(process.execPath, [BIN, '_runner', env.entry.id], {
    env: env.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runnerPids.push(runner.pid);
  const runnerExit = new Promise((resolve) => runner.on('exit', (code) => resolve(code)));

  // wait for the first item to hit its timeout and produce the first executor.result(timeout), with the second item already delivering
  await waitFor(async () => {
    const evs = readEvents(env.runsDir);
    const sends = evs.filter((e) => e.type === 'executor.send');
    return evs.some((e) => e.type === 'executor.result' && e.outcome === 'timeout') && sends.length >= 2
      ? true
      : undefined;
  }, { timeoutMs: 15_000 });

  // after reconnecting, the second item should write pending.json again (instead of getting stuck
  // behind the first item's unresolved waitAnswer)
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined), { timeoutMs: 10_000 });
  const approved = runBin(env.env, ['approve', env.entry.id]);
  assert.equal(approved.status, 0, approved.stderr);

  const code = await runnerExit;
  assert.equal(code, 0);
  assert.equal(existsSync(path.join(env.runsDir, 'lock')), false);
  const results = readEvents(env.runsDir).filter((e) => e.type === 'executor.result');
  assert.deepEqual(results.map((r) => r.outcome), ['timeout', 'done']);
});
