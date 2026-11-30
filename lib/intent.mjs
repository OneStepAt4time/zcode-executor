// This file owns: the two sources of material for model approval (workflow layer) —
// gatherIntent: this session's intent entries {source:'task'|'send'|'steer', text}, in time order;
// task slips are kept whole, sends/steers keep only the most recent 10.
// gatherPriorActions: the toolName list of the tool.updated events with kind
// scheduled/started in this turn (after the latest executor.send), at most 30 entries. Both are pure reads that touch no files.
// Not responsible for: projectDoc (AGENTS.md/CLAUDE.md is read by the gate layer itself — the gate must not import the workflow layer back),
// producing and persisting events, or truncating and rendering intents (lib/review/prompt.mjs).
// Used by: the runner wiring in lib/run.mjs (getIntent / getPriorActions).
// Depends on: node:path, node:process, lib/runs.mjs (fault-tolerant line reads go through forEachEventLine; task slip snapshots).
import path from 'node:path';
import process from 'node:process';
import { readTaskSnapshot, forEachEventLine } from './runs.mjs';

const MAX_PRIOR_ACTIONS = 30;
const MAX_RECENT_TURNS = 10; // send/steer intents keep only the most recent 10; task slips are exempt from this limit

// events.jsonl is read purely: a file that does not exist yet and bad lines are both treated as nothing —
// a missing piece of material only makes the judgment coarser, it must never blow up the gate

/**
 * Intent entries (in time order):
 * - executor.send → {source:'send', text: body}, immediately followed by its task slip {source:'task', text: full text}.
 *   The full text is read only from the snapshot left at enqueue time (tasks/<taskSha256>.md next to events.jsonl, audit D3),
 *   never from the task path inside the event: that file lives in the execution copy where the executor side can rewrite it,
 *   so reading it live would let the executor write "what the user said" itself.
 *   When the snapshot is missing (events written by an older version), unreadable, or its hash does not match, skip it and log one line
 *   to stderr — a missing piece of evidence only makes approval fall back to a human more often;
 * - executor.steer → {source:'steer', text: the interjection body}.
 * Volume: task slips are kept whole; send/steer keep only the most recent MAX_RECENT_TURNS entries — the more
 * interjections, the costlier the context, and the task slip is the contract, so it must not be crowded out by the count.
 */
export function gatherIntent(eventsPath) {
  const entries = [];
  const runDir = path.dirname(eventsPath);
  forEachEventLine(eventsPath, (line) => {
    if (!line.includes('"type":"executor.send"') && !line.includes('"type":"executor.steer"')) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return; // a bad line is skipped, not fatal
    }
    if (event.type === 'executor.send') {
      entries.push({ source: 'send', text: event.text ?? '' });
      if (!event.task) return;
      const snapshot = readTaskSnapshot(runDir, event.taskSha256);
      if (snapshot === null) {
        process.stderr.write(`intent: task slip ${event.task} has no usable snapshot (written by an older version, or the snapshot is missing or was modified), not used as approval evidence\n`);
      } else {
        entries.push({ source: 'task', text: snapshot });
      }
      return;
    }
    if (event.type === 'executor.steer') {
      entries.push({ source: 'steer', text: event.text ?? '' });
    }
  });
  const conversational = entries.filter((e) => e.source !== 'task');
  const keep = new Set(conversational.slice(-MAX_RECENT_TURNS));
  return entries.filter((e) => e.source === 'task' || keep.has(e));
}

/**
 * Summary of the tool calls already executed in this turn: only the events after the latest executor.send
 * count as this turn (executor.send is persisted at delivery time and the turn is triggered by it); the
 * scheduled/started pair of tool.updated events carry toolName (the "first delivery on a real device" event
 * flow in verified.md), result/batch do not carry it and do not need it.
 */
export function gatherPriorActions(eventsPath) {
  let lastSendOffset = -1;
  forEachEventLine(eventsPath, (line, offset) => {
    if (line.includes('"type":"executor.send"')) lastSendOffset = offset;
  });
  if (lastSendOffset === -1) return [];
  const names = [];
  forEachEventLine(eventsPath, (line, offset) => {
    if (names.length >= MAX_PRIOR_ACTIONS) return; // cap reached
    if (offset === lastSendOffset) return; // the send line itself
    if (!line.includes('"tool.updated"')) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return; // a bad line is skipped, not fatal
    }
    if (event.type !== 'tool.updated') return;
    const kind = event.payload?.kind;
    if (kind !== 'scheduled' && kind !== 'started') return;
    if (event.payload?.toolName) names.push(event.payload.toolName);
  }, { fromOffset: lastSendOffset });
  return names;
}
