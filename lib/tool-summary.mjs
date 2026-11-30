// lib/tool-summary.mjs — this turn's parsing (SPEC-watch-pane A, workflow layer): pure functions that parse tool
// calls, argument summaries, success/failure and reply text out of a stretch of events; they read no files, touch
// no protocol layer and know nothing of the runs directory.
// Shared by status (lib/cli/status.mjs), summarizeTurn (lib/cli/common.mjs) and the snapshot.
// Where the event shapes come from: verified.md, "tool argument locations and Bash success fields", 2026-10-02 (App 3.14.1):
// since ZCode 3.12, tool.updated's scheduled line carries inputOmitted:true without input, and the arguments live
// in model.streaming's kind:'tool_call'; the result line has no toolName and is merged by toolCallId; when Bash's
// exit code is non-zero, result.success is still true and the real outcome is in perf.detail.command (both perf
// locations payload.perf / payload.result.perf are accepted; observed in practice to be the latter).
import path from 'node:path';

/** Tools whose input.file_path carries a target path: status --json's file recognizes only these three (same meaning as before, not including Read). */
export const PATH_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

/** The argument summary's path tools have one more than file: Read (SPEC A's table: a path that was read is worth showing too). */
const SUMMARY_PATH_TOOLS = new Set(['Read', ...PATH_TOOLS]);

const SUMMARY_MAX = 200;
const PENDING_MAX = 2000;

/** Summary clipping: null/undefined and the empty string count as no summary and return null; overlong text is clipped to max characters. */
function clip(text, max) {
  if (text === undefined || text === null) return null;
  const s = String(text);
  if (s === '') return null;
  return s.length > max ? s.slice(0, max) : s;
}

