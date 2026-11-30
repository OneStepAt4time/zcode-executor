// Zero-cost CLI regression for real-review: an isolated temporary home, synthetic config, and a mock app-server.
// Reads no real config, touches no network, and runs the fixed Write nowhere; only the confirmation gate and the approval output are checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, readRecord, hasPosixFileModes, tmpEnv } from './helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/real-review.mjs', import.meta.url));
// These cases configure review.jev.apiKey, so the config has to pass the 0600 check of readSecretConfig (lib/config.mjs).
// That check reads POSIX permission bits, which a platform without them cannot satisfy for any file: the Jev key
// cannot be held there at all, and the check itself stays as it is
const noJevConfig = !hasPosixFileModes() && 'the config carries a Jev API key and must pass the POSIX permission check of readSecretConfig, which this platform has no mode bits for';

async function setup(t, { review = {}, replies = ['Y'] } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-real-review-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const mock = await startMock({ script: { generateText: { replies } } });
  t.after(() => mock.cleanup());
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ review }), { mode: 0o600 });
  const configPath = path.join(home, 'zcode.json');
  await writeFile(configPath, JSON.stringify({ provider: {
    'builtin:test-coding-plan': {
      kind: 'anthropic', options: { apiKey: 'synthetic-provider-key' },
      models: { 'GLM-5.3-Flash': { name: 'GLM 5.3 Flash' } },
    },
  } }));
  // Even if the pre-screen regresses to HTTP, only record the attempt and throw — no request may go out.
  const guard = `import { appendFileSync } from 'node:fs';
    globalThis.fetch = async () => {
      appendFileSync(${JSON.stringify(path.join(home, 'network-attempt'))}, 'fetch');
      throw new Error('network is forbidden in this test');
    };`;
  const env = {
    ...process.env, ...mock.env, HOME: home, ...tmpEnv(home),
    ZCODE_EXECUTOR_HOME: home, ZCODE_CONFIG_PATH: configPath, ZCODE_BIN: mock.zcodePath,
    NODE_OPTIONS: '',
  };
  return {
    home, mock,
    run(args) {
      return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(guard)}`, SCRIPT, ...args], {
        cwd: home, env, encoding: 'utf8', timeout: 20_000,
      });
    },
  };
}

test('without --yes it exits and states the three-stage call budget and the Write local skip precisely', async (t) => {
  const { run, mock, home } = await setup(t);
  const result = run([]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /This will spend credit/);
  assert.match(result.stderr, /at most 1 Jev logical call.*including retries.*0-2 ZCode/);
  assert.match(result.stderr, /Write.*skips Jev locally — 0 Jev requests/);
  assert.match(result.stderr, /--yes/);
  assert.deepEqual(readRecord(mock.recordPath), []);
  assert.ok(!(await readdir(home)).includes('network-attempt'));
});

test('review.enabled:false refuses even with --yes, before spawning and before paying', { skip: noJevConfig }, async (t) => {
  const { run, mock, home } = await setup(t, { review: { enabled: false, jev: { apiKey: 'synthetic-jev-key' } } });
  const result = run(['--yes']);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /review\.enabled:false.*refusing to run model approval/);
  assert.deepEqual(readRecord(mock.recordPath), []);
  assert.ok(!(await readdir(home)).includes('network-attempt'));
});

test('Write configured with Jev skips it locally; ZCode call #1 is the fast screen, #2 the slow judge', { skip: noJevConfig }, async (t) => {
  const { run, home } = await setup(t, {
    review: { jev: { apiKey: 'synthetic-jev-key' } }, replies: ['N', '结论: allow'], // CJK data (C): a model reply scripted in Chinese on purpose, to prove the parser recognises it
  });
  const result = run(['--yes']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.decision, 'allow');
  assert.equal(output.stage, 'review-slow');
  assert.equal(output.calls, 2);
  assert.equal(output.review.preScreen.outcome, 'skip');
  assert.equal(output.review.preScreen.attempts, 0);
  assert.equal(output.review.reviewer, 'zcode');
  assert.match(result.stderr, /ZCode call #1 \(fast screen/);
  assert.match(result.stderr, /ZCode call #2 \(slow judge/);
  assert.match(result.stderr, /not a Jev HTTP performance measurement/);
  assert.ok(!(await readdir(home)).includes('network-attempt'));
});

test('without a Jev config the ZCode fast screen stays and preScreen is null', async (t) => {
  const { run, home } = await setup(t);
  const result = run(['--yes']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.decision, 'allow');
  assert.equal(output.calls, 1);
  assert.equal(output.review.preScreen, null);
  assert.match(result.stderr, /ZCode call #1 \(fast screen/);
  assert.ok(!(await readdir(home)).includes('network-attempt'));
});
