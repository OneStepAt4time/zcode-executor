// This file is responsible for: the workflow-side part of off-peak dispatch (SPEC-offpeak A, E,
// decisions D20) on the CLI side — send --offpeak's preconditions and taking a ticket on the spot
// (takeOffPeak), reading and writing runs/<id>/offpeak.json (readOffPeak, writeOffPeak), the
// criterion for blocking normal sends during an off-peak dispatch (offPeakBusy, offPeakBlocks),
// wrapping up orphan tickets (settleOrphan), the --resume criterion (offPeakResumable), the CLI
// settling unclosed tickets when no runner is around (settleLeftover, cancelLeftover), and two
// small things shared by CLI and runner: which queue items are off-peak (queuedOffPeakIds) and the
// one-shot credential re-read retry on 401/403 (requestWithAuth); plus the data gathering for the
// quota command (offPeakQuota: how many tickets this tool took today + whether the server allows a
// take right now).
// Not responsible: command-line parsing and printing (lib/cli/send.mjs, lib/cli/quota.mjs), the
// runner's off-peak part (createOffPeakRunner in lib/offpeak-run.mjs), the off-peak server requests
// themselves (lib/offpeak.mjs), the shapes of the authorization config and send parameters (protocol
// layer, lib/offpeak-provider.mjs), credential decryption (lib/credentials.mjs).
// Counterparts: lib/cli/send.mjs, lib/cli/cancel.mjs, lib/cli/quota.mjs (callers), lib/offpeak-run.mjs
// (uses the read/write and request helpers here), lib/credentials.mjs, lib/offpeak.mjs,
// lib/offpeak-provider.mjs, lib/queue.mjs, lib/runs.mjs, lib/registry.mjs, lib/models.mjs (checking
// the provider table before taking a ticket); the protocol layer lib/appserver.mjs is only used to
// locate the builtin provider file.
//
// Security boundary (RULES §8, D20): the JWT and plan key go only into memory and request headers;
// never into offpeak.json, events, or error text.
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { writeJsonAtomic } from './config.mjs';
import { readOffPeakAuth } from './credentials.mjs';
import { createOffPeakClient } from './offpeak.mjs';
import { offPeakModelIds } from './offpeak-provider.mjs';
import { builtinProviderConfigPath, findZcode } from './appserver.mjs';
import { enqueue, nextQueueFile } from './queue.mjs';
import { appendEvent, ensureRunsDir, livePidOf, readJsonOrNull, runsDirOf, snapshotTask, writeEndedLast } from './runs.mjs';
import { updateSession } from './registry.mjs';
import { loadZcodeConfig } from './models.mjs';

/** When offpeak.json's phase is one of these values, the session is held by an off-peak dispatch (SPEC-offpeak A.1 "an off-peak dispatch exclusively occupies the idle session"). */
export const BUSY_PHASES = new Set(['queued', 'ready', 'running']);
/** A dispatch uses at most 3 tickets (2 retakes), shared by pre-ready expiry and mid-run loss (SPEC-offpeak C); status's "ticket k/3" display uses it too. */
export const MAX_TICKETS = 3;

const now = () => new Date().toISOString();
const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);
const offPeakPath = (home, sessionId) => path.join(runsDirOf(home, sessionId), 'offpeak.json');

/** Pure read of runs/<id>/offpeak.json; returns null when absent. */
export function readOffPeak(home, sessionId) {
  return readJsonOrNull(offPeakPath(home, sessionId));
}

/** Merge-write offpeak.json (atomic write, RULES §6), refreshing updatedAt every time; returns the object written. */
export function writeOffPeak(home, sessionId, patch) {
  const next = { ...readOffPeak(home, sessionId), ...patch, updatedAt: now() };
  writeJsonAtomic(offPeakPath(home, sessionId), next);
  return next;
}

/** The offPeakId carried by each queue item (an empty array when there are no off-peak items); also an empty array when the queue directory is absent. */
export function queuedOffPeakIds(queueDir) {
  if (!existsSync(queueDir)) return [];
  return readdirSync(queueDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJsonOrNull(path.join(queueDir, f))?.offpeak?.offPeakId)
    .filter(Boolean);
}

