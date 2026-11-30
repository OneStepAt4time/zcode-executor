// Behavior tests for lib/offpeak.mjs: the off-peak server client's four endpoints against
// test/mock-offpeak.mjs, the error classification, and that credentials never leak.
// Only the local mock is contacted; the real network is never touched and the real ~/.zcode is never read (RULES §9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOffPeakClient } from '../lib/offpeak.mjs';
import { ExecutorError } from '../lib/errors.mjs';
import { startMockOffPeak } from './mock-offpeak.mjs';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjo0Mn0.offpeak-test-signature';
const PLAN_KEY = 'offpeak-test-plan-key-0123456789';
const AUTH = { jwt: JWT, planKey: PLAN_KEY };

const mocks = [];
test.after(async () => {
  for (const m of mocks) await m.close();
});

async function mock(options = {}) {
  const m = await startMockOffPeak({ jwt: JWT, planKey: PLAN_KEY, ...options });
  mocks.push(m);
  return m;
}

/** Asserts the rejection is an ExecutorError and that neither the JWT nor the key appears in the message or details; returns err for further assertions. */
async function rejection(promise) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    return true;
  });
  assert.ok(caught instanceof ExecutorError, `should be an ExecutorError, got ${caught?.name}`);
  const text = `${caught.message}\n${JSON.stringify(caught.details)}`;
  assert.equal(text.includes(JWT), false, 'the JWT appeared in the error');
  assert.equal(text.includes(PLAN_KEY), false, 'the plan key appeared in the error');
  return caught;
}

// ---------- Normal shapes ----------

test('off-peak client: the eligibility check returns canTakeNumber', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  assert.deepEqual(await client.availability(), { canTakeNumber: true });
});

