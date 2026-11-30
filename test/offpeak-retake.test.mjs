// The failure paths of the off-peak dispatch (SPEC-offpeak B.1, B.3, B.4, C, task OP5): retaking a
// lost ticket (before ready, mid-run), the resume prompt and offPeakRunType:"resume", the retake cap,
// a refused retake, redispatch-and-resume after exited, settle backoff retries, rereading credentials on 401.
// Everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs; see test/offpeak-fixture.mjs
// for fixtures. The real network is never touched and the real ~/.zcode is never read.
// Every case runs a leak check: no JWT or key ever used can be found in any file under the runs dir,
// in the output, or in the mock records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readRecord, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, lay, offPeakJson, readEvents, readJson, replaceJwt, runBin, runnerLog, settleRequests, setup,
  startRunner, takeRequests, takeTicket, trackPids, waitRunnerGone,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);

// The App's original text (the error-code row in verified.md "off-peak task probes"), unchanged word for word
const RESUME_PROMPT = 'Continue the previous task from where it left off. The run was interrupted (app restart or execution window expired). '
  + 'Do not start over; review what has already been done and complete the remaining work.';

// On the real device a failed turn's code is a string; 3102's message starts with off-peak-ticket-expired:
// (verified.md "off-peak task probes", 2026-09-27); 3001's message is the "parameter error" seen during direct fetch experiments
const TICKET_LOST = {
  3102: 'off-peak-ticket-expired: off-peak ticket has expired or exceeded max running time',
  3104: 'off-peak ticket is invalid',
  3001: 'parameter error',
};

// On status checks, report every ticket in the request as state (expired / not_found)
const allIn = (state) => (req) => ({ code: 0, msg: 'success', data: { next_poll_after: 1, tickets: req.ticket_ids.map((id) => ({ ticket_id: id, state })) } });

const offPeakSends = (s) => readRecord(s.recordPath).filter((m) => m.method === 'session/send').map((m) => m.params);
const ticketOf = (params) => params.modelExecution.requestAuth.headers['X-Off-Peak-Ticket-ID'];
const eventsOf = (s, type) => readEvents(s.runsDir).filter((e) => e.type === type);
const lastJson = (s) => readJson(path.join(s.runsDir, 'last.json'));
const offpeakJson = (s) => readJson(path.join(s.runsDir, 'offpeak.json'));
const settledTickets = (s) => settleRequests(s).map((q) => q.path.split('/').at(-2));

// ---------- Ticket lost before ready ----------

