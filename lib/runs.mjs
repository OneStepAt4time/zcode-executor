// This file owns: the layout of the runs/<local id>/ directory and its file primitives — paths (runsDirOf),
// pure reads (readJsonOrNull, readState, readLast), liveness of the runner (livePidOf), phase determination
// (phaseOf / phaseFromState, shared by status/list/watch), tail-reading events (tailEvents, shared by --stream
// and status), fault-tolerant deletion (removeFileIfExists), appending events (appendEvent), persisting an end
// state for a delivery that never started (writeEndedLast), atomic lock creation (tryLinkLock), creating and
// tightening directories (ensureRunsDir), and task slip snapshots (snapshotTask / readTaskSnapshot, audit D3).
// Not responsible for: the queue (lib/queue.mjs), the runner's life (lib/run.mjs), or the exit-code table and CLI parsing.
// Used by: lib/run.mjs, lib/offpeak-send.mjs, lib/offpeak-run.mjs, lib/queue.mjs and the lib/cli subcommands. Depends only on lib/errors.mjs and lib/config.mjs (atomic writes).
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, writeFileAtomic, writeJsonAtomic } from './config.mjs';

/** Pure read of a JSON file: missing or half-written both return null; every writer goes through atomic persistence. */
export function readJsonOrNull(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** The <home>/runs/<sessionId> directory. */
export function runsDirOf(home, sessionId) {
  return path.join(home, 'runs', sessionId);
}

/**
 * Creates <home>/runs/<sessionId> and tightens it, together with <home>/runs, to current-user-only
 * (audit D5), returning the session directory.
 * New directories are 0700 right away; the chmod patches up 0755 directories left by older versions —
 * the 0644 files persisted inside earlier then become unreachable to everyone as well.
 * The data directory's root is left alone: the default execution-copy root worktrees/ lives under it too, and
 * other users (a build user in a container and the like) may need to traverse it.
 */
export function ensureRunsDir(home, sessionId, { onWarn = warnToStderr, chmod = chmodSync } = {}) {
  const dir = runsDirOf(home, sessionId);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  for (const each of [path.dirname(dir), dir]) {
    try {
      chmod(each, PRIVATE_DIR_MODE);
    } catch (err) {
      // When tightening fails (the directory is not owned by the current user and the like) the delivery is not
      // blocked: this layer is only defense in depth, and the files themselves are still persisted at 0600;
      // but it is not silent either, so debugging can see the directory permissions are still too wide
      onWarn(`runs: failed to tighten the directory to 0700 (${err?.code ?? err?.message ?? err}); continuing the delivery, the directory may still be too permissive: ${each}`);
    }
  }
  return dir;
}

function warnToStderr(message) {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // nowhere left to say it if even stderr cannot be written
  }
}

const TASKS_DIR = 'tasks';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const sha256Of = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * Stores the task slip's content as of this moment into <dir>/tasks/<sha256>.md and returns that sha256 (audit D3).
 * The task slip lives in the execution copy as the skill requires, where the executor side can rewrite it; approval
 * treats it as "what the user said", so the evidence must be recorded at the moment of delivery, outside the
 * execution copy, and from then on only this copy counts (readTaskSnapshot). The executor side keeps reading the
 * original file and is unaffected.
 * Throws ExecutorError(1) when it cannot be read.
 */
