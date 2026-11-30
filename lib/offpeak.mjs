// This file is responsible for: the off-peak server client (workflow layer, decisions D20) — the
// four requests to `<origin>/api/v1/off-peak` (eligibility check, take a ticket, check queue
// position, settle), response shape validation, and classifying failures into four kinds
// (unavailable / not-applicable / quota / changed).
// Not responsible for: where credentials come from (readOffPeakAuth in lib/credentials.mjs), the
// polling rhythm while waiting for a ticket and re-taking tickets (the runner's off-peak part),
// the off-peak turn itself (it goes through the app-server's official off-peak provider, protocol
// layer), or printing beyond exit codes.
// Counterparts: global fetch (injectable), lib/errors.mjs, lib/scrub.mjs (scrubs credentials by value).
//
// Live-system facts (verified.md "off-peak task probe", 2026-09-27, App 3.14.1): production origin
// https://zcode.z.ai; headers authorization: Bearer <JWT> + x-coding-plan-api-key; success returns
// {code:0, msg, data, logid}; 3101 no eligibility, 3103 quota used up (with next_take_at, in
// milliseconds); settling an expired ticket still returns 200 with state unchanged as expired.
//
// Security boundary (RULES §8, D20): the JWT and key go only into request headers; server phrases
// in error messages/details and raw network errors are scrubbed of those two values before use.
import { ExecutorError } from './errors.mjs';
import { scrubValues } from './scrub.mjs';

const DEFAULT_ORIGIN = 'https://zcode.z.ai';
const API_PREFIX = '/api/v1/off-peak';
const DEFAULT_POLL_MS = 60000;
const MIN_POLL_MS = 1000; // don't let polling become a busy loop when the server returns 0 or a negative
const MAX_STATUS_IDS = 100; // the App client likewise allows at most 100 (batchStatus)
const DOCTOR_HINT = 'the off-peak API may have changed; run zcode-executor doctor --offpeak to check';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const LOCAL_TIME = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Human-facing local time, Chinese 24-hour clock down to the minute (e.g. 2026/9/29 00:00). The off-peak next-take time and deadline both use it. */
export function formatLocalTime(ms) {
  return LOCAL_TIME.format(new Date(ms));
}

/** Human-facing step names; details.step uses the English method names. */
const STEP_NAMES = { availability: 'availability check', take: 'take', status: 'status check', settle: 'settle' };

/**
 * origin accepts only https, or http on a local loopback address (the tests' mock): the headers
 * carry the JWT and key, so a single environment variable must not be able to send them to an
 * arbitrary plaintext address.
 */
function checkOrigin(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ExecutorError(`the off-peak service address is not a valid URL: ${raw}. It should be an https address or http on a loopback address; check ZCODE_EXECUTOR_OFFPEAK_ORIGIN`, 1);
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    return url.origin;
  }
  throw new ExecutorError(
    `the off-peak service address must be https, or http on a loopback address (127.0.0.1, localhost, [::1]); it is ${url.origin}: the headers carry login credentials and must not be sent elsewhere in plaintext. Check ZCODE_EXECUTOR_OFFPEAK_ORIGIN`,
    1,
  );
}

/** Normalize server timestamps to milliseconds: values below 1e12 are treated as seconds (decisions D27). */
function toMs(v) {
  if (typeof v !== 'number') return undefined;
  return v < 1e12 ? v * 1000 : v;
}

/**
 * Build an off-peak server client. The readyDeadline, activeDeadline, nextTakeAt, and settledAt
 * times in the return values are millisecond timestamps (Unix epoch); nextPollMs is a millisecond
 * interval.
 * @param {object} options
 * @param {string} [options.origin] defaults to env.ZCODE_EXECUTOR_OFFPEAK_ORIGIN, then
 *   https://zcode.z.ai; must be https or loopback http, otherwise throws ExecutorError (exit code 1)
 * @param {{jwt: string, planKey: string}} options.auth the result of readOffPeakAuth
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs=10000] per-request timeout
 * @param {object} [options.env]
 */
