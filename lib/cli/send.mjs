// lib/cli/send.mjs — the send subcommand (shell layer): enqueue → start a detached runner when none
// is alive → return immediately without --wait; --wait polls runs/<id>/ files (holding no protocol
// connection).
// Does not import the protocol layer; enqueueing goes through lib/queue, runs files through
// lib/runs, the registry through lib/registry;
// send --offpeak's preconditions, ticket taking, and enqueueing go through lib/offpeak-send
// (SPEC-offpeak A); --offpeak --resume only restarts the runner,
// continuing the queue head's off-peak dispatch (after the turn exited or the runner crashed), with
// the criterion also in lib/offpeak-send.
import { existsSync, openSync, closeSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from '../errors.mjs';
import { loadConfig, PRIVATE_FILE_MODE } from '../config.mjs';
import { enqueue } from '../queue.mjs';
import { ensureRunsDir, livePidOf, readLast, readState, removeFileIfExists, runsDirOf, tailEvents } from '../runs.mjs';
import { getSession } from '../registry.mjs';
import { offPeakBlocks, offPeakBusy, offPeakResumable, readOffPeak, resumeHint, settleOrphan, takeOffPeak } from '../offpeak-send.mjs';
import { startPlanSendPrecheck } from '../startplan-send.mjs';
import { createStreamPrinter, EXIT_BY_OUTCOME, offPeakQueueLine, parseFlags, planApprovalHint, planTextLines, printPendingRuleNote, printTurnSummary, readPendingChecked, summarizeTurn } from './common.mjs';

const WAIT_POLL_MS = 200;

export async function run(argv) {
  // send <id> <text|-> [flags]: parseFlags collects non-flag arguments into positional (id, text)
  const flags = parseFlags(argv, { value: ['--task', '--timeout', '--task-type'], boolean: ['--wait', '--json', '--steer', '--stream', '--offpeak', '--resume', '--start-plan', '--checkpoint'] });
  const positional = flags.positional;
  const id = positional[0];
  const text = positional[1];
  const { json, task, wait, timeout, steer, stream, offpeak, resume, 'start-plan': startPlan, 'task-type': taskType, checkpoint } = flags;

  if (id === undefined) throw new ExecutorError('missing the session id. Usage: send <id> <text|-> [--task file] [--wait]', 1);
  if (offpeak && steer) throw new ExecutorError('--offpeak and --steer cannot be combined: a steer goes into a turn that is running now, while an off-peak dispatch is a new dispatch', 1);
  if (startPlan && steer) throw new ExecutorError('--start-plan and --steer cannot be combined: a steer goes into a turn that is running now, while a start plan dispatch is a new dispatch', 1);
  if (offpeak && startPlan) throw new ExecutorError('--offpeak and --start-plan cannot be combined: one dispatch uses one channel', 1);
  if (resume && !offpeak) throw new ExecutorError('--resume only combines with --offpeak: send <id> --offpeak --resume', 1);
  // Arguments --resume cannot use are all usage errors: the text, --task, --timeout all follow the
  // item already in the queue
  if (resume && (text !== undefined || task !== undefined || timeout !== undefined || taskType !== undefined || checkpoint)) {
    throw new ExecutorError('--resume takes no text, --task, --timeout, --task-type, or --checkpoint: it only restarts the runner to continue the queued off-peak dispatch. Usage: send <id> --offpeak --resume [--wait] [--stream] [--json]', 1);
  }
  // The status-page cut-loss hint for investigate-style tasks relies on --task-type; a steer attaches
  // to the turn already running and does not re-mark the task type
  const TASK_TYPES = ['feature', 'bugfix', 'investigate'];
  if (taskType !== undefined) {
    if (steer) throw new ExecutorError('--task-type and --steer cannot be combined: a steer attaches to the turn that is running and does not re-mark the task type', 1);
    if (!TASK_TYPES.includes(taskType)) {
      throw new ExecutorError(`--task-type must be ${TASK_TYPES.join('|')}, got: ${taskType}`, 1);
    }
  }
  const config = loadConfig();
  const entry = getSession(config.home, id); // not in the registry → throws 2
  // --resume: only when no runner is alive and the queue head is this off-peak dispatch's item;
  // otherwise exit 2 (no enqueue, no ticket, only start the runner)
  const resumed = resume ? offPeakResumable(config.home, id) : null;
  if (resumed?.reason) throw new ExecutorError(resumed.reason, 2);
  if (text === undefined && !resume) throw new ExecutorError('missing the dispatch text. Usage: send <id> <text|->; pass - as the text to read from stdin', 1);
  let body = resume ? (resumed.item.text ?? '') : text;
  if (body === '-' && !resume) body = readFileSync(0, 'utf8'); // stdin: for tests and long text
  if (body.trim() === '' && !resume) throw new ExecutorError('the dispatch text is empty', 1);
  // --checkpoint: append the checkpoint upkeep instruction to the text (not into the default
  // template, so short tasks do not carry the extra context overhead).
  // When the runner settles it archives the workspace's .executor-checkpoint.md into
  // runs/<id>/checkpoint.md, and the resume hint on timeout/cancel references it
  if (checkpoint && !resume) {
    body += '\n\n[Checkpoint instruction] This task has checkpointing enabled: after each completed sub-stage, write the progress into .executor-checkpoint.md at the workspace root (completed items, commands that ran, unfinished items, the current blocker). The file is not committed to git.';
  }
  let taskPath = resume ? (resumed.item.task ?? null) : null;
  if (task !== undefined) {
    taskPath = path.resolve(task);
    if (!existsSync(taskPath)) throw new ExecutorError(`--task file does not exist: ${taskPath}`, 1);
    // It is read for a snapshot when enqueueing (audit D3); intercept before the off-peak ticket is
    // taken so a take is not wasted
    if (!statSync(taskPath).isFile()) throw new ExecutorError(`--task is not a file: ${taskPath}`, 1);
  }
  // --timeout validation: the seconds must be a positive integer; illegal values are usage errors exiting 1
  let timeoutSec;
  if (timeout !== undefined) {
    timeoutSec = Number(timeout);
    if (!Number.isInteger(timeoutSec) || timeoutSec <= 0) {
      throw new ExecutorError(`--timeout takes positive integer seconds, got: ${timeout}`, 1);
    }
  }

  const dir = runsDirOf(config.home, id);
  // --steer precheck (2026-09-21, checked against ZCode source: since 3.12.2 a mid-turn session/send
  // is rejected outright with -32010,
  // the steer path is dead): when the runner has confirmed steering is unavailable (steerUnavailable
  // non-empty), refuse early — no enqueue, no runner
  if (steer) {
    const state = readState(config.home, id);
    if (state?.phase === 'running' && state.steerUnavailable) {
      throw new ExecutorError(`this session's steer path is unavailable: ${state.steerUnavailable}. Dispatch after the turn ends, or cancel first`, 2);
    }
  }
  // Normal sends do not enter during an off-peak dispatch; --steer is only let through once the turn
  // is running (SPEC-offpeak A.1)
  const blocked = offpeak ? null : offPeakBlocks(config.home, id, { steer });
  if (blocked) throw new ExecutorError(blocked, 2);
  // An unclosed orphan off-peak record does not block a normal dispatch: settle it before enqueueing
  // (best effort, one stderr line on failure)
  if (!offpeak) await settleOrphan({ home: config.home, sessionId: id, cmd: 'send' });
  const lastPath = path.join(dir, 'last.json');
  const pendingPath = path.join(dir, 'pending.json');
  // --wait's baseline for "a new result": the mtimeMs before enqueueing, -1 when the file is absent —
  // no wall clock
  const lastBaseline = existsSync(lastPath) ? statSync(lastPath).mtimeMs : -1;
  const t0 = Date.now(); // the timeliness baseline for the state-exited exit
  // --stream's starting point: the current end of events.jsonl (only prints additions after this dispatch)
  let streamOffset = stream ? tailEvents(config.home, id, { fromOffset: 0 }).nextOffset : 0;
  const printer = stream ? createStreamPrinter() : null;
  // --json's sessionId is zcode's sess_ from the registry, null when absent, same as list;
  // read at output time: the runner may have just written it back after session/create during --wait
  const zcodeId = () => getSession(config.home, id).sessionId ?? null;

  // --offpeak: preconditions, taking a ticket on the spot, offpeak.json, and enqueueing all live in
  // takeOffPeak; failures throw 2.
  // Placed before clearing the marks: unmet preconditions must not touch any state files
  const ticket = offpeak && !resume
    ? await takeOffPeak({ home: config.home, sessionId: id, entry, text: body, task: taskPath, timeoutSec })
    : null;
  // --start-plan (D21): preconditions (credentials, builtin entry, session model) are checked before
  // enqueueing; failures throw 2
  const startPlanInfo = startPlan && !resume ? startPlanSendPrecheck({ entry }) : null;
  // Clear stale stop/cancel marks first, otherwise the freshly started runner stops immediately
  removeFileIfExists(path.join(dir, 'stop'));
  removeFileIfExists(path.join(dir, 'cancel'));
  // A steer for an off-peak turn carries offPeakSteer: when that turn has ended (settling or
  // retaking), the runner drops it and records executor.steer_failed,
  // instead of taking the idle-steer path and turning into a normal dispatch (which would use the
  // paid channel)
  const offPeakSteer = steer ? offPeakBusy(config.home, id)?.offPeakId : undefined;
  if (!offpeak) {
    enqueue(config.home, id, {
      text: body,
      task: taskPath,
      timeoutSec,
      steer: Boolean(steer),
      offPeakSteer,
      ...(startPlanInfo ? { startPlan: { providerId: startPlanInfo.providerId } } : {}),
      ...(taskType ? { taskType } : {}),
    });
  }

  let spawned = false;
  let pid = livePidOf(config.home, id);
  if (!pid) {
    // The runner is always backgrounded (decisions D12): while a pending exists the connection must
    // be held unanswered by the runner
    const logFd = openSync(path.join(ensureRunsDir(config.home, id), 'runner.log'), 'a', PRIVATE_FILE_MODE);
    const child = spawn(process.execPath, [path.resolve(process.argv[1]), '_runner', id], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref(); // note unref() does not return this, so it cannot be chained
    closeSync(logFd);
    spawned = true;
    pid = child.pid;
  }

  if (!wait) {
    const queued = readdirSync(path.join(dir, 'queue')).filter((f) => f.endsWith('.json')).length;
    if (json) {
      const op = ticket ?? (resumed ? { offPeakId: resumed.offPeakId, resumed: true } : null);
      console.log(JSON.stringify({
        id,
        sessionId: zcodeId(),
        queued,
        spawned,
        pid,
        ...(op ? { offpeak: op } : {}),
        ...(startPlanInfo ? { startPlan: { providerId: startPlanInfo.providerId } } : {}),
      }));
    } else if (resumed) {
      console.log(`send: the runner was restarted; continuing the off-peak dispatch ${resumed.offPeakId}`);
    } else if (ticket) {
      console.log(`send: took a ticket, queued in position ${ticket.position ?? '?'} (off-peak dispatch ${ticket.offPeakId})`);
    } else if (startPlanInfo) {
      console.log(`send: queued; runner pid ${pid} (this turn uses the start plan quota, ${startPlanInfo.providerId})`);
    } else {
      console.log(`send: queued; runner pid ${pid}`);
    }
    return;
  }

  // --wait polls with three exits. Queue waiting does not count against --timeout: there is no
  // deadline here; the turn's timeout is measured by the runner from session/send (SPEC-offpeak A.5)
  let queueSeen = null; // offpeak.json's updatedAt at the last printed position line: the runner refreshes it each poll
  for (;;) {
    // --stream prints one position line per poll while queued (SPEC-offpeak A.5)
    const op = stream && (ticket || resumed) ? readOffPeak(config.home, id) : null;
    if (offPeakQueueLine(op) && op.updatedAt !== queueSeen) {
      queueSeen = op.updatedAt;
      console.error(`stream: ${offPeakQueueLine(op)}`);
    }
    if (stream) {
      const tail = tailEvents(config.home, id, { fromOffset: streamOffset });
      printer.feed(tail.events);
      streamOffset = tail.nextOffset;
    }
    const mtime = existsSync(lastPath) ? statSync(lastPath).mtimeMs : -1;
    if (mtime > lastBaseline) {
      // The turn can end between the tail above and this check, and its last lines would be lost along with the
      // return (seen on Windows, where the runner often finishes right at a poll). Whatever was appended before
      // last.json is still part of the turn, so the tail is read once more before the result is printed
      if (stream) printer.feed(tailEvents(config.home, id, { fromOffset: streamOffset }).events);
      const last = readLast(config.home, id);
      printer?.flush();
      if (json) {
        console.log(JSON.stringify({ kind: 'last', id, sessionId: zcodeId(), summary: summarizeTurn(config.home, id), ...nulls(last) }));
      } else {
        console.log(`send: ${last.outcome}${last.reason ? ` (${last.reason})` : ''}`);
        const text500 = (last.lastText ?? '').slice(0, 500); // printed verbatim, newlines between paragraphs preserved
        if (text500) console.log(text500);
        console.log('');
        printTurnSummary(config.home, id);
      }
      process.exitCode = EXIT_BY_OUTCOME[last.outcome] ?? 4;
      return;
    }
    // The runner failed during startup: state has exited written (updatedAt newer than the dispatch)
    // but no new last → 4
    const state = readState(config.home, id);
    if (state?.phase === 'exited' && Date.parse(state.updatedAt) >= t0) {
      const reason = state.error ?? 'the runner failed to start';
      if (json) {
        console.log(JSON.stringify({ kind: 'runner-gone', id, sessionId: zcodeId(), outcome: 'exited', reason, lastText: null, usage: null, startedAt: null, endedAt: null, text: body, task: taskPath }));
      } else {
        console.log(`send: the runner is gone (${reason})`);
      }
      process.exitCode = 4;
      return;
    }
    // A pending never expires: pending.json existing means a pending — exit 5 directly (no time compare)
    const pending = readPendingChecked(pendingPath); // bad JSON gets a clear error
    if (pending) {
      if (json) {
        console.log(JSON.stringify({ id, sessionId: zcodeId(), ...pending }));
      } else if (pending.kind === 'question') {
        for (const q of pending.questions ?? []) {
          const options = (q.options ?? []).map((o) => o.label ?? o.value).join(', ');
          console.log(`send: pending question: ${q.question}${options ? ` (options: ${options})` : ''}`);
        }
      } else if (pending.kind === 'plan') {
        // A plan approval: say how to answer it, then the plan itself in full
        for (const line of [`send: pending plan approval — ${planApprovalHint(id)}`, ...planTextLines(pending.plan)]) console.log(line);
      } else {
        const input = JSON.stringify(pending.input ?? {});
        console.log(`send: pending approval: ${pending.toolName} ${input} — ${pending.reason ?? 'no reason given'}`);
        printPendingRuleNote(pending);
      }
      process.exitCode = 5;
      return;
    }
    // This known runner died without a new last: no way to redispatch — treat it as a turn anomaly
    let alive = false;
    if (pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (!alive) {
      // The --json exit has last.json's shape with nulls filled in; kind tells them apart
      const gone = {
        kind: 'runner-gone',
        id,
        sessionId: zcodeId(),
        outcome: 'exited',
        reason: `the runner is gone (pid ${pid})`,
        lastText: null,
        usage: null,
        startedAt: null,
        endedAt: null,
        text: body,
        task: taskPath,
      };
      // When an off-peak dispatch is unclosed, sending again would be blocked: suggest --offpeak
      // --resume or cancel
      const resumable = offPeakResumable(config.home, id);
      if (json) console.log(JSON.stringify(gone));
      else if (!resumable.reason) console.log(`send: the runner is gone (pid ${pid}), off-peak ${resumeHint(id, resumable.offPeakId)}`);
      else console.log(`send: the runner is gone (pid ${pid}); the queue still holds undispatched items, sending again would restart the runner`);
      process.exitCode = 4;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
}

/** last.json shape completion: missing fields become null. */
function nulls(last) {
  return {
    outcome: last?.outcome ?? null,
    reason: last?.reason ?? null,
    lastText: last?.lastText ?? null,
    usage: last?.usage ?? null,
    startedAt: last?.startedAt ?? null,
    endedAt: last?.endedAt ?? null,
    text: last?.text ?? null,
    task: last?.task ?? null,
    proofSummary: last?.proofSummary ?? null, // this turn's evidence summary (non-null only with evidence)
    resumeHint: last?.resumeHint ?? null, // the copyable resume command for timed-out/cancelled turns
  };
}
