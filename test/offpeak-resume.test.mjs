// Resuming an off-peak delivery after its runner exited, and the wrap-up window (task OP6): send --offpeak --resume's
// success and refusals, an ordinary send being blocked and send --wait seeing the runner gone with hints on how to resume,
// and a --steer while the turn already ended (settling) not turning into an ordinary delivery.
// Everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs, fixtures in test/offpeak-fixture.mjs;
// no real network, no real ~/.zcode reads.
// Every case runs a leak check: the JWT and keys cannot be found in any file under the runs dir (runner.log included),
// any command output, or the mock record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readRecord, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, lay, offPeakJson, readEvents, readJson, runBin, settleRequests, setup, takeRequests, takeTicket,
  trackPids, waitRunnerGone,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);

const RESUME_PROMPT = 'Continue the previous task from where it left off. The run was interrupted (app restart or execution window expired). '
  + 'Do not start over; review what has already been done and complete the remaining work.';
const lastJson = (s) => readJson(path.join(s.runsDir, 'last.json'));
const offpeakJson = (s) => readJson(path.join(s.runsDir, 'offpeak.json'));
const offPeakSends = (s) => readRecord(s.recordPath).filter((m) => m.method === 'session/send').map((m) => m.params);
const queueFiles = async (s) => (existsSync(path.join(s.runsDir, 'queue')) ? readdir(path.join(s.runsDir, 'queue')) : []);

/** Runs an off-peak delivery until the turn exits and the runner quits: the queue item stays, offpeak.json remains at running. Returns send's output. */
async function exitedOffPeak(s) {
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'exited');
  assert.equal((await queueFiles(s)).length, 1);
  return r;
}

test('send --offpeak --resume after exited: it only restarts the runner (nothing enqueued, no ticket taken), resumes the run to done and settles', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await exitedOffPeak(s);
  const { offPeakId } = offpeakJson(s);
  await writeFile(s.mock.env.MOCK_APPSERVER_SCRIPT, '{}'); // the subprocess does not exit this time
  const resume = await runBin(s.env, ['send', s.entry.id, '--offpeak', '--resume']);
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(resume.stdout, `send: the runner was restarted; continuing the off-peak dispatch ${offPeakId}\n`);
  await waitFor(() => lastJson(s).outcome === 'done', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(takeRequests(s).length, 1, 'resuming takes no new ticket');
  const sends = offPeakSends(s);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].content, RESUME_PROMPT);
  assert.equal(sends[1].offPeakRunType, 'resume');
  assert.equal(lastJson(s).text, 'an off-peak job');
  assert.deepEqual(settleRequests(s).map((q) => q.path.split('/').at(-2)), ['mock-ticket-1']);
  assert.equal(offpeakJson(s).phase, 'done');
  assert.deepEqual(await queueFiles(s), []);
  await assertNoSecrets(s, [r.stdout, r.stderr, resume.stdout, resume.stderr]);
});

test('send --offpeak --resume: the runner is still alive → exit code 2 with the reason, and the queue is untouched', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-0000000000d1';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id, { phase: 'running' }), queue: [{ text: 'an off-peak job', offpeak: { offPeakId } }] });
  await writeFile(path.join(s.runsDir, 'lock'), JSON.stringify({ pid: process.pid })); // this test process plays the living runner
  const r = await runBin(s.env, ['send', s.entry.id, '--offpeak', '--resume']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^send: .*runner is still alive/m);
  assert.equal((await queueFiles(s)).length, 1);
  assert.equal(takeRequests(s).length, 1);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('send --offpeak --resume: the queue head is not this off-peak delivery\'s item → exit code 2 with the reason, no runner started', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-0000000000d2';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id, { phase: 'running' }), queue: [{ text: 'an ordinary job' }] });
  const r = await runBin(s.env, ['send', s.entry.id, '--offpeak', '--resume']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^send: .*queue head is not/m);
  assert.equal(existsSync(path.join(s.runsDir, 'lock')), false);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

for (const [name, args] of [
  ['with a body', ['a body', '--offpeak', '--resume']],
  ['without --offpeak', ['--resume']],
  ['with --timeout', ['--offpeak', '--resume', '--timeout', '60']],
  ['with --task', ['--offpeak', '--resume', '--task', 'README.md']],
]) {
  test(`send --resume ${name}: a usage error, exit code 1, no runner started`, async (t) => {
    const s = await setup(t);
    const r = await runBin(s.env, ['send', s.entry.id, ...args]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^send: .*--resume/m);
    assert.equal(existsSync(path.join(s.runsDir, 'lock')), false);
    assert.equal(s.server.requests.length, 0);
  });
}

test('an ordinary send is blocked when the runner is dead and the queue head is an off-peak item: exit code 2, suggesting --offpeak --resume to continue or cancel', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await exitedOffPeak(s);
  const plain = await runBin(s.env, ['send', s.entry.id, 'an ordinary job']);
  assert.equal(plain.status, 2, plain.stderr);
  assert.match(plain.stderr, new RegExp(`send ${s.entry.id} --offpeak --resume`));
  assert.match(plain.stderr, /cancel/);
  const steer = await runBin(s.env, ['send', s.entry.id, 'a steer note', '--steer']);
  assert.equal(steer.status, 2, steer.stderr);
  assert.match(steer.stderr, /--offpeak --resume/);
  assert.equal((await queueFiles(s)).length, 1, 'a blocked delivery is not enqueued');
  await assertNoSecrets(s, [r.stdout, r.stderr, plain.stdout, plain.stderr, steer.stdout, steer.stderr]);
});

test('the runner is killed by SIGKILL while send --offpeak --wait is queuing: it suggests --offpeak --resume to continue or cancel, exit code 4', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } });
  const child = runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait']);
  await waitFor(() => s.server.requests.some((q) => q.path.endsWith('/ticket/status')));
  const { runnerPid } = trackPids(s.runsDir);
  process.kill(runnerPid, 'SIGKILL');
  const r = await child;
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stdout, new RegExp(`the runner is gone \\(pid ${runnerPid}\\).*--offpeak --resume.*cancel`));
  assert.doesNotMatch(r.stdout, /sending again would restart the runner/);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('a --steer while the turn already ended and the ticket is settling: the runner does not treat it as an ordinary delivery (no further session/send) and records executor.steer_failed', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { settle: { delayMs: 2000, times: 1 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => settleRequests(s).length >= 1, { timeoutMs: 30000 });
  trackPids(s.runsDir);
  assert.equal(offpeakJson(s).phase, 'running', 'offpeak.json is still running during the settle');
  const steer = await runBin(s.env, ['send', s.entry.id, 'add a test while at it', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(offPeakSends(s).length, 1, 'an interjection must not turn into an ordinary delivery');
  assert.equal(lastJson(s).outcome, 'done');
  assert.equal(lastJson(s).text, 'an off-peak job');
  const failed = readEvents(s.runsDir).filter((e) => e.type === 'executor.steer_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].text, 'add a test while at it');
  assert.match(failed[0].reason, /turn has already ended/);
  assert.equal(offpeakJson(s).phase, 'done');
  assert.deepEqual(await queueFiles(s), []);
  await assertNoSecrets(s, [r.stdout, r.stderr, steer.stdout, steer.stderr]);
});
