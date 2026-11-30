// lib/cli/cancel.mjs — the cancel subcommand (shell layer): write the stop/cancel marks, answer the
// pending on the user's behalf, and clear the queue.
// It only touches files and the signal conventions, never the protocol connection (the connection
// belongs to the runner; the runner sees cancel and sends session/stop).
// Off-peak dispatch: while a runner is alive the runner settles the ticket; when the runner is gone
// this settles via cancelLeftover in lib/offpeak-send (SPEC-offpeak D).
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { ExecutorError } from '../errors.mjs';
import { loadConfig, writeJsonAtomic } from '../config.mjs';
import { ensureRunsDir, livePidOf, readJsonOrNull, removeFileIfExists } from '../runs.mjs';
import { cancelLeftover } from '../offpeak-send.mjs';
import { getSession } from '../registry.mjs';
import { parseFlags, readPendingChecked } from './common.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, { boolean: [] });
  const id = flags.positional[0];
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: cancel <id>', 1);
  const config = loadConfig();
  getSession(config.home, id); // not in the registry → throws 2

  const dir = ensureRunsDir(config.home, id);
  writeJsonAtomic(path.join(dir, 'stop'), { at: new Date().toISOString() });
  writeJsonAtomic(path.join(dir, 'cancel'), { at: new Date().toISOString() });

  const pendingPath = path.join(dir, 'pending.json');
  const answerPath = path.join(dir, 'answer.json');
  const pending = readPendingChecked(pendingPath); // tolerant read; bad JSON gets a clear error
  if (pending) {
    // Answer the approval deny on the user's behalf (with requestId, otherwise the runner ignores it);
    // a question is not answered with {values:[]} — that would fail answer validation,
    // and the runner declines it when it sees the cancel file
    if (pending.kind === 'permission') {
      writeJsonAtomic(answerPath, { decision: 'deny', requestId: pending.requestId });
    }
  }

  // Clear the queue; the cleared items are kept — when the runner is gone we need to check whether
  // any held an off-peak dispatch. Tolerant deletion: the runner may be dequeuing at the same time
  const queueDir = path.join(dir, 'queue');
  const droppedItems = [];
  if (existsSync(queueDir)) {
    for (const f of readdirSync(queueDir).filter((f) => f.endsWith('.json'))) {
      droppedItems.push(readJsonOrNull(path.join(queueDir, f)));
      removeFileIfExists(path.join(queueDir, f));
    }
  }
  const dropped = droppedItems.length;

  const pid = livePidOf(config.home, id);
  if (pid) {
    console.log(`cancel: notified the runner (pid ${pid}) to stop the current turn and exit; cleared ${dropped} queue item(s)${pending ? '; the pending was answered deny' : ''}`);
  } else {
    // The runner is gone: nobody will consume the pending and answer files, so clean them up now —
    // don't leave a stale pending behind
    for (const f of [pendingPath, answerPath]) {
      try {
        unlinkSync(f);
      } catch {
        // was never there
      }
    }
    // An unclosed off-peak dispatch (the turn exited, or the runner crashed): nobody will settle the
    // ticket, so settle here (SPEC-offpeak D)
    const leftover = await cancelLeftover({ home: config.home, sessionId: id, dropped: droppedItems });
    const note = leftover
      ? `; the off-peak dispatch ${leftover.op.offPeakId} was closed out (ticket ${leftover.op.ticketId} ${leftover.settled ? 'settled' : 'settle failed, recorded in offpeak.json\'s unsettledTickets'})`
      : '';
    console.log(`cancel: the runner is gone; the pending and queue (${dropped} item(s)) were cleaned up${note}`);
  }
}
