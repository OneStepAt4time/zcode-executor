// lib/snapshot.mjs — the session snapshot (SPEC-watch-pane D, workflow layer): reads one session's state/last/pending/
// offpeak plus this turn's events and assembles the snapshot object watch wants; also carries the turn event reader
// (the first read searches backwards from the file tail for the turn start, afterwards reads only the newly appended
// bytes by offset — the events file can reach hundreds of MB, so it must never be read whole). Pure reads: it writes
// no files and does not touch the protocol layer.
// Not responsible for: output formatting, polling, debouncing, exiting (the shell layer's watch subcommand file);
// computing the owning repo (the shell layer's repoOf — this file does not import the shell across layers, the caller computes it and passes it in).
// Where the event shapes come from: executor.send is persisted by lib/run.mjs with type always the first key, so
// line-start locating can rely on it alone; executor.gate / executor.result are written as { at, ...event } with
// at as the first key; lines zcode persists verbatim, such as model.streaming, have deliveryKind as their first
// key — the pre-filter matches by substring, independent of key order.
// The shapes of tool.updated / model.streaming / permission.requested follow verified.md 2026-10-02
// (App 3.14.1); the question-text field of pending.json is question (lib/pending.mjs questionResponse).
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { phaseFromState, readJsonOrNull, readLast, readState, runsDirOf } from './runs.mjs';
import { readOffPeak } from './offpeak-send.mjs';
import { markdownTail, parseTurn, pendingSummary, turnEvents as afterLastSend } from './tool-summary.mjs';

const BLOCK = 64 * 1024; // searching backwards for the turn start goes block by block; incremental reads use READ_CHUNK — reading a whole file into memory does not fit (up to 121MB observed on this machine)
const READ_CHUNK = 4 * 1024 * 1024; // the reader loops block by block: a single turn's file can exceed a hundred MB, and reading it whole would double the memory peak
const NL = 0x0a;
const SEND_MARKER = Buffer.from('{"type":"executor.send"', 'utf8'); // only executor.send guarantees type as the first key (lib/run.mjs), so line-start locating can rely on it
// Filter by string before parsing (SPEC D): telemetry lines are over ninety percent, only lines containing these
// strings are worth a JSON.parse;
// the executor entry carries no trailing quote so it also covers executor.send / gate / result / offpeak.*
const INTERESTING = ['"type":"model.streaming"', '"type":"tool.updated"', '"type":"executor.', '"type":"permission.requested"'];

function peekByte(fd, position) {
  const one = Buffer.alloc(1);
  return readSync(fd, one, 0, 1, position) === 1 ? one[0] : -1;
}

/** Whether the line starting at offset s begins with the send marker; when the marker crosses a block boundary, the missing bytes are read from the file and spliced in. */
function lineMatchesSend(fd, blockStart, buf, s) {
  for (let i = 0; i < SEND_MARKER.length; i++) {
    const pos = s + i;
    if (pos < buf.length) {
      if (buf[pos] !== SEND_MARKER[i]) return false;
      continue;
    }
    const one = Buffer.alloc(1);
    if (readSync(fd, one, 0, 1, blockStart + pos) !== 1 || one[0] !== SEND_MARKER[i]) return false;
  }
  return true;
}

/**
 * Reads backwards from the file tail in 64KB blocks, finds the last line starting with {"type":"executor.send",
 * and returns that line's starting byte offset (line start = the file's first byte, or the previous byte is a
 * newline); returns 0 when not found or the file does not exist.
 * Reads without reading whole: line starts are found byte by byte inside the block, and when the marker crosses a
 * block boundary the bytes outside it are spliced in to decide (lineMatchesSend).
 */
export function findTurnStart(filePath) {
  let size;
  try {
    size = statSync(filePath).size;
  } catch {
    return 0; // no file: the turn never started
  }
  const fd = openSync(filePath, 'r');
  try {
    let blockEnd = size;
    while (blockEnd > 0) {
      const blockStart = Math.max(0, blockEnd - BLOCK);
      const buf = Buffer.alloc(blockEnd - blockStart);
      let filled = 0;
      while (filled < buf.length) {
        const n = readSync(fd, buf, filled, buf.length - filled, blockStart + filled);
        if (n <= 0) break; // reached a truncated tail: judge by whatever could be read
        filled += n;
      }
      // Search line starts right-to-left inside the block: after every newline a new line begins; when the block's
      // head is itself a line start, look at the preceding byte
      for (let p = buf.length - 1; p >= 0; p--) {
        if (buf[p] !== NL) continue;
        const s = p + 1;
        if (s < buf.length && lineMatchesSend(fd, blockStart, buf, s)) return blockStart + s;
      }
      const headIsLineStart = blockStart === 0 || peekByte(fd, blockStart - 1) === NL;
      if (headIsLineStart && lineMatchesSend(fd, blockStart, buf, 0)) return blockStart;
      blockEnd = blockStart;
    }
  } finally {
    closeSync(fd);
  }
  return 0; // no send: read from the file head; downstream uses W1's turnEvents (no send means an empty turn)
}

