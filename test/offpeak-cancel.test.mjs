// cancel for off-peak deliveries and the wrap-up of orphaned tickets (SPEC-offpeak D, task OP6): cancel while queuing,
// cancel while running, CLI settles when the runner is already dead, cancel after a retake settles the new ticket, and the
// next send --offpeak settles an unwrapped-up old ticket first; the race windows and orphan records added during the
// review rework are at the end of the file.
// Everything runs against test/mock-appserver.mjs and test/mock-offpeak.mjs, fixtures in test/offpeak-fixture.mjs;
// no real network, no real ~/.zcode reads.
// Every case runs a leak check: the JWT and keys cannot be found in any file under the runs dir (runner.log included),
// any command output, or the mock record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readRecord, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, lay, offPeakJson, readEvents, readJson, runBin, settleRequests, setup, startRunner, takeRequests,
  takeTicket, trackPids, waitRunnerGone,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);

const lastJson = (s) => readJson(path.join(s.runsDir, 'last.json'));
const offpeakJson = (s) => readJson(path.join(s.runsDir, 'offpeak.json'));
const settledTickets = (s) => settleRequests(s).map((q) => q.path.split('/').at(-2));
const resultsOf = (s) => readEvents(s.runsDir).filter((e) => e.type === 'executor.result').map((e) => e.outcome);
const statusPolls = (s) => s.server.requests.filter((q) => q.path.endsWith('/ticket/status')).length;
const queueFiles = async (s) => (existsSync(path.join(s.runsDir, 'queue')) ? readdir(path.join(s.runsDir, 'queue')) : []);
const allIn = (state) => (req) => ({ code: 0, msg: 'success', data: { next_poll_after: 1, tickets: req.ticket_ids.map((id) => ({ ticket_id: id, state })) } });

