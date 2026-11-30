// This file owns: the "session" layer over AppServerClient — attaching to an existing session (resume +
// subscribe), persisting this session's events verbatim, delivering a message and waiting for the turn to end,
// and computing the outcome by the settlement rules; the outward shapes are
// attachSession / Session (send, steer, stop, close) / settleTurn.
// Not responsible for: creating sessions (session/create belongs to the workflow layer), path conventions other
// than the runs directory (eventsPath is given by the caller), the CLI exit-code table (the subprocess's raw exit
// info passes through), or the suspension policy for approvals and questions (no handler given means no answer).
// Used by: the workflow-layer runner / CLI. Depends only on lib/errors.mjs and lib/scrub.mjs (scrub before
// persisting); the client is given by the caller.
//
// Where the settlement rules come from: docs/SPEC.md "workflow layer · settlement" — turn.completed is settled by
// payload.resultType (checked against the ZCode source on 2026-09-21: non-success also goes through
// turn.completed, not turn.failed):
// success/absent → done, cancelled → cancelled, error_* → failed; turn.failed → failed;
// the wait expiring → send session/stop, outcome timeout. Event shapes are in
// docs/reference/zcode-app-server-protocol.md "Event Types".
import { mkdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { scrubValues } from './scrub.mjs';

const TURN_END_TYPES = new Set(['turn.completed', 'turn.failed']);
// The task slip: at timeoutMs a session/stop is sent, then the turn-end event is awaited for at most 5 more seconds
const GRACE_AFTER_STOP_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pure function: this turn's event array → {outcome, reason, lastText, usage, errorCode, errorReason} (SPEC "settlement").
 * turn.completed is settled by payload.resultType (checked against the ZCode source on 2026-09-21: resultType takes
 * success | cancelled | error_max_turns | error_max_budget | error_during_execution | error_max_tool_calls,
 * with null/undefined both counting as absent): absent or success → done (usage from payload.usage); cancelled →
 * cancelled;
 * the rest → failed (reason carries the resultType value). turn.failed → failed (reason from payload.error.message,
 * errorCode from payload.error.code stringified — the off-peak delivery uses it to recognize a dead ticket;
 * errorReason from payload.error.attribution.reason, which doctor's off-peak self-check uses to tell throttling,
 * network trouble and the like — transient failures — apart); in all other cases both are null.
 * The attribution shape comes from the zcode.cjs 3.14.1 source (turn.failed schema), unverified.
 * lastText = every model.streaming text_delta of this turn concatenated. lastMessageText = the final assistant
 * message verbatim (the deltas of the last assistantMessageId joined in order, unclipped — clipping belongs to the
 * snapshot layer's markdownTail; the method is the same as the workflow layer's tool-summary lastMessageMarkdown,
 * but the protocol layer does not import the workflow layer, so it is inlined here).
 * The pane only wants the final reply: a session that had already ended when watch started has no event reader, so
 * the snapshot can only restore the reply from last.json, and lastText is the whole turn concatenated (mid-turn +
 * final replies joined without a separator); lastMessageText lands in last.json for that case to take "the final
 * reply". When the events carry no assistantMessageId (old shape) the two are equal: the last id is undefined, and
 * filtering by id happens to concatenate all the deltas. No end event → outcome null (the caller decides).
 */
export function settleTurn(events) {
  const deltas = [];
  for (const e of events ?? []) {
    if (e?.type === 'model.streaming' && e.payload?.kind === 'text_delta') {
      deltas.push({ assistantMessageId: e.payload.assistantMessageId, delta: e.payload.delta ?? '' });
    }
  }
  const lastText = deltas.map((d) => d.delta).join('');
  const lastId = deltas.length > 0 ? deltas[deltas.length - 1].assistantMessageId : null;
  const lastMessageText = deltas.length > 0
    ? deltas.filter((d) => d.assistantMessageId === lastId).map((d) => d.delta).join('')
    : '';
  const completed = events.find((e) => e.type === 'turn.completed');
  const failed = events.find((e) => e.type === 'turn.failed');
  if (completed) {
    const resultType = completed.payload?.resultType;
    const usage = completed.payload?.usage ?? null;
    if (resultType == null || resultType === 'success') { // null and undefined both count as absent
      return { outcome: 'done', reason: null, lastText, lastMessageText, usage, errorCode: null, errorReason: null };
    }
    if (resultType === 'cancelled') {
      return { outcome: 'cancelled', reason: 'the turn was stopped (resultType=cancelled)', lastText, lastMessageText, usage, errorCode: null, errorReason: null };
    }
    return { outcome: 'failed', reason: `turn.completed resultType=${resultType}`, lastText, lastMessageText, usage, errorCode: null, errorReason: null };
  }
  if (failed) {
    // verified.md 2026-09-27: a dead off-peak ticket's code is the string '3102'/'3104', other failures may be
    // numbers, so everything is stringified for easy comparison
    const code = failed.payload?.error?.code;
    const attributionReason = failed.payload?.error?.attribution?.reason;
    return {
      outcome: 'failed',
      reason: failed.payload?.error?.message ?? null,
      lastText,
      lastMessageText,
      usage: failed.payload?.usage ?? null,
      errorCode: code == null ? null : String(code),
      errorReason: typeof attributionReason === 'string' ? attributionReason : null,
    };
  }
  return { outcome: null, reason: null, lastText, lastMessageText, usage: null, errorCode: null, errorReason: null };
}

/**
 * Attaches to an existing session: first create the events directory and install the event and reverse-request
 * routing (so events arriving during resume are caught),
 * then resume (resume:false skips it — a session just created subscribes directly, D13) → subscribe → return the Session.
 * A resume failure rejects with ExecutorError (details carries error.data). Reverse requests without a handler
 * (permission/question) are never answered — zcode re-sends every second and the turn stays where it is, until the
 * upper-layer gate decides to allow or escalate to a human;
 * other reverse requests take the client default (prefs answers by default, unknown ones get -32601).
 * secrets (optional): strings scrubbed by value before writing events.jsonl and before a failed session/send's
 * error is rethrown (the off-peak turn's JWT and plan key, RULES §8); without them things persist and throw verbatim.
 * The same secrets list must also be handed to AppServerClient.spawn, which relies on it for stderr forwarding.
 * Note: onEvent receives the unscrubbed original event (decisions D26; scrub before consuming it).
 */
/** @param {*} opts session attach parameters (client/sessionId/cwd/eventsPath required; handlers/onEvent/resume/secrets optional) */
export async function attachSession({ client, sessionId, cwd, eventsPath, handlers = {}, onEvent, resume = true, secrets }) {
  // Must happen before the routes are installed: events arriving during resume must be persisted. The new
  // directory and events file are for the current user only (audit D5)
  mkdirSync(path.dirname(eventsPath), { recursive: true, mode: 0o700 });
  const session = new Session(client, { sessionId, eventsPath, handlers, onEvent, secrets });
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  if (resume) await client.request('session/resume', { sessionId, workspace });
  await client.request('session/subscribe', {
    sessionId,
    deliveryKind: 'desktop-continuous',
    includeSnapshot: false,
    afterSeq: 0,
  });
  return session;
}

export class Session {
  #client;
  #sessionId;
  #eventsPath;
  #handlers;
  #onEvent;
  #secrets;
  #turn = null; // active turn: { events, onEnd, sawStarted, watermark, skip }
  #lastSeq = 0; // in-session event sequence watermark: noted at the send start, so a late old timeline never enters the new turn

  constructor(client, { sessionId, eventsPath, handlers, onEvent, secrets }) {
    this.#client = client;
    this.#sessionId = sessionId;
    this.#eventsPath = eventsPath;
    this.#handlers = handlers;
    this.#onEvent = onEvent;
    this.#secrets = secrets;
    this.#install();
  }

  get sessionId() {
    return this.#sessionId;
  }

  // Install routes for attachSession: they must be in place at construction, so resume-time events are caught
  #install() {
    this.#client.setHandlers({
      onServerRequest: (req) => this.#onServerRequest(req),
      onNotification: (n) => this.#onNotification(n),
    });
  }

  /**
   * Delivers a message and waits for this turn to end. extraParams are merged into session/send's parameters
   * (an off-peak turn's modelSelection, modelExecution and the like, providers.mjs's buildOffPeakSendParams) but
   * cannot override sessionId or content.
   * onAccepted (optional): called once after the session/send request is accepted by the app-server (a result
   * came back) and before waiting for the turn to end; not called when it is rejected or the process already
   * exited. The off-peak delivery uses it to confirm "the verbatim text really went out".
   * @returns {Promise<{outcome:'done'|'failed'|'cancelled'|'timeout'|'exited', reason:string|null, startedAt, endedAt, lastText:string, lastMessageText:string, usage:object|null, errorCode:string|null, errorReason:string|null}>}
   *   outcome cancelled: on the non-timeout path the turn ended with turn.completed resultType="cancelled"
   *   (say the runner's cancel stopped it). A send that ever triggered the timeout is always timeout — after a
   *   timeout stop, the turn ending as cancelled is the expected behavior, but the outside still sees timeout
   *   (exit code 3: deliver again to continue).
   */
  /**
   * @param {*} text
   * @param {*} param1
   */
  async send(text, { timeoutMs, extraParams, onAccepted } = {}) {
    if (this.#turn) {
      throw new ExecutorError(`session ${this.#sessionId}'s previous turn has not ended, cannot send again; use steer() to interject mid-turn`);
    }
    // Turn boundary: reverse requests answered in the previous turn do not carry into this one, so a reused
    // requestId has to go through the handlers again (audit D9-③)
    this.#client.forgetSettledServerRequests();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const turn = { events: [], onEnd: null, sawStarted: false, watermark: this.#lastSeq, skip: false };
    const ended = new Promise((resolve) => {
      turn.onEnd = resolve;
    });
    this.#turn = turn;

    let timedOut = false;
    let graceDeadline = null;
    let exitInfo = null;
    let won = null;
    // Cancelable branch timers: retracted together at the race exit (written like appserver close()),
    // otherwise a turn that ended early would leave the process idling until the timeout point
    let branchTimers = [];
    const after = (ms, value) =>
      new Promise((resolve) => {
        branchTimers.push(setTimeout(() => resolve(value), Math.max(0, ms)));
      });
    const cancelBranchTimers = () => {
      for (const t of branchTimers) clearTimeout(t);
      branchTimers = [];
    };

    try {
      // When the send itself fails: the process exited → outcome exited; other protocol errors (say prompt is
      // running) are rethrown verbatim to the caller
      try {
        await this.#client.request('session/send', { ...extraParams, sessionId: this.#sessionId, content: text });
      } catch (err) {
        this.#scrubError(err); // the rejection reason may echo parameters carrying credentials; scrub before rethrowing (or putting it into reason)
        const dead = await Promise.race([this.#client.exited, Promise.resolve(null)]);
        if (dead) {
          return this.#settle(turn, { outcome: 'exited', reason: err.message, startedAt });
        }
        throw err;
      }

      onAccepted?.(); // outside the try: a callback throwing its own error must not count as the send being rejected
      // SPEC "settlement": when the wait expires → send session/stop, then wait for the turn-end event at most 5 more seconds
      for (;;) {
        const branches = [ended.then(() => 'ended'), this.#client.exited.then(() => 'exited')];
        if (!timedOut && timeoutMs) branches.push(after(timeoutMs - (Date.now() - startedAtMs), 'timeout'));
        if (timedOut) branches.push(after(graceDeadline - Date.now(), 'grace'));
        won = await Promise.race(branches);
        cancelBranchTimers();
        if (won === 'timeout') {
          timedOut = true;
          graceDeadline = Date.now() + GRACE_AFTER_STOP_MS;
          // Checked against the ZCode source on 2026-09-21: stop is a request with an id and really does stop the
          // turn (resultType=cancelled).
          // The timeout branch stays fire-and-forget: a failed send logs one line to stderr, and the fallback is
          // settling as timeout when the grace period expires
          this.stop().catch((err) => {
            process.stderr.write(`failed to send session/stop: ${err?.message ?? err}\n`);
          });
          continue;
        }
        if (won === 'exited') exitInfo = await this.#client.exited;
        break;
      }

      const endedAt = new Date().toISOString();
      const settled = settleTurn(turn.events);
      if (won === 'exited') {
        return this.#settle(turn, {
          outcome: 'exited',
          reason: `zcode app-server exited (code=${exitInfo.code}, signal=${exitInfo.signal ?? 'null'})`,
          startedAt,
          endedAt,
          settled,
        });
      }
      if (won === 'grace' || timedOut) {
        // As soon as this send triggered the timeout, whatever end event arrives within the grace period, the
        // outside sees timeout (the task slip: wait for the turn-end event at most 5 seconds). Checked against the
        // ZCode source on 2026-09-21: after a timeout stop, the turn ending with resultType=cancelled is expected,
        // but the outside still sees timeout (exit code 3: deliver again to continue; 4 means "turn failed", a
        // different thing). cancelled appears only on the non-timeout path (say the runner's cancel stopped it)
        return this.#settle(turn, {
          outcome: 'timeout',
          reason: `turn timed out (${timeoutMs}ms), session/stop sent`,
          startedAt,
          endedAt,
          settled,
        });
      }
      return this.#settle(turn, { outcome: settled.outcome, reason: settled.reason, startedAt, endedAt, settled });
    } finally {
      cancelBranchTimers();
      if (won === null) {
        // The error path must also tear down the active turn, or the session stays stuck at "turn in progress"
        this.#turn = null;
      }
    }
  }

  /**
   * A native mid-turn interjection that does not wait for the end. Checked against the ZCode source on
   * 2026-09-21: a plain send delivery mid-turn is rejected with -32010 (3.12.2 removed 3.11's queued
   * interjection), so the interjection is sent as v4/command sendText with requestedDelivery "guide" — while the
   * turn is busy it is injected after the next tool batch and before the next model request; without a tool
   * boundary, or when it carries attachments, the CLI itself falls back to queueing (executed as the next input
   * after the turn ends), and both deliveries count as the interjection succeeding. Once accepted, the event flow
   * carries turn.steerQueued / turn.steerDrained as usual (plain turn events, #feedTurn need not tell them apart).
   * Checked against the ZCode source on 2026-09-21: an idle session receiving sendText starts a new turn right
   * away (startNow); the runner's observation point runs in 500ms rounds, so the interjection may arrive after the
   * turn has wrapped up. startNow means an unscheduled turn started: send a v4 stop immediately to stop it (a
   * failed stop only logs to stderr and does not swallow the throw below), then throw to the caller as a failure —
   * input that was never approved must not run on its own.
   * A steer item during idle time still goes through the plain delivery (run.mjs's queue logic, unchanged).
   * @returns {Promise<{accepted: true, delivery: string|null, status: string}>}
   *   delivery is the delivery mode in the ACK's result ("queue"); null when there is no result
   */
  async steer(text) {
    const ack = await this.#client.command(this.#sessionId, 'sendText', { text, requestedDelivery: 'guide' });
    if (ack.result?.delivery === 'startNow') {
      try {
        await this.#client.command(this.#sessionId, 'stop', {});
      } catch (err) {
        process.stderr.write(`steer: the v4 stop after startNow did not go out: ${err?.message ?? err}\n`);
      }
      throw new ExecutorError('the turn had already ended when the steer arrived; sendText started an unscheduled turn, a v4 stop was sent to stop it', {
        delivery: 'startNow',
        commandId: ack.commandId,
      });
    }
    return { accepted: true, delivery: ack.result?.delivery ?? null, status: ack.status };
  }

  /**
   * Stops the current turn. session/stop is a request with an id (checked against the ZCode source on
   * 2026-09-21: the app-server ignores messages without an id outright) and answers {} (the result shape may
   * carry other fields, ignored); once the stop takes effect the turn ends with
   * turn.completed (payload.resultType="cancelled"), which the waiting send() receives.
   */
  stop() {
    return this.#client.request('session/stop', { sessionId: this.#sessionId });
  }

  /** session/close, then client.close(). */
  async close() {
    try {
      await this.#client.request('session/close', { sessionId: this.#sessionId });
    } finally {
      await this.#client.close();
    }
  }

  // ---------- internals ----------

  // Single exit: assemble the return value and tear down the active turn
  #settle(turn, { outcome, reason, startedAt, endedAt = new Date().toISOString(), settled = null }) {
    this.#turn = null;
    const s = settled ?? settleTurn(turn.events);
    return {
      outcome,
      reason,
      startedAt,
      endedAt,
      lastText: s.lastText,
      lastMessageText: s.lastMessageText,
      usage: s.usage,
      // Only failed carries an error code: a turn.failed arriving in the timeout grace period is a timeout to the
      // outside, and the error code must not let the caller misread it as a dead ticket
      errorCode: outcome === 'failed' ? s.errorCode : null,
      errorReason: outcome === 'failed' ? s.errorReason : null,
    };
  }

  // Scrubs secrets by value out of the error message and details (details is the JSON-RPC error's {method, code, data}, plain data).
  // Without secrets it is left alone, matching the original behavior
  #scrubError(err) {
    if (!this.#secrets?.length || !err || typeof err !== 'object') return;
    if (typeof err.message === 'string') err.message = scrubValues(err.message, this.#secrets);
    if (err.details !== undefined) err.details = JSON.parse(scrubValues(JSON.stringify(err.details), this.#secrets));
  }

  // Reverse-request routing: permission/question go to the handlers; without a handler nothing is ever answered
  // (left hanging; envelope and limits in decisions D26);
  // the rest take the client default — returning undefined means the prefs default answer / -32601 for unknown
  #onServerRequest(req) {
    if (req.method === 'interaction/requestPermission') {
      const handler = this.#handlers.permission;
      if (!handler) return new Promise(() => {});
      return handler(req.params);
    }
    if (req.method === 'interaction/requestUserInput') {
      const handler = this.#handlers.question;
      if (!handler) return new Promise(() => {});
      return handler(req.params);
    }
    return undefined;
  }

  // Notification routing: session/event is persisted + settled + passed to onEvent; other sessions are dropped;
  // notifications that are not session/event are persisted as {method, params} but not settled (the SPEC
  // "workflow layer" notification persistence shape)
  #onNotification({ method, params }) {
    if (method === 'session/event') {
      if (params?.sessionId !== this.#sessionId) return; // not this session's, dropped
      if (typeof params.seq === 'number' && params.seq > this.#lastSeq) this.#lastSeq = params.seq;
      this.#append(params);
      this.#onEvent?.(params);
      this.#feedTurn(params);
      return;
    }
    if (params && typeof params === 'object' && params.sessionId !== undefined && params.sessionId !== this.#sessionId) {
      return;
    }
    this.#append({ method, params });
  }

  // Turn boundary (SPEC "turn boundary"): the events between the first turn.started after the send and
  // completed/failed count as this turn. Background-task turns (started.payload.inputSource ===
  // 'background_task') are not recognized at all (protocol doc "Background Tasks & Sub-Agents"); events whose seq
  // did not pass the watermark are latecomers from the previous turn and are not recognized either
  #feedTurn(params) {
    const turn = this.#turn;
    if (!turn) return;
    if (params.type === 'turn.started' && params.payload?.inputSource === 'background_task') {
      turn.skip = true;
      return;
    }
    if (turn.skip) {
      if (TURN_END_TYPES.has(params.type)) turn.skip = false;
      return;
    }
    if (params.seq !== undefined && params.seq <= turn.watermark) return;
    if (params.type === 'turn.started') {
      if (!turn.sawStarted) {
        turn.sawStarted = true;
        turn.events.push(params);
      }
      return;
    }
    if (TURN_END_TYPES.has(params.type)) {
      if (!turn.sawStarted) return; // this turn's started was never seen, so the end event is not recognized
      turn.events.push(params);
      turn.onEnd(params);
      return;
    }
    if (turn.sawStarted) turn.events.push(params);
  }

  // Scrub by value: whether events could echo send parameters carrying credentials is unverified, so scrub defensively.
  // What is scrubbed is JSON text; '<redacted>' contains no characters needing escapes, so the line stays valid JSON
  #append(event) {
    appendFileSync(this.#eventsPath, scrubValues(JSON.stringify(event), this.#secrets) + '\n', { mode: 0o600 });
  }
}
