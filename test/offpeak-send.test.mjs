// Behavior tests for send --offpeak and the runner's off-peak half (the normal paths of SPEC-offpeak
// A, B and E, task OP4): everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs;
// see test/offpeak-fixture.mjs for fixtures and environment variables. The real network is never
// touched and the real ~/.zcode is never read. Ticket invalidation/retake, resume and settle retries
// live in test/offpeak-retake.test.mjs (task OP5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { makeUnreadable, readRecord, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, isAlive, lay, offPeakJson, readEvents, readJson, runBin, runnerLog, settleRequests, setup,
  startRunner, takeTicket, TEST_JWT, trackPids, waitRunnerGone, ZCODE_CONFIG,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);


// ---------- Preconditions ----------

test('send --offpeak --steer: usage error, exit code 1, no ticket taken', async (t) => {
  const s = await setup(t);
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak', '--steer']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /--offpeak.*--steer|--steer.*--offpeak/);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: the runner is alive → exit code 2, saying to wait until the session is idle, no ticket taken', async (t) => {
  const s = await setup(t);
  await mkdir(s.runsDir, { recursive: true });
  await writeFile(path.join(s.runsDir, 'lock'), JSON.stringify({ pid: process.pid })); // this test process plays the live runner
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^send: .*idle/m);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: the queue is non-empty → exit code 2, no ticket taken', async (t) => {
  const s = await setup(t);
  await mkdir(path.join(s.runsDir, 'queue'), { recursive: true });
  await writeFile(path.join(s.runsDir, 'queue', '2026-01-01T00-00-00.000Z-1-aaaa.json'), JSON.stringify({ text: 'queued up', steer: false }));
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /idle/);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: the session model is not in the off-peak model table → exit code 2, naming the model', async (t) => {
  const s = await setup(t, { provider: 'builtin:other' });
  assert.equal(s.entry.modelId, 'GLM-4.6');
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /GLM-4\.6/);
  assert.match(r.stderr, /off-peak model table/);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: no JWT in the credentials → exit code 2, with the reason given verbatim', async (t) => {
  const s = await setup(t, { credentials: {} });
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /zcodejwttoken/);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: team plan only → exit code 2, "team plans are not supported yet"', async (t) => {
  const s = await setup(t, { credentials: { jwt: TEST_JWT, individual: false, team: true } });
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /does not support team plans/);
  assert.equal(s.server.requests.length, 0);
});

test('send --offpeak: take returns 3103 → exit code 2 with the local "take again after" time; nothing enqueued, no runner started', async (t) => {
  const s = await setup(t, { offpeak: { quotaExhaustedCount: 1 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /quota is used up/);
  assert.match(r.stderr, /after \d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}/);
  assert.equal(existsSync(path.join(s.runsDir, 'offpeak.json')), false);
  assert.equal(existsSync(path.join(s.runsDir, 'lock')), false);
  const queued = existsSync(path.join(s.runsDir, 'queue')) ? await readdir(path.join(s.runsDir, 'queue')) : [];
  assert.deepEqual(queued, []);
});

test('send --offpeak: take returns 3101 → exit code 2, "no off-peak eligibility"', async (t) => {
  const s = await setup(t, { offpeak: { eligible: false } });
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /no off-peak eligibility/);
});

test('send --offpeak: the session provider is gone from the provider table → exit code 2, no ticket taken', async (t) => {
  const s = await setup(t);
  const { 'builtin:bigmodel-coding-plan': _gone, ...rest } = ZCODE_CONFIG.provider;
  await writeFile(s.zcodeConfigPath, JSON.stringify({ provider: rest }));
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /builtin:bigmodel-coding-plan.*no longer in the provider table/);
  assert.equal(s.server.requests.length, 0);
  assert.equal(existsSync(path.join(s.runsDir, 'offpeak.json')), false);
});

