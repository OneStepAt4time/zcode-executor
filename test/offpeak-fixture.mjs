// Shared fixture for the off-peak delivery integration tests (used by test/offpeak-send.test.mjs and
// test/offpeak-retake.test.mjs):
// builds the environment (mock app-server + mock off-peak server + home directory + a `new` session), runs the bin
// asynchronously, registers and cleans up background processes, reads files on disk, checks for leaked secrets,
// and stages scenarios through files. Serves tests only; touches no real network and never reads the real ~/.zcode.
// ZCODE_EXECUTOR_OFFPEAK_ORIGIN points at the in-process mock off-peak server, ZCODE_EXECUTOR_OFFPEAK_POLL_MS
// shortens polling, ZCODE_EXECUTOR_OFFPEAK_SETTLE_RETRY_MS shortens the settle retry interval, ZCODE_DATA_BASE_DIR
// points into the fixture.
// The CLI must be started asynchronously (spawn, not spawnSync): send takes a ticket right away, and the mock
// off-peak server runs on this process's event loop — waiting synchronously on the child would deadlock.
// The runner is detached: setup attaches a t.after per case that kills the processes, and test.after(cleanupAll)
// at the end of the test file sweeps up the rest.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptForTest, killAll, startMock, waitFor } from './helpers.mjs';
import { startMockOffPeak } from './mock-offpeak.mjs';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const servers = [];
const runnerPids = [];
const mockPids = [];

// Test JWT: long enough (scrubValues only redacts values ≥ 8 characters) and overlapping no other string
export const TEST_JWT = 'offpeak-send-jwt-header.offpeak-send-jwt-payload.offpeak-send-jwt-signature';

// legacy config.json: the GLM-5.3 family from the off-peak model table, plus one model outside the table (tests the precondition)
export const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-offpeak-test-plan' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': {},
      },
    },
    'builtin:other': {
      kind: 'anthropic',
      options: { apiKey: 'sk-offpeak-test-other' },
      models: { 'GLM-4.6': { name: 'GLM 4.6' } },
    },
  },
};

/** test.after(cleanupAll) at the end of every test file: kill runners and mocks, close the mock off-peak server, delete temp dirs. */
export async function cleanupAll() {
  killAll(runnerPids);
  killAll(mockPids);
  for (const s of servers) await s.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
}

// Build the environment: mock app-server (with account credential fixture and JWT) + mock off-peak server
// + home directory (allowlist pointing at the git repo) + one `new` session
export async function setup(t, { script, offpeak = {}, credentials = { jwt: TEST_JWT }, provider = 'builtin:bigmodel-coding-plan', tier = 'strong', envExtra = {} } = {}) {
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const mock = await startMock({ script, credentials });
  dirs.push(mock.dir);
  const server = await startMockOffPeak({ jwt: TEST_JWT, planKey: mock.accountKeys.individual ?? 'unused-plan-key', readyDelayMs: 50, ...offpeak });
  servers.push(server);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-offpeak-home-'));
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-offpeak-work-'));
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-offpeak-tmp-'));
  dirs.push(home, workParent, tmp);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'], { cwd: repo });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent], review: { enabled: false } }));
  const zcodeConfigPath = path.join(home, 'zcode-config.json');
  await writeFile(zcodeConfigPath, JSON.stringify(ZCODE_CONFIG));
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    ZCODE_EXECUTOR_OFFPEAK_ORIGIN: server.origin,
    ZCODE_EXECUTOR_OFFPEAK_POLL_MS: '100',
    ZCODE_EXECUTOR_OFFPEAK_SETTLE_RETRY_MS: '20',
    ZCODE_EXECUTOR_NO_CAFFEINATE: '1',
    TMPDIR: tmp, // the runner's personal provider file lands here; it should be empty once wrapped up
    ...mock.env,
    ...envExtra,
  };
  // new never touches the off-peak server, so it can run synchronously
  const created = spawnSync(process.execPath, [BIN, 'new', '--cwd', repo, '--provider', provider, '--tier', tier, '--json'], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(created.status, 0, `new failed: ${created.stderr}`);
  const entry = JSON.parse(created.stdout);
  const runsDir = path.join(home, 'runs', entry.id);
  return { mock, server, home, env, entry, tmp, runsDir, zcodeConfigPath, recordPath: mock.env.MOCK_APPSERVER_RECORD };
}

/** Runs the bin asynchronously and returns {status, stdout, stderr}. envExtra is appended to the environment (same names override); used for swapping the built-in file. */
export async function runBin(env, args, envExtra = {}) {
  const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...envExtra } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const status = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
  return { status, stdout, stderr };
}

