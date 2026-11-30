// lib/cli/watch.mjs — the watch subcommand (shell layer, SPEC-watch-pane D): read-only and resident,
// watching every session in the registry and printing one full snapshot whenever some entry's
// snapshot changes; the sole data source of the observation panel mod (hooks/register.mjs).
// Snapshot content and event reading belong to lib/snapshot.mjs; the owning repository uses
// common.mjs's repoOf computed on the spot (with caching).
// Not responsible: snapshot fields, the panel's filtering and rendering; writes no files, never
// touches the protocol layer, spends no quota.
// Exiting (always with code 0, no stack trace): the reader disconnects (stdout EPIPE), the parent
// process is gone (ppid becomes 1, adopted by
// init/launchd), or SIGTERM/SIGINT. It does not rely on stdin — when the mod spawns the child, stdin
// is closed from the start.
// On errors: a read failure for one session only skips that entry (one stderr line, watch: <id>
// <reason>); when the registry fails to read for 10 consecutive rounds it exits 1 (RULES §5: 1 means
// "could not start").
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadConfig } from '../config.mjs';
import { loadRegistry } from '../registry.mjs';
import { readLast, readState, runsDirOf } from '../runs.mjs';
import { createTurnReader, snapshotOf } from '../snapshot.mjs';
import { parseFlags, repoOf, worktreeStatus } from './common.mjs';

const pollMs = Number(process.env.ZCODE_EXECUTOR_WATCH_POLL_MS) || 200;
const idleMs = Number(process.env.ZCODE_EXECUTOR_WATCH_IDLE_MS) || 2000;
const debounceMs = Number(process.env.ZCODE_EXECUTOR_WATCH_DEBOUNCE_MS) || 300;
const REGISTRY_MAX_FAILURES = 10;
const PHASE_TEXT = {
  running: 'executing',
  pending: 'pending',
  stale: 'executor interrupted',
  idle: 'idle',
  exited: 'ended',
};

