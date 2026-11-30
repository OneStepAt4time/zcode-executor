// Behavior tests for doctor's item ⑤ and doctor --offpeak (the off-peak internal-API self-check, SPEC-offpeak F).
// Everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs: ZCODE_EXECUTOR_OFFPEAK_ORIGIN points at the
// mock off-peak server inside this process, ZCODE_DATA_BASE_DIR points into the fixture; no real network, no real ~/.zcode reads, no quota spent.
// The CLI must be started asynchronously (spawn, not spawnSync): the mock off-peak server runs in this process's event loop, and waiting on the child synchronously would jam it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_PROVIDER_FIXTURE, processCommandLines, readRecord, startMock } from './helpers.mjs';
import { startMockOffPeak } from './mock-offpeak.mjs';
import { runOffPeakCheck } from '../lib/offpeak-check.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const servers = [];
test.after(async () => {
  for (const s of servers) await s.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// Test credentials: long enough (scrubValues only scrubs values ≥ 8 characters) and overlapping no other string
const TEST_JWT = 'doctor-jwt-header.doctor-jwt-payload.doctor-jwt-signature';
const FAKE_TICKET = '1000000000000000000';

// An account-type source with only credentials.json (the legacy config.json deliberately points at a missing file); both layer ③ and the full chain use the account provider.
// envOverrides: keys whose value is undefined are removed from the child's environment
async function runDoctor(args, { credentials = { jwt: TEST_JWT }, script, appVersion = '3.14.1', offpeak = {}, builtin, envOverrides = {} } = {}) {
  const mock = await startMock({ script, credentials, appVersion });
  dirs.push(mock.dir);
  if (builtin !== undefined) await writeFile(mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, JSON.stringify(builtin));
  const server = await startMockOffPeak({ jwt: TEST_JWT, planKey: mock.accountKeys.individual ?? 'unused-plan-key', ...offpeak });
  servers.push(server);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-doctor5-home-'));
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-doctor5-tmp-'));
  dirs.push(home, tmp);
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: path.join(home, 'no-such-config.json'),
    ZCODE_EXECUTOR_OFFPEAK_ORIGIN: server.origin,
    TMPDIR: tmp, // the personal provider file and the events temp dir both land here; it should be empty afterwards
    ...mock.env,
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const child = spawn(process.execPath, [BIN, ...args], { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const status = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  return { status, stdout, stderr, mock, server, home, tmp };
}

// Concatenates the contents of every file under the dir (to check whether credentials reached disk)
async function allFileText(dir) {
  let text = '';
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) text += await readFile(path.join(entry.parentPath ?? entry.path, entry.name), 'utf8');
  }
  return text;
}

// Shared wrap-up checks: the temp dir is empty, no mock subprocess was left behind, and the JWT and keys cannot be
// found in any output or on disk
async function assertCleanAndSecretFree(r) {
  assert.deepEqual(await readdir(r.tmp), [], 'the personal provider file and the events temp dir should both be deleted');
  const ps = processCommandLines();
  assert.equal(ps.includes(r.mock.dir), false, 'the app-server subprocess should have wrapped up');
  const secrets = [TEST_JWT, r.mock.accountKeys.individual, r.mock.accountKeys.team].filter(Boolean);
  const texts = [r.stdout, r.stderr, await allFileText(r.home), await readFile(r.mock.recordPath, 'utf8').catch(() => '')];
  for (const secret of secrets) {
    for (const text of texts) assert.equal(text.includes(secret), false, 'the JWT or key must not appear in output, on disk, or in the mock record');
  }
}

const withoutRule = (providerId) => ({
  ...BUILTIN_PROVIDER_FIXTURE,
  config: {
    ...BUILTIN_PROVIDER_FIXTURE.config,
    providerConfigRules: {
      providerRules: BUILTIN_PROVIDER_FIXTURE.config.providerConfigRules.providerRules.filter((r) => r.providerId !== providerId),
    },
  },
});

test('doctor --offpeak --json: all four layers pass → ok, exit code 0, shape {ok, offpeak}, the zero-quota full chain walked once', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(out).sort(), ['offpeak', 'ok']);
  assert.equal(out.ok, true);
  assert.deepEqual(out.offpeak, {
    state: 'ok',
    layer: null,
    expected: null,
    actual: null,
    reason: null,
    logid: null,
    appVersion: '3.14.1',
    verifiedAppVersion: '3.14.1',
  });
  assert.equal(r.stderr, '', 'when the verdict is ok the zcode subprocess stderr is discarded, so stderr must be empty');
  // server-contract layer: check eligibility + query the fake ticket's status, never taking a ticket
  assert.deepEqual(r.server.requests.map((q) => q.path), ['/api/v1/off-peak/ticket/availability', '/api/v1/off-peak/ticket/status']);
  assert.deepEqual(r.server.requests[1].body, { ticket_ids: [FAKE_TICKET] });
  // full-chain layer: push authorization → deferred session → run one turn with the fake ticket → close; --offpeak does not run ③'s handshake
  const record = readRecord(r.mock.recordPath);
  const methods = record.map((m) => m.method).filter(Boolean);
  assert.deepEqual(methods.filter((m) => m !== 'session/subscribe'), ['provider/updateAccountConfig', 'session/create', 'session/send', 'v4/command', 'session/close']);
  assert.equal(record.find((m) => m.method === 'session/create').params.persistence, 'deferred');
  const sent = record.find((m) => m.method === 'session/send').params;
  assert.equal(sent.modelSelection.providerId, 'account:bigmodel-offpeak-idle-plan');
  assert.equal(sent.modelSelection.modelId, 'GLM-5.3');
  assert.equal(sent.offPeakTaskId, 'offpeak-doctor-check');
  assert.equal(sent.modelExecution.requestAuth.headers['X-Off-Peak-Ticket-ID'], FAKE_TICKET);
  // the self-check turn denies every tool (the CLI's toolDenylist matches exact names, so all common tools are listed); the prompt only asks for an "ok" reply
  for (const tool of ['Bash', 'Write', 'Edit', 'Read', 'Agent', 'WebFetch', 'CronCreate', 'OffPeakCreate']) {
    assert.ok(sent.toolDenylist.includes(tool), tool);
  }
  assert.match(sent.content, /\bok\b/);
  // the self-check session gets an easily recognizable title (v4 renameSession)
  const rename = record.find((m) => m.method === 'v4/command' && m.params.type === 'renameSession');
  assert.equal(rename.params.payload.title, 'zcode-executor doctor off-peak self-check');
  await assertCleanAndSecretFree(r);
});