test('send --offpeak --task: an unreadable task file → exit code 1, reported before the ticket is taken, so no ticket is wasted', { skip: process.getuid?.() === 0 && 'root can read 000-mode files' }, async (t) => {
  const s = await setup(t);
  // enqueueing reads the task file to keep a snapshot (audit D3); an off-peak dispatch takes the
  // ticket before enqueueing, so an unreadable file must be rejected before the ticket is taken
  const task = path.join(s.entry.cwd, 'unreadable-task.md');
  await writeFile(task, '# task sheet\n', { mode: 0o000 });
  const unlock = await makeUnreadable(task);
  t.after(() => unlock().catch(() => {}));
  const r = await runBin(s.env, ['send', s.entry.id, 'work', '--offpeak', '--task', task]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /cannot read the --task file/);
  assert.equal(s.server.requests.length, 0, 'no request was ever sent to the off-peak service');
  assert.equal(existsSync(path.join(s.runsDir, 'offpeak.json')), false);
});

// ---------- Normal paths ----------

test('send --offpeak --json: take a ticket and enqueue, start the app-server only once the ticket is ready, push the authorization and run with the off-peak parameters, settle after the turn is done', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 1500 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  // the original fields stay as they were, plus offpeak
  for (const k of ['id', 'sessionId', 'queued', 'spawned', 'pid']) assert.ok(k in out, k);
  assert.equal(out.queued, 1);
  assert.equal(out.spawned, true);
  assert.match(out.offpeak.offPeakId, /^offpeak-[0-9a-f-]{36}$/);
  assert.equal(out.offpeak.ticketId, 'mock-ticket-1');
  assert.equal(out.offpeak.position, 1);
  // at take time task_id is the offPeakId
  assert.deepEqual(s.server.requests[0].body, { task_id: out.offpeak.offPeakId });

  // the initial shape of offpeak.json (SPEC-offpeak E): no credentials, times are ISO strings
  const initial = readJson(path.join(s.runsDir, 'offpeak.json'));
  assert.equal(initial.offPeakId, out.offpeak.offPeakId);
  assert.equal(initial.ticketId, 'mock-ticket-1');
  assert.equal(initial.ticketCount, 1);
  assert.equal(initial.phase, 'queued');
  assert.equal(initial.position, 1);
  assert.match(initial.updatedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  // the queue item carries offpeak
  const queueFiles = await readdir(path.join(s.runsDir, 'queue'));
  assert.equal(queueFiles.length, 1);
  const item = readJson(path.join(s.runsDir, 'queue', queueFiles[0]));
  assert.equal(item.text, 'off-peak work');
  assert.deepEqual(item.offpeak, { offPeakId: out.offpeak.offPeakId });

  // while the position is being polled the runner is waiting and the app-server is not up yet: the
  // record file contains no messages at all
  await waitFor(() => s.server.requests.filter((q) => q.path.endsWith('/ticket/status')).length >= 4);
  trackPids(s.runsDir);
  assert.deepEqual(readRecord(s.recordPath), [], 'the app-server must not start before the ticket is ready');
  assert.doesNotMatch(runnerLog(s), /mock: started/, 'runner.log must not contain the mock startup line before the ticket is ready');

  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  const found = trackPids(s.runsDir);

  const last = readJson(path.join(s.runsDir, 'last.json'));
  assert.equal(last.outcome, 'done', JSON.stringify(last));
  assert.equal(last.text, 'off-peak work');

  // the authorization push goes before the send, and the send carries all the off-peak parameters
  const record = readRecord(s.recordPath);
  const methods = record.map((m) => m.method).filter(Boolean);
  const pushAt = methods.indexOf('provider/updateAccountConfig');
  const sendAt = methods.indexOf('session/send');
  assert.ok(pushAt >= 0 && sendAt > pushAt, methods.join(','));
  const push = record.find((m) => m.method === 'provider/updateAccountConfig').params;
  assert.equal(push.providers['account:bigmodel-offpeak-idle-plan'].access.entitled, true);
  const sent = record.find((m) => m.method === 'session/send').params;
  assert.equal(sent.content, 'off-peak work');
  assert.equal(sent.modelSelection.providerId, 'account:bigmodel-offpeak-idle-plan');
  assert.equal(sent.modelSelection.modelId, 'GLM-5.3');
  assert.equal(sent.modelSelection.options.reasoningLevel, 'high');
  assert.equal(sent.modelExecution.requestAuth.headers['X-Off-Peak-Ticket-ID'], 'mock-ticket-1');
  assert.equal(sent.offPeakTaskId, out.offpeak.offPeakId);
  assert.equal(sent.offPeakRunType, 'init');
  assert.ok(sent.toolDenylist.includes('CronCreate'));
  assert.ok(sent.toolDenylist.includes('OffPeakCreate'));

  // the ticket was settled
  assert.ok(s.server.requests.some((q) => q.path === '/api/v1/off-peak/ticket/mock-ticket-1/settle'));
  const final = readJson(path.join(s.runsDir, 'offpeak.json'));
  assert.equal(final.phase, 'done');
  assert.match(final.settledAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.deepEqual(final.unsettledTickets, []);

  // the events are all there and in the right order: taken → ready → started → result → settled
  const types = readEvents(s.runsDir).map((e) => e.type);
  const order = ['executor.offpeak.taken', 'executor.offpeak.ready', 'executor.offpeak.started', 'executor.result', 'executor.offpeak.settled'];
  const at = order.map((type) => types.indexOf(type));
  assert.ok(at.every((i) => i >= 0), types.join(','));
  assert.deepEqual([...at].sort((a, b) => a - b), at, types.join(','));
  const taken = readEvents(s.runsDir).find((e) => e.type === 'executor.offpeak.taken');
  assert.deepEqual({ offPeakId: taken.offPeakId, ticketId: taken.ticketId, position: taken.position }, out.offpeak);

  // leak check: neither the JWT nor a key can be found in any file under the runs dir, in the output,
  // or in the mock records
  await assertNoSecrets(s, [r.stdout, r.stderr]);

  // no subprocess left behind, the personal provider file is cleaned up
  await waitFor(() => !isAlive(found.runnerPid));
  assert.ok(found.mockPids.length >= 1);
  await waitFor(() => found.mockPids.every((pid) => !isAlive(pid)));
  assert.deepEqual(await readdir(s.tmp), []);

  // after the off-peak dispatch finishes, a plain send really goes through: run an actual turn
  const plain = await runBin(s.env, ['send', s.entry.id, 'ordinary work', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).outcome, 'done');
  const plainSend = readRecord(s.recordPath).filter((m) => m.method === 'session/send').at(-1).params;
  assert.equal(plainSend.content, 'ordinary work');
  assert.equal(plainSend.modelSelection, undefined, 'a plain delivery carries no off-peak parameters');
  await waitRunnerGone(s.runsDir);
});

test('send --offpeak --wait: waits for the turn result, exit code 0, plain --wait output', async (t) => {
  const s = await setup(t);
  const r = await runBin(s.env, ['send', s.entry.id, 'work awaiting the result', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.kind, 'last');
  assert.equal(out.outcome, 'done');
  await waitRunnerGone(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'done');
});

test('during an off-peak dispatch: while queued, both a plain send and --steer are refused (2); while running, --steer is accepted and a plain send is still refused', async (t) => {
  const s = await setup(t, {
    offpeak: { readyDelayMs: 1500 },
    // the turn drags on for 4 seconds, leaving a window for a mid-run steer
    script: { turns: [{ events: [
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 2000 },
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'b' }, delayMs: 2000 },
    ] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^send: took a ticket, queued in position 1 \(off-peak dispatch offpeak-[0-9a-f-]{36}\)\n$/);
  trackPids(s.runsDir);
  // the runner that send just detached takes a few hundred milliseconds to write the lock; without
  // waiting for it, the next plain send runs into the misjudgment window of "the runner is already
  // gone (--resume available)" (a race reproduced under load; the exit code is the same, only the
  // wording differs)
  await waitFor(() => existsSync(path.join(s.runsDir, 'lock')));

  const plain = await runBin(s.env, ['send', s.entry.id, 'queue-jumping work']);
  assert.equal(plain.status, 2, plain.stderr);
  assert.match(plain.stderr, /has an off-peak dispatch queued or running/);
  const steerQueued = await runBin(s.env, ['send', s.entry.id, 'interject', '--steer']);
  assert.equal(steerQueued.status, 2, steerQueued.stderr);

  await waitFor(() => readJson(path.join(s.runsDir, 'offpeak.json')).phase === 'running', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  const plainRunning = await runBin(s.env, ['send', s.entry.id, 'queue-jumping work']);
  assert.equal(plainRunning.status, 2, plainRunning.stderr);
  const steer = await runBin(s.env, ['send', s.entry.id, 'add a test while at it', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  await waitFor(() => readEvents(s.runsDir).some((e) => e.type === 'executor.steer' && e.text === 'add a test while at it'));
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  await waitRunnerGone(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'last.json')).outcome, 'done');
  // after the off-peak dispatch finishes, a plain send goes through
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'done');
});

// ---------- Review rework: stale records, races, transient failures, failure paths ----------

test('after a cancel while queued, the runner winds down and a plain send can be delivered normally (offpeak.json holds a stale record)', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => s.server.requests.some((q) => q.path.endsWith('/ticket/status')));
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'done'); // a cancel while queued settles the ticket and closes out (OP6)
  const plain = await runBin(s.env, ['send', s.entry.id, 'ordinary work', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);
  await assertNoSecrets(s, [r.stdout, r.stderr, plain.stdout, plain.stderr]);
});

test('a plain queue item followed by an off-peak item: the off-peak item returns to the outer loop to wait for a ticket again and starts a new connection to run', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-000000000001';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, {
    offpeak: offPeakJson(offPeakId, ticket.ticket_id),
    queue: [{ text: 'the earlier ordinary work' }, { text: 'off-peak work', offpeak: { offPeakId } }],
  });
  await startRunner(s);
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')) && readJson(path.join(s.runsDir, 'last.json')).text === 'off-peak work', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'last.json')).outcome, 'done');
  assert.equal([...runnerLog(s).matchAll(/mock: started/g)].length, 2, 'the off-peak item must start a new connection');
  const types = readEvents(s.runsDir).map((e) => e.type);
  const firstResult = types.indexOf('executor.result');
  assert.ok(firstResult >= 0 && firstResult < types.indexOf('executor.offpeak.ready'), types.join(','));
  assert.ok(types.indexOf('executor.offpeak.ready') < types.indexOf('executor.offpeak.started'), types.join(','));
  const sends = readRecord(s.recordPath).filter((m) => m.method === 'session/send').map((m) => m.params);
  assert.equal(sends.length, 2);
  assert.equal(sends[0].modelSelection, undefined);
  assert.equal(sends[1].offPeakTaskId, offPeakId);
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'done');
  await assertNoSecrets(s);
});