/**
 * This turn's event reader (SPEC D "reading and refreshing"): read() returns { events, changed }.
 * The first read starts at findTurnStart's offset; afterwards only the new complete lines after the last offset
 // are read (a half-written line waits for next time);
 * only lines containing an INTERESTING string are parsed, bad lines are skipped; a fresh executor.send clears and
 * restarts the accumulation (send itself stays at the head of events; downstream takes the events after it with
 * W1's turnEvents). events is all of the current turn's filtered events, not an increment; changed says whether
 * new lines were read this time.
 */
export function createTurnReader(eventsPath) {
  let offset = null; // null = never read yet; not set while the file does not exist, the backwards search happens once it appears
  let events = [];
  const absorb = (text) => {
    for (const line of text.split('\n')) {
      if (!INTERESTING.some((m) => line.includes(m))) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // a bad line is skipped, it does not drag down the whole batch
      }
      if (ev?.type === 'executor.send') {
        events = [ev]; // new turn: clear and start over, send stays at the head
      } else {
        events.push(ev);
      }
    }
  };
  return {
    read() {
      let size;
      try {
        size = statSync(eventsPath).size;
      } catch {
        return { events, changed: false }; // file absent (turn not started or session deleted): what has accumulated stays as is
      }
      if (offset !== null && size < offset) {
        offset = null; // the file was replaced wholesale with a shorter one: search the turn start again
        events = []; // the old file's accumulated events are cleared too; the snapshot must not show events that no longer exist
      }
      if (offset === null) offset = findTurnStart(eventsPath);
      if (size <= offset) return { events, changed: false }; // nothing new grew
      const fd = openSync(eventsPath, 'r');
      let sawLine = false;
      try {
        const chunk = Buffer.alloc(Math.min(READ_CHUNK, size - offset));
        let pos = offset;
        let carry = null; // the half-written line carried over from the previous block, spliced onto the next one
        for (;;) {
          const want = Math.min(chunk.length, size - pos);
          let filled = 0;
          while (filled < want) {
            const n = readSync(fd, chunk, filled, want - filled, pos + filled);
            if (n <= 0) break;
            filled += n;
          }
          if (filled <= 0) break;
          const buf = carry ? Buffer.concat([carry, chunk.subarray(0, filled)]) : chunk.subarray(0, filled);
          const cut = buf.lastIndexOf(NL);
          if (cut === -1) {
            carry = Buffer.from(buf);
          } else {
            absorb(buf.toString('utf8', 0, cut));
            carry = cut + 1 < buf.length ? Buffer.from(buf.subarray(cut + 1)) : null;
            sawLine = true;
          }
          pos += filled;
          if (pos >= size) break;
        }
        offset = pos - (carry?.length ?? 0); // a half-written line does not count as read: the offset stops at its start, saved for next time
      } finally {
        closeSync(fd);
      }
      return { events, changed: sawLine };
    },
  };
}