test('doctor --offpeak human-readable: exactly one line ⑤ saying "ok"', async () => {
  const r = await runDoctor(['doctor', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'doctor ⑤ off-peak: ok\n');
});

test('the off-peak entry deleted from the builtin file → API changed (builtin entry), exit code 1', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { builtin: withoutRule('account:bigmodel-offpeak-idle-plan') });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'builtin');
  assert.match(out.offpeak.expected, /account:bigmodel-offpeak-idle-plan/);
  assert.equal(r.server.requests.length, 0, 'once an earlier layer fails it stops and never asks the server');

  const plain = await runDoctor(['doctor', '--offpeak'], { builtin: withoutRule('account:bigmodel-offpeak-idle-plan') });
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /^doctor ⑤ off-peak: API changed \(builtin entry: expected .+, actual .+\)\n$/);
});

test('the off-peak entry\'s baseUrl changed → API changed (builtin entry), both expected and actual spelled out', async () => {
  const builtin = structuredClone(BUILTIN_PROVIDER_FIXTURE);
  builtin.config.providerConfigRules.providerRules.find((p) => p.providerId === 'account:bigmodel-offpeak-idle-plan').config.api.baseUrl = 'https://zcode.z.ai/api/v2/idle';
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { builtin });
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'builtin');
  assert.match(out.offpeak.expected, /https:\/\/zcode\.z\.ai\/api\/v1\/off-peak\/anthropic/);
  assert.match(out.offpeak.actual, /api\/v2\/idle/);
});

test('the server\'s status query answers the fake ticket with something other than not_found → API changed (server contract), with logid', async () => {
  const offpeak = {
    failRoute: {
      status: { status: 200, body: { code: 0, logid: 'log-status-shape', data: { tickets: [{ ticket_id: FAKE_TICKET, state: 'queued' }] } } },
    },
  };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { offpeak });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'server');
  assert.match(out.offpeak.expected, /not_found/);
  assert.match(out.offpeak.actual, /queued/);
  assert.equal(out.offpeak.logid, 'log-status-shape');
  assert.equal(readRecord(r.mock.recordPath).length, 0, 'a failing server layer means the app-server is never started');

  const plain = await runDoctor(['doctor', '--offpeak'], { offpeak });
  assert.match(plain.stdout, /^doctor ⑤ off-peak: API changed \(server contract: expected .+, actual .+, logid log-status-shape\)\n$/);
});