test('offpeak.json belongs to another off-peak dispatch: this one ends as failed and does not settle that ticket as its own; when the runner winds down it settles the orphan ticket once (OP6 review I1)', async (t) => {
  const s = await setup(t);
  const other = offPeakJson('offpeak-00000000-0000-4000-8000-00000000000a', 'mock-ticket-99');
  await lay(s, { offpeak: other, queue: [{ text: 'off-peak work', offpeak: { offPeakId: 'offpeak-00000000-0000-4000-8000-00000000000b' } }] });
  await startRunner(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'last.json')).outcome, 'failed');
  assert.deepEqual(settleRequests(s).map((q) => q.path), ['/api/v1/off-peak/ticket/mock-ticket-99/settle']);
  const op = readJson(path.join(s.runsDir, 'offpeak.json'));
  assert.equal(op.offPeakId, other.offPeakId, 'the record is not swapped for this delivery\'s own');
  assert.equal(op.phase, 'done');
  await assertNoSecrets(s);
});

test('an off-peak item out of redeliveries: ends as failed, the ticket is settled, and offpeak.json closes out as done', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-000000000002';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id), queue: [{ text: 'off-peak work', offpeak: { offPeakId }, attempts: 2 }] });
  await startRunner(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const last = readJson(path.join(s.runsDir, 'last.json'));
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /redeliver/);
  assert.deepEqual(settleRequests(s).map((q) => q.path), [`/api/v1/off-peak/ticket/${ticket.ticket_id}/settle`]);
  const op = readJson(path.join(s.runsDir, 'offpeak.json'));
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  await assertNoSecrets(s);
});

