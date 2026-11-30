// src/client/reducer.ts — the client-side reducer: one watch line (or one connection event) in,
// next { table, baseline, synced } state out. Semantics correspond to the toast-less version of
// applyLine from zcode-executor CC mod hooks/view.mjs (the pane shows no toasts and no status
// line; connection state is driven by connection events instead; baseline/sync semantics match).
// Line shape source: zcode-executor PRD section 4, watch section (hello / session / synced /
// removed); pure function: no DOM access, no fetch, input objects are never mutated (the React
// render layer and the store can rely on that directly).
// Snapshot fields may be missing (fault tolerance for older CLIs, SPEC user story 24): lines
// without id are ignored entirely.
import type { SessionSnapshot } from './view.ts';

/** State held by the reducer: table is the synced authoritative snapshot table, baseline is the pre-synced accumulator that takes no effect yet. */
export interface ReducerState {
  table: Record<string, SessionSnapshot>;
  baseline: Record<string, SessionSnapshot>;
  synced: boolean;
}

/** A fourth connection state beyond the three, failed: watch failed to start (exited before syncing); existing data is likewise not disturbed. */
export type Link = 'starting' | 'live' | 'down' | 'failed';

/** Events the reducer consumes: watch --json lines (PRD section 4) or the plugin's own connection events. */
export type WatchEvent =
  | { type: 'hello'; repo?: string | null }
  | { type: 'session'; session?: SessionSnapshot | null }
  | { type: 'synced' }
  | { type: 'removed'; id?: string }
  | { type: 'connection'; link: Link };

/** Initial state (the display-field-stripped version of CC mod EMPTY_PANEL: connection state and timestamps used for display belong to the render layer). */
export function emptyState(): ReducerState {
  return { table: {}, baseline: {}, synced: false };
}

/**
 * Apply one event, returning the new state (the input is left untouched). Semantics:
 * hello starts a fresh baseline and returns to unsynced (the old table is kept until synced, so
 * the pane is not cleared during disconnects);
 * while unsynced, session/removed only touch the baseline (first-round changes after a
 * reconnect do not count as pane updates);
 * the synced line swaps the baseline in wholesale to become the authoritative table; when
 * synced, session enters the table and removed deletes from it.
 * connection down / starting likewise return to unsynced (subsequent lines only enter the
 * baseline); live / failed do not change the sync state.
 * Unrecognized lines are returned unchanged.
 */
export function applyEvent(state: ReducerState, msg: unknown): ReducerState {
  const { table, baseline, synced } = state;
  if (isEvent(msg, 'hello')) {
    // The repo carried by hello is deliberately not stored in state: each session snapshot
    // carries its own repo, and repo filtering is routed by the client from sessions + repo
    // (SPEC client half), unlike CC mod which records repo on the panel.
    return { table, baseline: {}, synced: false };
  }
  // Only string ids are accepted: JSON.parse lines are not bound by type annotations; a numeric id becomes "42" as a computed key, so such lines are ignored entirely
  if (isEvent(msg, 'session') && typeof msg.session?.id === 'string') {
    const s = msg.session;
    if (!synced) return { table, baseline: { ...baseline, [s.id]: s }, synced };
    return { table: { ...table, [s.id]: s }, baseline, synced };
  }
  if (isEvent(msg, 'removed') && typeof msg.id === 'string') {
    if (!synced) {
      const { [msg.id]: _gone, ...rest } = baseline;
      return { table, baseline: rest, synced };
    }
    const { [msg.id]: _gone, ...rest } = table;
    return { table: rest, baseline, synced };
  }
  if (isEvent(msg, 'synced')) {
    return { table: { ...baseline }, baseline: {}, synced: true };
  }
  if (isEvent(msg, 'connection') && (msg.link === 'down' || msg.link === 'starting')) {
    return { table, baseline, synced: false };
  }
  return state;
}

/** Event type guard: lines reaching the client are JSON.parse output of unknown shape; check type first, then fields. */
function isEvent<T extends WatchEvent['type']>(msg: unknown, type: T): msg is Extract<WatchEvent, { type: T }> {
  return typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === type;
}
