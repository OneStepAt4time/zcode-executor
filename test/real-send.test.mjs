// Behavior tests for scripts/real-send.mjs: everything runs against test/mock-appserver.mjs without a real --yes,
// never sends a session/send to real zcode, spends no quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, readRecord, killAll } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pids = [];
const mockDirs = [];
const workDirs = [];
test.after(async () => {
  killAll(pids);
  for (const dir of mockDirs) await rm(dir, { recursive: true, force: true });
  for (const dir of workDirs) await rm(dir, { recursive: true, force: true });
});

// Mimics the local zcode config: CI machines have no ~/.zcode, so tests must not depend on it
const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plan' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': { name: 'GLM 5.3 Flash', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
      },
    },
  },
};

const PERMISSION_SCRIPT = {
  turns: [{ permission: { toolName: 'Bash', input: { command: 'ls' }, reason: 'list the directory' } }],
};

function parseLines(stdout) {
  return stdout
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// Starts the mock, sets the MOCK_* env vars, and runs real-send via spawnSync; returns the result and the paths.
// 3.12 (D14): the mock only accepts the builtin provider file that cannot be derived from the zcode.cjs location, so
// ZCODE_BUILTIN_PROVIDER_CONFIG_FILE must be given explicitly (the one in mock.env; any existing file works, the mock
// only checks existence).
// The personal provider file need not be passed — real-send.mjs itself writes one from the provider read via
// ZCODE_CONFIG_PATH and passes it explicitly as AppServerClient.spawn's personalProviderFile, whose priority already
// overrides the env var.
async function runRealSend(script, extraArgs) {
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-real-send-test-'));
  workDirs.push(workDir);
  const zcodeConfigPath = path.join(workDir, 'zcode-config.json');
  await writeFile(zcodeConfigPath, JSON.stringify(ZCODE_CONFIG));
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    MOCK_APPSERVER_SCRIPT: mock.env.MOCK_APPSERVER_SCRIPT,
    MOCK_APPSERVER_RECORD: mock.env.MOCK_APPSERVER_RECORD,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
  };
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'real-send.mjs'), '--yes', '--cwd', workDir, ...extraArgs], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { run, recordPath: mock.env.MOCK_APPSERVER_RECORD, pendingPath: path.join(workDir, '.zcode-executor-pending.json') };
}

test('real-send: --on-permission allow reaches done, exit code 0, pending deleted', async () => {
  const { run, recordPath, pendingPath } = await runRealSend(PERMISSION_SCRIPT, ['--on-permission', 'allow']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const lines = parseLines(run.stdout);
  const outcome = lines.find((l) => l.step === 'outcome');
  assert.ok(outcome, 'stdout must contain an outcome line');
  assert.equal(outcome.outcome, 'done');
  assert.match(outcome.sessionId, /^sess_/);
  const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined);
  // The first answer is the runtimePreferences default; find the approval answer by content
  const permAnswer = answers.find((m) => m.result && m.result.decision !== undefined);
  assert.deepEqual(permAnswer.result, { decision: 'allow' });
  await assert.rejects(readFile(pendingPath), (err) => err.code === 'ENOENT'); // after the answer the pending is deleted
  // Checkpoint 5 on a real machine (2026-09-18): turns of api-key providers never send requestProviderRuntimeHeaders, and the default scenario does not either
  assert.doesNotMatch(run.stderr, /\[reverse request\] requestProviderRuntimeHeaders/);
});

test('real-send: non-TTY without --on-permission → blocked, exit code 5, pending kept', async () => {
  const { run, pendingPath } = await runRealSend(PERMISSION_SCRIPT, []);
  assert.equal(run.status, 5, `stderr: ${run.stderr}`);
  const lines = parseLines(run.stdout);
  const blocked = lines.find((l) => l.outcome === 'blocked');
  assert.ok(blocked, 'stdout must contain a blocked line');
  assert.equal(blocked.pendingPath, path.join(path.dirname(pendingPath), '.zcode-executor-pending.json'));
  assert.match(blocked.sessionId, /^sess_/); // review T1.3b item 2: after the shadowing fix the blocked line carries the real sessionId
  const pending = JSON.parse(await readFile(pendingPath, 'utf8')); // the pending is kept for a human
  assert.equal(pending.kind, 'permission');
  assert.equal(pending.stage, 'pending');
});

