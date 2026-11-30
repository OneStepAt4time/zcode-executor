// hooks/view.mjs — pure computation for the watch pane (decisions D22): repo filtering, the three sections, labels, toast decisions, status bar text.
// It draws nothing (hooks/pane.mjs) and never talks to the engine (hooks/register.mjs). Its input is a watch --json snapshot;
// see SPEC-watch-pane D (local record) and PRD section 4 for the fields. Does not import lib/: the mod runtime has no Node.

const RECENT_MS = 10 * 60 * 1000; // sessions that ended within the last 10 minutes show as cards under "ended"
const DONE_LIMIT = 5;

const OUTCOMES = {
  done: { glyph: '✓', label: 'Completed', color: 'success' },
  timeout: { glyph: '◷', label: 'Timed out', color: 'warning' },
  failed: { glyph: '✕', label: 'Failed', color: 'error' },
  exited: { glyph: '✕', label: 'Failed', color: 'error' },
  cancelled: { glyph: '–', label: 'Cancelled', color: 'inactive' },
};

const timeOf = (iso) => (iso ? Date.parse(iso) : NaN);

/** Keeps only sessions whose owning repo equals repo; when repo is null (Claude session not in a git repo), keeps all. Sessions with a null repo are hidden by the filter. */
export function filterByRepo(sessions, repo) {
  if (repo === null || repo === undefined) return [...sessions];
  return sessions.filter((s) => s.repo === repo);
}

/** Outcome label for ended sessions: exited with no outcome record shows "Exited"; idle with none shows "Idle". */
export function outcomeOf(session) {
  const known = OUTCOMES[session.lastOutcome];
  if (known) return known;
  if (session.phase === 'idle') return { glyph: '○', label: 'Idle', color: 'inactive' };
  if (session.lastOutcome === null || session.lastOutcome === undefined) return { glyph: '–', label: 'Exited', color: 'inactive' };
  return { glyph: '?', label: String(session.lastOutcome), color: 'inactive' };
}

/** Status label and color for a card head; kind tells the layout which icon to use (pulse, wait spinner, glyph for the rest). */
export function headOf(session) {
  if (session.phase === 'stale') return { kind: 'glyph', glyph: '⚠', label: 'Process interrupted', color: 'error' };
  if (session.phase === 'pending') {
    const p = session.pendingDetail;
    const label = p?.kind === 'question'
      ? `Pending: ${p.questionTexts?.length ?? 0} question(s)`
      : `Pending: approval request (${p?.toolName ?? 'unknown tool'})`;
    return { kind: 'glyph', glyph: '⏸', label, color: 'warning' };
  }
  const q = session.offpeakQueue;
  if (session.phase === 'running' && q?.phase === 'queued') {
    return { kind: 'wait', label: q.position === null || q.position === undefined ? 'In off-peak queue' : `In off-peak queue, position ${q.position}`, color: 'suggestion' };
  }
  if (session.phase === 'running' && q?.phase === 'ready') return { kind: 'wait', label: 'Off-peak ready, waiting to start', color: 'suggestion' };
  return { kind: 'pulse', label: 'Running', color: 'success' };
}