export function snapshotTask(dir, taskPath) {
  let content;
  try {
    content = readFileSync(taskPath);
  } catch (err) {
    throw new ExecutorError(`cannot read the --task file: ${taskPath}: ${err.message}`, 1);
  }
  const sha256 = sha256Of(content);
  const tasksDir = path.join(dir, TASKS_DIR);
  mkdirSync(tasksDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // Rewritten every time: if someone tampered with the file of the same name, this restores it to the content matching its name
  writeFileAtomic(path.join(tasksDir, `${sha256}.md`), content);
  return sha256;
}

/**
 * Reads the full text of a task slip snapshot. A sha256 that is not 64 hex digits, a missing file, or content
 * that does not match the sha256 all return null —
 * the caller (lib/intent.mjs) then does not use it as approval evidence and does not fall back to the original file.
 */
export function readTaskSnapshot(dir, sha256) {
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
  let content;
  try {
    content = readFileSync(path.join(dir, TASKS_DIR, `${sha256}.md`));
  } catch {
    return null;
  }
  return sha256Of(content) === sha256 ? content.toString('utf8') : null;
}

/** Reads the pid in the given lock file: returns the pid while the process is alive, null when it is dead / there is no lock / the content is bad. */
export function livePidOfLockFile(lockPath) {
  const lock = readJsonOrNull(lockPath);
  const pid = lock?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return err?.code === 'EPERM' ? pid : null; // EPERM = exists but is not ours, still counts as alive
  }
}

/** Reads the pid in the lock: returns the pid while the process is alive, null when it is dead / there is no lock / the content is bad. */
export function livePidOf(home, sessionId) {
  return livePidOfLockFile(path.join(runsDirOf(home, sessionId), 'lock'));
}

/** Pure read of runs/<id>/state.json; null when there is none. */
export function readState(home, sessionId) {
  return readJsonOrNull(path.join(runsDirOf(home, sessionId), 'state.json'));
}

/** Pure read of runs/<id>/last.json; null when there is none. */
export function readLast(home, sessionId) {
  return readJsonOrNull(path.join(runsDirOf(home, sessionId), 'last.json'));
}

/**
 * Session phase determination (shared by status and list): pending.json present → pending;
 * state says running/pending but the pid is dead → stale; no state → idle; otherwise state.phase.
 */
export function phaseOf(home, sessionId) {
  return phaseFromState(home, sessionId, readState(home, sessionId));
}

/** Same as phaseOf, but the state is read by the caller and passed in: watch reads state once per round so the phase and the other fields share a source. */
export function phaseFromState(home, sessionId, state) {
  if (existsSync(path.join(runsDirOf(home, sessionId), 'pending.json'))) {
    // A pending is checked against the pid the same way: with the runner dead nobody consumes the pending, report stale
    return livePidOf(home, sessionId) ? 'pending' : 'stale';
  }
  if (!state) return 'idle';
  if (state.phase === 'running' || state.phase === 'pending') {
    return livePidOf(home, sessionId) ? 'running' : 'stale';
  }
  return state.phase;
}

/**
 * Reads the newly appended complete lines of events.jsonl from a byte offset (shared by --stream and status).
 * Returns { events, nextOffset }: nextOffset points at the next unread byte (a half-written line waits for next time).
 */
export function tailEvents(home, sessionId, opts = {}) {
  return tailEventsFromFile(path.join(runsDirOf(home, sessionId), 'events.jsonl'), opts);
}

/** Same as tailEvents, but takes the events.jsonl path directly (used by intent.mjs). */
export function tailEventsFromFile(filePath, { fromOffset = 0 } = {}) {
  let size;
  try {
    size = statSync(filePath).size; // compare sizes first; return at once when nothing new grew
  } catch {
    return { events: [], nextOffset: fromOffset };
  }
  if (size <= fromOffset) return { events: [], nextOffset: fromOffset };
  const len = size - fromOffset;
  const buf = Buffer.alloc(len);
  let bytesRead;
  try {
    const fd = openSync(filePath, 'r');
    try {
      bytesRead = readSync(fd, buf, 0, len, fromOffset); // with a position, only the increment is read
    } finally {
      closeSync(fd);
    }
  } catch {
    return { events: [], nextOffset: fromOffset };
  }
  const text = buf.subarray(0, bytesRead).toString('utf8');
  const cut = text.lastIndexOf('\n');
  if (cut === -1) return { events: [], nextOffset: fromOffset }; // half-written line: wait for next time
  const events = text
    .slice(0, cut)
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l); // a bad JSON line is skipped, it does not drag down the whole batch
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return { events, nextOffset: fromOffset + Buffer.byteLength(text.slice(0, cut + 1), 'utf8') };
}