test('the server answers with a wrong response shape (tickets not an array) → API changed (server contract)', async () => {
  const offpeak = { failRoute: { status: { status: 200, body: { code: 0, data: { tickets: 'nope' } } } } };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { offpeak });
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'server');
  assert.match(out.offpeak.logid, /^mock-log-/);
});

test('full-chain authorization did not take effect (the CLI\'s builtin revision does not match) → the turn reports provider_not_found → API changed (full chain), exit code 1', async () => {
  // the script makes the builtin revision seen by the mock differ from the file's: it mimics the CLI using another version of the builtin config (say, a CDN-refreshed live copy)
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { script: { builtinRevision: 'cdn-refreshed-2' } });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'chain');
  assert.match(out.offpeak.expected, /3104/);
  assert.match(out.offpeak.actual, /provider_not_found/);
  await assertCleanAndSecretFree(r);
});

test('the full-chain turn\'s error code is not 3104 → API changed (full chain), actual spells out the real error code', async () => {
  const script = { offPeakTurnError: { code: '3001', message: 'parameter error' } };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { script });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'chain');
  assert.match(out.offpeak.actual, /3001/);
});

test('the pushed authorization is rejected by the app-server → API changed (full chain)', async () => {
  const script = { errors: { 'provider/updateAccountConfig': { code: -32602, message: 'Invalid params', data: { details: ['revision: unknown key'] } } } };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { script });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'chain');
  assert.match(out.offpeak.actual, /Invalid params/);
  await assertCleanAndSecretFree(r);
});

test('the off-peak server answers 503 → temporarily unavailable, exit code 0, plus a warning line on stderr', async () => {
  const offpeak = { failRoute: { availability: { status: 503 } } };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { offpeak });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.offpeak.state, 'unavailable');
  assert.equal(out.offpeak.layer, 'server');
  assert.match(out.offpeak.reason, /503/);
  assert.match(r.stderr, /^doctor: warning: the off-peak.+$/m);

  const plain = await runDoctor(['doctor', '--offpeak'], { offpeak });
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^doctor ⑤ off-peak: temporarily unavailable \(.*503.*\)\n$/);
});

test('no JWT (never logged in with the account in the App) → not applicable, exit code 0, the server is not asked', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { credentials: {} });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'not-applicable');
  assert.equal(out.offpeak.layer, 'credentials');
  assert.match(out.offpeak.reason, /zcodejwttoken/);
  assert.equal(r.server.requests.length, 0);

  const plain = await runDoctor(['doctor', '--offpeak'], { credentials: {} });
  assert.match(plain.stdout, /^doctor ⑤ off-peak: not applicable (.+)\n$/);
});

test('only a team-plan key → not applicable (team plans are not supported yet)', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { credentials: { individual: false, team: true, jwt: TEST_JWT } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'not-applicable');
  assert.match(out.offpeak.reason, /team plans/);
});

test('App version is not 3.14.1 → one extra hint line on stderr without changing the verdict; an undetectable version reports "unknown"', async () => {
  const older = await runDoctor(['doctor', '--offpeak', '--json'], { appVersion: '3.13.0' });
  assert.equal(older.status, 0, older.stderr);
  const out = JSON.parse(older.stdout);
  assert.equal(out.offpeak.state, 'ok');
  assert.equal(out.offpeak.appVersion, '3.13.0');
  assert.match(older.stderr, /^doctor: the off-peak path was verified live only on App 3\.14\.1 \(current 3\.13\.0\)$/m);

  const unknown = await runDoctor(['doctor', '--offpeak', '--json'], { appVersion: null });
  assert.equal(JSON.parse(unknown.stdout).offpeak.appVersion, null);
  assert.match(unknown.stderr, /^doctor: the off-peak path was verified live only on App 3\.14\.1 \(current unknown\)$/m);
});

test('doctor without arguments: one extra ⑤ line after ①–④, and an extra offpeak object in --json', async () => {
  const r = await runDoctor(['doctor']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^doctor ① /);
  assert.equal(lines.at(-1), 'doctor ⑤ off-peak: ok');
  assert.match(lines.at(-2), /^doctor ④ /);

  const json = await runDoctor(['doctor', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.handshake.ok, true);
  assert.equal(out.offpeak.state, 'ok');
  await assertCleanAndSecretFree(json);
});

test('doctor without arguments: ⑤ API changed → exit code 1; ⑤ being not-applicable or unavailable leaves the original verdict untouched', async () => {
  const changed = await runDoctor(['doctor', '--json'], { builtin: withoutRule('account:bigmodel-offpeak-idle-plan') });
  assert.equal(changed.status, 1, changed.stderr);
  const out = JSON.parse(changed.stdout);
  assert.equal(out.handshake.ok, true);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.ok, false);

  const na = await runDoctor(['doctor', '--json'], { credentials: { jwt: undefined } });
  assert.equal(na.status, 0, na.stderr);
  assert.equal(JSON.parse(na.stdout).offpeak.state, 'not-applicable');

  const down = await runDoctor(['doctor'], { offpeak: { failRoute: { availability: { status: 503 } } } });
  assert.equal(down.status, 0, down.stderr);
  assert.match(down.stdout, /doctor ⑤ off-peak: temporarily unavailable/);
});

