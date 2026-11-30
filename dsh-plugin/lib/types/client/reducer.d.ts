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
export type WatchEvent = {
    type: 'hello';
    repo?: string | null;
} | {
    type: 'session';
    session?: SessionSnapshot | null;
} | {
    type: 'synced';
} | {
    type: 'removed';
    id?: string;
} | {
    type: 'connection';
    link: Link;
};
/** Initial state (the display-field-stripped version of CC mod EMPTY_PANEL: connection state and timestamps used for display belong to the render layer). */
export declare function emptyState(): ReducerState;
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
export declare function applyEvent(state: ReducerState, msg: unknown): ReducerState;
//# sourceMappingURL=reducer.d.ts.map