/**
 * Streams events.jsonl line by line in fixed 64 KiB chunks and calls onLine(line, byteOffsetOfLineStart) for
 * each complete non-empty line. Unlike tailEventsFromFile it never holds the whole file in memory, so a huge
 * events log (tens of thousands of telemetry lines) cannot balloon the process. A line or a multi-byte UTF-8
 * character split across a chunk border is reassembled from the byte remainder; a still-being-written file
 * (last line has no newline yet) and a missing file both call nothing; a read error returns silently, like
 * tailEventsFromFile — a missing piece of material must never blow up the reader.
 * fromOffset must point at a line start (byte 0 or a line start reported by a previous call).
 */
export function forEachEventLine(filePath, onLine, { fromOffset = 0 } = {}) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return; // file does not exist yet: nothing to read
  }
  const CHUNK_SIZE = 65536; // 64 KiB
  const chunk = Buffer.alloc(CHUNK_SIZE);
  let pending = Buffer.alloc(0); // bytes after the last newline so far: a line split across chunk borders
  let pendingStart = fromOffset; // file offset of the first pending byte
  let filePos = fromOffset;
  try {
    for (;;) {
      const { bytesRead } = readSync(fd, chunk, 0, CHUNK_SIZE, filePos);
      if (bytesRead === 0) return; // EOF: a trailing line without a newline is still being written, skip it
      // Always a copy of the fresh bytes: chunk is reused on the next readSync and must not be aliased
      const rest = pending.length === 0
        ? Buffer.from(chunk.subarray(0, bytesRead))
        : Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      const nl = rest.lastIndexOf('\n');
      if (nl === -1) {
        pending = rest; // no complete line in this stretch: carry the bytes over to the next chunk
        filePos += bytesRead;
        continue;
      }
      const complete = rest.subarray(0, nl);
      let lineStart = pendingStart;
      for (let i = 0; i < complete.length; i++) {
        if (complete[i] !== 0x0a) continue; // 0x0a = '\n'
        const line = complete.subarray(lineStart - pendingStart, i).toString('utf8');
        if (line.trim()) onLine(line, lineStart);
        lineStart = pendingStart + i + 1;
      }
      // the run up to the cut newline is a complete line too; it has no newline byte of its own inside `complete`
      const tailLine = complete.subarray(lineStart - pendingStart).toString('utf8');
      if (tailLine.trim()) onLine(tailLine, lineStart);
      pending = Buffer.from(rest.subarray(nl + 1));
      pendingStart += nl + 1;
      filePos += bytesRead;
    }
  } catch {
    // unreadable file: same fault tolerance as tailEventsFromFile — return silently
  } finally {
    closeSync(fd);
  }
}

/** Fault-tolerant deletion: a missing file is not an error. Every "delete it" of the runner and the shell goes through here. */
export function removeFileIfExists(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    // already gone
  }
}

/** Appends one event to events.jsonl (RULES §6: append-only, one object per line). */
export function appendEvent(eventsPath, event) {
  appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, { mode: PRIVATE_FILE_MODE }); // mode only applies on creation
}

/**
 * Persistence for when a delivery ends without ever starting (or the turn is no longer in the runner's hands):
 * last.json (same shape as a normal turn settlement, with lastText/lastMessageText/usage/startedAt null)
 * plus one executor.result event. outcome defaults to failed; an off-peak delivery cancelled while holding its
 * ticket is cancelled. The registry's lastOutcome and dequeueing are the caller's job.
 */
export function writeEndedLast(dir, { reason, text, task, outcome = 'failed' }) {
  const at = new Date().toISOString();
  writeJsonAtomic(path.join(dir, 'last.json'), {
    kind: 'last', outcome, reason, lastText: null, lastMessageText: null, usage: null, startedAt: null, endedAt: at, text: text ?? '', task: task ?? null,
  });
  appendEvent(path.join(dir, 'events.jsonl'), { type: 'executor.result', at, outcome, reason });
}

/**
 * Atomic lock creation: write a temp file, then linkSync it into the lock — linkSync failing with
 * EEXIST when the target exists leaves no race window. After success, read it back to confirm the pid is ours.
 */