test('off-peak client: when the quota is used up, the eligibility check carries nextTakeAt', async () => {
  const m = await mock({ quotaExhaustedCount: 1 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const out = await client.availability();
  assert.equal(out.canTakeNumber, false);
  assert.equal(typeof out.nextTakeAt, 'number');
});

test('off-peak client: take returns the ticket, state, position and polling interval (ms)', async () => {
  const m = await mock({ readyDelayMs: 60000, nextPollS: 90 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const out = await client.take('offpeak-task-1');
  assert.deepEqual(out, { ticketId: 'mock-ticket-1', state: 'queued', position: 1, nextPollMs: 90000 });
  assert.deepEqual(m.requests.at(-1).body, { task_id: 'offpeak-task-1' });
});

test('off-peak client: when the server gives no next_poll_after on take, the polling interval is 60 seconds', async () => {
  const m = await mock({
    failRoute: { take: { status: 200, body: { code: 0, msg: 'success', data: { ticket_id: 't-1', state: 'queued', position: 3 } } } },
  });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const out = await client.take('offpeak-task-1');
  assert.equal(out.nextPollMs, 60000);
});

test('off-peak client: the status check returns the state of each ticket, with readyDeadline for ready ones and not_found for unknown tickets', async () => {
  const m = await mock({ readyDelayMs: 0, nextPollS: 5 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const { ticketId } = await client.take('offpeak-task-2');
  const out = await client.status([ticketId, '1000000000000000000']);
  assert.equal(out.nextPollMs, 5000);
  assert.equal(out.tickets.length, 2);
  assert.equal(out.tickets[0].ticketId, ticketId);
  assert.equal(out.tickets[0].state, 'ready');
  assert.equal(out.tickets[0].position, null);
  assert.equal(typeof out.tickets[0].readyDeadline, 'number');
  assert.deepEqual(out.tickets[1], { ticketId: '1000000000000000000', state: 'not_found', position: null });
});

test('off-peak client: an activated ticket carries activeDeadline', async () => {
  const m = await mock({ readyDelayMs: 0 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const { ticketId } = await client.take('offpeak-task-3');
  assert.equal(m.activate(ticketId), true);
  const out = await client.status([ticketId]);
  assert.equal(out.tickets[0].state, 'active');
  assert.equal(typeof out.tickets[0].activeDeadline, 'number');
});

test('off-peak client: the status check accepts at most 100 tickets, and exactly 100 go out as they are', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const out = await client.status(ids);
  assert.equal(m.requests.at(-1).body.ticket_ids.length, 100);
  assert.equal(out.tickets.length, 100);
});

test('off-peak client: more than 100 tickets in a status check is a usage error; nothing is truncated and no request is sent', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const ids = Array.from({ length: 101 }, (_, i) => String(i));
  const err = await rejection(client.status(ids));
  assert.equal(err.exitCode, 1);
  assert.match(err.message, /100/);
  assert.equal(m.requests.length, 0);
});

test('off-peak client: a server polling interval of 0 or negative falls back to 1 second', async () => {
  for (const nextPoll of [0, -5]) {
    const m = await mock({
      failRoute: { take: { status: 200, body: { code: 0, msg: 'success', data: { ticket_id: 't-1', state: 'queued', next_poll_after: nextPoll } } } },
    });
    const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
    assert.equal((await client.take('offpeak-task-1')).nextPollMs, 1000, String(nextPoll));
  }
});

test('off-peak client: origin accepts only https or http on the local loopback, otherwise exit code 1 and no request', () => {
  for (const origin of ['http://127.0.0.1:1234', 'http://localhost:8080', 'http://[::1]:9000', 'https://zcode.z.ai', 'https://example.test']) {
    assert.doesNotThrow(() => createOffPeakClient({ origin, auth: AUTH }), origin);
  }
  for (const origin of ['http://zcode.z.ai', 'http://10.0.0.8:80', 'ftp://127.0.0.1', 'not a url']) {
    assert.throws(() => createOffPeakClient({ origin, auth: AUTH }), (err) => {
      assert.ok(err instanceof ExecutorError, origin);
      assert.equal(err.exitCode, 1, origin);
      assert.match(err.message, /https|loopback/, origin);
      return true;
    }, origin);
  }
  assert.throws(
    () => createOffPeakClient({ auth: AUTH, env: { ZCODE_EXECUTOR_OFFPEAK_ORIGIN: 'http://attacker.example' } }),
    (err) => err instanceof ExecutorError && err.exitCode === 1,
  );
});

test('off-peak client: settle returns settled and the settle time; the ticket id is URL-encoded', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const { ticketId } = await client.take('offpeak-task-4');
  const out = await client.settle(ticketId);
  assert.equal(out.state, 'settled');
  assert.equal(typeof out.settledAt, 'number');
  await client.settle('a/b');
  assert.equal(m.requests.at(-1).path, '/api/v1/off-peak/ticket/a%2Fb/settle');
});

test('off-peak client: taking a ticket for the same task again invalidates the old ticket', async () => {
  const m = await mock({ readyDelayMs: 60000 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const first = await client.take('offpeak-task-5');
  const second = await client.take('offpeak-task-5');
  const out = await client.status([first.ticketId, second.ticketId]);
  assert.deepEqual(out.tickets.map((t) => t.state), ['expired', 'queued']);
});

test('off-peak client: every request carries the Bearer JWT and the Coding Plan key, and ones with a body carry content-type', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  await client.availability();
  const { ticketId } = await client.take('offpeak-task-6');
  await client.status([ticketId]);
  await client.settle(ticketId);
  assert.equal(m.requests.length, 4);
  assert.ok(m.requests.every((r) => r.authOk), 'some request did not carry the right auth headers');
  assert.deepEqual(m.requests.map((r) => r.hasContentType), [false, true, true, false]);
});

test('off-peak client: with no origin given, ZCODE_EXECUTOR_OFFPEAK_ORIGIN is used', async () => {
  const m = await mock();
  const client = createOffPeakClient({ auth: AUTH, env: { ZCODE_EXECUTOR_OFFPEAK_ORIGIN: m.origin } });
  assert.deepEqual(await client.availability(), { canTakeNumber: true });
  assert.equal(m.requests.length, 1);
});

// ---------- Error classification ----------

test('off-peak client: the server cannot be reached → unavailable', async () => {
  const m = await mock();
  await m.close();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.kind, 'unavailable');
  assert.equal(err.details.step, 'take');
  assert.match(err.message, /take failed/);
});

test('off-peak client: the server times out without answering → unavailable', async () => {
  const m = await mock({ failRoute: { status: { delayMs: 500 } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH, timeoutMs: 50 });
  const err = await rejection(client.status(['1']));
  assert.equal(err.details.kind, 'unavailable');
  assert.match(err.message, /status check failed/);
  assert.match(err.message, /timed out/);
});

test('off-peak client: HTTP 5xx → unavailable, with the HTTP status and logid', async () => {
  const m = await mock({ failRoute: { settle: { status: 502, body: { code: 2001, msg: 'bad gateway', logid: 'log-502' } } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.settle('t-1'));
  assert.equal(err.details.kind, 'unavailable');
  assert.equal(err.details.httpStatus, 502);
  assert.equal(err.details.logid, 'log-502');
  assert.match(err.message, /settle failed/);
});

test('off-peak client: business code 3101 → not-applicable, saying a Coding Plan subscription is required', async () => {
  const m = await mock({ eligible: false });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.kind, 'not-applicable');
  assert.equal(err.details.bizCode, 3101);
  assert.match(err.message, /Coding Plan/);
});

test('off-peak client: business code 3103 → quota, with nextTakeAt (a millisecond timestamp)', async () => {
  const m = await mock({ quotaExhaustedCount: 1 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.kind, 'quota');
  assert.equal(err.details.bizCode, 3103);
  assert.equal(typeof err.details.nextTakeAt, 'number');
  assert.ok(err.details.nextTakeAt > Date.now());
});

test('off-peak client: a 3103 next_take_at at the top level is accepted too', async () => {
  const m = await mock({ failRoute: { take: { status: 429, body: { code: 3103, msg: 'limit', next_take_at: 1790000000000 } } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.nextTakeAt, 1790000000000);
});

test('off-peak client: a 3103 next_take_at that looks like a second-level timestamp is converted to milliseconds', async () => {
  const m = await mock({ failRoute: { take: { status: 429, body: { code: 3103, msg: 'limit', data: { next_take_at: 1790000000 } } } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.nextTakeAt, 1790000000000);
});

test('off-peak client: HTTP 429 (not 3103) → unavailable, the same as any other business code or plain text', async () => {
  for (const body of ['Too Many Requests', { code: 1302, msg: 'rate limited' }]) {
    const m = await mock({ failRoute: { take: { status: 429, body } } });
    const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
    const err = await rejection(client.take('offpeak-task-x'));
    assert.equal(err.details.kind, 'unavailable', JSON.stringify(body));
    assert.equal(err.details.httpStatus, 429);
  }
});

test('off-peak client: a server-requested redirect is not followed → changed, and the other end receives no request at all', async () => {
  const other = await mock();
  const m = await mock({
    failRoute: { availability: { status: 302, headers: { location: `${other.origin}/api/v1/off-peak/ticket/availability` }, body: '' } },
  });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.availability());
  assert.equal(err.details.kind, 'changed');
  assert.equal(err.details.httpStatus, 302);
  assert.equal(other.requests.length, 0);
});

test('off-peak client: a non-string server msg stays out of the error message', async () => {
  const m = await mock({ failRoute: { take: { status: 200, body: { code: 3999, msg: { detail: 'nested-detail' }, logid: 'log-obj' } } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.message.includes('object Object'), false);
  assert.equal(err.message.includes('nested-detail'), false);
  assert.match(err.message, /log-obj/);
});

// ---------- The mock server itself (later runner tests depend on these behaviors) ----------

test('mock off-peak server: the ready deadline is computed from the take time, expiring even when nobody checks by then', async () => {
  // ready after 20 ms, deadline at 50 ms; the first status check happens after 100 ms, so it should
  // already be expired (instead of counting from "ready when checked")
  const m = await mock({ readyDelayMs: 20, readyTtlMs: 30 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const taken = await client.take('offpeak-task-ttl');
  await new Promise((r) => setTimeout(r, 100));
  const out = await client.status([taken.ticketId]);
  assert.equal(out.tickets[0].state, 'expired');
});

test('mock off-peak server: running longer than activeMs counts as expired', async () => {
  const m = await mock({ readyDelayMs: 0, activeMs: 30 });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const { ticketId } = await client.take('offpeak-task-active');
  assert.equal(m.activate(ticketId), true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await client.status([ticketId])).tickets[0].state, 'expired');
});

test('mock off-peak server: a failRoute times value fails only the first N attempts, then recovers', async () => {
  const m = await mock({ failRoute: { settle: { status: 500, times: 2 } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  await rejection(client.settle('t-1'));
  await rejection(client.settle('t-1'));
  assert.equal((await client.settle('t-1')).state, 'settled');
});

test('mock off-peak server: the failure behavior of a route can be set and cleared while running', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  await client.take('offpeak-task-7');
  m.setFailRoute('take', { status: 429, body: { code: 3103, msg: 'limit', data: { next_take_at: Date.now() + 1000 } } });
  const err = await rejection(client.take('offpeak-task-7'));
  assert.equal(err.details.kind, 'quota');
  m.setFailRoute('take', null);
  assert.equal((await client.take('offpeak-task-7')).state, 'queued');
});

test('off-peak client: an invalid JWT (HTTP 401) → not-applicable, telling the user to log in again in the ZCode App', async () => {
  const m = await mock();
  const client = createOffPeakClient({ origin: m.origin, auth: { jwt: 'another-stale-jwt-value', planKey: PLAN_KEY } });
  const err = await rejection(client.availability());
  assert.equal(err.details.kind, 'not-applicable');
  assert.equal(err.details.httpStatus, 401);
  assert.match(err.message, /log in again/);
  assert.match(err.message, /availability check failed/);
});

test('off-peak client: HTTP 404 → changed, suggesting doctor --offpeak', async () => {
  const m = await mock({ failRoute: { availability: { status: 404 } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.availability());
  assert.equal(err.details.kind, 'changed');
  assert.equal(err.details.httpStatus, 404);
  assert.match(err.message, /zcode-executor doctor --offpeak/);
});

test('off-peak client: an unseen business code → changed, with the words from the server, the business code and the logid', async () => {
  const m = await mock({ failRoute: { take: { status: 200, body: { code: 3999, msg: 'something new', logid: 'log-3999' } } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.kind, 'changed');
  assert.equal(err.details.bizCode, 3999);
  assert.equal(err.details.logid, 'log-3999');
  assert.match(err.message, /something new/);
  assert.match(err.message, /doctor --offpeak/);
});

test('off-peak client: a wrong response shape → changed', async () => {
  const cases = {
    availability: { code: 0, msg: 'success', data: { can_take_number: 'yes' } },
    take: { code: 0, msg: 'success', data: { ticket_id: 123, state: 'queued' } },
    status: { code: 0, msg: 'success', data: { tickets: 'none' } },
    settle: { code: 0, msg: 'success', data: null },
  };
  for (const [route, body] of Object.entries(cases)) {
    const m = await mock({ failRoute: { [route]: { status: 200, body } } });
    const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
    const call = { availability: () => client.availability(), take: () => client.take('x'), status: () => client.status(['1']), settle: () => client.settle('1') }[route];
    const err = await rejection(call());
    assert.equal(err.details.kind, 'changed', route);
    assert.equal(err.details.step, route);
  }
});

test('off-peak client: a response that is not JSON → changed', async () => {
  const m = await mock({ failRoute: { availability: { status: 200, body: '<html>maintenance</html>' } } });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.availability());
  assert.equal(err.details.kind, 'changed');
});

test('off-peak client: even when the server echoes credentials in its own words, none can be found in the error', async () => {
  const m = await mock({
    failRoute: { take: { status: 200, body: { code: 3999, msg: `bad header Bearer ${JWT} key ${PLAN_KEY}`, logid: 'log-echo' } } },
  });
  const client = createOffPeakClient({ origin: m.origin, auth: AUTH });
  const err = await rejection(client.take('offpeak-task-x'));
  assert.equal(err.details.kind, 'changed');
});
