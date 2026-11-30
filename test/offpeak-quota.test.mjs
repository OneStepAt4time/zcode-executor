// Behavior tests for the quota command (today's off-peak take situation, zero quota, SPEC-offpeak G).
// It runs against test/mock-offpeak.mjs: ZCODE_EXECUTOR_OFFPEAK_ORIGIN points at the mock off-peak
// server inside this process, and the credentials fixture comes from startMock. The real network is
// never touched, the real ~/.zcode is never read, and no app-server is started. The CLI starts
// asynchronously (runBin): the mock off-peak server runs in this process's event loop.
// The timezone is pinned (inherited by the subprocess via env): the default is UTC+8, and "count only
// the local today" runs a second group under UTC−7, so any machine can catch a bug that compares UTC dates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeUnreadable, startMock } from './helpers.mjs';
import { startMockOffPeak } from './mock-offpeak.mjs';
import { runBin } from './offpeak-fixture.mjs';

const DEFAULT_TZ = 'Asia/Shanghai';
process.env.TZ = DEFAULT_TZ;

const dirs = [];
const servers = [];
test.after(async () => {
  for (const s of servers) await s.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const TEST_JWT = 'quota-jwt-header.quota-jwt-payload.quota-jwt-signature';

// Build the environment: credentials fixture + mock off-peak server + empty home dir; events has the
// shape { '<session id>': [events…] } and is written into runs/<id>/events.jsonl
async function setup({ credentials = { jwt: TEST_JWT }, offpeak = {}, events = {} } = {}) {
  const mock = await startMock({ credentials });
  dirs.push(mock.dir);
  const server = await startMockOffPeak({ jwt: TEST_JWT, planKey: mock.accountKeys.individual ?? 'unused-plan-key', ...offpeak });
  servers.push(server);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-quota-home-'));
  dirs.push(home);
  for (const [id, list] of Object.entries(events)) {
    await mkdir(path.join(home, 'runs', id), { recursive: true });
    await writeFile(path.join(home, 'runs', id, 'events.jsonl'), list.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_EXECUTOR_OFFPEAK_ORIGIN: server.origin,
    ...mock.env,
  };
  return { mock, server, home, env };
}

// Neither the JWT nor a key may appear in the output, the home dir, or the mock app-server's records;
// also, no app-server was started (no records, no runner lock under runs)
async function assertZeroCostAndSecretFree(s, r) {
  const secrets = [TEST_JWT, s.mock.accountKeys.individual, s.mock.accountKeys.team].filter(Boolean);
  for (const secret of secrets) {
    assert.equal(r.stdout.includes(secret), false, 'stdout must not contain credentials');
    assert.equal(r.stderr.includes(secret), false, 'stderr must not contain credentials');
    assert.equal(JSON.stringify(s.server.requests).includes(secret), false, 'the mock records must not contain credentials');
  }
  assert.equal(existsSync(s.mock.recordPath) && readFileSync(s.mock.recordPath, 'utf8').trim() !== '', false, 'no app-server should have been started');
  const runs = existsSync(path.join(s.home, 'runs')) ? await readdir(path.join(s.home, 'runs')) : [];
  for (const id of runs) {
    assert.equal(existsSync(path.join(s.home, 'runs', id, 'lock')), false, 'no runner should have been started');
  }
  assert.equal(s.server.requests.some((q) => q.method === 'POST'), false, 'no ticket taken, no status check, no settle');
}

// Chinese-style local time, 24-hour clock down to the minute (e.g. 2026/9/29 00:00)
const localText = (ms) =>
  new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));

// A certain day and hour in local time (day 0 = today, -1 = yesterday), as an ISO UTC string for events
function localAt(day, hour, minute = 0) {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + day, hour, minute).toISOString();
}