export function createOffPeakClient({ origin, auth, fetchImpl = fetch, timeoutMs = 10000, env = process.env }) {
  const base = checkOrigin(origin || env.ZCODE_EXECUTOR_OFFPEAK_ORIGIN || DEFAULT_ORIGIN) + API_PREFIX;
  const secrets = [auth.jwt, auth.planKey];
  const scrub = (text) => scrubValues(String(text ?? ''), secrets);

  function fail(step, kind, reason, extra = {}) {
    const notes = [];
    if (extra.serverMsg) notes.push(`server: ${scrub(extra.serverMsg)}`);
    if (extra.logid) notes.push(`logid ${scrub(extra.logid)}`);
    const suffix = notes.length ? ` (${notes.join('; ')})` : '';
    const hint = kind === 'changed' ? `. ${DOCTOR_HINT}` : '';
    // Exit code 2: a failed take is an unmet precondition in send (SPEC-offpeak A.2)
    return new ExecutorError(`off-peak ${STEP_NAMES[step]} failed: ${reason}${suffix}${hint}`, 2, {
      kind,
      step,
      bizCode: extra.bizCode,
      httpStatus: extra.httpStatus,
      logid: extra.logid === undefined ? undefined : scrub(extra.logid),
      ...(extra.nextTakeAt !== undefined ? { nextTakeAt: extra.nextTakeAt } : {}),
    });
  }

  /** Send one request, returning data when code is 0; otherwise throw ExecutorError per the classification rules. */
  async function request(step, method, route, body) {
    const headers = { authorization: `Bearer ${auth.jwt}`, 'x-coding-plan-api-key': auth.planKey };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text;
    try {
      res = await fetchImpl(base + route, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // No redirect following: following across origins would carry x-coding-plan-api-key to another host
        redirect: 'manual',
        signal: controller.signal,
      });
      text = await res.text();
    } catch (err) {
      const reason = controller.signal.aborted
        ? `request timed out (${timeoutMs} ms)`
        : `cannot reach the off-peak service (${scrub(err?.cause?.message ?? err?.message)})`;
      throw fail(step, 'unavailable', `${reason}; retry later`);
    } finally {
      clearTimeout(timer);
    }

    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined; // not JSON: classified below by HTTP status or "unexpected shape"
    }
    const envelope = json !== null && typeof json === 'object' && !Array.isArray(json) ? json : {};
    const bizCode = typeof envelope.code === 'number' ? envelope.code : undefined;
    const info = {
      bizCode,
      httpStatus: res.status,
      logid: typeof envelope.logid === 'string' ? envelope.logid : undefined,
      // accept strings only: a non-string phrase in a message would be [object Object] or dump the whole structure
      serverMsg: [envelope.msg, envelope.message].find((m) => typeof m === 'string'),
    };

    if (res.status >= 300 && res.status < 400) {
      throw fail(step, 'changed', `the server requested a redirect (HTTP ${res.status}); not followed to avoid carrying the credentials elsewhere`, info);
    }
    // Business code takes precedence over HTTP status: live systems pair 3103 with 429; the HTTP status of 3101 has never been observed
    if (bizCode === 3101) throw fail(step, 'not-applicable', 'this account has no off-peak eligibility (a Coding Plan subscription is required)', info);
    if (bizCode === 3103) {
      const nextTakeAt = toMs(envelope.data?.next_take_at ?? envelope.next_take_at);
      const when = nextTakeAt === undefined ? 'later' : formatLocalTime(nextTakeAt);
      throw fail(step, 'quota', `the off-peak quota is used up; the next take is possible after ${when}`, { ...info, nextTakeAt });
    }
    if (res.status >= 500 || res.status === 429) {
      throw fail(step, 'unavailable', `the off-peak service is temporarily unavailable (HTTP ${res.status}); retry later`, info);
    }
    if (res.status === 401 || res.status === 403) {
      throw fail(step, 'not-applicable', `authentication rejected (HTTP ${res.status}): the ZCode login credentials have expired; log in again in the ZCode App`, info);
    }
    if (res.status === 404) throw fail(step, 'changed', 'the endpoint does not exist (HTTP 404)', info);
    if (json === undefined || bizCode === undefined) throw fail(step, 'changed', `the response is not the agreed {code, data} shape, HTTP ${res.status}`, info);
    if (bizCode !== 0) throw fail(step, 'changed', `the server returned an unseen business code ${bizCode}, HTTP ${res.status}`, info);
    if (!res.ok) throw fail(step, 'changed', `the business code is 0 but the HTTP status is ${res.status}`, info);
    return { data: envelope.data, info };
  }

  const shapeError = (step, what, info) => fail(step, 'changed', `unexpected response shape: ${what}`, info);
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const pollMs = (s) => (typeof s === 'number' ? Math.max(MIN_POLL_MS, s * 1000) : DEFAULT_POLL_MS);
  const optional = (name, v) => (v === undefined || v === null ? {} : { [name]: v });

  return {
    /** GET /ticket/availability → { canTakeNumber, nextTakeAt? (millisecond timestamp) } */
    async availability() {
      const { data, info } = await request('availability', 'GET', '/ticket/availability');
      if (!isObject(data) || typeof data.can_take_number !== 'boolean') {
        throw shapeError('availability', 'data.can_take_number should be a boolean', info);
      }
      return { canTakeNumber: data.can_take_number, ...optional('nextTakeAt', toMs(data.next_take_at)) };
    },

    /** POST /ticket {task_id} → { ticketId, state, position, nextPollMs, readyDeadline? (millisecond timestamp) } */
    async take(offPeakId) {
      const { data, info } = await request('take', 'POST', '/ticket', { task_id: offPeakId });
      if (!isObject(data) || typeof data.ticket_id !== 'string' || typeof data.state !== 'string') {
        throw shapeError('take', 'data.ticket_id and data.state should be strings', info);
      }
      return {
        ticketId: data.ticket_id,
        state: data.state,
        position: data.position ?? null,
        nextPollMs: pollMs(data.next_poll_after),
        ...optional('readyDeadline', data.ready_deadline),
      };
    },

    /**
     * POST /ticket/status {ticket_ids} → { nextPollMs, logid?, tickets: [{ ticketId, state, position, readyDeadline?, activeDeadline? }] }
     * (both deadlines are millisecond timestamps; logid is the server's for this response and is
     * attached when doctor reports "status mismatch"). At most 100 tickets per call; more than that
     * is a caller misuse and throws ExecutorError (exit code 1).
     */
    async status(ticketIds) {
      if (ticketIds.length > MAX_STATUS_IDS) {
        throw new ExecutorError(`an off-peak status check takes at most ${MAX_STATUS_IDS} tickets at once, got ${ticketIds.length}: query in batches`, 1, { step: 'status' });
      }
      const { data, info } = await request('status', 'POST', '/ticket/status', { ticket_ids: ticketIds });
      const list = data?.tickets;
      if (!isObject(data) || !Array.isArray(list) || !list.every((t) => isObject(t) && typeof t.ticket_id === 'string' && typeof t.state === 'string')) {
        throw shapeError('status', 'data.tickets should be an array of {ticket_id, state}', info);
      }
      return {
        nextPollMs: pollMs(data.next_poll_after),
        ...optional('logid', info.logid === undefined ? undefined : scrub(info.logid)),
        tickets: list.map((t) => ({
          ticketId: t.ticket_id,
          state: t.state,
          position: t.position ?? null,
          ...optional('readyDeadline', t.ready_deadline),
          ...optional('activeDeadline', t.active_deadline),
        })),
      };
    },

    /** POST /ticket/<id>/settle → { state, settledAt? (millisecond timestamp) } */
    async settle(ticketId) {
      const { data, info } = await request('settle', 'POST', `/ticket/${encodeURIComponent(ticketId)}/settle`);
      if (!isObject(data) || typeof data.state !== 'string') throw shapeError('settle', 'data.state should be a string', info);
      return { state: data.state, ...optional('settledAt', data.settled_at) };
    },
  };
}