/** File fingerprint: size + mtime; unreadable (not created / deleted) counts as one fixed value. */
function fileSig(filePath) {
  try {
    const s = statSync(filePath);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

const filesSig = (home, id, names) => names.map((n) => fileSig(path.join(runsDirOf(home, id), n))).join('|');

/** Active judgment (SPEC D): state's phase is running/pending, or pending.json exists; an unreadable state (null) counts as inactive. */
function isActive(home, id, state) {
  if (existsSync(path.join(runsDirOf(home, id), 'pending.json'))) return true;
  return state?.phase === 'running' || state?.phase === 'pending';
}

/** One human-readable summary line (SPEC D's example: x_af149b61 executing T4-board-display ▸ Edit src/board/CardFlow.tsx). */
function humanLine(snap) {
  const phaseText = PHASE_TEXT[snap.phase] ?? snap.phase;
  const task = snap.task ? ` ${path.basename(snap.task, path.extname(snap.task))}` : '';
  const tool = snap.activeTool ? ` ▸ ${snap.activeTool.toolName}${snap.activeTool.summary ? ` ${snap.activeTool.summary}` : ''}` : '';
  return `${snap.id} ${phaseText}${task}${tool}`;
}

export async function run(argv) {
  const { json } = parseFlags(argv, { boolean: ['--json'] });
  const home = loadConfig().home;
  const registryPath = path.join(home, 'sessions.json');

  let alive = true;
  const exitNow = (code) => {
    alive = false;
    process.exit(code); // resident process: exit directly without waiting on handles (pointless to linger once stdout is severed)
  };
  process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE') exitNow(0); // the reader is gone
    else throw err;
  });
  process.on('SIGTERM', () => exitNow(0));
  process.on('SIGINT', () => exitNow(0));

  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

  const sessions = new Map(); // id → { entry, json, lastSentAt, pendingSnap, reader, running, finalEvents, filesSig, idleCheckedAt }
  let firstRound = true;
  let registrySig = null; // the last seen sessions.json fingerprint
  let registryBroken = false; // the last read was broken: the fingerprint compare is untrustworthy, retry every round from now on
  let registryFailures = 0;

  if (json) write({ type: 'hello', repo: worktreeStatus(process.cwd()).repo });

  const emit = (st, snap, shown) => {
    st.shown = shown;
    st.lastSentAt = Date.now();
    if (json) write({ type: 'session', session: snap });
    else process.stdout.write(`${shown}\n`);
  };

  const round = () => {
    if (process.ppid === 1) exitNow(0); // the parent process is gone (adopted by init/launchd)

    // ① Registry: re-read only when the fingerprint changed; retry every round after a broken read,
    // exiting 1 after 10 consecutive failures
    let entries = null;
    try {
      const sig = fileSig(registryPath);
      if (registryBroken || sig !== registrySig) {
        // entries that are null or lack a string id are skipped: one broken entry must not blow up the whole loop
        entries = Object.values(loadRegistry(home).sessions).filter((e) => e && typeof e.id === 'string');
        registrySig = sig;
        registryBroken = false;
        registryFailures = 0;
      }
    } catch (err) {
      registryFailures += 1;
      registryBroken = true;
      console.error(`watch: the registry cannot be read (${err?.message ?? err})`);
      if (registryFailures >= REGISTRY_MAX_FAILURES) {
        console.error(`watch: the registry has failed to read for ${REGISTRY_MAX_FAILURES} consecutive rounds, exiting`);
        exitNow(1);
      }
    }

    if (entries) {
      for (const id of [...sessions.keys()]) {
        if (!entries.some((e) => e.id === id)) {
          sessions.delete(id); // the reader is released together with the accumulated output (a long turn's event array is not small)
          if (json) write({ type: 'removed', id });
        }
      }
      for (const e of entries) {
        const st = sessions.get(e.id);
        if (st) {
          if (JSON.stringify(st.entry) !== JSON.stringify(e)) {
            // the entry's content changed (e.g. lastOutcome updated): clear the fingerprint and reset
            // the idle-compare time, recompute next round
            st.entry = e;
            st.filesSig = null;
            st.idleCheckedAt = 0;
          }
        } else {
          sessions.set(e.id, { entry: e, shown: null, lastSentAt: 0, pendingSnap: null, reader: null, running: false, finalEvents: null, filesSig: null, idleCheckedAt: 0 });
        }
      }
    }

    // ② Emit the debounced ones that came due first: the newest copy accumulated in the window
    const nowMs = Date.now();
    for (const st of sessions.values()) {
      if (st.pendingSnap && nowMs - st.lastSentAt >= debounceMs) {
        emit(st, st.pendingSnap.snap, st.pendingSnap.shown);
        st.pendingSnap = null;
      }
    }

    // ③ Compute a snapshot per session
    for (const st of sessions.values()) {
      const id = st.entry.id;
      try {
        const now = Date.now();
        // A session idle the whole time only compares the four files' fingerprints when due; the
        // fingerprint is taken before state so state can never be older than the recorded fingerprint
        // (the other order — state changing right between the two steps — would print an old phase
        // while recording the new fingerprint, then skip forever)
        const idleSig = !st.running && now - st.idleCheckedAt >= idleMs ? filesSig(home, id, ['state.json', 'last.json', 'pending.json', 'offpeak.json']) : null;
        // state and last are read once per round, and before reading events: the runner ends a turn as
        // "all turn events appended → write last.json →
        // update state" (lib/run.mjs's turn wind-down), so reading in this order guarantees the events
        // are never older than them (otherwise you get an "ended + stale reply" snapshot)
        const state = readState(home, id); // tolerant read: bad JSON / missing both return null
        const active = isActive(home, id, state);
        let justEnded = false;
        if (active) {
          st.running = true;
        } else if (st.running) {
          justEnded = true; // it was running last round: read this round to the end so the reply is complete
          st.running = false;
        } else {
          if (idleSig === null) continue; // not time to compare yet
          st.idleCheckedAt = now;
          if (idleSig === st.filesSig) continue; // unchanged does not count as a change
          st.filesSig = idleSig;
        }

        const last = readLast(home, id); // idle-skipped sessions need not read it, but it must come before the events
        // Events are read only while active (the file can reach 121MB); after a session ends, the last
        // read is kept and the reply never regresses
        let turnEvents;
        if (active || justEnded) {
          st.reader ??= createTurnReader(path.join(runsDirOf(home, id), 'events.jsonl'));
          turnEvents = st.reader.read().events;
          st.finalEvents = turnEvents;
        } else {
          turnEvents = st.finalEvents; // a session that never ran is null: reply falls back to lastText (SPEC D)
        }

        const snap = snapshotOf({ home, entry: st.entry, repo: repoOf(st.entry), turnEvents, state, last });
        const shown = json ? JSON.stringify(snap) : humanLine(snap); // human-readable mode dedupes by that line; a changed timestamp with unchanged text does not print
        if (shown === st.shown) {
          st.pendingSnap = null; // identical to what was printed: also void any stale snapshot waiting in the debounce window
          continue; // unchanged content is not printed
        }
        if (firstRound || now - st.lastSentAt >= debounceMs) {
          emit(st, snap, shown); // the first round does not debounce
        } else {
          st.pendingSnap = { snap, shown }; // the window has not elapsed: note it down, print the newest when due
        }
      } catch (err) {
        console.error(`watch: ${id} ${err?.message ?? err}`); // this entry skips this round; never drag down the whole watch
      }
    }

    if (firstRound && !registryBroken) {
      // The first round only completes after a successful registry read: while it stays broken, synced
      // is never sent — the downstream mod treats
      // "ended before synced" as a failed start (one notice), and only "ended after synced" as a
      // disconnect worth restarting
      firstRound = false;
      if (json) write({ type: 'synced' });
    }
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  while (alive) {
    round();
    if (!alive) break;
    await sleep(pollMs);
  }
}