/**
 * Whether this session is held by an off-peak dispatch: true — returning offpeak.json — only when
 * offpeak.json's phase is unclosed AND the queue still contains this dispatch's item, or the living
 * runner is exactly the one recorded in offpeak.json (runnerPid, written when the runner takes over
 * the off-peak item). Otherwise returns null: no off-peak dispatch, or an orphan record (its item is
 * not in the queue and no runner is handling it; a normal dispatch's runner being alive does not count).
 * Orphan tickets are settled by cancel, the next send (settleOrphan), or the runner's wrapUp.
 */
export function offPeakBusy(home, sessionId) {
  const op = readOffPeak(home, sessionId);
  if (!BUSY_PHASES.has(op?.phase)) return null;
  if (queuedOffPeakIds(path.join(runsDirOf(home, sessionId), 'queue')).includes(op.offPeakId)) return op;
  const pid = livePidOf(home, sessionId);
  return pid && op.runnerPid === pid ? op : null;
}

/**
 * Before a normal send enqueues (and before send --offpeak takes a ticket): an orphan ticket whose
 * offpeak.json is unclosed while no runner is alive and the queue has no item for it is settled
 * first (settleLeftover, best effort, one stderr line on failure). Returns null when it is not an orphan.
 */
export async function settleOrphan({ home, sessionId, env = process.env, cmd }) {
  const op = readOffPeak(home, sessionId);
  if (!BUSY_PHASES.has(op?.phase) || livePidOf(home, sessionId)) return null;
  if (queuedOffPeakIds(path.join(runsDirOf(home, sessionId), 'queue')).includes(op.offPeakId)) return null;
  return settleLeftover({ home, sessionId, env, cmd });
}

/**
 * Whether send --offpeak --resume can continue (after the turn exited or the runner crashed): no
 * runner is alive, and the queue head is the off-peak item of offpeak.json's dispatch.
 * On success returns {offPeakId, item} (item is the queue head's item); otherwise returns {reason}
 * (a human-readable reason).
 */
export function offPeakResumable(home, sessionId) {
  const pid = livePidOf(home, sessionId);
  if (pid) return { reason: `this session's runner is still alive (pid ${pid}); the off-peak dispatch was not interrupted, nothing to resume: use status to check progress` };
  const op = readOffPeak(home, sessionId);
  if (!BUSY_PHASES.has(op?.phase)) return { reason: 'this session has no unclosed off-peak dispatch, nothing to resume: use send --offpeak for a new dispatch' };
  const queueDir = path.join(runsDirOf(home, sessionId), 'queue');
  const head = existsSync(queueDir) ? nextQueueFile(queueDir) : null;
  const item = head ? readJsonOrNull(head) : null;
  if (item?.offpeak?.offPeakId !== op.offPeakId) {
    return { reason: `the queue head is not an item of the off-peak dispatch ${op.offPeakId} (the queue is empty or holds other dispatches), cannot resume: use status to see the state, or cancel to close the ticket` };
  }
  return { offPeakId: op.offPeakId, item };
}

/** The hint shown when no runner is alive and the off-peak dispatch is unclosed: how to resume. Starts with "dispatch"; callers prepend "off-peak" or "off-peak: " by context. */
export const resumeHint = (sessionId, offPeakId) =>
  `dispatch ${offPeakId} was left unclosed and the runner is gone: use send ${sessionId} --offpeak --resume to continue, or cancel to close the ticket`;

/**
 * Whether a normal send / --steer may enter during an off-peak dispatch: returns null when allowed,
 * otherwise the rejection reason (the caller throws with exit code 2).
 * Occupancy is judged by offPeakBusy. When the runner is gone but resumable, the reason suggests
 * --offpeak --resume or cancel.
 * A steer only affects the current turn, so --steer is allowed once the turn is running (phase
 * running); while queued (queued / ready) the turn has not started and cannot be steered.
 */
export function offPeakBlocks(home, sessionId, { steer = false } = {}) {
  const op = offPeakBusy(home, sessionId);
  if (!op) return null;
  const resumable = offPeakResumable(home, sessionId);
  if (!resumable.reason) return `this session's off-peak ${resumeHint(sessionId, resumable.offPeakId)}`;
  if (steer && op.phase === 'running') return null;
  if (steer) return 'the off-peak dispatch is still queued and the turn has not started, so it cannot be steered. --steer after it starts, or cancel first';
  return 'this session has an off-peak dispatch queued or running; cancel it first or use another session';
}

/**
 * Send one off-peak server request; on 401/403 (JWT expired) re-read the credentials once, and when
 * the JWT changed retry once with the fresh credentials (the user logged in again in the App).
 * When unchanged, the re-read failed, or the retry still fails, the original error is rethrown.
 * Returns {result, auth}, where auth is the credentials last used.
 */
