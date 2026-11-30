// Behavior tests for approve / deny / answer (T2.5): all run against test/mock-appserver.mjs with subprocesses running bin;
// no real session/send goes out, no quota is spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, readRecord, killAll, waitFor } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const runnerPids = [];
const mockPids = [];
test.after(async () => {
  killAll(runnerPids);
  killAll(mockPids);
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const ZCODE_CONFIG = {
  provider: {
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

// A two-question script: single-select (by index or label) + multi-select (by value)
const QUESTION_SCRIPT = {
  turns: [
    {
      question: {
        questions: [
          { question: 'Pick a mode', options: [{ label: 'quick' }, { label: 'careful' }] },
          { question: 'Pick modules', multiSelect: true, options: [{ value: 'a', label: 'module A' }, { value: 'b', label: 'module B' }, { value: 'c', label: 'module C' }] },
        ],
      },
    },
  ],
};

// TMPDIR points under the home dir: the runner's personal provider file (contains the apiKey, D14) lands in os.tmpdir(), and these cases
// SIGKILL runners that are still running (RULES §9); files that never got disposed are removed along with the home dir by after()
const envFor = (home, mock, zcodeConfigPath) => ({
  ...process.env,
  ZCODE_BIN: mock.zcodePath,
  ZCODE_EXECUTOR_HOME: home,
  ZCODE_CONFIG_PATH: zcodeConfigPath,
  TMPDIR: home,
  // cancel grace shortened to 0.6s (T2.6b item 10). The answer wait is not shortened: the pending poll runs every 300ms,
  // and 1.5s often misses the first consumption on CI, which would make approve honestly report applied:false.
  ZCODE_EXECUTOR_CANCEL_GRACE_MS: '600',
  ...mock.env,
});

async function setupAnswer(t, { script } = {}) {
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const mock = await startMock({ script });
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-answer-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-answer-work-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'], { cwd: repo });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent], review: { enabled: false } })); // T3.2: this group tests the pending pipeline itself, so model review is off (it would auto-approve)
  const zcodeConfigDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-answer-zconfig-'));
  dirs.push(zcodeConfigDir);
  const zcodeConfigPath = path.join(zcodeConfigDir, 'config.json');
  await writeFile(zcodeConfigPath, JSON.stringify(ZCODE_CONFIG));
  const env = envFor(home, mock, zcodeConfigPath);
  const created = spawnSync(process.execPath, [BIN, 'new', '--cwd', repo, '--tier', 'strong', '--json'], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(created.status, 0, `new failed: ${created.stderr}`);
  const entry = JSON.parse(created.stdout);
  return { mock, home, env, entry, runsDir: path.join(home, 'runs', entry.id), recordPath: mock.env.MOCK_APPSERVER_RECORD };
}

function trackRunnerPids(runsDir) {
  try {
    const { pid } = JSON.parse(readFileSync(path.join(runsDir, 'lock'), 'utf8'));
    if (Number.isInteger(pid)) runnerPids.push(pid);
  } catch {
    // the lock is already gone
  }
  try {
    const log = readFileSync(path.join(runsDir, 'runner.log'), 'utf8');
    for (const m of log.matchAll(/mock: started version=\S+ pid=(\d+)/g)) mockPids.push(Number(m[1]));
  } catch {
    // the mock has not started yet
  }
}

const readPending = (runsDir) => JSON.parse(readFileSync(path.join(runsDir, 'pending.json'), 'utf8'));

const readEvents = (runsDir) => {
  try {
    return readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return []; // the runner has not created events.jsonl yet: the premise of the waitFor polling
  }
};

test('approve full chain: answers {decision:allow}, the turn ends done, events carry executor.approve, the pending is deleted, exit 0', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'hello.txt' }, reason: 'has side effects' } }] },
  });
  const queued = runBin(env.env, ['send', env.entry.id, 'write a file']);
  assert.equal(queued.status, 0, queued.stderr);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);

  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`);
  const out = JSON.parse(approve.stdout);
  assert.equal(out.kind, 'approve');
  assert.equal(out.applied, true);
  assert.equal(out.id, env.entry.id); // local id (T2.6b item 1: sessionId no longer carries the local id)
  assert.match(out.requestId, /^req_|^mock_/);

  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 60_000 },
  );
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), false);
  const answers = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined);
  assert.ok(answers.some((m) => m.result && m.result.decision === 'allow'));
  const events = readEvents(env.runsDir).map((e) => e.type);
  assert.ok(events.includes('executor.approve'));
  const approveEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.approve');
  assert.equal(approveEvent.requestId, out.requestId);
});

test('deny: on an approval → records {decision:deny}, events carry executor.deny', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Bash', input: { command: 'ls' }, reason: 'list the directory' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'run a command']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const deny = runBin(env.env, ['deny', env.entry.id, '--json']);
  assert.equal(deny.status, 0, `stderr: ${deny.stderr}`);
  assert.equal(JSON.parse(deny.stdout).kind, 'deny');
  await waitFor(async () => {
    const answers = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined);
    return answers.some((m) => m.result?.decision === 'deny') ? answers : undefined;
  });
  const events = readEvents(env.runsDir).map((e) => e.type);
  assert.ok(events.includes('executor.deny'));
});

test('deny: on a question decline:true → mock receives {action:decline, reason:declined by a human}', async (t) => {
  const env = await setupAnswer(t, { script: QUESTION_SCRIPT });
  runBin(env.env, ['send', env.entry.id, 'a job to decline']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const deny = runBin(env.env, ['deny', env.entry.id, '--json']);
  assert.equal(deny.status, 0, `stderr: ${deny.stderr}`);
  await waitFor(async () => {
    const answers = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined);
    return answers.some((m) => m.result?.action === 'decline') ? answers : undefined;
  });
  const decline = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined).find((m) => m.result?.action === 'decline');
  assert.equal(decline.result.reason, 'declined by a human');
});

test('answer: two questions matched in order — single-select by index, multi-select by comma-separated values', async (t) => {
  const env = await setupAnswer(t, { script: QUESTION_SCRIPT });
  runBin(env.env, ['send', env.entry.id, 'answer the question']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const run = runBin(env.env, ['answer', env.entry.id, '2', 'a,b', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(JSON.parse(run.stdout).kind, 'answer');
  await waitFor(async () => {
    const answers = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined);
    return answers.some((m) => m.result?.action === 'accept') ? answers : undefined;
  });
  const answer = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined).find((m) => m.result?.action === 'accept');
  assert.deepEqual(answer.result.content.answers, { 'Pick a mode': 'careful', 'Pick modules': 'module A, module B' });
});

test('answer: by label and free text; fewer values than questions → exit 2 with the options listed', async (t) => {
  const env = await setupAnswer(t, { script: QUESTION_SCRIPT });
  runBin(env.env, ['send', env.entry.id, 'answer the question']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const short = runBin(env.env, ['answer', env.entry.id, 'quick']);
  assert.equal(short.status, 2, short.stderr);
  assert.match(short.stderr, /2 questions/);
  assert.match(short.stderr, /quick|careful/); // the options are listed
  const good = runBin(env.env, ['answer', env.entry.id, 'quick', 'a', '--json']);
  assert.equal(good.status, 0, good.stderr); // both label and value match
});

test('answer: a value matching no option → exit 2 with the pending still there and no answer.json written', async (t) => {
  const env = await setupAnswer(t, { script: QUESTION_SCRIPT });
  runBin(env.env, ['send', env.entry.id, 'answer the question']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const run = runBin(env.env, ['answer', env.entry.id, 'no such option', 'a']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /no such option/);
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), true); // the pending remains, so it can be answered again
  assert.equal(existsSync(path.join(env.runsDir, 'answer.json')), false); // a failed validation writes no answer
});

test('answer: answer on an approval → exit 2; approve on a question → exit 2', async (t) => {
  const perm = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(perm.env, ['send', perm.entry.id, 'a job to approve']);
  await waitFor(async () => (existsSync(path.join(perm.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(perm.runsDir);
  const answerOnPerm = runBin(perm.env, ['answer', perm.entry.id, 'anything']);
  assert.equal(answerOnPerm.status, 2, answerOnPerm.stderr);
  assert.match(answerOnPerm.stderr, /the current pending is an approval/);
  const approveOnPerm = runBin(perm.env, ['approve', perm.entry.id, '--json']);
  assert.equal(approveOnPerm.status, 0, approveOnPerm.stderr); // contrast: approve works fine

  const question = await setupAnswer(t, { script: QUESTION_SCRIPT });
  runBin(question.env, ['send', question.entry.id, 'a job that asks']);
  await waitFor(async () => (existsSync(path.join(question.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(question.runsDir);
  const approveOnQuestion = runBin(question.env, ['approve', question.entry.id]);
  assert.equal(approveOnQuestion.status, 2, approveOnQuestion.stderr);
  assert.match(approveOnQuestion.stderr, /the current pending is a question/);
});

test('options with only allow_always and no allow_once → approve exits 2, deny still works (RULES §8)', async (t) => {
  const env = await setupAnswer(t, {
    script: {
      turns: [
        {
          permission: {
            toolName: 'Write',
            input: { file_path: 'x' },
            reason: 'side effects',
            options: [
              { optionId: 'allow_project', kind: 'allow_always', response: { decision: 'allow', reason: 'Approved for this project' } },
              { optionId: 'deny', kind: 'deny', response: { decision: 'deny', reason: 'Denied' } },
            ],
          },
        },
      ],
    },
  });
  runBin(env.env, ['send', env.entry.id, 'a job with only an always-allow option']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const approve = runBin(env.env, ['approve', env.entry.id]);
  assert.equal(approve.status, 2, approve.stderr);
  assert.match(approve.stderr, /allow_once/);
  const deny = runBin(env.env, ['deny', env.entry.id, '--json']);
  assert.equal(deny.status, 0, deny.stderr); // deny is not restricted by the missing allow_once
  assert.equal(JSON.parse(deny.stdout).kind, 'deny');
});

test('no pending → approve/deny/answer all exit 2', async (t) => {
  const env = await setupAnswer(t);
  for (const cmd of ['approve', 'deny', 'answer']) {
    const run = runBin(env.env, [cmd, env.entry.id, ...(cmd === 'answer' ? ['x'] : [])]);
    assert.equal(run.status, 2, `${cmd}: ${run.stderr}`);
    assert.match(run.stderr, /no pending request right now/);
  }
});

test('the runner died (SIGKILL) → approve exits 2 and no answer.json is written', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'kill the runner once pending']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const { pid } = JSON.parse(readFileSync(path.join(env.runsDir, 'lock'), 'utf8'));
  process.kill(pid, 'SIGKILL');
  await waitFor(async () => {
    try {
      process.kill(pid, 0);
      return undefined;
    } catch {
      return true;
    }
  });
  const run = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /the runner is gone/);
  assert.equal(existsSync(path.join(env.runsDir, 'answer.json')), false); // with nobody to consume it, nothing is written
});

test('--json shape: {id, sessionId, requestId, kind, applied, pendingKind, eventType} (T2.6b item 1)', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'inspect the shape']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  const out = JSON.parse(approve.stdout);
  assert.deepEqual(Object.keys(out).sort(), [
    'applied', 'eventType', 'id', 'kind', 'pendingKind', 'requestId', 'sessionId',
  ]);
  assert.equal(out.pendingKind, 'permission');
  assert.equal(out.eventType, 'executor.approve');
  assert.deepEqual([out.kind, out.applied], ['approve', true]);
  // value assertions (T2.6b item 1): id is the local id, sessionId is zcode's sess_ from the registry
  assert.equal(out.id, env.entry.id);
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  assert.match(registry.sessions[env.entry.id].sessionId, /^sess_/);
  assert.equal(out.sessionId, registry.sessions[env.entry.id].sessionId);

  // the deny shape is verified in a separate session (approve already consumed the pending)
  const env2 = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env2.env, ['send', env2.entry.id, 'inspect the shape again']);
  await waitFor(async () => (existsSync(path.join(env2.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env2.runsDir);
  const deny = runBin(env2.env, ['deny', env2.entry.id, '--json']);
  const dout = JSON.parse(deny.stdout);
  assert.deepEqual(Object.keys(dout).sort(), [
    'applied', 'eventType', 'id', 'kind', 'pendingKind', 'requestId', 'sessionId',
  ]);
  assert.equal(dout.kind, 'deny');
  assert.equal(dout.pendingKind, 'permission');
  assert.equal(dout.id, env2.entry.id);
});

test('answer: a free-text question (no options) is answered with plain text', async (t) => {
  const env = await setupAnswer(t, { script: { turns: [{ question: { questions: [{ question: 'Anything else required' }] } }] } });
  runBin(env.env, ['send', env.entry.id, 'free-form question']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const run = runBin(env.env, ['answer', env.entry.id, 'do not delete .git', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  await waitFor(async () => {
    const answers = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined);
    return answers.some((m) => m.result?.action === 'accept') ? answers : undefined;
  });
  const answer = readRecord(env.recordPath).filter((m) => m.id !== undefined && m.method === undefined).find((m) => m.result?.action === 'accept');
  assert.deepEqual(answer.result.content.answers, { 'Anything else required': 'do not delete .git' });
});

function runBin(env, args, { input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 120_000, input });
}

// ---------- additions from the T2.5b review ----------

test('two pendings in one turn: after approve applied is true and it does not wait out the full 5 seconds (review T2.5b item 1)', async (t) => {
  const env = await setupAnswer(t, {
    script: {
      turns: [
        {
          permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' },
          question: { questions: [{ question: 'Continue?', options: [{ label: 'Continue' }] }] },
        },
      ],
    },
  });
  runBin(env.env, ['send', env.entry.id, 'ask after the approval']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const started = Date.now();
  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  const elapsed = Date.now() - started;
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`);
  const out = JSON.parse(approve.stdout);
  assert.equal(out.applied, true); // even with the second pending stacked on top, it counts as consumed
  assert.ok(elapsed < 4500, `it must not wait out the full 5 seconds; took ${elapsed}ms`);
  // the runner moves on to the second pending (the question): clean up
  const pending = JSON.parse(await readFile(path.join(env.runsDir, 'pending.json'), 'utf8'));
  await writeFile(path.join(env.runsDir, 'answer.json'), JSON.stringify({ requestId: pending.requestId, values: ['Continue'] }));
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 60_000 }, // the full chain can exceed 15s on slow CI machines (observed live on 2026-10-12 publish),
  );
});