/** A task path under cwd is given relative; outside it (or with cwd unknown) verbatim; non-strings and the empty string count as none. */
function pathInCwd(cwd, filePath) {
  if (typeof filePath !== 'string' || filePath === '') return null;
  if (!cwd) return filePath;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  const rel = path.relative(cwd, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return filePath;
  return rel;
}

/** How since is taken (SPEC D fallback table). taken/retaken are looked up in the raw event array the caller passes (during ticketing they are written before the send). */
function sinceOf({ phase, state, last, pending, offpeakQueue, turnEvents }) {
  if (phase === 'pending') return pending?.at ?? null;
  if (phase === 'running') {
    if (offpeakQueue) {
      const taken = [...(turnEvents ?? [])]
        .reverse()
        .find((e) => e?.type === 'executor.offpeak.taken' || e?.type === 'executor.offpeak.retaken');
      return taken?.at ?? state?.startedAt ?? null;
    }
    return state?.current?.startedAt ?? state?.startedAt ?? null;
  }
  if (phase === 'stale') return state?.updatedAt ?? null;
  if (phase === 'exited' || phase === 'idle') {
    // last.endedAt is used only when not earlier than state.startedAt (the previous turn's settlement must not cover this turn's start)
    if (last?.endedAt && (!state?.startedAt || last.endedAt >= state.startedAt)) return last.endedAt;
    return state?.updatedAt ?? null;
  }
  return null;
}

/**
 * Assembles one session's snapshot (SPEC D snapshot field table). entry is a registry entry; repo is the owning
 * repo computed by the caller; turnEvents is the event array from the reader, and null means this session has no
 * reader (it had already ended when watch started).
 * state / last are optional: passed in already read by the caller before the events are read (null also counts as
 * given); only read here when not given. The runner ends a turn in the order "turn events all appended → write
 * last.json → update state" (at the turn wrap-up in lib/run.mjs), so reading these two before the events means the
 * events are always at least as new, and a "finished + stale reply" snapshot cannot appear.
 * A broken file never fails the whole snapshot: that field is treated as "absent" (every JSON read is fault-tolerant).
 */
export function snapshotOf({ home, entry, repo, turnEvents, state = readState(home, entry?.id), last = readLast(home, entry?.id) }) {
  const id = entry?.id;
  const cwd = String(entry?.cwd ?? '');
  const phase = phaseFromState(home, id, state);
  const pending = readJsonOrNull(path.join(runsDirOf(home, id), 'pending.json'));
  const op = readOffPeak(home, id);
  const offpeakQueue =
    op?.phase === 'queued' || op?.phase === 'ready' ? { phase: op.phase, position: op.position ?? null } : null;
  const slice = afterLastSend(turnEvents ?? []); // events may carry the send itself at the head; parsing starts after it
  const { calls, reply: turnReply, replyMarkdown: turnReplyMarkdown } = parseTurn(slice, { cwd });

  const running = calls.filter((c) => c.state === 'running');
  const lastRunning = running[running.length - 1];
  // An interrupted turn leaves calls stuck at running, so activeTool is given only during a phase that is really running
  const activeTool = phase === 'running' && lastRunning ? { toolName: lastRunning.toolName, summary: lastRunning.summary } : null;
  const recentTools = calls
    .filter((c) => c.state === 'done')
    .slice(-5)
    .map((c) => ({ toolName: c.toolName, summary: c.summary, ok: c.ok }));

  let pendingDetail = null;
  if (pending?.kind === 'permission') {
    pendingDetail = {
      kind: 'permission',
      toolName: pending.toolName ?? null,
      summary: pendingSummary(pending.toolName, pending.input, cwd),
      reason: pending.reason ?? null,
    };
  } else if (pending?.kind === 'question') {
    const questions = Array.isArray(pending.questions) ? pending.questions : [];
    pendingDetail = { kind: 'question', questionTexts: questions.map((q) => q?.question ?? null) };
  } else if (pending?.kind === 'plan') {
    // A plan approval (kind "plan" in pending.json) is shown as the question it asks, with the plan as its text:
    // the pane types (types/index.d.ts) and the DSH client only know permission and question, and would otherwise
    // draw it as an approval request from an unknown tool, with nothing to read
    pendingDetail = { kind: 'question', questionTexts: [typeof pending.plan === 'string' ? pending.plan : null] };
  }

  // No reader given (the session had already ended when watch started): the reply is restored from last.json.
  // lastMessageText (the final reply verbatim, the newer field) wins — lastText is the whole turn concatenated
  // (mid-turn and final replies joined without a separator), while the pane wants "the latest message"; when an
  // older last.json lacks the field, fall back to lastText, matching the previous behavior. Multiple messages are
  // joined end to end and cannot be split back into lines, so the whole block counts as one line.
  const lastText = typeof last?.lastText === 'string' ? last.lastText.trim() : '';
  const lastMessage = typeof last?.lastMessageText === 'string' ? last.lastMessageText.trim() : '';
  const endedReply = lastMessage || lastText;
  const reply = turnEvents != null ? turnReply : endedReply ? [endedReply.slice(-800)] : [];
  // replyMarkdown takes the same branch (SPEC D snapshot table): without a reader the final reply verbatim wins there too
  const replyMarkdown = turnEvents != null ? turnReplyMarkdown : markdownTail(endedReply);

  // With a current delivery only current.task counts (a plain text delivery has no task slip; null stays null, no
  // fallback to the previous turn's); last.task is taken only when there is no current delivery
  const taskSource = state?.current ? state.current.task : last?.task;

  return {
    id,
    sessionId: entry?.sessionId ?? null,
    title: String(entry?.title ?? ''),
    cwd,
    lastOutcome: entry?.lastOutcome ?? null,
    repo,
    phase,
    task: pathInCwd(cwd, taskSource ?? null),
    since: sinceOf({ phase, state, last, pending, offpeakQueue, turnEvents }),
    lastEndOutcome: last?.outcome ?? null, // the "turn ended" hint uses this: the runner writes last.json before updating the registry's lastOutcome, so the registry lags one step
    lastEndedAt: last?.endedAt ?? null,
    reply,
    replyMarkdown,
    activeTool,
    recentTools,
    pendingDetail,
    offpeakQueue,
  };
}
