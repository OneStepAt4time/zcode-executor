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
/** Off-peak queue state (zcode-executor lib/snapshot.mjs:205-206). */
export interface OffpeakQueue {
    phase: 'queued' | 'ready';
    position?: number | null;
}
/**
 * One session snapshot of watch --json. Every field except id may be missing (older CLIs and
 * fault-tolerant degradation, SPEC user story 24); view functions treat them as "absent".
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
/** The outcome copy and card-heading text of an ended session plus the color name (the color mapping belongs to the render layer). */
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
/** Keep only sessions whose owning repo equals repo; when repo is null (a session not inside a git repo), keep all. Sessions with a null repo are hidden by the filter. */
export declare function filterByRepo(sessions: SessionSnapshot[], repo: string | null | undefined): SessionSnapshot[];
/** Outcome copy for ended sessions: exited with no outcome record shows "Exited"; idle with no outcome shows "Idle". */
export declare function outcomeOf(session: SessionSnapshot): Outcome;
/** Status copy and color for the card heading; kind tells the layout which icon to use (pulse, wait spinner, otherwise glyph). */
export declare function headOf(session: SessionSnapshot): Head;
/** "N min" / "H h M min"; null when since is missing or unparseable (the card corner then shows nothing). */
export declare function elapsed(since: string | null | undefined, now: number): string | null;
/** Card corner: running shows "Running <span>", pending "Waited <span>", queued "Queued <span>"; stale shows just the duration. */
export declare function cornerOf(session: SessionSnapshot, now: number): string | null;
/**
 * Split into three sections: todo (pending, stale), doing (running, including off-peak queued),
 * ended (exited, idle). Ended sessions sort newest-first by since with missing-since last, and
 * only the first limit are kept (the pane passes 20; leaving it out keeps the CC mod value of
 * 5); those ended within 30 minutes go to recent (cards), the rest to rows (one line, expandable
 * into a card). counts.done is the total number of ended sessions and ignores limit.
 */
export declare function sectionsOf(sessions: SessionSnapshot[], now: number, limit?: number): {
    todo: SessionSnapshot[];
    doing: SessionSnapshot[];
    recent: SessionSnapshot[];
    rows: SessionSnapshot[];
    counts: {
        todo: number;
        doing: number;
        done: number;
    };
};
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
export declare function plainLine(raw: string | null | undefined): string;
/**
 * Whether to fold a reply: counts content-bearing lines of the raw text (plainLine non-empty)
 * and folds only past limit lines. Returns { fold, lines }: when fold is false the whole reply
 * renders as Markdown with no button; when true, lines holds the first limit lines shown while
 * collapsed.
 * limit = 2 mirrors the CC mod original value (settled the evening of 2026-10-07: the earlier
 * same-day change to 1 line was decided under the bad behavior where the non-fold branch was
 * hidden by CSS and short replies became entirely invisible; back to CC mod semantics — ≤2 lines
 * shown whole, >2 lines collapsed to two plus an expand button).
 */
export declare function replyFold(markdown: string | null | undefined, limit?: number): {
    fold: boolean;
    lines: string[];
};
//# sourceMappingURL=view.d.ts.map