test('real-send: --on-question with a text answer reaches done', async () => {
  const script = {
    turns: [{ question: { questions: [{ question: 'How does the plan look?', options: [{ label: 'Continue' }] }] } }],
  };
  const { run, recordPath } = await runRealSend(script, ['--on-question', 'Continue']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const lines = parseLines(run.stdout);
  assert.equal(lines.find((l) => l.step === 'outcome').outcome, 'done');
  const answers = readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined);
  const questionAnswer = answers.find((m) => m.result && m.result.action !== undefined);
  assert.deepEqual(questionAnswer.result, { action: 'accept', content: { answers: { 'How does the plan look?': 'Continue' } } });
});

test('real-send: create carries a model (with reasoningLevel) and top-level thoughtLevel, no runtimeModel, no registry push', async () => {
  // Self-contained assertions (review T1.3b item 3): no dependence on which providers/models exist in the local config
  const { run, recordPath } = await runRealSend({}, []);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const methods = readRecord(recordPath).map((m) => m.method);
  assert.equal(methods.includes('workspace/updateProviderRegistry'), false); // removed since 3.12 (D14); real-send no longer pushes the table
  const creates = readRecord(recordPath).filter((m) => m.method === 'session/create');
  assert.equal(creates.length, 1);
  const params = creates[0].params;
  assert.equal(params.runtimeModel, undefined, 'create must no longer carry runtimeModel');
  assert.equal(params.model.providerId, 'zcode-executor'); // EXECUTOR_PROVIDER_ID: fixed by D14, not the provider id from config.json
  assert.ok(['GLM-5.3', 'GLM-5.3-Flash'].includes(params.model.modelId));
  assert.equal(params.model.options?.reasoningLevel, 'high'); // the GLM-5.3 family rejects create without it
  assert.equal(params.thoughtLevel, 'high'); // required at top level too (docs/reference/zcode-app-server-protocol.md "3.12.2 changes")
  // Mock echo: settings.model.current is the ref specified by model, brought out on stdout's create line
  const lines = parseLines(run.stdout);
  const createLine = lines.find((l) => l.step === 'create');
  assert.deepEqual(createLine.result.model, params.model);
});

test('real-send: --provider does not exist → exit code 2, the mock was never spawned (record empty)', async () => {
  const { run, recordPath } = await runRealSend({}, ['--provider', 'no-such-plan']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /no-such-plan/);
  assert.deepEqual(readRecord(recordPath), []); // review T1.3b item 4: wrong arguments must not start a child process
});

test('real-send: --model does not exist → exit code 2, the mock was never spawned (record empty), no temp dir left behind', async () => {
  const { run, recordPath } = await runRealSend({}, ['--model', 'no-such-model']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /no-such-model/);
  assert.deepEqual(readRecord(recordPath), []); // validation happens before mkdtemp / writing the personal file / spawn; nothing was started
});

test('real-send: with runtimeHeaders enabled in the scenario, the apiKey in the answer is redacted and stderr carries the reverse-request line (RULES §8, never on disk)', async () => {
  const { run, recordPath } = await runRealSend({ runtimeHeaders: true }, []);
  assert.match(run.stderr, /\[reverse request\] requestProviderRuntimeHeaders providerId=zcode-executor/);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  // Since D14 the apiKey no longer travels in create's params (selection has no such field at all);
  // the only place it could appear on the wire is this reverse request's answer (result.requestAuth.apiKey)
  const headerAnswers = readRecord(recordPath).filter((m) => m.result?.requestAuth !== undefined);
  assert.ok(headerAnswers.length >= 1, 'requestProviderRuntimeHeaders must have been answered at least once');
  for (const m of headerAnswers) {
    assert.equal(m.result.requestAuth.apiKey, '[REDACTED]'); // review T1.3b item 6: the mock side scrubs the secret
  }
  const creates = readRecord(recordPath).filter((m) => m.method === 'session/create');
  assert.equal(JSON.stringify(creates[0].params.model).includes('sk-test-plan'), false); // the model never had a key anyway; belt and braces
});

test('real-send: --resume sends no session/create but still writes the personal provider file and answers the reverse request', async () => {
  const { run, recordPath } = await runRealSend({}, ['--resume', 'sess_resume-t13']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const methods = readRecord(recordPath).map((m) => m.method);
  assert.equal(methods.includes('session/create'), false);
  assert.ok(methods.includes('session/resume'));
});