test('applied:false: a runner suspended with SIGSTOP is alive but consumes nothing → approve honestly reports false (review T2.5b item 6)', { skip: process.platform === 'win32' && 'freezing the runner uses SIGSTOP, a signal Windows does not have' }, async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'pending left unconsumed']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const { pid } = JSON.parse(readFileSync(path.join(env.runsDir, 'lock'), 'utf8'));
  process.kill(pid, 'SIGSTOP'); // alive but consuming nothing
  const started = Date.now();
  // only this case shortens the wait tail: the runner is frozen and will never consume, so no need to sit through the default 5 seconds
  const approve = runBin({ ...env.env, ZCODE_EXECUTOR_ANSWER_WAIT_MS: '500' }, ['approve', env.entry.id, '--json']);
  const elapsed = Date.now() - started;
  process.kill(pid, 'SIGKILL');
  assert.equal(approve.status, 0, approve.stderr);
  const out = JSON.parse(approve.stdout);
  assert.equal(out.applied, false); // even the shortened wait tail expired unconsumed
  assert.ok(elapsed >= 400, `it should wait out the shortened tail (500ms); took ${elapsed}ms`);
  assert.ok(elapsed < 6000, `it must not wait much longer; took ${elapsed}ms`);
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), true); // the pending remains, ready to be handled again
});

