/** Structural minimal mirror of the host session directory row: SessionSummary.cwd plus the 0.1.7 retainedBy.mainView reference count.
 *  Both id shapes are accepted: the host SessionSummary.sessionId; simplified shapes in tests/preview stubs use id. */
export interface SessionRowLike {
    readonly sessionId?: string;
    readonly id?: string;
    readonly cwd?: string;
    readonly retainedBy?: Readonly<{
        mainView?: number;
    }>;
}
/** Structural minimal mirror of the host workspace row: Workspace.path and Workspace.updatedAt (ISO-8601 string). */
export interface WorkspaceRowLike {
    readonly path?: string;
    readonly updatedAt?: string;
}
/**
 * The cwd of the main-view session: the first row in the directory with retainedBy.mainView > 0.
 * A row without cwd (sub-agent rows and the like) likewise counts as absent — returns null and the
 * caller falls back to the workspace path.
 * rows is a plain array, first come first served in order (the same pick as the official
 * publishMain); the wiring may pass ctx.sessions.list() in its original order or
 * Object.values(byId); this function does not sort.
 * @param rows - The rows of ctx.sessions.list.
 * @returns The cwd of the main-view session, or null when there is no main-view row or the cwd is missing.
 */
export declare function mainSessionCwdOf(rows: ReadonlyArray<SessionRowLike>): string | null;
/**
 * The main-view session's id: the same row as mainSessionCwdOf (the first row with
 * retainedBy.mainView > 0). The id is the sessionId parameter of the store's fetch requests (for
 * remote sessions the virtual `zr~<serverId>~<id>` form, which the bridge reroutes by). Both id
 * shapes of a row are accepted (see the SessionRowLike note); when both are missing, null — no
 * parameter means local behavior.
 * @param rows - The rows of ctx.sessions.list.
 * @returns The main-view session's id, or null when there is no main-view row or the id is missing.
 */
export declare function mainSessionIdOf(rows: ReadonlyArray<SessionRowLike>): string | null;
/** The virtual session id prefix of the zen-remote plugin bridge (`zr~<serverId>~<original id>`, same as src/virtual-id.ts). */
export declare const VIRTUAL_ID_PREFIX = "zr~";
/** The "side" the pane data lives on: local, or a remote primary server (serverId is the second segment of the virtual id). */
export type SessionSide = {
    readonly kind: 'local';
} | {
    readonly kind: 'remote';
    readonly serverId: string;
};
/**
 * Session id → side: the `zr~` prefix + a non-empty serverId segment = remote side; local ids
 * (session-…), null, and bad shapes with no serverId segment after the prefix all count as local
 * (a bad virtual id hitting the local routes fails naturally and never hangs the pane). The
 * same-side check only compares the serverId string, without interpreting it.
 * @param id - The main session id (mainSessionIdOf's output; null = no main session).
 * @returns The side.
 */
export declare function sideOfSessionId(id: string | null): SessionSide;
/** Whether the two sides are the same: local only matches local; two remote sides also compare serverId (switching sessions on the same server is the same side). */
export declare function sideEquals(a: SessionSide, b: SessionSide): boolean;
/**
 * The workspace-list cwd fallback: a single entry is taken via path directly; with several
 * entries the most recent updatedAt wins (ISO-8601 strings sort lexicographically in time order;
 * a missing updatedAt counts as oldest, same instant first come first served). Returns null for
 * an empty list or a winner without a path.
 * @param items - The rows of ctx.workspaces.list.
 * @returns The workspace path, or null when nothing is usable.
 */
export declare function pickWorkspacePath(items: ReadonlyArray<WorkspaceRowLike>): string | null;
//# sourceMappingURL=session-cwd.d.ts.map
