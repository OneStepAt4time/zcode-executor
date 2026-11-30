// lib/cli/follow.mjs — the follow subcommand (shell layer): read-only tailing of runs/<id>/ files,
// waiting for a result or a pending.
// It holds no protocol connection and cancels nothing; --timeout expiring just means the observer
// leaves.
// During an off-peak dispatch (SPEC-offpeak E): whenever the off-peak lines (queue position,
// running, unsettled, how to resume) change, print them to stderr; --json's output carries offpeak.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { livePidOf, readLast, readState, runsDirOf, tailEvents } from '../runs.mjs';
import { getSession } from '../registry.mjs';
import { readOffPeak } from '../offpeak-send.mjs';
import { createStreamPrinter, EXIT_BY_OUTCOME, offPeakLines, parseFlags, planApprovalHint, planTextLines, printPendingRuleNote, printTurnSummary, readPendingChecked, summarizeTurn } from './common.mjs';

const POLL_MS = 200;
const RUNNER_APPEAR_GRACE_MS = 2000; // the grace period for a new runner to go from spawn to lock creation; during it "gone" is never judged

export async function run(argv) {
  const flags = parseFlags(argv, { boolean: ['--json', '--stream'], value: ['--timeout'] });
  const id = flags.positional[0];
  const { json, stream, timeout } = flags;
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: follow <id> [--timeout sec] [--stream] [--json]', 1);
  let timeoutSec;
  if (timeout !== undefined) {
    timeoutSec = Number(timeout);
    if (!Number.isInteger(timeoutSec) || timeoutSec <= 0) {
      throw new ExecutorError(`--timeout takes positive integer seconds, got: ${timeout}`, 1);
    }
  }
  const config = loadConfig();
  getSession(config.home, id); // not in the registry → throws 2

  const dir = runsDirOf(config.home, id);
  const lastPath = path.join(dir, 'last.json');
  const pendingPath = path.join(dir, 'pending.json');
  const lastBaseline = existsSync(lastPath) ? statSync(lastPath).mtimeMs : -1;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  let streamOffset = tailEvents(config.home, id, { fromOffset: 0 }).nextOffset;
  const printer = createStreamPrinter();
  const deadline = timeoutSec !== undefined ? Date.now() + timeoutSec * 1000 : null;
  // --json's sessionId is zcode's sess_ from the registry, null when absent, same as list;
  // read at output time: the runner may have just written it back after session/create during the follow
  const zcodeId = () => getSession(config.home, id).sessionId ?? null;
  // every --json output carries offpeak (offpeak.json verbatim, no credentials; null with no
  // off-peak dispatch), read at output time
  const print = (obj) => console.log(JSON.stringify({ ...obj, offpeak: readOffPeak(config.home, id) }));
  let offPeakSeen = '';

  let runnerSeenAlive = false;
  for (;;) {
    const offPeakNow = offPeakLines(config.home, id).join('\n');
    if (offPeakNow !== offPeakSeen) {
      offPeakSeen = offPeakNow;
      for (const line of offPeakNow ? offPeakNow.split('\n') : []) console.error(`follow: ${line}`);
    }
    // --stream calls tailEvents only once and puts the whole thing inside if (stream);
    // feed the stream before the last check, otherwise the last batch of events is dropped along with the return
    if (stream) {
      const tail = tailEvents(config.home, id, { fromOffset: streamOffset });
      printer.feed(tail.events);
      streamOffset = tail.nextOffset;
    }
    const mtime = existsSync(lastPath) ? statSync(lastPath).mtimeMs : -1;
    const pid = livePidOf(config.home, id);
    if (pid) runnerSeenAlive = true;
    if (mtime > lastBaseline) {
      // The turn can end between the tail above and this check, and its last lines would be lost along with the
      // return (seen on Windows, where the runner often finishes right at a poll). Whatever was appended before
      // last.json is still part of the turn, so the tail is read once more before the result is printed
      if (stream) printer.feed(tailEvents(config.home, id, { fromOffset: streamOffset }).events);
      const last = readLast(config.home, id);
      printer.flush();
      if (json) {
        print({ kind: 'last', id, sessionId: zcodeId(), summary: summarizeTurn(config.home, id), ...last });
      } else {
        console.log(`follow: ${last.outcome}${last.reason ? ` (${last.reason})` : ''}`);
        const text500 = (last.lastText ?? '').slice(0, 500); // printed verbatim, newlines between paragraphs preserved
        if (text500) console.log(text500);
        console.log('');
        printTurnSummary(config.home, id);
      }
      process.exitCode = EXIT_BY_OUTCOME[last.outcome] ?? 4;
      return;
    }
    // The runner failed to start: state exited (newer than follow's start) and no new last → 4,
    // unified with send's same exit
    const state = readState(config.home, id);
    if (state?.phase === 'exited' && Date.parse(state.updatedAt) >= startedMs) {
      printer.flush();
      if (json) {
        print({ kind: 'runner-gone', id, sessionId: zcodeId(), outcome: 'exited', reason: state.error ?? 'the runner is gone with no new result', lastText: null, usage: null, startedAt: null, endedAt: null, text: null, task: null });
      } else {
        console.log('follow: the runner is gone with no new result');
      }
      process.exitCode = 4;
      return;
    }
    const pending = readPendingChecked(pendingPath); // tolerant read; bad JSON gets a clear error
    if (pending) {
      printer.flush();
      if (json) {
        print({ id, sessionId: zcodeId(), ...pending });
      } else if (pending.kind === 'question') {
        for (const q of pending.questions ?? []) {
          const options = (q.options ?? []).map((o) => o.label ?? o.value).join(', ');
          console.log(`follow: pending question: ${q.question}${options ? ` (options: ${options})` : ''}`);
        }
      } else if (pending.kind === 'plan') {
        // A plan approval: say how to answer it, then the plan itself in full
        for (const line of [`follow: pending plan approval — ${planApprovalHint(id)}`, ...planTextLines(pending.plan)]) console.log(line);
      } else {
        console.log(`follow: pending approval: ${pending.toolName} ${JSON.stringify(pending.input ?? {})} — ${pending.reason ?? 'no reason given'}`);
        printPendingRuleNote(pending);
      }
      process.exitCode = 5;
      return;
    }
    if (deadline !== null && Date.now() > deadline) {
      // The observer leaves when time is up: no session/stop, no files written, the turn keeps running
      printer.flush();
      if (json) {
        print({ kind: 'follow-timeout', id, sessionId: zcodeId(), outcome: 'timeout', reason: `follow --timeout ${timeoutSec} seconds elapsed, nothing was cancelled`, lastText: null, usage: null, startedAt, endedAt: null, text: null, task: null });
      } else {
        console.log(`follow: the observer timeout (${timeoutSec} seconds) elapsed. Nothing was cancelled, the turn is still running; follow again to keep watching`);
      }
      process.exitCode = 3;
      return;
    }
    // The runner is gone: the pid disappeared after a living runner was seen (started, then gone);
    // or it never appeared within the grace period (never started)
    const aliveNow = livePidOf(config.home, id) !== null;
    if (aliveNow) runnerSeenAlive = true;
    const graceOver = Date.now() - startedMs > RUNNER_APPEAR_GRACE_MS;
    if (!aliveNow && (runnerSeenAlive || graceOver)) {
      printer.flush();
      const reason = runnerSeenAlive ? 'the runner is gone with no new result' : 'the runner never appeared (this session has no dispatch record yet)';
      if (json) {
        print({ kind: 'runner-gone', id, sessionId: zcodeId(), outcome: 'exited', reason, lastText: null, usage: null, startedAt: null, endedAt: null, text: null, task: null });
      } else {
        console.log(`follow: ${reason}`);
      }
      process.exitCode = 4;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
