// This file owns: the registry — reading and writing <home>/sessions.json (loadRegistry / saveSession / getSession).
// The shape is in SPEC "storage": { sessions: { [sessionId]: entry } }; the entry fields are those of new's registry entry.
// Not responsible for: any persistence outside the registry (events / pending / queue live in runs/<id>/, owned by the runner),
// or creating the session itself. Used by: bin/zcode-executor (new / list) and the runner.
// Depends on: lib/errors.mjs, lib/config.mjs (writeJsonAtomic for atomic persistence).
// It also names the session modes a registry entry can carry (SESSION_MODES / sessionModeOf), the way
// lib/tiers.mjs names the thought levels: `new` validates against it and the runner hands it to session/create.
import { mkdirSync, openSync, readFileSync, closeSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { ExecutorError } from './errors.mjs';
import { writeJsonAtomic } from './config.mjs';

/**
 * The session modes this plugin creates zcode sessions with (docs/verified.md "app-server protocol", 2026-09-07:
 * mode is an optional session/create parameter). `plan` only reads the code and proposes a plan for approval,
 * `build` edits. The app-server accepts other modes as well; they are deliberately not offered here.
 */
export const SESSION_MODES = Object.freeze(['plan', 'build']);

const SAVE_LOCK_RETRY_MS = 20;
const SAVE_LOCK_TIMEOUT_MS = 5000;
const syncSleep = (ms) => {
  // saveSession is a synchronous function (both bin and the runner call it on a synchronous path), so synchronous sleeping uses Atomics.wait
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Registry file path: <home>/sessions.json. */
export function registryPath(home) {
  return path.join(home, 'sessions.json');
}

/**
 * Reads the registry. A missing file returns the empty registry { sessions: {} } (the normal state before
 * the first new, not an error); bad JSON throws ExecutorError(1) naming the file path.
 */
export function loadRegistry(home) {
  let raw;
  try {
    raw = readFileSync(registryPath(home), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { sessions: {} };
    throw new ExecutorError(`cannot read the registry ${registryPath(home)}: ${err.message}`, 1);
  }
  let given;
  try {
    given = JSON.parse(raw);
  } catch {
    throw new ExecutorError(`the registry is not valid JSON: ${registryPath(home)}. Fix it or delete the file (after deleting, recover old sessions the native zcode way)`, 1);
  }
  if (given === null || typeof given !== 'object' || Array.isArray(given) || typeof given.sessions !== 'object' || given.sessions === null) {
    throw new ExecutorError(`the registry has the wrong shape (a sessions object is required): ${registryPath(home)}`, 1);
  }
  return given;
}

/**
 * Writes (or overwrites) one registry entry with atomic persistence and returns it. The key is the local
 * dispatch id (entry.id, D13); the same id overwrites the old entry. The whole read-modify-write holds
 * <home>/sessions.lock: concurrent news all do a read-modify-write, and without the lock they would overwrite
 * each other and lose sessions. When the lock cannot be taken, retry every 20ms for at most 5 seconds; the finally block removes the lock.
 */
export function saveSession(home, entry) {
  mkdirSync(home, { recursive: true });
  const lockPath = path.join(home, 'sessions.lock');
  const deadline = Date.now() + SAVE_LOCK_TIMEOUT_MS;
  let lockFd;
  for (;;) {
    try {
      lockFd = openSync(lockPath, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() > deadline) {
        throw new ExecutorError(`timed out waiting for the registry lock (${SAVE_LOCK_TIMEOUT_MS}ms): ${lockPath}. There may be abnormal leftovers; confirm no concurrent new is running, then delete it`, 1);
      }
      syncSleep(SAVE_LOCK_RETRY_MS);
    }
  }
  try {
    const registry = loadRegistry(home);
    registry.sessions[entry.id] = entry;
    writeJsonAtomic(registryPath(home), registry);
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone
    }
  }
  return entry;
}

/** Pure read: fetch a registry entry by id; throws ExecutorError(2) when it is not in the registry, hinting at zcode-executor list. */
export function getSession(home, sessionId) {
  const { sessions } = loadRegistry(home);
  // sessions is a plain object, so direct lookup by names like constructor or __proto__ would return the built-ins on the prototype chain
  const entry = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : undefined;
  if (!entry) {
    throw new ExecutorError(`session ${sessionId} is not in the registry; run zcode-executor list to see the sessions there are`, 2);
  }
  return entry;
}

/**
 * Partially updates one registry entry (e.g. the runner writing lastOutcome); throws 2 the same way when it is not
 * in the registry. Returns the updated entry. Concurrent writes are serialized by saveSession's registry lock.
 */
export function updateSession(home, sessionId, patch) {
  return saveSession(home, { ...getSession(home, sessionId), ...patch });
}

/**
 * The session mode of a registry entry, for session/create and for list / status. Entries written before the
 * mode was stored have none and are build sessions. A value outside SESSION_MODES (a hand-edited registry)
 * reads as build as well, so no other app-server mode can be reached through the registry file.
 * @param {*} entry registry entry
 * @returns {'plan'|'build'}
 */
export function sessionModeOf(entry) {
  return SESSION_MODES.includes(entry?.mode) ? entry.mode : 'build';
}
