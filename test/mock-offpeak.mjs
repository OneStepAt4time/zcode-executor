// This file provides: an off-peak server for tests (node:http), replicating zcode.z.ai `/api/v1/off-peak`
// ticket taking, position polling, settle, and eligibility checks.
// Not provided: off-peak model requests (`/anthropic/v1/messages`, turns are simulated by mock-appserver);
// any real network.
// Who talks to it: the lib/offpeak.mjs client (tests point origin or ZCODE_EXECUTOR_OFFPEAK_ORIGIN at it).
//
// The state machine follows the dev mock gateway bundled with ZCode App 3.14.1 (the mock gateway of the
// app.asar host process), with response shapes and business codes cross-checked against the real app
// (verified.md "off-peak task probe", 2026-09-27):
// - After taking a ticket the state is queued; past readyDelayMs it becomes ready. Deadlines advance with time
//   like the real app, regardless of whether anyone polls:
//   ready_deadline = taken time + readyDelayMs + readyTtlMs (about queued_at + 310 s on the real app); if the
//   turn has not started by then → expired;
//   active_deadline = start time + activeMs (exactly 3 hours on the real app); past it → expired.
//   After settle the state is settled (on the real app, settling an expired ticket still returns 200 with state
//   unchanged as expired); an unknown ticket id shows up as not_found in status.
//   Taking a ticket again for the same task_id voids the old one (expired).
// - Settling a nonexistent ticket returns 200 with state settled: follows the App mock gateway, unverified on the real app.
// - Success is wrapped as {code:0, msg:'success', data, logid}; failures as {code, msg, logid}: missing params
//   400/3000, quota exhausted 429/3103 with data.next_take_at (App mock gateway), not eligible 3101 (the real
//   HTTP status was never observed; 400 is used here).
// - Missing or mismatched auth headers authorization: Bearer <jwt> or x-coding-plan-api-key → 401.
// The request log stores only method, path, body, and the boolean of whether auth was right; never the raw credentials.
//
// Failure injection usage (route names: availability / take / status / settle):
//   startMockOffPeak({ failRoute: { settle: { status: 500, times: 3 } } })   // first 3 settles return 500, then normal
//   startMockOffPeak({ failRoute: { status: { delayMs: 500 } } })            // status polls wait 500 ms before answering normally (tests timeouts)
//   startMockOffPeak({ failRoute: { take: { status: 302, headers: { location: '…' }, body: '' } } })
//   mock.setFailRoute('take', { status: 429, body: { code: 3103, msg: 'limit' } })  // swap in while running
//   mock.setFailRoute('take', null)                                           // remove again, back to normal
//   { status: { status: 200, body: (req) => ({ code: 0, data: … }) } }          // body as a function: compute the response from the request body
//   mock.setJwt('new JWT')   // from then on only the new JWT is accepted, the old one gets 401 (simulates the user
//                           // re-logging-in in the App, voiding the old JWT;
//                           // 401 = JWT invalid comes from SPEC-offpeak F's classification; whether a re-login voids the old
//                           // JWT immediately on the real app is unverified)
import http from 'node:http';

const PREFIX = '/api/v1/off-peak';

/**
 * Starts a mock off-peak server.
 * @param {object} [options]
 * @param {string} [options.jwt] expected JWT (the part after Bearer)
 * @param {string} [options.planKey] expected x-coding-plan-api-key
 * @param {boolean} [options.eligible=true] false → taking a ticket returns 3101
 * @param {number} [options.quotaExhaustedCount=0] the first N ticket takes return 3103
 * @param {number} [options.readyDelayMs=50] time from queued → ready
 * @param {number} [options.readyTtlMs=300000] how long ready may sit unstarted before expired (about 5 minutes on the real app)
 * @param {number} [options.activeMs=10800000] longest active duration (3 hours on the real app)
 * @param {number} [options.nextPollS=1] next_poll_after returned to the client (seconds)
 * @param {object} [options.failRoute] force behavior per route (availability / take / status / settle):
 *   { status?, body?, headers?, delayMs?, times? } — delayMs waits before answering; when status is given the route
 *   answers with that HTTP status, those headers and that body (a string body goes out verbatim, an object as JSON;
 *   default {code:status, msg:'forced failure'});
 *   when times is given it applies only to the first N requests, after which the route returns to normal; body may
 *   also be a function (request body) => response body.
 * @returns {Promise<{origin: string, requests: object[], activate: (ticketId: string) => boolean,
 *   setFailRoute: (route: string, behavior: object|null) => void, setJwt: (jwt: string) => void, close: () => Promise<void>}>}
 */