export async function requestWithAuth(auth, env, fn) {
  try {
    return { result: await fn(createOffPeakClient({ auth, env })), auth };
  } catch (err) {
    if (!(err instanceof ExecutorError) || ![401, 403].includes(err.details?.httpStatus)) throw err;
    const fresh = readOffPeakAuth({ env });
    if (fresh.error || fresh.jwt === auth.jwt) throw err;
    return { result: await fn(createOffPeakClient({ auth: fresh, env })), auth: fresh };
  }
}

/**
 * Absolute path of the builtin provider file, located the same way AppServerClient.spawn presents it
 * to the child process (lib/appserver.mjs): ZCODE_BUILTIN_PROVIDER_CONFIG_FILE wins when set,
 * otherwise it is derived from zcode.cjs's location.
 */
export function builtinPathFor(env = process.env) {
  const builtinFile = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || '';
  return builtinFile
    ? builtinProviderConfigPath(null, { builtinFile, env })
    : builtinProviderConfigPath(findZcode({ zcodeBin: env.ZCODE_BIN || '' }), { builtinFile: '', env });
}

/**
 * send --offpeak (SPEC-offpeak A.1–A.3): preconditions → take a ticket on the spot → write
 * offpeak.json → enqueue → record executor.offpeak.taken.
 * Unmet preconditions and a failed take throw ExecutorError (exit code 2; a misconfigured off-peak
 * service address is 1). Starting the runner is the caller's job.
 * @returns {Promise<{offPeakId: string, ticketId: string, position: number|null}>}
 */
export async function takeOffPeak({ home, sessionId, entry, text, task, timeoutSec, env = process.env }) {
  const dir = runsDirOf(home, sessionId);
  const queueDir = path.join(dir, 'queue');
  if (livePidOf(home, sessionId) || (existsSync(queueDir) && nextQueueFile(queueDir))) {
    const resumable = offPeakResumable(home, sessionId);
    if (!resumable.reason) throw new ExecutorError(`this session's off-peak ${resumeHint(sessionId, resumable.offPeakId)}`, 2);
    throw new ExecutorError('an off-peak dispatch needs an idle session (no running runner and an empty queue): wait for the current dispatch to finish (use status to check progress) or use another session', 2);
  }
  // Before taking a ticket make sure the session's provider is still in the table: otherwise the
  // ticket cannot run anyway and a free take is wasted
  const { registry } = loadZcodeConfig(env.ZCODE_CONFIG_PATH);
  if (!registry.providers.some((p) => p.providerId === entry.provider)) {
    throw new ExecutorError(
      `the provider ${entry.provider} from the registry is no longer in the provider table (the account logged out, or config.json changed). Rerun zcode-executor models to see what is available now, then start a new session with new`,
      2,
    );
  }
  const auth = readOffPeakAuth({ env });
  if (auth.error) throw new ExecutorError(`off-peak dispatch is unavailable: ${auth.error}`, 2);

  const builtinPath = builtinPathFor(env);
  let builtin;
  try {
    builtin = JSON.parse(readFileSync(builtinPath, 'utf8'));
  } catch (err) {
    throw new ExecutorError(`the builtin provider file cannot be read or is not valid JSON: ${builtinPath}: ${err.message}. Make sure the ZCode App installation is complete`, 2);
  }
  const modelIds = offPeakModelIds(builtin, auth.family);
  if (!Array.isArray(modelIds)) {
    throw new ExecutorError(`the builtin provider file has no model table for the off-peak entry (${builtinPath}). The off-peak API may have changed; run zcode-executor doctor --offpeak to check`, 2);
  }
  if (!modelIds.includes(entry.modelId)) {
    throw new ExecutorError(
      `the session's model ${entry.modelId} is not in the off-peak model table (${modelIds.join(', ')}). Use new --tier to start a session that uses those models`,
      2,
    );
  }

  // An unreadable task brief is also reported before taking a ticket: it is read for the snapshot
  // when enqueueing (lib/queue.mjs, audit D3), and finding out only after taking the ticket wastes
  // one. Keep a copy here first; throw ExecutorError(1) when unreadable; enqueue keeps its own copy
  // as usual (same file when the content is unchanged)
  if (task) snapshotTask(ensureRunsDir(home, sessionId), task);

  // An orphan ticket (the previous off-peak dispatch never closed, while the checks above confirmed
  // no runner and an empty queue): settle the old ticket before taking a new one; on failure record
  // one line only (best effort)
  await settleOrphan({ home, sessionId, env, cmd: 'send' });

  // One offPeakId per dispatch; retaking does not change it (SPEC-offpeak A.2)
  const offPeakId = `offpeak-${randomUUID()}`;
  const { result: ticket } = await requestWithAuth(auth, env, (client) => client.take(offPeakId));
  // Overwrite wholesale, no merge with the old file: the previous dispatch's startedAt and unsettled
  // records must not leak into this one
  writeJsonAtomic(offPeakPath(home, sessionId), {
    offPeakId,
    ticketId: ticket.ticketId,
    ticketCount: 1,
    phase: 'queued',
    position: ticket.position,
    readyDeadline: iso(ticket.readyDeadline),
    activeDeadline: null,
    startedAt: null,
    settledAt: null,
    unsettledTickets: [],
    updatedAt: now(),
  });
  enqueue(home, sessionId, { text, task, timeoutSec, offpeak: { offPeakId } });
  // quota counts today's takes from this event: when writing offpeak.json or enqueueing throws, it
  // is not written, so that take is undercounted (never overcounted)
  appendEvent(path.join(dir, 'events.jsonl'), {
    type: 'executor.offpeak.taken',
    at: now(),
    offPeakId,
    ticketId: ticket.ticketId,
    position: ticket.position,
  });
  return { offPeakId, ticketId: ticket.ticketId, position: ticket.position };
}

