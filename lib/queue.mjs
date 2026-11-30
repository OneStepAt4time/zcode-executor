// This file owns: the delivery queue — enqueueing (enqueue, which writes queue/<ISO timestamp>-<hrtime>-<random>.json,
// filename order being the delivery order) and the queue-side reads (nextQueueFile, nextSteerFile), plus the redelivery cap (MAX_ATTEMPTS).
// Not responsible for: the queue item consumption loop and settlement (that is the runner in lib/run.mjs),
// or the other files of the runs directory (lib/runs.mjs).
// Used by: bin/zcode-executor (send enqueueing) and lib/run.mjs (consumption loop). Depends only on lib/config.mjs and lib/runs.mjs.
import { mkdirSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { PRIVATE_DIR_MODE, writeJsonAtomic } from './config.mjs';
import { ensureRunsDir, readJsonOrNull, snapshotTask } from './runs.mjs';

export const MAX_ATTEMPTS = 2; // a queue item is delivered at most 2 times; picked up beyond that it is dropped as failed

/**
 * Writes one delivery into queue/<ISO timestamp>-<hrtime>-<random>.json and returns the file path.
 * Filename order is the delivery order; hrtime keeps it ordered even within the same millisecond.
 * When offpeak is given (the {offPeakId} of an off-peak delivery) it is recorded verbatim in the queue item,
 * and the runner waits for that off-peak slot to become ready first.
 * When offPeakSteer is given (an interjection aimed at an off-peak turn, value is the offPeakId) it is recorded too:
 * if it is picked up only after the turn has ended, the runner drops it instead of treating
 * "an interjection during idle time = a normal delivery" and going through the paid channel.
 * When startPlan is given (the {providerId} of a start plan delivery) it is recorded as well: the runner uses it to push
 * the authorization and re-route turn by turn (decisions D21).
 * When task is given, the snapshot is left here and taskSha256 goes into the queue item (audit D3): enqueueing is the moment
 * the upper layer speaks, and from then on approval only recognizes the snapshot;
 * normal deliveries and off-peak deliveries both enqueue here; when the task slip cannot be read, throws ExecutorError(1) and does not enqueue.
 */
export function enqueue(home, sessionId, { text, task, timeoutSec, steer = false, offpeak, offPeakSteer, startPlan, taskType }) {
  const dir = ensureRunsDir(home, sessionId);
  const taskSha256 = task ? snapshotTask(dir, task) : null;
  const queueDir = path.join(dir, 'queue');
  mkdirSync(queueDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // Colons in the timestamp cannot go into a filename on Windows (ENOENT observed in practice), so they become
  // hyphens; the rest of the ISO string is fixed-width, so ordering by filename is unaffected.
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const name = `${stamp}-${process.hrtime.bigint()}-${randomUUID().slice(0, 8)}.json`;
  const file = path.join(queueDir, name);
  // offpeak ({offPeakId}) and offPeakSteer ride only on off-peak deliveries, startPlan ({providerId}) only on
  // start plan deliveries: the shape of a normal queue item is unchanged (SPEC-offpeak A.3, decisions D21)
  writeJsonAtomic(file, {
    text, task: task ?? null, ...(taskSha256 ? { taskSha256 } : {}), timeoutSec: timeoutSec ?? null, steer,
    ...(offpeak ? { offpeak } : {}), ...(offPeakSteer ? { offPeakSteer } : {}), ...(startPlan ? { startPlan } : {}),
    // taskType rides along when given (feature/bugfix/investigate): state.current is recorded from it and the investigate damage-control hint relies on it
    ...(taskType ? { taskType } : {}),
    queuedAt: new Date().toISOString(),
  });
  return file;
}

/** Path of the oldest queue item; null when empty. Filenames are ISO timestamp + hrtime, so sorting is the ordering. */
export function nextQueueFile(queueDir) {
  const entries = readdirSync(queueDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return entries[0] ? path.join(queueDir, entries[0]) : null;
}

/** On pickup, bumps attempts by one and persists it, returning the item; the redelivery count survives a crash. */
export function bumpAttempts(file) {
  const item = readJsonOrNull(file) ?? {};
  item.attempts = (item.attempts ?? 0) + 1;
  writeJsonAtomic(file, item);
  return item;
}

/** The oldest steer item in the queue; null when there is none. */
export function nextSteerFile(queueDir) {
  for (const f of readdirSync(queueDir).filter((f) => f.endsWith('.json')).sort()) {
    const file = path.join(queueDir, f);
    const item = readJsonOrNull(file);
    if (item?.steer) return { file, item };
  }
  return null;
}
