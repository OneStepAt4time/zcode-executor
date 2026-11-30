import type { Link, ReducerState } from './reducer.ts';
/** Matches STREAM_ROUTE in src/routes.ts (that file imports node:*, which the client cannot import; tests assert the two stay equal to prevent drift). */
export declare const STREAM_PATH = "/zcode-executor/stream";
/** Matches SNAPSHOT_ROUTE in src/routes.ts (same as above; tests assert equality). */
export declare const SNAPSHOT_PATH = "/zcode-executor/snapshot";
/** Matches REPO_ROUTE in src/routes.ts (same as above; GET /…?cwd=… returns { repo }). */
export declare const REPO_PATH = "/zcode-executor/repo";
/** The store's public state: the reducer's three keys + connection state + repo filter. */
export interface SnapshotStoreState extends ReducerState {
    /** The watch connection's four states (driven by the stream's connection line / the snapshot response body). */
    link: Link;
    /** A human-readable connection reason (present on down/failed), passed through verbatim from the server. */
    message: string | null;
    /** Repo filter (full path of the repo to scope to); null shows everything. */
    scopeRepo: string | null;
    /** Time of the last data-state change (epoch ms, 0 = no data has arrived yet). The pane renders "data HH:MM:SS",
     *  and comparing it against the ticking local clock tells whether the data stream has frozen (added during 2026-10-07 on-device debugging). */
    dataAt: number;
}
export interface SnapshotStoreOptions {
    /** Base URL of the routes; a trailing slash (if any) is stripped; '' means same-origin relative paths. */
    baseUrl: string;
    /** Interval for snapshot polling after the stream drops, default 1000 (the cadence SPEC suggests). */
    pollMs?: number;
    /** Interval for retrying the stream connection after it drops, default 3000. */
    retryMs?: number;
    /**
     * First-response timeout: how long after fetch is issued to wait for response headers before treating it as a connection failure and degrading, default 15000 (
     * the magnitude follows the same precedent as DEFAULT_REQUEST_TIMEOUT_MS in zen-remote relay-client.ts:70).
     * When the server accepts the TCP connection but never answers, fetch hangs forever — a hung stream means polling never starts, and hung polling cannot synthesize down.
     * The deadline covers only up to the response headers: once the stream is up it can legitimately go a long time without lines (watch idle), and deadlining the body would choke a healthy stream.
     */
    firstResponseMs?: number;
    /**
     * Safety-net polling interval while the stream is healthy, default 2000, 0 disables (found on real hardware 2026-10-07). The host's transport from webServer to
     * webview may hold the streaming response in a buffer instead of emitting it line by line (the big first-replay chunk arrives, but the small incremental lines
     * mid-stream are never seen, and the stream is not down and fetch is fine, so degraded polling never starts). The safety net also pulls snapshot at low frequency while the stream is alive:
     * when the stream is healthy it matches the server and is effectively a no-op; when the stream is buffered it guarantees state arrives within this interval.
     * While degraded polling (stream down) is running, the safety net pauses and degraded polling takes over; when the stream recovers, the safety-net cadence resumes.
     */
    safetyPollMs?: number;
    /**
     * Lower bound on the retry cadence while unbridged (503 zr-plugin-unbridged), default 5000 (task guidance: no frantic retries,
     * longest interval at least 5 seconds). In a remote session, when the plugin bridge is not bridged (the server missing the same version / consent not given / relay offline
     * etc.), the child client answers 503; the stream and polling keep retrying as usual (they reconnect automatically once the bridge recovers), but the cadence widens to the larger of this value and the regular
     * interval; tests inject small values to drive it. Validated as positive at construction.
     */
    unbridgedRetryMs?: number;
}
export interface SnapshotStore {
    /** Current state. Same reference while content is unchanged (the anti-infinite-loop requirement of useSyncExternalStore). */
    getState(): SnapshotStoreState;
    /** Subscribe to state changes; returns an unsubscribe function. Callbacks fire synchronously, one by one (iterates a snapshot, so unsubscribing does not affect the current round). */
    subscribe(fn: () => void): () => void;
    /** Start fetching: connect the stream from scratch. A no-op while already running. */
    start(): void;
    /** Stop fetching: abort in-flight requests (AbortController), clear the polling and retry timers. State is kept, not cleared. */
    stop(): void;
    /**
     * Switch the current primary session: the id is stored and used as the `?sessionId=` parameter on stream/snapshot requests; when its
     * "side" (sideOfSessionId in session-cwd.ts) differs from the side of the running connection — local ↔ remote,
     * or between two remote primary servers — close the current stream, clear the pane data, and reopen on the new side; switching sessions within the same side does not reopen
     * the stream (data is whole-machine; only later requests use the new parameter). When not fetching, only records the parameter, effective on the next start.
     */
    setSession(sessionId: string | null): void;
    /** Switch the repo filter: only changes state, does not touch fetching. */
    setScopeRepo(repo: string | null): void;
}
/** Whether the response is the child client interception layer's "unbridged". The store's fetch paths and index.tsx's repo path share this one check. */
export declare function isUnbridgedResponse(res: Response): boolean;
/**
 * Unbridged reason → the banner reason shown in the pane (four named kinds + others carry the raw reason). Exported for tests to compare against.
 * not-on-server and version-mismatch both map to "the server does not have the same version installed" — the former is not installed at all, the latter
 * is installed at a different version; to the user it is the same thing: have the same version on both ends.
 */
export declare function unbridgedMessageOf(reason: string): string;
/**
 * Build a snapshot store. It does not fetch at construction; start() connects; after stop(), start() can connect again from scratch.
 * @param options - baseUrl plus the two injectable timers (tests pass small values).
 * @returns The store.
 */
export declare function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore;
//# sourceMappingURL=store.d.ts.map