/**
 * The CLI closes out an unclosed off-peak dispatch's ticket when no runner is around (cancel, and
 * orphan tickets before send --offpeak): as long as offpeak.json's phase is not done, settle the
 * current ticket once (no backoff retries: a human is waiting on the command); on failure record the
 * ticket in unsettledTickets and print one stderr line starting with cmd; then close as done.
 * Returns null when there is nothing to close (no offpeak.json or already done), or when offpeak.json
 * was replaced by another dispatch during settling (no write-back); otherwise returns
 * {op: offpeak.json before closing, settled}.
 */
export async function settleLeftover({ home, sessionId, env = process.env, cmd }) {
  const op = readOffPeak(home, sessionId);
  if (!op || op.phase === 'done') return null;
  let settled = Boolean(op.settledAt);
  // Settling goes over the network, during which offpeak.json may already have been overwritten
  // wholesale by a new dispatch: re-read before every write-back and give up on an offPeakId mismatch
  const stillOurs = () => readOffPeak(home, sessionId)?.offPeakId === op.offPeakId;
  if (op.ticketId && !settled) {
    const auth = readOffPeakAuth({ env });
    let error = auth.error ? `cannot read the off-peak credentials: ${auth.error}` : null;
    if (!error) {
      try {
        const { result } = await requestWithAuth(auth, env, (client) => client.settle(op.ticketId));
        if (!stillOurs()) return null;
        const unsettled = (op.unsettledTickets ?? []).filter((u) => u.ticketId !== op.ticketId);
        writeOffPeak(home, sessionId, { settledAt: iso(result.settledAt) ?? now(), unsettledTickets: unsettled });
        appendEvent(path.join(runsDirOf(home, sessionId), 'events.jsonl'), {
          type: 'executor.offpeak.settled', at: now(), offPeakId: op.offPeakId, ticketId: op.ticketId, state: result.state,
        });
        settled = true;
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        error = err.message;
      }
    }
    if (error) {
      if (!stillOurs()) return null;
      const unsettled = (op.unsettledTickets ?? []).filter((u) => u.ticketId !== op.ticketId);
      writeOffPeak(home, sessionId, { unsettledTickets: [...unsettled, { ticketId: op.ticketId, error, at: now() }] });
      process.stderr.write(`${cmd}: off-peak ticket ${op.ticketId} settle failed: ${error}\n`);
    }
  }
  if (!stillOurs()) return null;
  writeOffPeak(home, sessionId, { phase: 'done' });
  return { op, settled };
}

/**
 * cancel with no runner alive (SPEC-offpeak D): settle the unclosed off-peak dispatch's ticket
 * (settleLeftover); when the items cancel cleared include this dispatch's item (the dispatch has no
 * outcome yet, e.g. after the turn exited), end it as cancelled: write last.json, executor.result,
 * the registry's lastOutcome.
 * When the dispatch already has an outcome and only the settle is missing (the runner was killed
 * after writing the result but before settling), last.json is not rewritten. Returns as settleLeftover.
 */
