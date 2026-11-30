// Displaying and waiting for off-peak deliveries (SPEC-offpeak A.5, B.1, E, task OP6): the off-peak lines of status / follow
// and --json.offpeak, send --wait not counting queuing time against --timeout, --stream's queuing lines, and on macOS a
// caffeinate held up while waiting for the ticket.
// Everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs, fixtures in test/offpeak-fixture.mjs;
// no real network, no real ~/.zcode reads.
// Every case runs a leak check: the JWT and keys cannot be found in any file under the runs dir (runner.log included),
// any command output, or the mock record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { killAll, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, isAlive, readJson, runBin, settleRequests, setup, trackPids, waitRunnerGone,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);

const offpeakJson = (s) => readJson(path.join(s.runsDir, 'offpeak.json'));
const statusPolls = (s) => s.server.requests.filter((q) => q.path.endsWith('/ticket/status')).length;
const LONG_TURN = { turns: [{ events: [
  { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 },
  { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'b' }, delayMs: 3000 },
] }] };

/** Starts an off-peak delivery and waits for it to begin queuing (the ticket only turns ready after 60 seconds); returns send's output. */
async function queuedOffPeak(s) {
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => statusPolls(s) >= 1);
  trackPids(s.runsDir);
  return r;
}

/** Wrap-up: cancel the still-queuing off-peak delivery and wait for the runner to exit. */
async function cancelAndWait(s) {
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  return cancel;
}

test('status while queuing: one extra line "off-peak: queued in position N (ticket …, ticket k/3)"; --json carries an offpeak object (the contents of offpeak.json)', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } });
  const r = await queuedOffPeak(s);
  const human = await runBin(s.env, ['status', s.entry.id]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^ {2}off-peak: queued in position 1 \(ticket mock-ticket-1, ticket 1\/3\)$/m);
  const json = await runBin(s.env, ['status', s.entry.id, '--json']);
  assert.equal(json.status, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  const file = offpeakJson(s);
  assert.deepEqual(Object.keys(out.offpeak).sort(), Object.keys(file).sort());
  for (const k of ['offPeakId', 'ticketId', 'ticketCount', 'phase', 'position', 'startedAt', 'unsettledTickets']) assert.deepEqual(out.offpeak[k], file[k], k);
  const cancel = await cancelAndWait(s);
  await assertNoSecrets(s, [r.stdout, r.stderr, human.stdout, human.stderr, json.stdout, json.stderr, cancel.stdout, cancel.stderr]);
});

test('status --json: with no off-peak delivery, offpeak is null and the other fields are unchanged', async (t) => {
  const s = await setup(t);
  const json = await runBin(s.env, ['status', s.entry.id, '--json']);
  assert.equal(json.status, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  assert.equal(out.offpeak, null);
  for (const k of ['id', 'sessionId', 'phase', 'cwd', 'current', 'tools', 'queue', 'steerUnavailable', 'pending', 'last', 'totalTokens']) assert.ok(k in out, k);
  const human = await runBin(s.env, ['status', s.entry.id]);
  assert.doesNotMatch(human.stdout, /off-peak/);
});

test('status while running: one extra line "off-peak: running (ticket …, deadline <local time>)"', async (t) => {
  const s = await setup(t, { script: LONG_TURN });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => offpeakJson(s).startedAt, { timeoutMs: 30000 });
  trackPids(s.runsDir);
  const human = await runBin(s.env, ['status', s.entry.id]);
  assert.equal(human.status, 0, human.stderr);
  // local time, the zh-CN 24-hour format down to minutes (e.g. 2026/9/29 00:00)
  const deadline = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(offpeakJson(s).activeDeadline));
  assert.ok(human.stdout.includes(`  off-peak: running (ticket mock-ticket-1, deadline ${deadline})`), human.stdout);
  const cancel = await cancelAndWait(s);
  await assertNoSecrets(s, [r.stdout, r.stderr, human.stdout, human.stderr, cancel.stdout, cancel.stderr]);
});

