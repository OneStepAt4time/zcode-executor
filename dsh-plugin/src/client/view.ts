// SPDX-License-Identifier: Apache-2.0
// Derived from zcode-executor (github.com/kyomio/zcode-executor) hooks/view.mjs (Apache-2.0);
// moved here on 2026-10-07. This file remains under Apache-2.0; see the upstream LICENSE for the
// full text.
// src/client/view.ts — pure computations for the watch pane: filter by owning repo, split into
// three sections, outcome and heading copy, elapsed badge, and the reply fold decision. Moved
// verbatim from zcode-executor's hooks/view.mjs (2026-10-07), adding TypeScript types without
// changing logic; semantics match its test/view.test.mjs (this plugin's test/view.test.mjs is an
// equivalent rewrite).
// CC mod-specific toastsFor / statusLine / applyLine / EMPTY_PANEL / startFailure were not
// carried over; scopeNote / repoName were also left off the move list (the pane layer handles
// those itself).
// The input is a watch --json snapshot; see the field table in zcode-executor PRD section 4 and
// lib/snapshot.mjs:242-260.
// Pure functions: no lib/ imports (keeping the mod-runtime convention of assuming no Node), no
// DOM access, no fetch.

/** Display shape of a tool call (a member of live-snapshot recentTools / activeTool). */
export interface ToolCall {
  toolName: string;
  summary?: string | null;
  ok?: boolean;
}

/** Pending detail (the two kinds in zcode-executor lib/snapshot.mjs:219-230). */
export interface PendingDetail {
  kind: 'permission' | 'question';
  toolName?: string | null;
  summary?: string | null;
  reason?: string | null;
  questionTexts?: Array<string | null>;
}

/** Off-peak queue status (zcode-executor lib/snapshot.mjs:205-206). */
export interface OffpeakQueue {
  phase: 'queued' | 'ready';
  position?: number | null;
}

/**
 * One session snapshot from watch --json. Every field except id may be missing (older CLI
 * versions and fault-tolerant degradation, SPEC user story 24); view functions treat
 * "missing" accordingly.
 */
export interface SessionSnapshot {
  id: string;
  sessionId?: string | null;
  title?: string | null;
  cwd?: string | null;
  repo?: string | null;
  phase?: string | null;
  task?: string | null;
  lastOutcome?: string | null;
  since?: string | null;
  lastEndedAt?: string | null;
  lastEndOutcome?: string | null;
  reply?: string[];
  replyMarkdown?: string | null;
  activeTool?: ToolCall | null;
  recentTools?: ToolCall[];
  pendingDetail?: PendingDetail | null;
  offpeakQueue?: OffpeakQueue | null;
}

/** Outcome and card heading copy for ended sessions + color name (color mapping belongs to the render layer). */
export interface Outcome {
  glyph: string;
  label: string;
  color: 'success' | 'warning' | 'error' | 'inactive' | 'suggestion';
}

/** Card heading: kind tells the layout which icon to use (pulse, wait spinner, otherwise glyph). */
export interface Head {
  kind: 'glyph' | 'pulse' | 'wait';
  glyph?: string;
  label: string;
  color: Outcome['color'];
}

// 30-minute window for an ended session to still render as a card (spec changed by the user on
// 2026-10-07; the CC mod original was 10 minutes); ended rows can be expanded into a card (the
// interaction lives in the pane/cards layer; this file only handles sectioning). For the reply
// fold threshold see the replyFold comment.
const RECENT_MS = 30 * 60 * 1000; // sessions ended within 30 minutes render as cards in the "ended" section
const DONE_LIMIT = 5;

const OUTCOMES: Record<string, Outcome> = {
  done: { glyph: '✓', label: 'Done', color: 'success' },
  timeout: { glyph: '◷', label: 'Timed out', color: 'warning' },
  failed: { glyph: '✕', label: 'Failed', color: 'error' },
  exited: { glyph: '✕', label: 'Failed', color: 'error' },
  cancelled: { glyph: '–', label: 'Cancelled', color: 'inactive' },
};

const timeOf = (iso?: string | null): number => (iso ? Date.parse(iso) : NaN);

/** Keep only sessions whose owning repo equals repo; when repo is null (a session not inside a git repo), keep all. Sessions with a null repo are hidden by the filter. */
export function filterByRepo(sessions: SessionSnapshot[], repo: string | null | undefined): SessionSnapshot[] {
  if (repo === null || repo === undefined) return [...sessions];
  return sessions.filter((s) => s.repo === repo);
}

/** Outcome copy for ended sessions: exited with no outcome record shows "Exited"; idle with no outcome shows "Idle". */
export function outcomeOf(session: SessionSnapshot): Outcome {
  const known = OUTCOMES[session.lastOutcome ?? ''];
  if (known) return known;
  if (session.phase === 'idle') return { glyph: '○', label: 'Idle', color: 'inactive' };
  if (session.lastOutcome === null || session.lastOutcome === undefined) return { glyph: '–', label: 'Exited', color: 'inactive' };
  return { glyph: '?', label: String(session.lastOutcome), color: 'inactive' };
}