test('quota: when a ticket can be taken, report the count for this tool today plus "a ticket can be taken right now"; exit code 0, eligibility check only', async () => {
  const s = await setup({ events: { x_a: [{ type: 'executor.offpeak.taken', at: new Date().toISOString(), offPeakId: 'offpeak-1' }] } });
  const r = await runBin(s.env, ['quota']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'quota: off-peak takes by this tool today: 1 (about 3 per day; takes made in the App do not count); server: a ticket can be taken right now\n');
  assert.deepEqual(s.server.requests.map((q) => `${q.method} ${q.path}`), ['GET /api/v1/off-peak/ticket/availability']);
  await assertZeroCostAndSecretFree(s, r);
});

test('quota: when the quota is used up, report the server-given next-take time (local time); exit code 0', async () => {
  const s = await setup({ offpeak: { quotaExhaustedCount: 1 } });
  const before = Date.now();
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.canTakeNumber, false);
  const next = Date.parse(out.nextTakeAt);
  assert.ok(next >= before + 60000 && next <= Date.now() + 60000, `nextTakeAt should be the mock's "now + 60 seconds": ${out.nextTakeAt}`);

  const humanBefore = Date.now();
  const human = await runBin(s.env, ['quota']);
  const humanAfter = Date.now();
  assert.equal(human.status, 0, human.stderr);
  const m = /^quota: off-peak takes by this tool today: 0 \(about 3 per day; takes made in the App do not count\); server: today's quota is used up, the next take is possible after (.+)\n$/.exec(human.stdout);
  assert.ok(m, human.stdout);
  // the human-readable line uses the Chinese-style local time (the subprocess shares this process's
  // timezone): the mock gives the request moment + 60 seconds; enumerate the candidates minute by minute
  const candidates = [];
  for (let t = Math.floor((humanBefore + 60000) / 60000) * 60000; t <= humanAfter + 60000; t += 60000) candidates.push(localText(t));
  assert.ok(candidates.includes(m[1]), `${m[1]} should be a local time, candidates ${candidates.join(' / ')}`);
  await assertZeroCostAndSecretFree(s, human);
});

for (const tz of [DEFAULT_TZ, 'America/Phoenix']) {
  test(`quota: count only the taken and retaken from the local today; yesterday's and other events do not count (${tz})`, async (t) => {
    process.env.TZ = tz; // localAt and the subprocess both follow this timezone
    t.after(() => { process.env.TZ = DEFAULT_TZ; });
    const s = await setup({
      events: {
        x_a: [
          { type: 'executor.offpeak.taken', at: localAt(0, 0, 30), offPeakId: 'offpeak-a' }, // today 00:30 (under UTC+8 the UTC date is yesterday)
          { type: 'executor.offpeak.ready', at: localAt(0, 0, 31), offPeakId: 'offpeak-a' },
          { type: 'executor.offpeak.retaken', at: localAt(0, 0, 40), offPeakId: 'offpeak-a' },
          { type: 'executor.offpeak.settled', at: localAt(0, 0, 50), offPeakId: 'offpeak-a' },
        ],
        x_b: [
          { type: 'executor.offpeak.taken', at: localAt(-1, 23, 30), offPeakId: 'offpeak-b' }, // yesterday 23:30 (under UTC−7 the UTC date is today)
          { type: 'executor.send', at: localAt(0, 0, 10) },
        ],
      },
    });
    // mix a non-directory file and a session directory without events.jsonl into runs: both are skipped
    await writeFile(path.join(s.home, 'runs', 'stray.txt'), 'x');
    await mkdir(path.join(s.home, 'runs', 'x_empty'));
    const r = await runBin(s.env, ['quota', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).usedToday, 2);
  });
}

test('quota: an events.jsonl whose mtime predates local midnight today is skipped entirely; bad lines and null lines do not crash it', async () => {
  const s = await setup({
    events: {
      x_old: [{ type: 'executor.offpeak.taken', at: new Date().toISOString(), offPeakId: 'offpeak-old' }],
      x_new: [{ type: 'executor.offpeak.taken', at: new Date().toISOString(), offPeakId: 'offpeak-new' }],
    },
  });
  // events are append-only: the file was last written yesterday, so it cannot contain today's events
  // (one is deliberately placed here to prove it really was not read)
  const yesterday = new Date(Date.now() - 36 * 3600 * 1000);
  await utimes(path.join(s.home, 'runs', 'x_old', 'events.jsonl'), yesterday, yesterday);
  const noisy = ['null', '{"type":"executor.offpeak.taken", broken', '"executor.offpeak.taken"', '[]', '{"type":"executor.offpeak.retaken"}'].join('\n');
  await writeFile(path.join(s.home, 'runs', 'x_new', 'events.jsonl'), `${noisy}\n`, { flag: 'a' });
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).usedToday, 1);
});