test('status when the ticket could not be settled: one extra line "off-peak: ticket(s) … not settled"', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { settle: { status: 500 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  await waitRunnerGone(s.runsDir);
  assert.equal(settleRequests(s).length, 4);
  const human = await runBin(s.env, ['status', s.entry.id]);
  assert.match(human.stdout, /^ {2}off-peak: ticket\(s\) mock-ticket-1 not settled$/m);
  assert.doesNotMatch(human.stdout, /queued in position|running/, 'once the delivery wrapped up, neither the position nor running is shown any more');
  await assertNoSecrets(s, [r.stdout, r.stderr, human.stdout, human.stderr]);
});

test('status: when the runner is dead and the off-peak delivery was left unclosed, it suggests resuming with --offpeak --resume or cancelling', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const human = await runBin(s.env, ['status', s.entry.id]);
  assert.match(human.stdout, new RegExp(`^ {2}off-peak: dispatch offpeak-[0-9a-f-]{36} was left unclosed and the runner is gone: use send ${s.entry.id} --offpeak --resume to continue, or cancel`, 'm'));
  await assertNoSecrets(s, [r.stdout, r.stderr, human.stdout, human.stderr]);
});

test('follow while queuing: the off-peak position line goes to stderr; --json carries an offpeak object', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } });
  const r = await queuedOffPeak(s);
  const human = await runBin(s.env, ['follow', s.entry.id, '--timeout', '1']);
  assert.equal(human.status, 3, human.stderr);
  assert.match(human.stderr, /^follow: off-peak: queued in position 1 \(ticket mock-ticket-1, ticket 1\/3\)$/m);
  const json = await runBin(s.env, ['follow', s.entry.id, '--timeout', '1', '--json']);
  assert.equal(json.status, 3, json.stderr);
  const out = JSON.parse(json.stdout);
  assert.equal(out.kind, 'follow-timeout');
  assert.equal(out.offpeak.ticketId, 'mock-ticket-1');
  assert.equal(out.offpeak.phase, 'queued');
  const cancel = await cancelAndWait(s);
  await assertNoSecrets(s, [r.stdout, r.stderr, human.stdout, human.stderr, json.stdout, json.stderr, cancel.stdout, cancel.stderr]);
});

test('send --offpeak --wait: queuing time does not count against --timeout; even with queuing longer than --timeout it waits until done (exit code 0)', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 2500 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--timeout', '1', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('send --offpeak --wait --stream: while queuing, every poll prints one position line to stderr', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 1500 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--stream']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  const lines = [...r.stderr.matchAll(/^stream: off-peak: queued in position 1 \(ticket mock-ticket-1, ticket 1\/3\)$/gm)];
  assert.ok(lines.length >= 2, r.stderr);
  await waitRunnerGone(s.runsDir);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('macOS: while waiting for the ticket a caffeinate -i -w <runner pid> is held up, and killing the runner makes it exit too (no orphan process left)', { skip: process.platform !== 'darwin' && 'runs only on macOS' }, async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 }, envExtra: { ZCODE_EXECUTOR_NO_CAFFEINATE: '' } });
  const found = [];
  t.after(() => killAll(found));
  const r = await queuedOffPeak(s);
  const { runnerPid } = trackPids(s.runsDir);
  const caffeinated = () => {
    try {
      return execFileSync('pgrep', ['-f', `caffeinate -i -w ${runnerPid}$`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
    } catch {
      return []; // pgrep exits 1 when it finds nothing
    }
  };
  const pids = await waitFor(() => (caffeinated().length > 0 ? caffeinated() : null));
  found.push(...pids);
  process.kill(runnerPid, 'SIGKILL'); // deny the runner any wrap-up: only -w can make caffeinate exit
  await waitFor(() => pids.every((pid) => !isAlive(pid)));
  const cancel = await runBin(s.env, ['cancel', s.entry.id]); // the runner is gone, so the CLI settles the ticket
  assert.equal(cancel.status, 0, cancel.stderr);
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('macOS: with ZCODE_EXECUTOR_NO_CAFFEINATE=1 no caffeinate is started while waiting for the ticket', { skip: process.platform !== 'darwin' && 'runs only on macOS' }, async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } }); // the fixture sets ZCODE_EXECUTOR_NO_CAFFEINATE=1 by default
  assert.equal(s.env.ZCODE_EXECUTOR_NO_CAFFEINATE, '1');
  const r = await queuedOffPeak(s);
  const { runnerPid } = trackPids(s.runsDir);
  await waitFor(() => statusPolls(s) >= 3); // wait a few extra polls to give caffeinate plenty of chances to show up
  let found = '';
  try {
    found = execFileSync('pgrep', ['-f', `caffeinate -i -w ${runnerPid}$`], { encoding: 'utf8' });
  } catch {
    // pgrep exits 1 when it finds nothing: exactly the expected outcome
  }
  assert.equal(found.trim(), '');
  const cancel = await cancelAndWait(s);
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});