test('cancel while queuing: the runner stops polling and settles the current ticket, the delivery ends cancelled, offpeak.json wraps up as done', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000 } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => statusPolls(s) >= 1);
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  const last = lastJson(s);
  assert.equal(last.outcome, 'cancelled');
  assert.equal(last.reason, 'stopped by cancel');
  assert.equal(last.text, 'an off-peak job');
  assert.deepEqual(resultsOf(s), ['cancelled']);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  const op = offpeakJson(s);
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  assert.deepEqual(await queueFiles(s), []);
  assert.deepEqual(readRecord(s.recordPath), [], 'cancelling while queuing must never start the app-server');
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('cancel while running: the turn is stopped and the ticket settled, the delivery ends cancelled, offpeak.json wraps up as done', async (t) => {
  const s = await setup(t, {
    script: { turns: [{ events: [
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 },
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'b' }, delayMs: 3000 },
    ] }] },
  });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => offpeakJson(s).phase === 'running', { timeoutMs: 30000 });
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled');
  assert.deepEqual(resultsOf(s), ['cancelled']);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('cancel with the runner already dead (the turn exited): the CLI settles the ticket directly, writes a cancelled last.json, offpeak.json wraps up as done', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.deepEqual(settledTickets(s), []);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.match(cancel.stdout, /the runner is gone/);
  assert.match(cancel.stdout, /ticket mock-ticket-1 settled/);
  assert.equal(existsSync(path.join(s.runsDir, 'lock')), false, 'cancel must not start a runner');
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  const last = lastJson(s);
  assert.equal(last.outcome, 'cancelled');
  assert.equal(last.text, 'an off-peak job');
  assert.deepEqual(resultsOf(s), ['exited', 'cancelled']);
  const op = offpeakJson(s);
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  assert.ok(readEvents(s.runsDir).some((e) => e.type === 'executor.offpeak.settled' && e.ticketId === 'mock-ticket-1'));
  assert.deepEqual(await queueFiles(s), []);
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('cancel with the runner dead and the settle failing: exactly one request, the ticket lands in unsettledTickets, one stderr line, offpeak.json still wraps up as done', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' }, offpeak: { failRoute: { settle: { status: 500 } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal([...cancel.stderr.matchAll(/^cancel: off-peak ticket mock-ticket-1 settle failed/gm)].length, 1, cancel.stderr);
  assert.match(cancel.stdout, /settle failed/);
  assert.equal(settleRequests(s).length, 1, 'no backoff retries');
  const op = offpeakJson(s);
  assert.equal(op.phase, 'done');
  assert.deepEqual(op.unsettledTickets.map((u) => u.ticketId), ['mock-ticket-1']);
  assert.equal(lastJson(s).outcome, 'cancelled');
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('a retake before readiness followed by cancel: both the old (expired) and the new ticket are settled, the delivery ends cancelled', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 60000, failRoute: { status: { status: 200, times: 1, body: allIn('expired') } } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => readEvents(s.runsDir).some((e) => e.type === 'executor.offpeak.retaken'));
  await waitFor(() => statusPolls(s) >= 2); // the new ticket is now queuing
  trackPids(s.runsDir);
  const cancel = await runBin(s.env, ['cancel', s.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  await waitRunnerGone(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled');
  assert.equal(takeRequests(s).length, 2);
  assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-2']);
  const op = offpeakJson(s);
  assert.equal(op.ticketId, 'mock-ticket-2');
  assert.equal(op.phase, 'done');
  assert.match(op.settledAt, /Z$/);
  await assertNoSecrets(s, [r.stdout, r.stderr, cancel.stdout, cancel.stderr]);
});

test('orphaned ticket: the previous off-peak delivery never wrapped up (no runner, not in the queue), so the next send --offpeak settles the old ticket before taking a new one', async (t) => {
  const s = await setup(t);
  const oldId = 'offpeak-00000000-0000-4000-8000-0000000000c1';
  const ticket = await takeTicket(s, oldId);
  await lay(s, { offpeak: offPeakJson(oldId, ticket.ticket_id, { phase: 'running' }), queue: [] });
  const r = await runBin(s.env, ['send', s.entry.id, 'a new job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).outcome, 'done');
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  const paths = s.server.requests.map((q) => `${q.method} ${q.path}`);
  const settleOld = paths.indexOf(`POST /api/v1/off-peak/ticket/${ticket.ticket_id}/settle`);
  const takeNew = paths.lastIndexOf('POST /api/v1/off-peak/ticket');
  assert.ok(settleOld >= 0 && settleOld < takeNew, paths.join('\n'));
  assert.deepEqual(settledTickets(s), [ticket.ticket_id, 'mock-ticket-2']);
  const op = offpeakJson(s);
  assert.notEqual(op.offPeakId, oldId);
  assert.equal(op.phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('settling the orphaned ticket fails: one stderr line, and a new ticket is still taken and the run started', async (t) => {
  const s = await setup(t, { offpeak: { failRoute: { settle: { status: 500, times: 1 } } } });
  const oldId = 'offpeak-00000000-0000-4000-8000-0000000000c2';
  const ticket = await takeTicket(s, oldId);
  await lay(s, { offpeak: offPeakJson(oldId, ticket.ticket_id), queue: [] });
  const r = await runBin(s.env, ['send', s.entry.id, 'a new job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal([...r.stderr.matchAll(new RegExp(`^send: off-peak ticket ${ticket.ticket_id} settle failed`, 'gm'))].length, 1, r.stderr);
  await waitRunnerGone(s.runsDir);
  assert.equal(takeRequests(s).length, 2);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

// ---------- OP6 review rework: cancel racing the run start, the retake and the runner startup (I1); an orphan record must not affect ordinary deliveries (I2); re-read before writing back a settle (M1) ----------

/** Manipulates files directly the way cancel does: writes stop, writes cancel, deletes the queue items (bypassing the CLI to hit the runner's windows). */
function cancelByFiles(s) {
  writeFileSync(path.join(s.runsDir, 'stop'), '{}');
  writeFileSync(path.join(s.runsDir, 'cancel'), '{}');
  for (const f of readdirSync(path.join(s.runsDir, 'queue'))) rmSync(path.join(s.runsDir, 'queue', f), { force: true });
}

test('cancelled after the ticket is ready but before the turn starts: the delivery ends cancelled, the ticket settles exactly once, offpeak.json wraps up as done', async (t) => {
  const s = await setup(t, { offpeak: { readyDelayMs: 300 }, script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 }] }] } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  await waitFor(() => existsSync(path.join(s.runsDir, 'offpeak.json')) && offpeakJson(s).phase === 'ready', { timeoutMs: 10000, intervalMs: 5 });
  trackPids(s.runsDir);
  cancelByFiles(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled');
  assert.equal(lastJson(s).text, 'an off-peak job');
  assert.deepEqual(settledTickets(s), ['mock-ticket-1']);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the running ticket expires and cancel lands inside the retake window (files written directly): cancelled, old and new tickets each settle once, offpeak.json wraps up as done', async (t) => {
  const s = await setup(t, { script: { offPeakTurnErrors: [{ code: '3102', message: 'off-peak-ticket-expired: off-peak ticket has expired or exceeded max running time' }] } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak']);
  assert.equal(r.status, 0, r.stderr);
  s.server.setFailRoute('take', { delayMs: 800, times: 1 }); // the server lags on the retake, so cancel lands inside the retake window
  await waitFor(() => takeRequests(s).length >= 2, { timeoutMs: 30000, intervalMs: 5 });
  trackPids(s.runsDir);
  cancelByFiles(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.equal(lastJson(s).outcome, 'cancelled');
  assert.deepEqual(settledTickets(s), ['mock-ticket-1', 'mock-ticket-2']);
  assert.equal(offpeakJson(s).phase, 'done');
  assert.deepEqual(await queueFiles(s), []);
  await assertNoSecrets(s, [r.stdout, r.stderr]);
});

test('the queue was already emptied by cancel when the runner just started (its no-work check lands after it took the lock): the runner starts no app-server, settles the ticket and wraps up as done', async (t) => {
  const s = await setup(t);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-0000000000c3';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id), queue: [] });
  await startRunner(s);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.deepEqual(readRecord(s.recordPath), [], 'an empty queue must not start the app-server');
  assert.deepEqual(settledTickets(s), [ticket.ticket_id]);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s);
});

test('an ordinary delivery with an orphan offpeak.json (phase ready) around: the first send settles the orphan ticket first; while it runs, a second send and --steer follow the ordinary rules', async (t) => {
  const s = await setup(t, { script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 }] }, {}] } });
  const offPeakId = 'offpeak-00000000-0000-4000-8000-0000000000e1';
  const ticket = await takeTicket(s, offPeakId);
  await lay(s, { offpeak: offPeakJson(offPeakId, ticket.ticket_id, { phase: 'ready' }), queue: [] });
  const a = await runBin(s.env, ['send', s.entry.id, 'ordinary one']);
  assert.equal(a.status, 0, a.stderr);
  assert.deepEqual(settledTickets(s), [ticket.ticket_id], 'the orphan ticket is settled before enqueueing');
  assert.equal(offpeakJson(s).phase, 'done');
  await waitFor(() => readEvents(s.runsDir).some((e) => e.type === 'turn.started'), { timeoutMs: 20000 });
  trackPids(s.runsDir);
  const b = await runBin(s.env, ['send', s.entry.id, 'ordinary two']);
  assert.equal(b.status, 0, b.stderr);
  const steer = await runBin(s.env, ['send', s.entry.id, 'a steer note', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  await waitFor(() => resultsOf(s).length >= 2, { timeoutMs: 30000 });
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.deepEqual(resultsOf(s), ['done', 'done']);
  assert.ok(readEvents(s.runsDir).some((e) => e.type === 'executor.steer' && e.text === 'a steer note'));
  assert.equal(readEvents(s.runsDir).some((e) => e.type === 'executor.steer_failed'), false);
  assert.deepEqual(settledTickets(s), [ticket.ticket_id], 'the orphan ticket settles exactly once');
  await assertNoSecrets(s, [a.stdout, a.stderr, b.stdout, b.stderr, steer.stdout, steer.stderr]);
});

test('an orphan offpeak.json (phase running) appears mid ordinary turn: the second send and --steer are not blocked, the interjection carries no off-peak marker, and the runner settles the orphan ticket at wrap-up', async (t) => {
  const s = await setup(t, { script: { turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'a' }, delayMs: 3000 }] }, {}] } });
  const a = await runBin(s.env, ['send', s.entry.id, 'ordinary one']);
  assert.equal(a.status, 0, a.stderr);
  await waitFor(() => readEvents(s.runsDir).some((e) => e.type === 'turn.started'), { timeoutMs: 20000 });
  trackPids(s.runsDir);
  const offPeakId = 'offpeak-00000000-0000-4000-8000-0000000000e2';
  const ticket = await takeTicket(s, offPeakId);
  writeFileSync(path.join(s.runsDir, 'offpeak.json'), JSON.stringify(offPeakJson(offPeakId, ticket.ticket_id, { phase: 'running', runnerPid: 999999 })));
  const b = await runBin(s.env, ['send', s.entry.id, 'ordinary two']);
  assert.equal(b.status, 0, b.stderr);
  const steer = await runBin(s.env, ['send', s.entry.id, 'a steer note', '--steer']);
  assert.equal(steer.status, 0, steer.stderr);
  await waitFor(() => resultsOf(s).length >= 2, { timeoutMs: 30000 });
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  assert.deepEqual(resultsOf(s), ['done', 'done']);
  assert.ok(readEvents(s.runsDir).some((e) => e.type === 'executor.steer' && e.text === 'a steer note'));
  assert.equal(readEvents(s.runsDir).some((e) => e.type === 'executor.steer_failed'), false);
  assert.deepEqual(settledTickets(s), [ticket.ticket_id]);
  assert.equal(offpeakJson(s).phase, 'done');
  await assertNoSecrets(s, [a.stdout, a.stderr, b.stdout, b.stderr, steer.stdout, steer.stderr]);
});

test('offpeak.json is swapped to another off-peak delivery while the CLI is settling: no write-back after settling, the new record is kept verbatim, and no cancelled last.json is written', async (t) => {
  const s = await setup(t, { script: { exitAfter: 'session/send' } });
  const r = await runBin(s.env, ['send', s.entry.id, 'an off-peak job', '--offpeak', '--wait', '--json']);
  trackPids(s.runsDir);
  assert.equal(r.status, 4, r.stderr);
  await waitRunnerGone(s.runsDir);
  trackPids(s.runsDir);
  s.server.setFailRoute('settle', { delayMs: 1000, times: 1 });
  const cancel = runBin(s.env, ['cancel', s.entry.id]);
  await waitFor(() => settleRequests(s).length >= 1, { intervalMs: 5 });
  const other = offPeakJson('offpeak-00000000-0000-4000-8000-0000000000f1', 'mock-ticket-77');
  writeFileSync(path.join(s.runsDir, 'offpeak.json'), JSON.stringify(other));
  const c = await cancel;
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(offpeakJson(s), other);
  assert.equal(lastJson(s).outcome, 'exited', 'last.json must not be rewritten');
  await assertNoSecrets(s, [r.stdout, r.stderr, c.stdout, c.stderr]);
});