/** A path under cwd is given relative, otherwise (or with cwd unknown) verbatim. A relative path is resolved against cwd and restored the same way. */
function relativeIfInside(cwd, filePath) {
  if (!cwd) return filePath;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  const rel = path.relative(cwd, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return filePath;
  return rel;
}

/** One-line argument summary (SPEC A's table): Bash takes the first line of command; the four file tools take file_path; Grep/Glob take pattern. */
export function toolSummary(toolName, input, cwd) {
  if (!input || typeof input !== 'object') return null;
  if (toolName === 'Bash') return clip(String(input.command ?? '').split('\n')[0], SUMMARY_MAX);
  // file_path is a model-generated argument with no type guarantee: a non-string counts as absent (returns null) and is never fed to the path function
  if (SUMMARY_PATH_TOOLS.has(toolName) && typeof input.file_path === 'string') {
    return clip(relativeIfInside(cwd, input.file_path), SUMMARY_MAX);
  }
  if (toolName === 'Grep' || toolName === 'Glob') return clip(input.pattern, SUMMARY_MAX);
  return null;
}

/** The full-text summary used for pendings (SPEC A): Bash gets the whole command; the four file tools get the path; other tools get the whole input as JSON. */
export function pendingSummary(toolName, input, cwd) {
  if (!input || typeof input !== 'object') return null;
  if (toolName === 'Bash') return input.command == null ? null : clip(String(input.command), PENDING_MAX);
  if (SUMMARY_PATH_TOOLS.has(toolName) && typeof input.file_path === 'string') {
    return clip(relativeIfInside(cwd, input.file_path), PENDING_MAX);
  }
  return clip(JSON.stringify(input), PENDING_MAX);
}

/** Reply lines (SPEC A): joined by message with newlines, empty lines dropped, only the last 8 lines kept, and past 800 characters total the front is dropped/clipped. */
export function replyLines(textDeltas) {
  let text = '';
  let lastId;
  let first = true;
  for (const d of textDeltas ?? []) {
    if (!first && d.assistantMessageId !== lastId) text += '\n';
    text += d.delta ?? '';
    lastId = d.assistantMessageId;
    first = false;
  }
  const lines = text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
    .slice(-8);
  let total = lines.reduce((n, l) => n + l.length, 0);
  while (total > 800 && lines.length > 0) {
    // Drop whole lines while that stays above the limit; only when dropping one would go under 800 is the front of
    // the first line clipped, keeping the last 800 characters
    if (total - lines[0].length >= 800) {
      total -= lines[0].length;
      lines.shift();
    } else {
      lines[0] = lines[0].slice(total - 800);
      total = 800;
    }
  }
  return lines;
}

/**
 * Markdown tail clipping (the replyMarkdown row of SPEC-watch-pane D's snapshot table): clean first (\r\n and lone
 * \r normalized to \n, control characters other than tab and newline removed including C1, leading/trailing
 * whitespace trimmed), then returned as is when within maxChars; when overlong, take maxChars characters from the
 * tail — if the cut point is already at the start of a line, begin there, otherwise move forward to after the next
 * newline (no move when none is found), and when landing on the second half of a surrogate pair give back one more
 * character rather than split one in half. When the removed part contains an odd number of fence lines (lines whose
 * trim starts with ```), the cut point fell inside a code block: after the ellipsis, reopen the block with the last
 * opening fence line (including the language name). When not in a code block and the kept part's first line starts
 * with | (cut in the middle of a table), search the removed part for the start of this table's run of | lines, and
 * only when the second line is a separator row, restore the header row and the separator row — a table without its
 * header cannot be drawn as a table.
 */
export function markdownTail(text, { maxChars = 1500 } = {}) {
  const clean = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    // \t and \n are kept: the former may be indentation, the latter is Markdown structure
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.length - maxChars;
  // When the cut point is already at the start of a line (cut is 0 or the byte to its left is \n), start there;
  // otherwise move forward to after the next newline
  const nl = cut === 0 || clean[cut - 1] === '\n' ? -1 : clean.indexOf('\n', cut);
  let start = nl === -1 ? cut : nl + 1; // start of a line; no move when no newline is found
  // When start lands on the second half of a surrogate pair (0xDC00–0xDFFF), give back one more character: a lone half surrogate renders as garbage
  if (start < clean.length && clean.charCodeAt(start) >= 0xdc00 && clean.charCodeAt(start) <= 0xdfff) start += 1;
  const removedLines = clean.slice(0, start).split('\n');
  if (removedLines[removedLines.length - 1] === '') removedLines.pop(); // the empty segment left by the newline before the cut point does not count as a line
  const fences = removedLines.filter((l) => l.trim().startsWith('```'));
  const inCode = fences.length % 2 === 1;
  const reopen = inCode ? `${fences[fences.length - 1].trim()}\n` : '';
  // The table is restored only when the cut point is outside a code block; walking back over the run of | lines
  // stops when the line before them is not a | line — that is where the table, and its header row, begins
  let tableHead = '';
  const keptFirst = clean.slice(start).split('\n')[0].trim();
  if (!inCode && keptFirst.startsWith('|')) {
    let head = removedLines.length;
    while (head > 0 && removedLines[head - 1].trim().startsWith('|')) head--;
    const isSeparator = (l) => /^[\s|:\-]+$/.test(l) && l.includes('-');
    if (head < removedLines.length - 1 && isSeparator(removedLines[head + 1])) {
      tableHead = `${removedLines[head].trim()}\n${removedLines[head + 1].trim()}\n`;
    }
  }
  return `…\n\n${reopen}${tableHead}${clean.slice(start)}`;
}

/**
 * The latest message's Markdown verbatim (the replyMarkdown row of SPEC-watch-pane D's snapshot table): the pane
 * draws the reply as Markdown, a shape replyLines' empty-line dropping and 8-line clip does not suit, so here the
 * verbatim text is given. The deltas of the last assistantMessageId are concatenated in order and handed to
 * markdownTail; with no deltas it returns ''.
 */
export function lastMessageMarkdown(textDeltas, { maxChars = 1500 } = {}) {
  const deltas = textDeltas ?? [];
  if (deltas.length === 0) return '';
  const lastId = deltas[deltas.length - 1].assistantMessageId;
  let text = '';
  for (const d of deltas) {
    if (d.assistantMessageId === lastId) text += d.delta ?? '';
  }
  return markdownTail(text, { maxChars });
}

/** This turn = the events after the last executor.send (summarizeTurn's existing approach); with no send an empty array returns. */
export function turnEvents(events) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    if (events[i]?.type === 'executor.send') return events.slice(i + 1);
  }
  return [];
}

/**
 * This turn's parsing (SPEC A): takes a stretch of events (pass them through turnEvents first for a single turn)
 * and returns { calls, reply, replyMarkdown }.
 * calls merges all the lines of the same call by toolCallId, in order of appearance; scheduled/started lines
 * without a toolCallId each count as one call; batch lines produce none. Arguments prefer model.streaming's
 * tool_call, then tool.updated's own input (the old shape), and only when both are missing and inputOmitted was
 * seen does permission.requested fill in as the fallback, matched by the same tool name.
 * state: done (has a result) / running (started without a result) / scheduled; ok only means something when done
 * (Bash looks at perf.detail.command, the others at result.success), null while unfinished.
 */