/** "N min", "N hr M min"; returns null when since is missing or unparseable (the card corner then shows nothing). */
export function elapsed(since, now) {
  const t = timeOf(since);
  if (Number.isNaN(t)) return null;
  const m = Math.max(0, Math.floor((now - t) / 60000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr ${m % 60} min`;
}

/** Card corner, top right: running shows "Ran", pending "Waited", queued "Queued"; interrupted shows just the duration. */
export function cornerOf(session, now) {
  const span = elapsed(session.since, now);
  if (span === null) return null;
  if (session.phase === 'stale') return span;
  if (session.phase === 'pending') return `Waited ${span}`;
  if (headOf(session).kind === 'wait') return `Queued ${span}`;
  return `Ran ${span}`;
}

/**
 * Three sections: todo (pending, interrupted), running (including off-peak queued), and ended (exited, idle).
 * Ended sessions sort newest-first by since with missing-since ones last, keeping only the first 5; of those, sessions
 * that ended within 10 minutes go into recent (cards) and the rest into rows (one line each).
 * counts.done is the total number of ended sessions, not capped at 5.
 */
export function sectionsOf(sessions, now) {
  const newestFirst = (a, b) => {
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
  const shown = ended.slice(0, DONE_LIMIT);
  const isRecent = (s) => {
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

/** Status bar text: counts only running turns (excluding off-peak queued) and pending ones; returns undefined when both are zero (clearing the status bar). */
export function statusLine(sessions) {
  const running = sessions.filter((s) => s.phase === 'running' && headOf(s).kind === 'pulse').length;
  const pending = sessions.filter((s) => s.phase === 'pending').length;
  const parts = [];
  if (running > 0) parts.push(`${running} turn(s) running`);
  if (pending > 0) parts.push(`${pending} pending`);
  return parts.length === 0 ? undefined : `zcode: ${parts.join(', ')}`;
}

/**
 * Toasts to fire between two snapshots of the same session. Fires nothing when prev is missing (not in the baseline).
 * One toast each for entering pending and entering interrupted; a changed lastEndedAt means a turn ended
 * (phase is not checked: with back-to-back queue dispatches, idle may flash past in between).
 */
export function toastsFor(prev, next) {
  if (!prev) return [];
  const name = next.title || next.id;
  const out = [];
  if (next.phase === 'pending' && prev.phase !== 'pending') out.push(`zcode ${name} ${headOf(next).label}`);
  if (next.phase === 'stale' && prev.phase !== 'stale') out.push(`zcode ${name} process interrupted`);
  if (next.lastEndedAt && next.lastEndedAt !== prev.lastEndedAt) {
    // the outcome comes from lastEndOutcome in last.json: the runner writes last.json before updating the registry, so a sample taken between the two writes still sees the old lastOutcome
    out.push(`zcode ${name} turn ended: ${outcomeOf({ ...next, lastOutcome: next.lastEndOutcome ?? next.lastOutcome }).label}`);
  }
  return out;
}

/** Scope note at the top of the pane: notes that all projects are shown when not inside a git repository. */
export function scopeNote(repo) {
  return repo === null || repo === undefined ? 'Not in a git repository; showing all projects' : null;
}

/** Last path segment of the repo root, used in the one-line-per-session ended list. */
export function repoName(session) {
  const p = session.repo ?? session.cwd ?? '';
  return p.split('/').filter(Boolean).pop() ?? '';
}

/** Initial value for the panel data (same shape as ZcodeExecutorPanel in types/index.d.ts). */
export const EMPTY_PANEL = { sessions: {}, repo: null, synced: false, updatedAt: null, link: 'starting', message: null };

/**
 * Handles one line of watch --json output (PRD section 4). Pure function: takes the panel data, the baseline, this line,
 * and the current clock text, and returns the new panel data, new baseline, toasts to fire, and status bar text
 * (a null status means this line leaves the status bar untouched). hello starts a new baseline; snapshots before synced
 * only enter the baseline and fire no toasts (no catch-up toasts after a reconnect); on synced the baseline is swapped in wholesale.
 * Toasts apply only to this project's sessions (the same filter as the panel and status bar).
 */
export function applyLine(panel, baseline, msg, clockText) {
  const statusOf = (p) => statusLine(filterByRepo(Object.values(p.sessions), p.repo));
  const keep = { panel, baseline, toasts: [], status: null };
  if (msg?.type === 'hello') {
    return { ...keep, panel: { ...panel, repo: msg.repo ?? null, synced: false }, baseline: {} };
  }
  if (msg?.type === 'session' && msg.session?.id) {
    const s = msg.session;
    if (!panel.synced) return { ...keep, baseline: { ...baseline, [s.id]: s } };
    const inScope = panel.repo === null || s.repo === panel.repo;
    const next = { ...panel, sessions: { ...panel.sessions, [s.id]: s }, updatedAt: clockText };
    return { ...keep, panel: next, toasts: inScope ? toastsFor(panel.sessions[s.id], s) : [], status: statusOf(next) };
  }
  if (msg?.type === 'removed' && msg.id) {
    if (!panel.synced) {
      const { [msg.id]: _gone, ...rest } = baseline;
      return { ...keep, baseline: rest };
    }
    const { [msg.id]: _gone, ...rest } = panel.sessions;
    const next = { ...panel, sessions: rest, updatedAt: clockText };
    return { ...keep, panel: next, status: statusOf(next) };
  }
  if (msg?.type === 'synced') {
    const next = { ...panel, sessions: { ...baseline }, synced: true, link: 'live', message: null, updatedAt: clockText };
    return { ...keep, panel: next, baseline: {}, status: statusOf(next) };
  }
  return keep;
}

/** Explanation shown in the pane when watch fails to start: only mentions the nodePath setting when the text clearly points at a missing node. */
export function startFailure(reason) {
  const text = String(reason ?? '').trim() || 'watch exited without any output';
  const noNode = /env: .?node|ENOENT|No such file|not found/i.test(text);
  return `Failed to start watch: ${text}${noNode ? '. You can set the node path (nodePath) in the plugin settings' : ''}`;
}

/**
 * One line of a reply as plain text (used while collapsed): strips only purely typographic Markdown markers and leaves
 * every symbol inside content untouched. Headings at line start (`# `), unordered list markers `- ` `* ` `+ `, quotes `> `
 * (the marker must be followed by a space to count); leading and trailing pipes of table rows (lines starting with `|`);
 * and paired `**bold**` markers outside backtick code. Ordered-list numbers are kept (they carry step order); `__` is
 * always left alone (usually content like `__init__`).
 * Purely typographic lines return '': empty lines, `…`, code fences, table separator rows, and full-line rules (`---` `***` `___`).
 */
export function plainLine(raw) {
  const line = String(raw ?? '').trim();
  if (!line || line === '…' || /^(```|~~~)/.test(line)) return '';
  if (line.startsWith('|') && /^[\s|:-]+$/.test(line)) return ''; // table separator row | --- | :-: |
  if (/^([-*_])(\s*\1){2,}\s*$/.test(line)) return ''; // horizontal rule
  let text = line.replace(/^(#{1,6}|[-*+]|>)\s+/, '');
  if (line.startsWith('|')) text = text.replace(/^\|/, '').replace(/\|$/, '');
  return text.split(/(`[^`]*`)/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1'))).join('').trim();
}

/**
 * Whether to fold a reply: counts content-bearing lines of the raw text (plainLine non-empty) and folds only past limit lines.
 * Returns { fold, lines }: when fold is false the whole text renders as Markdown with no button; when true, lines holds
 * the first limit lines shown while collapsed.
 */
export function replyFold(markdown, limit = 2) {
  const lines = String(markdown ?? '').split('\n').map(plainLine).filter(Boolean);
  return { fold: lines.length > limit, lines: lines.slice(0, limit) };
}