for (const [state, settled] of [['expired', ['mock-ticket-1', 'mock-ticket-2']], ['not_found', ['mock-ticket-2']]]) test(`ticket ${state} before ready: retake with the same offPeakId; once the second ticket is ready the run starts as usual and ends done; an expired old ticket is settled once without retries, a not_found one is not settled`, async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { status: { status: 200, times: 1, body: allIn(state) } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);

  const op = offpeakJson(s);
  const takes = takeRequests(s);
  assert.equal(takes.length, 2);
  assert.deepEqual(takes.map((q) => q.body.task_id), [op.offPeakId, op.offPeakId], 'the retake keeps the same offPeakId');
  assert.equal(op.ticketId, 'mock-ticket-2');
  assert.equal(op.ticketCount, 2);
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  const retaken = eventsOf(s, 'executor.offpeak.retaken');
  assert.equal(retaken.length, 1);
  const { type, at, ...fields } = retaken[0];
  assert.deepEqual(fields, { offPeakId: op.offPeakId, oldTicketId: 'mock-ticket-1', ticketId: 'mock-ticket-2', reason: state, ticketCount: 2 });
  const sends = offPeakSends(s);
  assert.equal(sends.length, 1);
  assert.equal(ticketOf(sends[0]), 'mock-ticket-2');
  assert.equal(sends[0].offPeakRunType, 'init');
  assert.equal(sends[0].content, 'off-peak work');
  assert.deepEqual(settledTickets(s), settled);
  assert.deepEqual(op.unsettledTickets, []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('tickets expiring one after another before ready until all 3 are used up: failed, "all 3 off-peak tickets were used up"; no app-server starts and the last ticket was settled', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { status: { status: 200, body: allIn('expired') } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'work that will expire', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.reason, 'all 3 off-peak tickets were used up');
  await waitRunnerGone(s.runsDir);
  assert.deepEqual(readRecord(s.recordPath), [], 'the app-server must not start while no ticket is ready');
  assert.equal(takeRequests(s).length, 3);
  assert.equal(eventsOf(s, 'executor.offpeak.retaken').length, 2);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-2', 'mock-ticket-3'], 'each expired ticket is settled once; the last one is not settled twice');
  const op = offpeakJson(s);
  assert.equal(op.ticketCount, 3);
  assert.equal(op.phase, 'done');
  assert.deepEqual(await readdir(path.join(s.runsDir, 'queue')), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

// ---------- Ticket lost mid-run ----------

for (const [code, message] of Object.entries(TICKET_LOST)) {
  test(`ticket lost mid-run (${code}): settle the old ticket first, then retake; once the new ticket is ready the resume prompt goes out in the same session (resume), with the authorization pushed again`, async (t) => {
    const s = await setup(t, { script: { offPeakTurnErrors: [{ code, message }] } });
    const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
    trackPids(s.runsDir);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.outcome, 'done');
    assert.equal(out.text, 'off-peak work', 'last.json records the original delivery body');
    await waitRunnerGone(s.runsDir);
    trackPids(s.runsDir);

    const record = readRecord(s.recordPath);
    const sends = offPeakSends(s);
    assert.equal(sends.length, 2);
    assert.equal(sends[0].content, 'off-peak work');
    assert.equal(sends[0].offPeakRunType, 'init');
    assert.equal(ticketOf(sends[0]), 'mock-ticket-1');
    assert.equal(sends[1].content, RESUME_PROMPT);
    assert.equal(sends[1].offPeakRunType, 'resume');
    assert.equal(ticketOf(sends[1]), 'mock-ticket-2');
    assert.equal(sends[1].offPeakTaskId, sends[0].offPeakTaskId);
    assert.equal(sends[1].sessionId, sends[0].sessionId, 'the resume runs in the same session');
    // one authorization push before each of the two sends
    const methods = record.map((m) => m.method).filter(Boolean);
    const pushes = methods.flatMap((m, i) => (m === 'provider/updateAccountConfig' ? [i] : []));
    const sendAts = methods.flatMap((m, i) => (m === 'session/send' ? [i] : []));
    assert.equal(pushes.length, 2, methods.join(','));
    assert.ok(pushes[0] < sendAts[0] && sendAts[0] < pushes[1] && pushes[1] < sendAts[1], methods.join(','));

    // settle the old ticket first, then retake
    const paths = s.server.requests.map((q) => `${q.method} ${q.path}`);
    const settleOld = paths.indexOf('POST /api/v1/off-peak/ticket/mock-ticket-1/settle');
    const retake = paths.lastIndexOf('POST /api/v1/off-peak/ticket');
    assert.ok(settleOld >= 0 && settleOld < retake, paths.join('\n'));
    assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-2']);

    const retaken = eventsOf(s, 'executor.offpeak.retaken');
    assert.equal(retaken.length, 1);
    assert.equal(retaken[0].reason, code);
    assert.equal(retaken[0].oldTicketId, 'mock-ticket-1');
    assert.equal(retaken[0].ticketId, 'mock-ticket-2');
    assert.equal(retaken[0].ticketCount, 2);
    const results = eventsOf(s, 'executor.result');
    assert.deepEqual(results.map((e) => e.outcome), ['done'], 'the turn whose ticket was lost writes no result');
    const op = offpeakJson(s);
    assert.equal(op.ticketCount, 2);
    assert.equal(op.ticketId, 'mock-ticket-2');
    assert.equal(op.phase, 'done');
    assert.deepEqual(await readdir(path.join(s.runsDir, 'queue')), []);
    await assertNoSecrets(s, [r.stdout, r.stderr]);
  });
}

test('tickets lost mid-run one after another until all 3 are used up: failed, "all 3 off-peak tickets were used up", with all three tickets settled', async (t) => {
  const lost = { code: '3102', message: TICKET_LOST[3102] };
  const s = await setup(t, { script: { offPeakTurnErrors: [lost, lost, lost] } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.reason, 'all 3 off-peak tickets were used up');
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(offPeakSends(s).length, 3);
  assert.equal(takeRequests(s).length, 3);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-2', 'mock-ticket-3']);
  assert.equal(eventsOf(s, 'executor.offpeak.retaken').length, 2);
  assert.deepEqual(eventsOf(s, 'executor.result').map((e) => e.outcome), ['failed']);
  const op = offpeakJson(s);
  assert.equal(op.ticketCount, 3);
  assert.equal(op.phase, 'done');
  assert.deepEqual(await readdir(path.join(s.runsDir, 'queue')), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the server answers 3103 on retake: failed, with the "take again after <time>" in the reason; the old ticket is settled once', async (t) => {
  const s = await setup(t, {
    offpeak: { readyDelayMs: 1000 },
    script: { offPeakTurnErrors: [{ code: '3102', message: TICKET_LOST[3102] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  // swapped in after send took its ticket but before the runner retakes: every take afterwards returns
  // 3103 (the ticket only becomes ready after 1 second; the runner is still queued at that point)
  s.server.setFailRoute('take', { status: 429, body: { code: 3103, msg: 'free tier limit reached', data: { next_take_at: Date.now() + 3600_000 } } });
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const last = lastJson(s);
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /quota is used up/);
  assert.match(last.reason, /after \d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}/);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  assert.equal(eventsOf(s, 'executor.offpeak.retaken').length, 0);
  const op = offpeakJson(s);
  assert.equal(op.ticketCount, 1);
  assert.equal(op.phase, 'done');
  assert.deepEqual(await readdir(path.join(s.runsDir, 'queue')), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

// ---------- Endings without a retake ----------

for (const [name, opts, args, outcome] of [
  ['a failed turn from another business code', { script: { offPeakTurnError: { code: '1301', message: 'content filtered' } } }, [], 'failed'],
  ['a timeout', { script: { turns: [{ hang: true }] } }, ['--timeout', '1'], 'timeout'],
]) {
  test(`the turn ends as ${name}: settled like an ordinary turn, no retake`, async (t) => {
    const s = await setup(t, opts);
    const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json', ...args]);
    trackPids(s.runsDir);
    assert.equal(JSON.parse(r.stdout).outcome, outcome, r.stderr);
    await waitRunnerGone(s.runsDir);
    trackPids(s.runsDir);
    assert.equal(takeRequests(s).length, 1);
    assert.equal(offPeakSends(s).length, 1);
    assert.equal(eventsOf(s, 'executor.offpeak.retaken').length, 0);
    assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
    assert.equal(offpeakJson(s).phase, 'done');
    await assertNoSecrets(s, [r.stdout, r.stderr]);
  });
}

test('the turn is cancelled: settled like an ordinary turn, no retake', async (t) => {
  const s = await setup(t, {
    script: { turns: [{ events: [
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 },
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'b' }, delayMs: 3000 },
    ] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => offpeakJson(s).phase === 'running', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled');
  assert.equal(takeRequests(s).length, 1);
  assert.equal(eventsOf(s, 'executor.offpeak.retaken').length, 0);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

// ---------- Other resume sources (redispatch after exited) ----------

test('a turn exited and the next runner redispatches: offpeak.json shows it started running, the resume prompt goes out (resume), no retake', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'exited');
  await writeFile(s.mock.env.MOCK_APPSERVER_SCRIPT, '{}'); // the subprocess no longer exits this time
  await startRunner(s);
  await waitFor(() => lastJson(s).outcome === 'done', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const sends = offPeakSends(s);
  assert.equal(sends.length, 2);
  assert.equal(sends[0].content, 'off-peak work');
  assert.equal(sends[0].offPeakRunType, 'init');
  assert.equal(sends[1].content, RESUME_PROMPT);
  assert.equal(sends[1].offPeakRunType, 'resume');
  assert.equal(ticketOf(sends[1]), 'mock-ticket-1');
  assert.equal(lastJson(s).text, 'off-peak work');
  assert.equal(takeRequests(s).length, 1);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the ticket is already active at redispatch time: the resume prompt goes out (resume)', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-000000000003';
  const ticket = await takeTicket(s, offPeakId);
  await waitFor(() => s.server.activate(ticket.ticket_id));
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id), queue: [{ text: 'off-peak work', offpeak: { offPeakId } }] });
  await startRunner(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'done');
  const sends = offPeakSends(s);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].content, RESUME_PROMPT);
  assert.equal(sends[0].offPeakRunType, 'resume');
  await assertNoSecrets(s);
});

// ---------- Settle retries ----------

test('settling fails twice then succeeds: 3 settle requests, settledAt is set, unsettledTickets is empty, and stderr reports no settle failure', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { settle: { status: 500, times: 2 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  await waitRunnerGone(s.runsDir);
  assert.equal(settleRequests(s).length, 3);
  const op = offpeakJson(s);
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  assert.deepEqual(op.unsettledTickets, []);
  assert.equal(eventsOf(s, 'executor.offpeak.settled').length, 1);
  assert.doesNotMatch(runnerLog(s), /settle failed/);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

// ---------- Rereading credentials on 401 ----------

test('a 401 on the status check: credentials are reread; with the JWT replaced, the new one continues and it ends done as usual; neither the old nor the new JWT lands on disk', async (t) => {
  const NEW_JWT = 'offpeak-retake-new-jwt-header.offpeak-retake-new-jwt-payload.offpeak-retake-new-jwt-signature';
  const s = await setup(t, { offpeak: { readyDelayMs: 1500 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => s.server.requests.some((q) => q.path.endsWith('/ticket/status')));
  // swap the credentials file first, then make the server accept only the new JWT: whatever the runner
  // rereads when it hits the 401 is guaranteed to be the new one
  await replaceJwt(s, NEW_JWT);
  s.server.setJwt(NEW_JWT);
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'done', JSON.stringify(lastJson(s)));
  assert.ok(s.server.requests.some((q) => !q.authOk), 'should have hit a 401 at least once');
  assert.equal(s.server.requests.at(-1).authOk, true);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr], [NEW_JWT]);
});

// ---------- Review rework (OP5 review C1, C2, I1, M5, M6) ----------

test('two consecutive send --offpeak on the same session: the second sends the original text with runType init (offpeak.json is rewritten whole, without the previous startedAt)', async (t) => {
  const s = await setup(t);
  const r1 = await runBin(s.env, ['send', s.entry.id, 'the first item', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r1.status, 0, r1.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const r2 = await runBin(s.env, ['send', s.entry.id, 'the second item', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r2.status, 0, r2.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const sends = offPeakSends(s);
  assert.deepEqual(sends.map((p) => [p.content, p.offPeakRunType]), [['the first item', 'init'], ['the second item', 'init']]);
  const op = offpeakJson(s);
  assert.equal(op.ticketId, 'mock-ticket-2');
  assert.equal(op.ticketCount, 1);
  assert.deepEqual(op.unsettledTickets, []);
  await assertNoSecrets(s, [r1.stdout, r1.stderr, r2.stdout, r2.stderr]);
});

test('a cancel while settling the old ticket after it was lost: the delivery ends as cancelled, no second turn is run, and every taken ticket got settled', async (t) => {
  const s = await setup(t, {
    offpeak: { failRoute: { settle: { delayMs: 1500, times: 1 } } },
    script: { offPeakTurnErrors: [{ code: '3102', message: TICKET_LOST[3102] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => settleRequests(s).length >= 1, { timeoutMs: 20000 });
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled', JSON.stringify(lastJson(s)));
  assert.deepEqual(eventsOf(s, 'executor.result').map((e) => e.outcome), ['cancelled']);
  assert.equal(offPeakSends(s).length, 1, 'no second turn may run');
  assert.deepEqual(await readdir(path.join(s.runsDir, 'queue')), [], 'the queue item must not be written back');
  const taken = takeRequests(s).length;
  const settled = settledTickets(s);
  for (let n = 1; n <= taken; n += 1) assert.ok(settled.includes(`mock-ticket-${n}`), `ticket ${n} should have been settled: ${settled}`);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('the old ticket fails to settle, the retake succeeds, the new ticket settles: unsettledTickets holds only the old ticket, and the current one is settled', async (t) => {
  const s = await setup(t, {
    offpeak: { failRoute: { settle: { status: 500, times: 4 } } }, // the old ticket fails the first attempt plus all 3 retries
    script: { offPeakTurnErrors: [{ code: '3102', message: TICKET_LOST[3102] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-1', 'mock-ticket-1', 'mock-ticket-1', 'mock-ticket-2']);
  const op = offpeakJson(s);
  assert.equal(op.ticketId, 'mock-ticket-2');
  assert.match(op.settledAt, /Z$/);
  assert.equal(op.unsettledTickets.length, 1);
  assert.equal(op.unsettledTickets[0].ticketId, 'mock-ticket-1');
  assert.match(op.unsettledTickets[0].error, /settle failed/);
  assert.match(op.unsettledTickets[0].at, /Z$/);
  assert.equal([...runnerLog(s).matchAll(/^runner: off-peak ticket mock-ticket-1 settle failed/gm)].length, 1);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('a ticket that already failed to settle does not get a full retry round again: 3 tickets lost in a row with settling always failing; each ticket gets one capped backoff round only', async (t) => {
  const lost = { code: '3102', message: TICKET_LOST[3102] };
  const s = await setup(t, {
    offpeak: { failRoute: { settle: { status: 500 } } },
    script: { offPeakTurnErrors: [lost, lost, lost] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const settled = settledTickets(s);
  for (const n of [1, 2, 3]) assert.equal(settled.filter((id) => id === `mock-ticket-${n}`).length, 4, settled.join(','));
  assert.deepEqual(offpeakJson(s).unsettledTickets.map((u) => u.ticketId), ['mock-ticket-1', 'mock-ticket-2', 'mock-ticket-3']);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('session/send is rejected (the turn never started): startedAt is not recorded, and the next runner redispatches with the original text and runType init', async (t) => {
  const s = await setup(t, { script: { errors: { 'session/send': { code: -32000, message: 'send rejected' } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'off-peak work', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => readRecord(s.recordPath).some((m) => m.method === 'session/send'), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(offpeakJson(s).startedAt ?? null, null, 'the original text was never accepted, so it does not count as started');
  await writeFile(s.mock.env.MOCK_APPSERVER_SCRIPT, '{}');
  await startRunner(s);
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')), { timeoutMs: 30000 });
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'done');
  const sends = offPeakSends(s);
  assert.equal(sends.at(-1).content, 'off-peak work');
  assert.equal(sends.at(-1).offPeakRunType, 'init');
  assert.match(offpeakJson(s).startedAt, /Z$/);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});