test('two approves: the second one (with no pending) exits 2 (review T2.5b item 6)', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'pending once only']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const first = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(first.status, 0, first.stderr);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? undefined : true));
  const second = runBin(env.env, ['approve', env.entry.id]);
  assert.equal(second.status, 2, second.stderr);
  assert.match(second.stderr, /no pending request right now/);
});

// ---------- T2.6 additions ----------

test('events.jsonl mixed with {method,params} notification lines and a broken line → approve still reports applied (T2.6 item 1)', async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'a notice line must not crash approve']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  // on a real machine notifications hit disk as {method, params} (no type field); then a complete line of broken JSON is
  // mixed in (it must end with a newline too — without one, the next event the runner appends gets glued into the same
  // broken JSON line, which is a different kind of corruption)
  await appendFile(
    path.join(env.runsDir, 'events.jsonl'),
    `${JSON.stringify({ method: 'process/mcpTelemetry', params: {} })}\n{"type":\n`,
  );
  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`); // before the fix this raised TypeError
  const out = JSON.parse(approve.stdout);
  assert.equal(out.applied, true);
  assert.equal(out.eventType, 'executor.approve');
  await waitFor(
    async () => {
      const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
      return last.outcome === 'done' ? last : undefined;
    },
    { timeoutMs: 60_000 },
  );
});

test('approve and cancel racing while a pending is up → eventType executor.deny, and the human output honestly says it was overridden (T2.6b item 2)', { skip: process.platform === 'win32' && 'freezing the runner uses SIGSTOP, a signal Windows does not have' }, async (t) => {
  // the runner is frozen to orchestrate the race: approve writes the allow first, cancel then writes deny plus the cancel
  // file; after SIGCONT the runner sees the cancel file and declines on the user's behalf — approve must come back with
  // an executor.deny receipt instead of lying about the approval
  const build = async () => {
    const env = await setupAnswer(t, {
      script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
    });
    runBin(env.env, ['send', env.entry.id, 'approval meets cancel']);
    await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
    trackRunnerPids(env.runsDir);
    const { pid } = JSON.parse(readFileSync(path.join(env.runsDir, 'lock'), 'utf8'));
    process.kill(pid, 'SIGSTOP');
    return { env, pid };
  };

  // first pass: assert eventType over --json
  const first = await build();
  const approveJson = spawn(process.execPath, [BIN, 'approve', first.env.entry.id, '--json'], {
    encoding: 'utf8',
    env: first.env.env,
    timeout: 60_000,
  });
  let jsonOut = '';
  approveJson.stdout.on('data', (d) => { jsonOut += d; });
  await waitFor(async () => (existsSync(path.join(first.env.runsDir, 'answer.json')) ? true : undefined));
  const cancel1 = runBin(first.env.env, ['cancel', first.env.entry.id]);
  assert.equal(cancel1.status, 0, cancel1.stderr);
  process.kill(first.pid, 'SIGCONT');
  const code1 = await new Promise((resolve) => approveJson.on('close', (c) => resolve(c)));
  assert.equal(code1, 0, jsonOut);
  const out = JSON.parse(jsonOut);
  assert.equal(out.applied, true); // the pending really was consumed
  assert.equal(out.eventType, 'executor.deny'); // but what consumed it was cancel's decline on the user's behalf
  const denyEvent = readEvents(first.env.runsDir).find((e) => e.type === 'executor.deny' && e.requestId === out.requestId);
  assert.equal(denyEvent.reason, 'task cancelled'); // the event carries a reason (the runner writes an event for the human decline too)
  await waitFor(async () => (existsSync(path.join(first.env.runsDir, 'lock')) ? undefined : true), { timeoutMs: 20000 });

  // second pass: the human output honestly says it was overridden
  const second = await build();
  const approveHuman = spawn(process.execPath, [BIN, 'approve', second.env.entry.id], {
    encoding: 'utf8',
    env: second.env.env,
    timeout: 60_000,
  });
  let humanOut = '';
  approveHuman.stdout.on('data', (d) => { humanOut += d; });
  await waitFor(async () => (existsSync(path.join(second.env.runsDir, 'answer.json')) ? true : undefined));
  const cancel2 = runBin(second.env.env, ['cancel', second.env.entry.id]);
  assert.equal(cancel2.status, 0, cancel2.stderr);
  process.kill(second.pid, 'SIGCONT');
  const code2 = await new Promise((resolve) => approveHuman.on('close', (c) => resolve(c)));
  assert.equal(code2, 0, humanOut);
  assert.match(humanOut, /overridden by deny\/cancel/);
  await waitFor(async () => (existsSync(path.join(second.env.runsDir, 'lock')) ? undefined : true), { timeoutMs: 20000 });
});

test('pending.json with broken JSON: status/follow/send --wait/cancel all exit 1 reporting the same parse error (T2.6b item 9)', { skip: process.platform === 'win32' && 'freezing the runner uses SIGSTOP, a signal Windows does not have' }, async (t) => {
  const env = await setupAnswer(t, {
    script: { turns: [{ permission: { toolName: 'Write', input: { file_path: 'x' }, reason: 'side effects' } }] },
  });
  runBin(env.env, ['send', env.entry.id, 'pending with a broken write']);
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'pending.json')) ? true : undefined));
  trackRunnerPids(env.runsDir);
  const { pid } = JSON.parse(readFileSync(path.join(env.runsDir, 'lock'), 'utf8'));
  process.kill(pid, 'SIGSTOP'); // freeze the runner: the broken file stays as-is, neither consumed nor cleaned up
  await writeFile(path.join(env.runsDir, 'pending.json'), '{oops');
  const status = runBin(env.env, ['status', env.entry.id, '--json']);
  assert.equal(status.status, 1, status.stderr);
  assert.match(status.stderr, /pending\.json failed to parse/);
  const follow = runBin(env.env, ['follow', env.entry.id]);
  assert.equal(follow.status, 1, follow.stderr);
  assert.match(follow.stderr, /pending\.json failed to parse/);
  const send = runBin(env.env, ['send', env.entry.id, 'one more delivery', '--wait']);
  assert.equal(send.status, 1, send.stderr);
  assert.match(send.stderr, /pending\.json failed to parse/);
  const cancel = runBin(env.env, ['cancel', env.entry.id]);
  assert.equal(cancel.status, 1, cancel.stderr);
  assert.match(cancel.stderr, /pending\.json failed to parse/);
  process.kill(pid, 'SIGKILL');
});