test('the zcode subprocess stderr is printed only when the full-chain verdict is not ok (scrubbed by secrets, at most 50 lines)', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { script: { builtinRevision: 'cdn-refreshed-2' } });
  assert.equal(JSON.parse(r.stdout).offpeak.state, 'changed');
  const zcodeLines = r.stderr.split('\n').filter((l) => l.startsWith('zcode: '));
  assert.ok(zcodeLines.length > 0, r.stderr);
  assert.ok(zcodeLines.length <= 50);
  await assertCleanAndSecretFree(r);
});

test('the rejection verbatim for the pushed authorization carries credentials → actual is scrubbed by secrets', async () => {
  const script = { errors: { 'provider/updateAccountConfig': { code: -32602, message: `bad token ${TEST_JWT}` } } };
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { script });
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.match(out.offpeak.actual, /bad token <redacted>/);
  await assertCleanAndSecretFree(r);
});

test('with a not-applicable verdict, the "verified live only on 3.14.1" hint is not printed', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { credentials: {}, appVersion: '3.13.0' });
  assert.equal(JSON.parse(r.stdout).offpeak.state, 'not-applicable');
  assert.doesNotMatch(r.stderr, /verified live/);
});

test('zcode not found (the ZCode App is not installed) → not applicable', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { envOverrides: { ZCODE_BIN: '/nonexistent/zcode.cjs' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'not-applicable');
  assert.match(out.offpeak.reason, /zcode/);
  assert.equal(r.server.requests.length, 0);
});

test('zcode present but the builtin file missing (the App changed its directory layout) → API changed (builtin entry)', async () => {
  const r = await runDoctor(['doctor', '--offpeak', '--json'], { envOverrides: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: undefined } });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.offpeak.state, 'changed');
  assert.equal(out.offpeak.layer, 'builtin');
});

test('an invalid off-peak service address: doctor without arguments reports ⑤ temporarily unavailable and still prints --json; --offpeak errors out directly', async () => {
  const envOverrides = { ZCODE_EXECUTOR_OFFPEAK_ORIGIN: 'http://example.com' };
  const plain = await runDoctor(['doctor', '--json'], { envOverrides });
  assert.equal(plain.status, 0, plain.stderr);
  const out = JSON.parse(plain.stdout);
  assert.equal(out.handshake.ok, true);
  assert.equal(out.offpeak.state, 'unavailable');
  assert.match(out.offpeak.reason, /ZCODE_EXECUTOR_OFFPEAK_ORIGIN/);

  const only = await runDoctor(['doctor', '--offpeak', '--json'], { envOverrides });
  assert.equal(only.status, 1);
  assert.equal(only.stdout, '');
  assert.match(only.stderr, /^doctor: the off-peak service address must be https/m);
});

// ---------- calling runOffPeakCheck directly: transient failures, reruns, wrong shapes (SPEC-offpeak F "supplementary classification") ----------

// Runs runOffPeakCheck once with a temp TMPDIR; returns the result, the mock, and whatever is left in TMPDIR.
// This file's cases run one after another (node:test does not parallelize within one file), so temporarily changing process.env.TMPDIR cannot cross contaminate
async function directCheck({ script, zcodePath, turnTimeoutMs } = {}) {
  const mock = await startMock({ script, credentials: { jwt: TEST_JWT }, appVersion: '3.14.1' });
  dirs.push(mock.dir);
  const server = await startMockOffPeak({ jwt: TEST_JWT, planKey: mock.accountKeys.individual });
  servers.push(server);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-doctor5-direct-'));
  dirs.push(tmp);
  const env = { ...process.env, ...mock.env, ZCODE_BIN: mock.zcodePath, ZCODE_CONFIG_PATH: path.join(tmp, 'no-such-config.json'), ZCODE_EXECUTOR_OFFPEAK_ORIGIN: server.origin };
  const stderrLines = [];
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  let result;
  try {
    result = await runOffPeakCheck({ env, zcodePath, turnTimeoutMs, writeStderr: (line) => stderrLines.push(line) });
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
  }
  const sends = readRecord(mock.recordPath).filter((m) => m.method === 'session/send');
  return { result, mock, sends, leftovers: await readdir(tmp), stderrLines };
}