/** Records the runner's and mocks' pids globally for after() to kill; returns {runnerPid, mockPids}. */
export function trackPids(runsDir) {
  const found = { runnerPid: null, mockPids: [] };
  for (const file of ['lock', 'state.json']) {
    try {
      const { pid } = JSON.parse(readFileSync(path.join(runsDir, file), 'utf8'));
      if (Number.isInteger(pid)) {
        runnerPids.push(pid);
        found.runnerPid = pid;
      }
    } catch {
      // not there yet, or already deleted
    }
  }
  try {
    const log = readFileSync(path.join(runsDir, 'runner.log'), 'utf8');
    for (const m of log.matchAll(/mock: started version=\S+ pid=(\d+)/g)) {
      mockPids.push(Number(m[1]));
      found.mockPids.push(Number(m[1]));
    }
  } catch {
    // mock not started yet
  }
  return found;
}

export const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const readEvents = (runsDir) => {
  try {
    return readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export async function allFileText(dir) {
  let text = '';
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) text += await readFile(path.join(entry.parentPath ?? entry.path, entry.name), 'utf8');
  }
  return text;
}

/** Waits for the runner to wrap up: lock gone, state exited, and the process really gone (a short gap remains between lock removal and process exit). */
export async function waitRunnerGone(runsDir) {
  // state.json may not be written yet (the runner just started): keep waiting while unreadable
  const state = () => (existsSync(path.join(runsDir, 'state.json')) ? readJson(path.join(runsDir, 'state.json')) : null);
  await waitFor(() => !existsSync(path.join(runsDir, 'lock')) && state()?.phase === 'exited');
  const { pid } = state();
  await waitFor(() => !isAlive(pid));
}

/**
 * Leak check: the JWT and keys must not appear in any file of the runs directory (runner.log, events, offpeak.json,
 * state, last, queue), in the outputs, or in the mock record. extraSecrets: credentials swapped in mid-case
 * (say the new JWT after a re-login).
 */
export async function assertNoSecrets(s, outputs = [], extraSecrets = []) {
  const secrets = [TEST_JWT, s.mock.accountKeys.individual, s.mock.accountKeys.team, ...extraSecrets].filter(Boolean);
  const texts = [...outputs, await allFileText(s.runsDir), existsSync(s.recordPath) ? readFileSync(s.recordPath, 'utf8') : ''];
  for (const secret of secrets) for (const text of texts) assert.equal(text.includes(secret), false, 'JWT or key must not appear');
}

/** Takes a ticket straight from the mock off-peak server (to stage scenarios, bypassing send); returns data. */
export async function takeTicket(s, offPeakId) {
  const res = await fetch(`${s.server.origin}/api/v1/off-peak/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TEST_JWT}`, 'x-coding-plan-api-key': s.mock.accountKeys.individual, 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: offPeakId }),
  });
  return (await res.json()).data;
}

/** Stages a scenario through files: offpeak.json (written only when given) and queue items in order. */
export async function lay(s, { offpeak, queue }) {
  await mkdir(path.join(s.runsDir, 'queue'), { recursive: true });
  if (offpeak) await writeFile(path.join(s.runsDir, 'offpeak.json'), JSON.stringify(offpeak));
  for (const [i, item] of queue.entries()) {
    const file = path.join(s.runsDir, 'queue', `2026-01-01T00-00-00.000Z-${i + 1}-lay${i}.json`);
    await writeFile(file, JSON.stringify({ task: null, timeoutSec: null, steer: false, queuedAt: new Date().toISOString(), ...item }));
  }
}

/** Starts a runner in the background like send does (stdout/stderr into runner.log); the pid is registered for after() to kill. */
export async function startRunner(s) {
  await mkdir(s.runsDir, { recursive: true });
  const fd = openSync(path.join(s.runsDir, 'runner.log'), 'a');
  const child = spawn(process.execPath, [BIN, '_runner', s.entry.id], { env: s.env, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  runnerPids.push(child.pid);
  return child.pid;
}

export const offPeakJson = (offPeakId, ticketId, extra = {}) => ({
  offPeakId, ticketId, ticketCount: 1, phase: 'queued', position: 1, readyDeadline: null, activeDeadline: null,
  startedAt: null, settledAt: null, unsettledTickets: [], updatedAt: new Date().toISOString(), ...extra,
});
export const settleRequests = (s) => s.server.requests.filter((q) => q.path.endsWith('/settle'));
export const takeRequests = (s) => s.server.requests.filter((q) => q.method === 'POST' && q.path === '/api/v1/off-peak/ticket');
export const runnerLog = (s) => (existsSync(path.join(s.runsDir, 'runner.log')) ? readFileSync(path.join(s.runsDir, 'runner.log'), 'utf8') : '');

/** Swaps the fixture credentials file's JWT for a new value (simulates the user re-logging-in in the App); writes a temp file first and renames it, so the runner never reads a torn file. */
export async function replaceJwt(s, jwt) {
  const entries = JSON.parse(await readFile(s.mock.credentialsPath, 'utf8'));
  entries.zcodejwttoken = encryptForTest(jwt);
  const tmp = `${s.mock.credentialsPath}.tmp`;
  await writeFile(tmp, JSON.stringify(entries), { mode: 0o600 });
  await rename(tmp, s.mock.credentialsPath);
}