export async function cancelLeftover({ home, sessionId, dropped, env = process.env }) {
  const res = await settleLeftover({ home, sessionId, env, cmd: 'cancel' });
  const item = res && dropped.find((it) => it?.offpeak?.offPeakId === res.op.offPeakId);
  if (item) {
    writeEndedLast(runsDirOf(home, sessionId), { outcome: 'cancelled', reason: 'stopped by cancel', text: item.text, task: item.task });
    updateSession(home, sessionId, { lastOutcome: 'cancelled' });
  }
  return res;
}

/**
 * Roughly how many free takes per day (decisions D27; verified.md "off-peak task probe" free-take
 * quota, 2026-09-28: the 4th take after 3 returns 3103).
 */
export const OFFPEAK_ESTIMATED_DAILY_LIMIT = 3;
const TAKE_EVENTS = new Set(['executor.offpeak.taken', 'executor.offpeak.retaken']);

/**
 * quota (SPEC-offpeak G): a zero-quota check of today's off-peak takes — how many tickets this tool
 * took today (counting taken and retaken in each session's events.jsonl under runs that are from
 * today in machine-local time; takes made in the App are invisible), plus the server's "can a ticket
 * be taken right now". No app-server is started and no ticket is taken.
 * state follows doctor ⑤'s four-state convention: credentials per readOffPeakAuth's kind, server per
 * the client error's details.kind.
 * The day boundary is the machine's local date (decisions D27); undercounting only: when writing
 * offpeak.json or enqueueing fails after a successful take, the taken event is not written and not counted.
 * @param {object} options
 * @param {(line: string) => void} [options.warn] one line when an events.jsonl cannot be read (it is skipped, not counted as failure)
 * @returns {Promise<{usedToday: number, estimatedDailyLimit: number, canTakeNumber: boolean|null, nextTakeAt: string|null,
 *   state: 'ok'|'unavailable'|'not-applicable'|'changed', reason: string|null}>}
 */
export async function offPeakQuota({ home, env = process.env, fetchImpl, warn = () => {} }) {
  const result = {
    usedToday: await countTakesToday(home, warn),
    estimatedDailyLimit: OFFPEAK_ESTIMATED_DAILY_LIMIT,
    canTakeNumber: null,
    nextTakeAt: null,
    state: 'ok',
    reason: null,
  };
  const auth = readOffPeakAuth({ env });
  if (auth.error) return { ...result, state: auth.kind, reason: auth.error };
  try {
    // 3 seconds: quota is a quick check before dispatching; don't let it hold up the dispatch
    const a = await createOffPeakClient({ auth, env, fetchImpl, timeoutMs: 3000 }).availability();
    return { ...result, canTakeNumber: a.canTakeNumber, nextTakeAt: iso(a.nextTakeAt) };
  } catch (err) {
    const kind = err?.details?.kind;
    if (kind === undefined) throw err; // usage errors like a misconfigured off-peak service address exit 1 as usual
    // If the eligibility endpoint ever returns 3103: the contract is unchanged, just no take right now
    if (kind === 'quota') return { ...result, canTakeNumber: false, nextTakeAt: iso(err.details.nextTakeAt) };
    return { ...result, state: kind, reason: err.message };
  }
}

/**
 * Count taken and retaken after local midnight today in each session's events.jsonl under runs.
 * runs can be several GB: files whose mtime is before today's midnight are skipped entirely (events
 * are append-only, so an old file cannot contain today's events); the rest are streamed line by
 * line, parsed only when the line contains "executor.offpeak., with bad lines skipped. Unreadable
 * files (permissions etc.) are skipped with one warn line.
 */
async function countTakesToday(home, warn) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(); // local midnight
  const runsDir = path.join(home, 'runs');
  const ids = existsSync(runsDir) ? readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
  let count = 0;
  for (const id of ids) {
    const file = path.join(runsDir, id, 'events.jsonl');
    try {
      if (statSync(file).mtimeMs < startOfToday) continue;
      for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
        if (!line.includes('"executor.offpeak.')) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (TAKE_EVENTS.has(e?.type) && Date.parse(e.at) >= startOfToday) count += 1;
      }
    } catch (err) {
      if (err?.code === 'ENOENT') continue; // the session was never dispatched, no events file
      warn(`skipping ${file} (cannot read: ${err?.message ?? err}); today's count may be undercounted`);
    }
  }
  return count;
}
