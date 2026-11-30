// This file is responsible for: the runner's off-peak part (SPEC-offpeak B, C, decisions D20) —
// createOffPeakRunner: waiting for the ticket to become ready, retaking lost tickets
// (SPEC-offpeak C), pushing the authorization and assembling the send extra parameters (first run or
// resume), and settling tickets with settle retries.
// Not responsible: taking the ticket and reading/writing offpeak.json for send --offpeak
// (lib/offpeak-send.mjs), the rest of the runner's life (lib/run.mjs calls into here in a few
// places), the off-peak server requests themselves (lib/offpeak.mjs), the shapes of the
// authorization config and send parameters (protocol layer, lib/offpeak-provider.mjs), or
// credential decryption (lib/credentials.mjs). caffeinate sleep prevention and cancel while queued
// live here (the wait loop watches the stop/cancel marks); cancel when no runner is running belongs
// to lib/offpeak-send.mjs.
// Counterparts: lib/run.mjs (caller), lib/offpeak-send.mjs, lib/credentials.mjs, lib/offpeak.mjs,
// lib/offpeak-provider.mjs, lib/queue.mjs, lib/runs.mjs, lib/registry.mjs, lib/tiers.mjs.
//
// Security boundary (RULES §8, D20): the JWT and plan key go only into memory, request headers,
// JSON-RPC parameters, and the secrets scrub list (createOffPeakRunner().secrets() is handed to
// AppServerClient.spawn and attachSession); never into offpeak.json, events, or error text.
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { writeJsonAtomic } from './config.mjs';
import { readOffPeakAuth } from './credentials.mjs';
import { buildOffPeakAccountConfig, buildOffPeakSendParams, builtinRevision } from './offpeak-provider.mjs';
import { builtinPathFor, MAX_TICKETS, queuedOffPeakIds, readOffPeak, requestWithAuth, writeOffPeak } from './offpeak-send.mjs';
import { nextQueueFile } from './queue.mjs';
import { appendEvent, readJsonOrNull, removeFileIfExists, runsDirOf, writeEndedLast } from './runs.mjs';
import { updateSession } from './registry.mjs';
import { reasoningLevelFor } from './tiers.mjs';

const DEFAULT_POLL_CAP_MS = 60000; // polling interval cap (SPEC-offpeak B.1); tests shorten it via ZCODE_EXECUTOR_OFFPEAK_POLL_MS
// How long the status check may keep returning "temporarily unavailable" while waiting before
// giving up; tests shorten it via ZCODE_EXECUTOR_OFFPEAK_STATUS_GIVEUP_MS
const DEFAULT_STATUS_GIVEUP_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
// A turn failing with these error codes = the ticket expired or is invalid, so retake
// (verified.md "off-peak task probe" error-code row: 3102/3001 ticket expired; 3104 ticket invalid)
const TICKET_LOST_CODES = new Set(['3102', '3104', '3001']);
const SETTLE_RETRIES = 3; // settle failure backoff retries (SPEC-offpeak B.4), at 1, 2, 4 second intervals
// Starting interval for settle retries, doubled each time; tests shorten it via ZCODE_EXECUTOR_OFFPEAK_SETTLE_RETRY_MS
const DEFAULT_SETTLE_RETRY_MS = 1000;
// How long a ticket may run once started (D20; the mock mirrors live behavior: active for exactly 3
// hours), used to estimate offpeak.json's activeDeadline
const ACTIVE_MAX_MS = 3 * 60 * 60 * 1000;
const STOP_CHECK_MS = 200; // between two polls while queued, how often to glance at cancel: even when the server says wait 60 seconds, cancel must take effect immediately
// Resume prompt: copied verbatim from the App, not a single word changed (verified.md "off-peak task probe" error-code row)
const RESUME_PROMPT = 'Continue the previous task from where it left off. The run was interrupted (app restart or execution window expired). '
  + 'Do not start over; review what has already been done and complete the remaining work.';

const now = () => new Date().toISOString();
const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