test('direct call: the turn does not finish within turnTimeoutMs → temporarily unavailable', async () => {
  const r = await directCheck({ script: { offPeakTurnError: false, turns: [{ hang: true }] }, turnTimeoutMs: 300 });
  assert.equal(r.result.state, 'unavailable');
  assert.equal(r.result.layer, 'chain');
  assert.match(r.result.reason, /before finishing/);
  assert.deepEqual(r.leftovers, []);
});

test('direct call: the app-server exits mid-turn → temporarily unavailable', async () => {
  const r = await directCheck({ script: { exitAfter: 'session/send' } });
  assert.equal(r.result.state, 'unavailable');
  assert.deepEqual(r.leftovers, []);
});

test('direct call: session/create is rejected → temporarily unavailable', async () => {
  // CJK data (B): the app's own error text, fed back by the mock script
  const r = await directCheck({ script: { errors: { 'session/create': { code: -32603, message: 'Provider Registry 中不存在 Model' } } } });
  assert.equal(r.result.state, 'unavailable');
  assert.match(r.result.reason, /session\/create/);
  assert.deepEqual(r.leftovers, []);
});

test('direct call: the app-server exits right after starting → temporarily unavailable (a process exit is not treated as a peer rejection)', async () => {
  const dead = await mkdtemp(path.join(os.tmpdir(), 'zcode-doctor5-dead-'));
  dirs.push(dead);
  const zcodePath = path.join(dead, 'zcode.mjs');
  await writeFile(zcodePath, 'process.exit(1);\n');
  const r = await directCheck({ zcodePath });
  assert.equal(r.result.state, 'unavailable');
  assert.equal(r.result.layer, 'chain');
  assert.deepEqual(r.leftovers, []);
});

test('direct call: create answers with a wrong shape (no sessionId obtainable) → API changed', async () => {
  const r = await directCheck({ script: { sessionCreateResult: { settings: {} } } });
  assert.equal(r.result.state, 'changed');
  assert.equal(r.result.layer, 'chain');
  assert.match(r.result.actual, /sessionId/);
  assert.deepEqual(r.leftovers, []);
});

test('direct call: a transient error (attribution.reason rate_limited) → temporarily unavailable, no rerun', async () => {
  const script = { offPeakTurnError: { code: 'model_rate_limited', message: 'too many requests', attribution: { source: 'provider', reason: 'rate_limited' } } };
  const r = await directCheck({ script });
  assert.equal(r.result.state, 'unavailable');
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.leftovers, []);
});

test('direct call: 3105 (still queued off-peak) → temporarily unavailable', async () => {
  const r = await directCheck({ script: { offPeakTurnError: { code: '3105', message: 'queued' } } });
  assert.equal(r.result.state, 'unavailable');
  assert.equal(r.sends.length, 1);
});

test('direct call: a 31xx other than 3104/3105, or the turn succeeding instead → API changed, no rerun', async () => {
  const expired = await directCheck({ script: { offPeakTurnError: { code: '3102', message: 'off-peak-ticket-expired: x' } } });
  assert.equal(expired.result.state, 'changed');
  assert.equal(expired.sends.length, 1);
  const done = await directCheck({ script: { offPeakTurnError: false } });
  assert.equal(done.result.state, 'changed');
  assert.match(done.result.actual, /done/);
  assert.equal(done.sends.length, 1);
  assert.deepEqual(done.leftovers, []);
});

test('direct call: an unseen failure reruns once and the second attempt conforms → ok', async () => {
  const r = await directCheck({ script: { offPeakTurnErrors: [{ code: 'something_new', message: 'huh' }] } });
  assert.equal(r.result.state, 'ok');
  assert.equal(r.sends.length, 2);
  assert.deepEqual(r.stderrLines, [], 'when ok, the zcode stderr of both full-chain runs is discarded');
  assert.deepEqual(r.leftovers, []);
});

test('direct call: an unseen failure still does not conform after one rerun → API changed, printing the last run\'s zcode stderr', async () => {
  const r = await directCheck({ script: { offPeakTurnError: { code: 'something_new', message: 'huh' } } });
  assert.equal(r.result.state, 'changed');
  assert.match(r.result.actual, /something_new/);
  assert.equal(r.sends.length, 2);
  assert.ok(r.stderrLines.length > 0 && r.stderrLines.length <= 50);
  assert.deepEqual(r.leftovers, []);
});
