// src/client/session-cwd.ts — derivation of "the current project" (SPEC client half: prefer the
// main session row, fall back to the workspace list when there is no session). Pure function: no
// imports, no fetch, no DOM access, tolerant of missing fields (typeof guards).
//
// Row shape follows the structural mirror approach of dsh-zen-remote src/client/compat/types.ts:
// the two host versions have different types (0.1.1 SessionSummary in dsh-client-runtime, from
// 0.1.2 on in dsh-api-session-controller) and neither package is among this plugin's
// dependencies, so only the actually-read fields are mirrored — the mainView reading matches
// that file's mainSessionIdOf: retainedBy.mainView > 0 means "the main view currently has this
// session open", the same pick as the official uiSession publishMain (the first mainView retain
// in the table). Workspace fields match Workspace from ~/.dsh/profiles/node_modules/
// @deepseek-ai/dsh-workspace/lib/types/types.d.ts (path, updatedAt ISO-8601).
//
// Derive the "main session id" and the "side": remote sessions (via the dsh-zen-remote plugin
// bridge) use virtual ids of the form `zr~<serverId>~<original id>` inside the sub-client (the
// shape from zen-remote src/virtual-id.ts; serverId is 8 hex digits — only the prefix and the
// separator are checked here, the hex validation is not duplicated: if the bridge ever loosens
// the shape, a false positive could quietly make the pane show local data, which is more
// dangerous than tolerating a non-standard serverId). The side decides the pane's data source:
// fetch requests on the remote side carry `?sessionId=<virtual id>` and the bridge reroutes them
// to the main server; the local side omits it (requests hit the local routes).

/** Structural minimal mirror of the host session directory row: SessionSummary.cwd plus the 0.1.7 retainedBy.mainView reference count.
 *  Both id shapes are accepted: the host SessionSummary.sessionId; simplified shapes in tests/preview stubs use id. */
export interface SessionRowLike {
  readonly sessionId?: string;
  readonly id?: string;
  readonly cwd?: string;
  readonly retainedBy?: Readonly<{ mainView?: number }>;
}

/** Structural minimal mirror of the host workspace row: Workspace.path and Workspace.updatedAt (ISO-8601 string). */
export interface WorkspaceRowLike {
  readonly path?: string;
  readonly updatedAt?: string;
}

/**
 * The main-view session's cwd: the first row in the directory with retainedBy.mainView > 0.
 * A row without cwd (subagent rows and the like) likewise counts as none — returns null and the
 * caller falls back to the workspace path.
 * rows is a plain array, first-come-first-served in order (the same pick as the official
 * publishMain); the wiring can pass ctx.sessions.list() in its original order or
 * Object.values(of an byId table); this function does not sort.
 * @param rows - Rows from ctx.sessions.list.
 * @returns The main-view session's cwd, or null when there is no main-view row or the cwd is missing.
 */
export function mainSessionCwdOf(rows: ReadonlyArray<SessionRowLike>): string | null {
  const row = firstMainViewRow(rows);
  if (row === null) return null;
  return typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : null;
}

/**
 * The main-view session's id: the same row as mainSessionCwdOf (the first row with
 * retainedBy.mainView > 0). The id is the sessionId parameter of the store's fetch request (for
 * remote sessions the `zr~<serverId>~<id>` virtual form, by which the bridge reroutes). Rows
 * with either id shape are accepted (see the SessionRowLike note); null when both are missing —
 * omitting the parameter is the local behavior.
 * @param rows - Rows from ctx.sessions.list.
 * @returns The main-view session's id, or null when there is no main-view row or the id is missing.
 */
export function mainSessionIdOf(rows: ReadonlyArray<SessionRowLike>): string | null {
  const row = firstMainViewRow(rows);
  if (row === null) return null;
  if (typeof row.sessionId === 'string' && row.sessionId !== '') return row.sessionId;
  return typeof row.id === 'string' && row.id !== '' ? row.id : null;
}

/** The first main-view row in the directory (first-come-first-served, same as the official publishMain), or null if none. */
function firstMainViewRow(rows: ReadonlyArray<SessionRowLike>): SessionRowLike | null {
  for (const row of rows) {
    if ((row.retainedBy?.mainView ?? 0) > 0) return row;
  }
  return null;
}

/** Virtual session id prefix of the zen-remote plugin bridge (`zr~<serverId>~<original id>`, same as src/virtual-id.ts). */
export const VIRTUAL_ID_PREFIX = 'zr~';

/** The "side" hosting the pane data: local, or a remote main server (serverId is the second segment of the virtual id). */
export type SessionSide = { readonly kind: 'local' } | { readonly kind: 'remote'; readonly serverId: string };

/**
 * Session id to side: a `zr~` prefix plus a non-empty serverId segment means the remote side;
 * local ids (session-…), null, and malformed shapes without a serverId segment after the prefix
 * all count as local (a bad virtual id falling through to the local route is the natural
 * fallback and never hangs the pane). Same-side comparison only compares the serverId string
 * without interpreting its meaning.
 * @param id - The main session id (mainSessionIdOf's output; null = no main session).
 * @returns The side.
 */
export function sideOfSessionId(id: string | null): SessionSide {
  if (id === null || !id.startsWith(VIRTUAL_ID_PREFIX)) return { kind: 'local' };
  const rest = id.slice(VIRTUAL_ID_PREFIX.length);
  const separator = rest.indexOf('~');
  if (separator <= 0) return { kind: 'local' };
  return { kind: 'remote', serverId: rest.slice(0, separator) };
}

/** Whether two sides are the same side: local only matches local; remote sides additionally compare serverId (switching sessions on the same machine counts as the same side). */
export function sideEquals(a: SessionSide, b: SessionSide): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'remote' && b.kind === 'remote' ? a.serverId === b.serverId : true;
}

/**
 * The workspace list's cwd fallback: a single item takes its path directly; multiple items take
 * the one with the most recent updatedAt (ISO-8601 strings sort lexicographically = by time;
 * a missing updatedAt counts as oldest, ties resolved first-come-first-served). An empty list
 * or a selected item without path returns null.
 * @param items - Rows from ctx.workspaces.list.
 * @returns The workspace path, or null when no usable item exists.
 */
export function pickWorkspacePath(items: ReadonlyArray<WorkspaceRowLike>): string | null {
  let best: WorkspaceRowLike | null = null;
  for (const item of items) {
    if (best === null || String(item.updatedAt ?? '') > String(best.updatedAt ?? '')) best = item;
  }
  if (best === null) return null;
  return typeof best.path === 'string' && best.path !== '' ? best.path : null;
}