export async function startMockOffPeak({
  jwt = 'mock-offpeak-jwt-value',
  planKey = 'mock-offpeak-plan-key',
  eligible = true,
  quotaExhaustedCount = 0,
  readyDelayMs = 50,
  readyTtlMs = 300000,
  activeMs = 3 * 60 * 60 * 1000,
  nextPollS = 1,
  failRoute: initialFailRoute = {},
} = {}) {
  // copy entry by entry: the times counters and setFailRoute must not mutate the caller's object
  const failRoute = Object.fromEntries(Object.entries(initialFailRoute).map(([k, v]) => [k, { ...v }]));
  let expectedJwt = jwt; // swappable via setJwt
  const tickets = new Map(); // ticketId → { ticketId, taskId, state, takenAt, seq, readyDeadline?, activeDeadline? }
  const byTask = new Map(); // taskId → latest ticketId
  const requests = [];
  let quotaLeft = quotaExhaustedCount;
  let seq = 0;
  let logSeq = 0;

  // advance state by clock; both polling and settle advance once first (the App mock gateway's advance)
  function advance(t, now) {
    if (t.state === 'queued' && now - t.takenAt >= readyDelayMs) {
      t.state = 'ready';
      t.readyDeadline = t.takenAt + readyDelayMs + readyTtlMs;
    }
    if (t.state === 'ready' && t.readyDeadline !== undefined && now > t.readyDeadline) t.state = 'expired';
    if (t.state === 'active' && t.activeDeadline !== undefined && now > t.activeDeadline) t.state = 'expired';
  }
  function positionOf(t) {
    let ahead = 0;
    for (const other of tickets.values()) if (other.state === 'queued' && other.seq < t.seq) ahead += 1;
    return ahead + 1;
  }

  function send(res, status, payload, headers = {}) {
    const logid = `mock-log-${++logSeq}`;
    const body = typeof payload === 'string' ? payload : JSON.stringify({ logid, ...payload }); // a logid specified by failRoute wins
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body);
  }
  const ok = (res, data) => send(res, 200, { code: 0, msg: 'success', data });

  function routeOf(method, route) {
    if (method === 'GET' && route === '/ticket/availability') return 'availability';
    if (method === 'POST' && route === '/ticket') return 'take';
    if (method === 'POST' && route === '/ticket/status') return 'status';
    if (method === 'POST' && /^\/ticket\/[^/]+\/settle$/.test(route)) return 'settle';
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const url = new URL(req.url, 'http://mock');
    const authOk = req.headers.authorization === `Bearer ${expectedJwt}` && req.headers['x-coding-plan-api-key'] === planKey;
    requests.push({
      method: req.method,
      path: url.pathname,
      body,
      authOk,
      hasContentType: req.headers['content-type'] === 'application/json',
    });

    if (!url.pathname.startsWith(PREFIX)) return send(res, 404, { code: 404, msg: 'not found' });
    const route = url.pathname.slice(PREFIX.length);
    const name = routeOf(req.method, route);
    if (!name) return send(res, 404, { code: 404, msg: 'not found' });

    const forced = failRoute[name];
    if (forced?.times !== undefined && --forced.times <= 0) delete failRoute[name]; // this was the last one
    if (forced?.delayMs) await new Promise((r) => setTimeout(r, forced.delayMs));
    if (res.destroyed) return; // the client already timed out and left
    if (forced?.status) {
      const payload = typeof forced.body === 'function' ? forced.body(body) : forced.body;
      return send(res, forced.status, payload ?? { code: forced.status, msg: 'forced failure' }, forced.headers);
    }

    if (!authOk) return send(res, 401, { code: 401, msg: 'unauthorized' });
    const now = Date.now();

    if (name === 'availability') {
      if (!eligible) return send(res, 400, { code: 3101, msg: 'off-peak not eligible' });
      return ok(res, quotaLeft > 0 ? { can_take_number: false, next_take_at: now + 60000 } : { can_take_number: true });
    }

    if (name === 'take') {
      const taskId = body?.task_id;
      if (typeof taskId !== 'string' || !taskId) return send(res, 400, { code: 3000, msg: 'task_id required' });
      if (!eligible) return send(res, 400, { code: 3101, msg: 'off-peak not eligible' });
      if (quotaLeft > 0) {
        quotaLeft -= 1;
        return send(res, 429, { code: 3103, msg: 'free tier limit reached', data: { next_take_at: now + 60000 } });
      }
      const old = tickets.get(byTask.get(taskId));
      if (old && ['queued', 'ready', 'active'].includes(old.state)) old.state = 'expired';
      const t = { ticketId: `mock-ticket-${++seq}`, taskId, state: 'queued', takenAt: now, seq };
      advance(t, now);
      tickets.set(t.ticketId, t);
      byTask.set(taskId, t.ticketId);
      return ok(res, {
        ticket_id: t.ticketId,
        task_id: taskId,
        state: t.state,
        accepted: true,
        position: t.state === 'queued' ? positionOf(t) : null,
        next_poll_after: nextPollS,
        queued_at: now,
        ...(t.readyDeadline ? { ready_deadline: t.readyDeadline } : {}),
      });
    }

    if (name === 'status') {
      if (!Array.isArray(body?.ticket_ids)) return send(res, 400, { code: 3000, msg: 'ticket_ids required' });
      const list = body.ticket_ids.slice(0, 100).map((id) => {
        const t = tickets.get(id);
        if (!t) return { ticket_id: id, state: 'not_found' };
        advance(t, now);
        return {
          ticket_id: t.ticketId,
          task_id: t.taskId,
          state: t.state,
          position: t.state === 'queued' ? positionOf(t) : null,
          ...(t.readyDeadline ? { ready_deadline: t.readyDeadline } : {}),
          ...(t.activeDeadline ? { active_deadline: t.activeDeadline } : {}),
        };
      });
      return ok(res, { next_poll_after: nextPollS, tickets: list });
    }

    // settle route
    const ticketId = decodeURIComponent(route.split('/')[2]);
    const t = tickets.get(ticketId);
    if (t) {
      advance(t, now);
      if (t.state !== 'expired') t.state = 'settled';
    }
    return ok(res, { ticket_id: ticketId, state: t?.state ?? 'settled', settled_at: now });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    /** Simulates a turn starting: a ready ticket becomes active and gets an active_deadline; non-ready returns false. */
    activate(ticketId) {
      const t = tickets.get(ticketId);
      if (!t) return false;
      const now = Date.now();
      advance(t, now);
      if (t.state !== 'ready') return false;
      t.state = 'active';
      t.activeDeadline = now + activeMs;
      return true;
    },
    /** Sets or replaces one route's failure behavior while running (same shape as one options.failRoute entry); null removes it. */
    setFailRoute(route, behavior) {
      if (behavior) failRoute[route] = { ...behavior };
      else delete failRoute[route];
    },
    /** From then on only this JWT is accepted (the old one gets 401). */
    setJwt(value) {
      expectedJwt = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