/**
 * The runner's off-peak part (SPEC-offpeak B, C). One per runner; as soon as an off-peak item
 * appears in the queue the credentials are read once, and from then on this runner's connections
 * put the JWT and plan key into secrets (including the new JWT swapped in after a 401, see call).
 * Normal queue items never go through any method here.
 * When a ticket is lost (expired / not_found before ready, or the turn fails with 3102 / 3104 /
 * 3001), retake with the same offPeakId — at most MAX_TICKETS tickets per dispatch.
 * Tickets used up, a refused retake, a failed status check, or a failed authorization push all end
 * this dispatch as failed: write last.json, executor.result, the registry's lastOutcome, delete the
 * queue item, then settle the current ticket.
 */
export function createOffPeakRunner({ home, sessionId, env = process.env }) {
  const dir = runsDirOf(home, sessionId);
  const eventsPath = path.join(dir, 'events.jsonl');
  const pollCapMs = Number(env.ZCODE_EXECUTOR_OFFPEAK_POLL_MS) || DEFAULT_POLL_CAP_MS;
  const giveUpMs = Number(env.ZCODE_EXECUTOR_OFFPEAK_STATUS_GIVEUP_MS) || DEFAULT_STATUS_GIVEUP_MS;
  const settleRetryMs = Number(env.ZCODE_EXECUTOR_OFFPEAK_SETTLE_RETRY_MS) || DEFAULT_SETTLE_RETRY_MS;
  let auth = null;
  const seenSecrets = new Set(); // every JWT and plan key seen: after a 401 swaps in a new JWT, the old one is still scrubbed
  let readyFile = null; // the queue file awaitReady let through; the inner loop only runs that one
  let resume = false; // whether the item let through should send the resume prompt (ticket already active, or this dispatch has run before)
  const failedSettles = new Set(); // tickets that failed to settle in this runner: no more whole-round backoff retries for them
  let caffeinate = null; // caffeinate child preventing Mac idle sleep during off-peak dispatch (SPEC-offpeak B.1)
  let current = null; // the off-peak queue item this runner holds without an outcome yet (noted when awaitHead takes it, cleared on dequeue); wrapUp uses it to add cancelled
  const remember = (a) => {
    if (!a.error) [a.jwt, a.planKey].forEach((v) => seenSecrets.add(v));
    return a;
  };
  const loadAuth = () => (auth ??= remember(readOffPeakAuth({ env })));
  const write = (patch) => writeOffPeak(home, sessionId, patch);
  const event = (type, extra) => appendEvent(eventsPath, { type, at: now(), ...extra });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // cancel writes the stop and cancel marks before clearing the queue: either mark showing up, or the
  // queue item already deleted, means this dispatch was stopped
  const stopRequested = (queueFile) => !existsSync(queueFile) || ['stop', 'cancel'].some((f) => existsSync(path.join(dir, f)));
  // The queued wait: glance at cancel every STOP_CHECK_MS and wake early once stopped
  async function sleepUnlessStopped(ms, queueFile) {
    for (const until = Date.now() + ms; Date.now() < until && !stopRequested(queueFile);) {
      await sleep(Math.min(STOP_CHECK_MS, until - Date.now()));
    }
  }

  /**
   * Hold caffeinate from the start of the ticket wait until the dispatch wraps up (SPEC-offpeak
   * B.1): -i only blocks idle sleep, and -w <runner pid> makes it exit on its own when the runner
   * exits (including being killed, or exiting after the turn exited), leaving no orphan. macOS only;
   * not started when ZCODE_EXECUTOR_NO_CAFFEINATE=1 (tests).
   */
  function keepAwake() {
    if (caffeinate || process.platform !== 'darwin' || env.ZCODE_EXECUTOR_NO_CAFFEINATE === '1') return;
    caffeinate = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinate.on('error', (err) => {
      process.stderr.write(`runner: caffeinate failed to start; the Mac may sleep during off-peak dispatch: ${err.message}\n`);
      caffeinate = null;
    });
    caffeinate.unref(); // do not hold the runner's exit open
  }
  const letSleep = () => {
    caffeinate?.kill();
    caffeinate = null;
  };

  /** Send one off-peak server request; on 401/403 re-read the credentials and retry once; the new credentials apply to later requests and connections (requestWithAuth). */
  async function call(fn) {
    if (loadAuth().error) throw new ExecutorError(`cannot read the off-peak credentials: ${auth.error}`, 2);
    const res = await requestWithAuth(auth, env, fn);
    auth = remember(res.auth);
    return res.result;
  }

  /**
   * Settle op's current ticket (SPEC-offpeak B.4): on failure retry with backoff at 1x, 2x, 4x
   * intervals up to retries times; if it still fails, record the ticket in offpeak.json's
   * unsettledTickets ({ticketId, error, at}) and print one stderr line; tickets that already failed
   * in this runner are not settled again.
   * On success record settledAt and executor.offpeak.settled, and remove the ticket from
   * unsettledTickets.
   */
  async function settleTicket(op, { retries = SETTLE_RETRIES } = {}) {
    if (failedSettles.has(op.ticketId)) return;
    const unsettled = () => readOffPeak(home, sessionId)?.unsettledTickets ?? [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await call((client) => client.settle(op.ticketId));
        write({ settledAt: iso(res.settledAt) ?? now(), unsettledTickets: unsettled().filter((u) => u.ticketId !== op.ticketId) });
        event('executor.offpeak.settled', { offPeakId: op.offPeakId, ticketId: op.ticketId, state: res.state });
        return;
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        if (attempt < retries) {
          await sleep(settleRetryMs * 2 ** attempt);
          continue;
        }
        failedSettles.add(op.ticketId);
        write({ unsettledTickets: [...unsettled().filter((u) => u.ticketId !== op.ticketId), { ticketId: op.ticketId, error: err.message, at: now() }] });
        process.stderr.write(`runner: off-peak ticket ${op.ticketId} settle failed: ${err.message}\n`);
        return;
      }
    }
  }

  /**
   * Dispatch endgame: settle the current ticket and close offpeak.json as done. When offpeak.json
   * belongs to a different dispatch (offPeakId mismatch), touch nothing: that ticket is not this
   * dispatch's. When the current ticket is already settled (it expired mid-run, the old ticket was
   * settled, but the retake never happened) no request is sent again, and tickets that failed to
   * settle are not retried either.
   */
  async function settle(item) {
    const op = readOffPeak(home, sessionId);
    if (!op || op.offPeakId !== item.offpeak?.offPeakId) {
      letSleep(); // this dispatch is done; the ticket is not its business and should not block sleep either
      return;
    }
    if (op.ticketId && !op.settledAt) await settleTicket(op);
    write({ phase: 'done' });
    letSleep();
  }

  /** Dequeue; for off-peak items settle the ticket afterwards (dequeue first, then settle: being killed during settling will not redispatch finished work). Normal items just dequeue. */
  async function dequeue(queueFile, item) {
    removeFileIfExists(queueFile);
    if (!item.offpeak) return;
    current = null;
    await settle(item);
  }

  // The dispatch ended without ever running (normal items come through here too: redispatch attempts used up): persisted like a normal turn (writeEndedLast), dequeue first, then settle
  async function end(queueFile, item, outcome, reason) {
    writeEndedLast(dir, { outcome, reason, text: item.text, task: item.task });
    updateSession(home, sessionId, { lastOutcome: outcome });
    await dequeue(queueFile, item);
    return false;
  }
  const fail = (queueFile, item, reason) => end(queueFile, item, 'failed', reason);

  /**
   * Retake a ticket with the same offPeakId (SPEC-offpeak C); settling the old ticket is the
   * caller's job. On success returns null: offpeak.json switches to the new ticket, ticketCount
   * increments, phase returns to queued, settledAt is cleared, and executor.offpeak.retaken is
   * recorded. Returns the failure reason when tickets are used up or the server refuses.
   */
  async function retake(item, reason) {
    const op = readOffPeak(home, sessionId);
    if (op?.offPeakId !== item.offpeak.offPeakId) {
      return `offpeak.json does not match the queued off-peak dispatch ${item.offpeak.offPeakId}; the ticket is gone. Run send --offpeak again`;
    }
    const count = op.ticketCount ?? 1;
    if (count >= MAX_TICKETS) return `all ${MAX_TICKETS} off-peak tickets were used up`;
    let ticket;
    try {
      ticket = await call((client) => client.take(op.offPeakId));
    } catch (err) {
      if (!(err instanceof ExecutorError)) throw err;
      return `failed to retake the off-peak ticket: ${err.message}`;
    }
    write({
      ticketId: ticket.ticketId,
      ticketCount: count + 1,
      phase: 'queued',
      position: ticket.position,
      readyDeadline: iso(ticket.readyDeadline),
      activeDeadline: null,
      settledAt: null,
    });
    event('executor.offpeak.retaken', { offPeakId: op.offPeakId, oldTicketId: op.ticketId, ticketId: ticket.ticketId, reason, ticketCount: count + 1 });
    return null;
  }

  /**
   * As long as an off-peak item is anywhere in the queue, read the credentials first so this
   * connection's secrets definitely carry the JWT and key.
   * When the queue head is an off-peak item, poll per nextPollMs (capped at pollCapMs) until the
   * ticket is ready, without starting the app-server meanwhile (SPEC-offpeak B.1): a temporarily
   * unavailable status check retries at the capped interval (give up after failing continuously for
   * more than giveUpMs); a changed API or not-applicable gives up immediately; an expired /
   * not_found ticket is retaken.
   * Returns true when the connection may start; false when this item already ended as failed and
   * dequeued, or was stopped by cancel, ending as cancelled with the ticket settled.
   * A ticket already active (the previous runner started it and exited midway) also counts as ready.
   */
  async function awaitHead(queueDir) {
    if (queuedOffPeakIds(queueDir).length > 0) loadAuth();
    const queueFile = nextQueueFile(queueDir);
    if (!queueFile) return false; // the queue was emptied (cancel landed just as the runner started): don't start the app-server for nothing; wrapUp handles the ending
    const item = readJsonOrNull(queueFile);
    if (item?.offPeakSteer) {
      // A steer for an off-peak turn reaching the queue head = that turn has ended (steered during
      // the settle or retake window): drop it and leave a trace,
      // instead of taking the "idle steer = normal dispatch" paid path
      removeFileIfExists(queueFile);
      event('executor.steer_failed', { text: item.text ?? '', reason: 'the off-peak turn has already ended; this steer did not get through and is not converted into a normal dispatch' });
      return false;
    }
    if (!item?.offpeak) return true;
    keepAwake();
    let op = readOffPeak(home, sessionId);
    if (!op?.ticketId || op.offPeakId !== item.offpeak.offPeakId) {
      return fail(queueFile, item, `offpeak.json does not match the queued off-peak dispatch ${item.offpeak.offPeakId}; the ticket is gone. Run send --offpeak again`);
    }
    if (auth.error) return fail(queueFile, item, `cannot read the off-peak credentials: ${auth.error}`);
    current = item;
    // Note which runner is handling this dispatch: offPeakBusy only counts it; another normal
    // dispatch's runner being alive does not mean an off-peak dispatch is holding the session
    write({ runnerPid: process.pid });
    let failingSince = null;
    for (;;) {
      // Cancel while queued (SPEC-offpeak D): stop polling, settle the current ticket (the new one
      // if a retake happened), end the dispatch as cancelled
      if (stopRequested(queueFile)) {
        event('executor.cancel', {});
        return end(queueFile, item, 'cancelled', 'stopped by cancel');
      }
      let res;
      try {
        res = await call((client) => client.status([op.ticketId]));
        failingSince = null;
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        if (err.details?.kind !== 'unavailable') return fail(queueFile, item, `the status check failed while waiting for the ticket: ${err.message}`);
        failingSince ??= Date.now();
        if (Date.now() - failingSince > giveUpMs) {
          return fail(queueFile, item, `the status check failed continuously for over ${Math.round(giveUpMs / 1000)} seconds while waiting for the ticket: ${err.message}`);
        }
        process.stderr.write(`runner: the status check temporarily failed while waiting for the ticket, retrying in ${pollCapMs} ms: ${err.message}\n`);
        await sleepUnlessStopped(pollCapMs, queueFile);
        continue;
      }
      const ticket = res.tickets.find((t) => t.ticketId === op.ticketId);
      const state = ticket?.state ?? 'not_found';
      if (state === 'ready' || state === 'active') {
        write({ phase: 'ready', position: null, readyDeadline: iso(ticket.readyDeadline) ?? op.readyDeadline, activeDeadline: iso(ticket.activeDeadline) });
        event('executor.offpeak.ready', { offPeakId: op.offPeakId, ticketId: op.ticketId });
        readyFile = queueFile;
        // The ticket is already active, or this dispatch has run before (redispatched after the
        // turn exited, or retaken after the ticket was lost): resume, don't resend the original text
        resume = state === 'active' || Boolean(op.startedAt);
        return true;
      }
      if (state === 'expired' || state === 'not_found') {
        // An expired ticket is settled once without retries (verified.md "off-peak task probe":
        // settling an expired ticket still returns 200); not_found has nothing to settle
        if (state === 'expired') await settleTicket(op, { retries: 0 });
        if (stopRequested(queueFile)) continue; // cancel arrived while settling the old ticket: don't retake; loop back to end as cancelled (SPEC-offpeak C)
        const why = await retake(item, state);
        if (why) return fail(queueFile, item, why);
        op = readOffPeak(home, sessionId);
        continue;
      }
      if (state !== 'queued') return fail(queueFile, item, `off-peak ticket ${op.ticketId} is in state ${state}; it will never become ready`);
      write({ position: ticket.position });
      await sleepUnlessStopped(Math.min(res.nextPollMs, pollCapMs), queueFile);
    }
  }

  return {
    /** The off-peak credentials read so far (JWT, plan key, including a new JWT swapped in after a 401); an empty array when none were read or reading failed. Handed to spawn's and attachSession's secrets. */
    secrets: () => [...seenSecrets],

    /**
     * Whether the inner loop should hand this item back to the outer loop (via awaitReady) when it
     * takes it: an off-peak item that has not waited for a ticket yet goes back to the outer loop to
     * wait and to restart the connection with the JWT-carrying scrub list; a steer for an off-peak
     * turn (offPeakSteer) reaching the head in the inner loop means that turn has ended — hand it
     * back so awaitHead drops it.
     */
    holdBack: (queueFile, item) => (Boolean(item.offpeak) && queueFile !== readyFile) || Boolean(item.offPeakSteer),

    /**
     * Called before the outer loop starts a connection: queue heads that cannot get a ticket are
     * dequeued as failed one by one, until the queue head can run (returns true) or the queue is
     * empty / cancel was seen (returns false).
     */
    async awaitReady(queueDir) {
      while (!(await awaitHead(queueDir))) {
        // Stopped by cancel: not one of the remaining queue items (cancel is clearing them) may start
        if (!nextQueueFile(queueDir) || existsSync(path.join(dir, 'stop'))) return false;
      }
      return true;
    },

    /**
     * After the connection is up, before session/send (SPEC-offpeak B.2): push
     * provider/updateAccountConfig, assemble the off-peak turn's send extra parameters, move
     * offpeak.json to running, record executor.offpeak.started. Returns {extraParams, onAccepted,
     * sendText?}: on resume sendText is the resume prompt and runType is resume (SPEC-offpeak B.3,
     * the original text is not resent); onAccepted goes to session.send, and startedAt is recorded
     * only after session/send is accepted — a rejected original text never counts as having run, so
     * a redispatch resends it. When the push errors or the receipt's revision mismatches, this
     * dispatch ends as failed and dequeues, returning null (a receipt of unchanged is not failure).
     */
    async prepareSend({ client, item, entry, providerObj, queueFile }) {
      const op = readOffPeak(home, sessionId);
      const runType = resume ? 'resume' : 'init';
      let extraParams;
      try {
        const accountConfig = buildOffPeakAccountConfig({ family: auth.family, basedOnZCodeBuiltinRevision: builtinRevision(builtinPathFor(env)) });
        const reply = await client.request('provider/updateAccountConfig', accountConfig, { timeoutMs: REQUEST_TIMEOUT_MS });
        if (reply?.receivedRevision !== accountConfig.revision) {
          throw new ExecutorError(`provider/updateAccountConfig receipt mismatch: ${JSON.stringify(reply)}`, 2);
        }
        extraParams = buildOffPeakSendParams({
          family: auth.family,
          modelId: entry.modelId,
          // Same algorithm as when a normal dispatch creates the session (lib/run.mjs)
          reasoningLevel: reasoningLevelFor(entry.thoughtLevel, providerObj.models.find((m) => m.modelId === entry.modelId)),
          jwt: auth.jwt,
          planKey: auth.planKey,
          ticketId: op.ticketId,
          offPeakId: op.offPeakId,
          runType,
          toolDenylist: entry.toolDenylist ?? [],
        });
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        await fail(queueFile, item, `the off-peak authorization push failed: ${err.message}`);
        return null;
      }
      write({ phase: 'running' });
      event('executor.offpeak.started', { offPeakId: op.offPeakId, ticketId: op.ticketId, runType });
      // activeDeadline: once the ticket is running the server is no longer polled; estimate locally
      // as send accepted + 3 hours (decisions D27)
      const onAccepted = () => write({ startedAt: op.startedAt ?? now(), activeDeadline: op.activeDeadline ?? iso(Date.now() + ACTIVE_MAX_MS) });
      return { extraParams, onAccepted, ...(resume ? { sendText: RESUME_PROMPT } : {}) };
    },

    /**
     * After the off-peak turn ends, before the result is written (SPEC-offpeak B.3, C). Returns
     * null when the turn did not fail with a ticket-lost error code, settling like a normal turn.
     * When the ticket was lost, settle the old ticket first, then retake:
     * - 'retaken': the retake succeeded, the queue item is written back (this take does not count
     *   as a redispatch), and run.mjs returns to the outer loop to wait for the new ticket, then resumes;
     * - 'failed': tickets used up or the retake refused — this dispatch already ended as failed and
     *   dequeued (the current ticket was settled);
     * - 'cancelled': cancel/stop was seen on entry, after settling the old ticket, or after taking
     *   the new ticket, or the queue item is gone — don't retake, don't write back; run.mjs ends it
     *   as cancelled, settling the current ticket at wrap-up (the new ticket if one was taken).
     */
    async afterTurn({ outcome, item, queueFile }) {
      if (outcome.outcome !== 'failed' || !TICKET_LOST_CODES.has(outcome.errorCode)) return null;
      if (stopRequested(queueFile)) return 'cancelled';
      readyFile = null;
      const op = readOffPeak(home, sessionId);
      if (op?.ticketId && op.offPeakId === item.offpeak.offPeakId) await settleTicket(op);
      if (stopRequested(queueFile)) return 'cancelled';
      const why = await retake(item, outcome.errorCode);
      if (stopRequested(queueFile)) return 'cancelled';
      if (why) {
        await fail(queueFile, item, why);
        return 'failed';
      }
      // Undo the attempt count added when this item was taken: a lost ticket is not a child-process
      // exit and should not consume a redispatch attempt
      writeJsonAtomic(queueFile, { ...item, attempts: (item.attempts ?? 1) - 1 });
      return 'retaken';
    },

    /** After the receipt is settled like a normal turn (SPEC-offpeak B.4): dequeue, then settle this dispatch's ticket for off-peak items. */
    dequeue,

    /** The dispatch ended as failed without running (normal items use this too: redispatch attempts used up): write last.json, executor.result, the registry; dequeue; settle the ticket for off-peak items. */
    drop: fail,

    /**
     * Called when the runner winds down (run.mjs's finally, before removing the lock): when
     * offpeak.json was never closed and its item is no longer in the queue — cancel landed after the
     * ticket went ready but before the run started, or after a successful retake before returning to
     * the outer loop, or the queue was already emptied just as the runner started — settle the
     * current ticket and close as done.
     * If this runner saw stop/cancel and the dispatch it holds has no outcome yet, also write a
     * cancelled last.json. When the turn exited, the queue item is still there: don't touch it.
     * Errors are swallowed here: a failed wrap-up must not block removing the lock.
     */
    async wrapUp(cancelSeen) {
      try {
        const op = readOffPeak(home, sessionId);
        if (!op || op.phase === 'done' || queuedOffPeakIds(path.join(dir, 'queue')).includes(op.offPeakId)) return;
        const stopped = cancelSeen || ['stop', 'cancel'].some((f) => existsSync(path.join(dir, f)));
        if (stopped && current?.offpeak?.offPeakId === op.offPeakId) {
          writeEndedLast(dir, { outcome: 'cancelled', reason: 'stopped by cancel', text: current.text, task: current.task });
          updateSession(home, sessionId, { lastOutcome: 'cancelled' });
        }
        current = null;
        await settle({ offpeak: { offPeakId: op.offPeakId } });
      } catch (err) {
        process.stderr.write(`runner: failed to wrap up the off-peak dispatch: ${err?.message ?? err}\n`);
      }
    },
  };
}