/** Status copy and color for the card heading; kind tells the layout which icon to use (pulse, wait spinner, otherwise glyph). */
export function headOf(session: SessionSnapshot): Head {
  if (session.phase === 'stale') return { kind: 'glyph', glyph: '⚠', label: 'Run interrupted', color: 'error' };
  if (session.phase === 'pending') {
    const p = session.pendingDetail;
    const label = p?.kind === 'question'
      ? `Pending: ${p.questionTexts?.length ?? 0} question(s)`
      : `Pending: approval request (${p?.toolName ?? 'unknown tool'})`;
    return { kind: 'glyph', glyph: '⏸', label, color: 'warning' };
  }
  const q = session.offpeakQueue;
  if (session.phase === 'running' && q?.phase === 'queued') {
    return { kind: 'wait', label: q.position === null || q.position === undefined ? 'Off-peak queued' : `Off-peak queued (#${q.position})`, color: 'suggestion' };
  }
  if (session.phase === 'running' && q?.phase === 'ready') return { kind: 'wait', label: 'Off-peak slot ready, waiting to start', color: 'suggestion' };
  return { kind: 'pulse', label: 'Running', color: 'success' };
}

/** "N min" / "H h M min"; null when since is missing or unparseable (the card corner then shows nothing). */
export function elapsed(since: string | null | undefined, now: number): string | null {
  const t = timeOf(since);
  if (Number.isNaN(t)) return null;
  const m = Math.max(0, Math.floor((now - t) / 60000));
  if (m < 1) return 'under 1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Card corner: running shows "Running <span>", pending "Waited <span>", queued "Queued <span>"; stale shows just the duration. */
export function cornerOf(session: SessionSnapshot, now: number): string | null {
  const span = elapsed(session.since, now);
  if (span === null) return null;
  if (session.phase === 'stale') return span;
  if (session.phase === 'pending') return `Waited ${span}`;
  if (headOf(session).kind === 'wait') return `Queued ${span}`;
  return `Running ${span}`;
}

/**
 * Split into three sections: todo (pending, stale), doing (running, including off-peak queued),
 * ended (exited, idle). Ended sessions sort newest-first by since with missing-since last, and
 * only the first limit are kept (the pane passes 20; leaving it out keeps the CC mod value of
 * 5); those ended within 30 minutes go to recent (cards), the rest to rows (one line, expandable
 * into a card). counts.done is the total number of ended sessions and ignores limit.
 */
export function sectionsOf(sessions: SessionSnapshot[], now: number, limit: number = DONE_LIMIT): {
  todo: SessionSnapshot[];
  doing: SessionSnapshot[];
  recent: SessionSnapshot[];
  rows: SessionSnapshot[];
  counts: { todo: number; doing: number; done: number };
} {
  const newestFirst = (a: SessionSnapshot, b: SessionSnapshot) => {
    const ta = timeOf(a.since);
    const tb = timeOf(b.since);
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    return tb - ta;
  };
  const todo = sessions.filter((s) => s.phase === 'pending' || s.phase === 'stale').sort(newestFirst);
  const doing = sessions.filter((s) => s.phase === 'running').sort(newestFirst);
  const ended = sessions.filter((s) => s.phase === 'exited' || s.phase === 'idle').sort(newestFirst);
  const shown = ended.slice(0, limit);
  const isRecent = (s: SessionSnapshot) => {
    const t = timeOf(s.since);
    return !Number.isNaN(t) && now - t <= RECENT_MS;
  };
  return {
    todo,
    doing,
    recent: shown.filter(isRecent),
    rows: shown.filter((s) => !isRecent(s)),
    counts: { todo: todo.length, doing: doing.length, done: ended.length },
  };
}

/**
 * One line of a reply (used when collapsed): strips only layout-only Markdown markers and leaves
 * every content symbol untouched. Line-leading headings `# `, unordered list `- ` `* ` `+ `,
 * quote `> ` (the marker must be followed by a space to count); leading and trailing pipes on
 * table rows (lines starting with `|`); paired `**bold**` markers outside backtick code. Ordered
 * list numbers are kept (they express step order); `__` is never touched (often content like
 * `__init__`).
 * Layout-only lines return '': blank lines, `…`, code fences, table separator rows, and full-line
 * rules (`---` `***` `___`).
 */
export function plainLine(raw: string | null | undefined): string {
  const line = String(raw ?? '').trim();
  if (!line || line === '…' || /^(```|~~~)/.test(line)) return '';
  if (line.startsWith('|') && /^[\s|:-]+$/.test(line)) return ''; // table separator row | --- | :-: |
  if (/^([-*_])(\s*\1){2,}\s*$/.test(line)) return ''; // horizontal rule
  let text = line.replace(/^(#{1,6}|[-*+]|>)\s+/, '');
  if (line.startsWith('|')) text = text.replace(/^\|/, '').replace(/\|$/, '');
  return text.split(/(`[^`]*`)/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1'))).join('').trim();
}

/**
 * Whether to fold a reply: counts content-bearing lines of the raw text (plainLine non-empty)
 * and folds only past limit lines. Returns { fold, lines }: when fold is false the whole reply
 * renders as Markdown with no button; when true, lines holds the first limit lines shown while
 * collapsed.
 * limit = 2 mirrors the CC mod original value (settled the evening of 2026-10-07: the earlier
 * same-day change to 1 line was decided under the bad behavior where the non-fold branch was
 * hidden by CSS and short replies became entirely invisible; back to CC mod semantics — ≤2 lines
 * render whole, >2 lines collapse to two lines plus an expand button).
 */
export function replyFold(markdown: string | null | undefined, limit = 2): { fold: boolean; lines: string[] } {
  const lines = String(markdown ?? '').split('\n').map(plainLine).filter(Boolean);
  return { fold: lines.length > limit, lines: lines.slice(0, limit) };
}