test('the status check is transiently unavailable while waiting for the ticket (5xx): one stderr line per failure, polling continues at the capped interval, and the run starts as usual in the end', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { status: { status: 503, times: 3 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);
  assert.equal([...runnerLog(s).matchAll(/^runner: the status check temporarily failed while waiting/gm)].length, 3);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the status check stays unavailable past the cap while waiting for the ticket: the delivery ends as failed', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { status: { status: 503 } } }, envExtra: { ZCODE_EXECUTOR_OFFPEAK_STATUS_GIVEUP_MS: '500' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  assert.match(JSON.parse(r.stdout).reason, /failed continuously/);
  await waitRunnerGone(s.runsDir);
  assert.deepEqual(readRecord(s.recordPath), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the status check returns a changed API while waiting for the ticket (404): the delivery ends as failed immediately', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { status: { status: 404 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  assert.match(JSON.parse(r.stdout).reason, /status check failed while waiting/);
  await waitRunnerGone(s.runsDir);
  assert.deepEqual(readRecord(s.recordPath), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('updateAccountConfig is rejected: the delivery ends as failed, no session/send is issued, and the ticket is settled all the same', async (t) => {
  const s = await setup(t, { script: { errors: { 'provider/updateAccountConfig': { code: -32602, message: 'invalid account config' } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  assert.match(JSON.parse(r.stdout).reason, /authorization push failed/);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(readRecord(s.recordPath).some((m) => m.method === 'session/send'), false);
  assert.equal(settleRequests(s).length, 1);
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the updateAccountConfig receipt revision does not match: the delivery ends as failed', async (t) => {
  const s = await setup(t, { script: { accountConfigReply: { receivedRevision: 'zcode-executor-offpeak:0' } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  assert.match(JSON.parse(r.stdout).reason, /receipt mismatch/);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(readRecord(s.recordPath).some((m) => m.method === 'session/send'), false);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('settling keeps failing: the turn is still done; after 3 capped backoff retries the ticket is recorded in offpeak.json unsettledTickets with phase done, plus one stderr line', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { settle: { status: 500 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);
  const op = readJson(path.join(s.runsDir, 'offpeak.json'));
  assert.equal(op.phase, 'done');
  assert.equal(op.unsettledTickets.length, 1);
  assert.equal(op.unsettledTickets[0].ticketId, 'mock-ticket-1');
  assert.match(op.unsettledTickets[0].error, /settle failed/);
  assert.match(op.unsettledTickets[0].at, /Z$/);
  assert.equal(op.settledAt, null);
  assert.equal(settleRequests(s).length, 4, 'the first attempt plus 3 capped backoff retries');
  assert.equal([...runnerLog(s).matchAll(/^runner: off-peak ticket mock-ticket-1 settle failed/gm)].length, 1, 'one line only after the retries run out');
  assert.equal(readEvents(s.runsDir).some((e) => e.type === 'executor.offpeak.settled'), false);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the turn exits: the queue item is kept for the next runner and the ticket is not settled', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(readJson(path.join(s.runsDir, 'last.json')).outcome, 'exited');
  assert.equal((await readdir(path.join(s.runsDir, 'queue'))).length, 1);
  assert.deepEqual(settleRequests(s), []);
  assert.equal(readJson(path.join(s.runsDir, 'offpeak.json')).phase, 'running');
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});