test('quota: an events.jsonl that cannot be read is skipped alone, one stderr line, exit code 0', { skip: process.getuid?.() === 0 && 'root can read 000-mode files' }, async (t) => {
  const now = new Date().toISOString();
  const s = await setup({
    events: {
      x_locked: [{ type: 'executor.offpeak.taken', at: now, offPeakId: 'offpeak-locked' }],
      x_ok: [{ type: 'executor.offpeak.taken', at: now, offPeakId: 'offpeak-ok' }],
    },
  });
  const locked = path.join(s.home, 'runs', 'x_locked', 'events.jsonl');
  const unlock = await makeUnreadable(locked);
  try {
    const r = await runBin(s.env, ['quota', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).usedToday, 1);
    assert.match(r.stderr, /^quota: .*x_locked.*\n$/);
  } finally {
    await unlock();
  }
});

test('quota: the server says no take but gives no time → "no take right now"', async () => {
  const s = await setup({ offpeak: { failRoute: { availability: { status: 200, body: { code: 0, msg: 'success', data: { can_take_number: false } } } } } });
  const r = await runBin(s.env, ['quota']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'quota: off-peak takes by this tool today: 0 (about 3 per day; takes made in the App do not count); server: no take right now\n');
});

test('quota: a misconfigured off-peak service address → an error with exit code 1, no request sent', async () => {
  const s = await setup();
  const r = await runBin({ ...s.env, ZCODE_EXECUTOR_OFFPEAK_ORIGIN: 'http://example.com' }, ['quota']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^quota: the off-peak service address must be https/);
  assert.deepEqual(s.server.requests, []);
});

test('quota --json: the shape {usedToday, estimatedDailyLimit, canTakeNumber, nextTakeAt, state, reason}', async () => {
  const s = await setup();
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    usedToday: 0,
    estimatedDailyLimit: 3,
    canTakeNumber: true,
    nextTakeAt: null,
    state: 'ok',
    reason: null,
  });
  await assertZeroCostAndSecretFree(s, r);
});

test('quota: no JWT in the credentials → not-applicable, exit code 0, no network', async () => {
  const s = await setup({ credentials: {} });
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'not-applicable');
  assert.equal(out.canTakeNumber, null);
  assert.match(out.reason, /zcodejwttoken/);
  assert.deepEqual(s.server.requests, []);

  const human = await runBin(s.env, ['quota']);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /^quota: off-peak takes by this tool today: 0 \(about 3 per day; takes made in the App do not count\); server: not applicable (.+)\n$/);
  await assertZeroCostAndSecretFree(s, human);
});

test('quota: the off-peak service answers 503 → temporarily unavailable, exit code 0', async () => {
  const s = await setup({ offpeak: { failRoute: { availability: { status: 503 } } } });
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'unavailable');
  assert.equal(out.canTakeNumber, null);
  assert.match(out.reason, /503/);

  const human = await runBin(s.env, ['quota']);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /; server: temporarily unavailable \(.*503.*\)\n$/);
  await assertZeroCostAndSecretFree(s, human);
});

test('quota: the eligibility endpoint returns 404 → the API changed, exit code 1', async () => {
  const s = await setup({ offpeak: { failRoute: { availability: { status: 404 } } } });
  const r = await runBin(s.env, ['quota', '--json']);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, 'changed');
  assert.match(out.reason, /404/);

  const human = await runBin(s.env, ['quota']);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /; server: API changed \(.*404.*\)\n$/);
  await assertZeroCostAndSecretFree(s, human);
});