/**
 * @param {*} events
 * @param {*} param1
 */
export function parseTurn(events, { cwd } = {}) {
  const calls = [];
  const byId = new Map(); // toolCallId → call (intermediate form, mapped to the output shape at the end)
  const requestedByTool = new Map(); // toolName → [input]: approval inputs queue up, then backfill the calls whose arguments were omitted
  const textDeltas = [];
  const blankCall = (toolCallId) => ({
    toolCallId,
    toolName: null,
    input: undefined,
    omitted: false,
    started: false,
    done: false,
    result: null,
    perf: null,
  });
  const callOf = (toolCallId) => {
    let call = byId.get(toolCallId);
    if (!call) {
      call = blankCall(toolCallId);
      byId.set(toolCallId, call);
      calls.push(call);
    }
    return call;
  };
  for (const e of events ?? []) {
    const p = e?.payload ?? {};
    if (e?.type === 'model.streaming') {
      if (p.kind === 'tool_call' && p.toolCallId !== undefined) {
        const call = callOf(p.toolCallId);
        call.toolName = call.toolName ?? p.toolName ?? null;
        if (p.input !== undefined) call.input = p.input; // the authoritative argument source since 3.12, overriding tool.updated's own
      } else if (p.kind === 'text_delta') {
        textDeltas.push({ assistantMessageId: p.assistantMessageId, delta: p.delta });
      } // reasoning_delta and the like are not wanted
      continue;
    }
    if (e?.type === 'permission.requested') {
      if (p.toolName && p.input !== undefined) {
        const list = requestedByTool.get(p.toolName) ?? [];
        list.push(p.input);
        requestedByTool.set(p.toolName, list);
      }
      continue;
    }
    if (e?.type !== 'tool.updated') continue;
    if (p.kind === 'batch') continue; // a batch line only aggregates other calls' results and has no toolCallId of its own
    if (p.kind === 'result') {
      if (p.toolCallId === undefined) continue; // real-device result lines all carry toolCallId
      const call = callOf(p.toolCallId);
      call.done = true;
      call.result = p.result ?? null;
      call.perf = p.perf ?? p.result?.perf ?? null;
      continue;
    }
    // scheduled / started (all lines other than the old shape's result/batch are treated as these two, matching status's original behavior)
    let call;
    if (p.toolCallId !== undefined) {
      call = callOf(p.toolCallId);
    } else {
      call = blankCall(null); // each line without a toolCallId counts as one call
      calls.push(call);
    }
    call.toolName = call.toolName ?? p.toolName ?? null;
    if (p.input !== undefined && call.input === undefined) call.input = p.input; // the old shape carries input itself
    if (p.inputOmitted === true) call.omitted = true;
    if (p.kind === 'started') call.started = true;
  }
  for (const call of calls) {
    if (call.toolName && call.input === undefined && call.omitted) {
      // Only a same-named tool may backfill from its own permission.requested queue:
      // an unnamed placeholder call never consumes a named tool's (say Write's) approval input.
      const own = requestedByTool.get(call.toolName);
      if (own?.length) call.input = own.shift();
    }
  }
  return {
    // Calls whose tool name cannot be found (say only a result line, without scheduled/started) are not output:
    // all three consumers only recognize named tools
    calls: calls
      .filter((call) => call.toolName)
      .map((call) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        summary: toolSummary(call.toolName, call.input, cwd),
        state: call.done ? 'done' : call.started ? 'running' : 'scheduled',
        ok: okOf(call),
      })),
    reply: replyLines(textDeltas),
    replyMarkdown: lastMessageMarkdown(textDeltas),
  };
}

/** Success/failure: Bash looks at perf's command (a non-zero exit code or status failed is a failure), the others at result.success; null while unfinished. */
function okOf(call) {
  if (!call.done) return null;
  const command = call.perf?.detail?.command;
  if (call.toolName === 'Bash' && command) {
    const failed =
      (command.exitCode !== undefined && command.exitCode !== null && command.exitCode !== 0) ||
      command.status === 'failed';
    return !failed && call.result?.success !== false;
  }
  return call.result?.success !== false;
}