export function tryLinkLock(lockPath) {
  const tmp = path.join(path.dirname(lockPath), `.lock-${process.pid}-${randomUUID().slice(0, 8)}`);
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx', mode: PRIVATE_FILE_MODE });
  try {
    linkSync(tmp, lockPath);
  } catch (err) {
    unlinkSync(tmp);
    if (err?.code !== 'EEXIST') throw err;
    return false;
  }
  unlinkSync(tmp);
  const got = readJsonOrNull(lockPath);
  if (got?.pid !== process.pid) {
    throw new ExecutorError(`lock content is abnormal (pid ${got?.pid ?? 'unknown'}), concurrency was broken; exit and retry`, 2);
  }
  return true;
}

/** Removes the lock file only when it belongs to the current process, so a live runner's lock is never removed by mistake. */
export function releaseLockIfOwned(lockPath) {
  const got = readJsonOrNull(lockPath);
  if (got?.pid === process.pid) removeFileIfExists(lockPath);
}

const RECLAIM_STALE_MS = 5000;

/**
 * Takes the session lock after serializing stale-lock reclaiming: the fast path is tryLinkLock first; when the
 * lock is held by a dead pid, this atomically grabs the sibling `.reclaim` mutex first, then rechecks and cleans
 * up the dead lock, so two runners can never delete each other's freshly created live lock.
 */
export function acquireSessionLock(lockPath, sessionId) {
  if (tryLinkLock(lockPath)) return;
  const pid = livePidOfLockFile(lockPath);
  if (pid) {
    throw new ExecutorError(`a runner is already running (pid ${pid}). To restart, use zcode-executor cancel ${sessionId}`, 2);
  }
  const reclaimPath = `${lockPath}.reclaim`;
  if (!tryLinkLock(reclaimPath)) {
    const reclaimMeta = readJsonOrNull(reclaimPath);
    if (reclaimMeta === null) {
      // .reclaim was just released by its holder (ENOENT); do not delete the file, only try one atomic takeover
      if (!tryLinkLock(reclaimPath)) {
        const retryPid = livePidOfLockFile(reclaimPath);
        throw new ExecutorError(
          retryPid
            ? `lock contention lost: another runner (pid ${retryPid}) is reclaiming ${sessionId}'s stale lock`
            : `lock contention lost: another runner is just now reclaiming ${sessionId}'s stale lock`,
          2,
        );
      }
    } else {
      const reclaimPid = livePidOfLockFile(reclaimPath);
      if (reclaimPid) {
        throw new ExecutorError(`lock contention lost: another runner (pid ${reclaimPid}) is reclaiming ${sessionId}'s stale lock`, 2);
      }
      let ageMs = 0;
      try {
        ageMs = Date.now() - statSync(reclaimPath).mtimeMs;
      } catch {
        ageMs = 0;
      }
      if (ageMs < RECLAIM_STALE_MS) {
        throw new ExecutorError(`lock contention lost: ${sessionId}'s stale lock reclaim is in its handover window; retry`, 2);
      }
      removeFileIfExists(reclaimPath);
      if (!tryLinkLock(reclaimPath)) {
        throw new ExecutorError(`lock contention lost: another runner is just now reclaiming ${sessionId}'s stale lock`, 2);
      }
    }
  }
  try {
    if (readJsonOrNull(reclaimPath)?.pid !== process.pid) {
      throw new ExecutorError(`lock contention lost: ownership of ${sessionId}'s stale lock reclaim was lost`, 2);
    }
    const recheck = livePidOfLockFile(lockPath);
    if (recheck) {
      throw new ExecutorError(`a runner is already running (pid ${recheck}). To restart, use zcode-executor cancel ${sessionId}`, 2);
    }
    removeFileIfExists(lockPath);
    if (!tryLinkLock(lockPath)) {
      throw new ExecutorError(`lock contention lost: another runner was just taking the lock on ${sessionId}`, 2);
    }
  } finally {
    releaseLockIfOwned(reclaimPath);
  }
}
