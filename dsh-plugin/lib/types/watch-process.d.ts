/**
 * dsh-zcode-executor, server-side watch child-process management.
 *
 * Spawns `zcode-executor watch --json` (argv derived from execPath, falls back to PATH lookup; Windows script launchers are resolved by watch-launch.ts),
 * with cwd set to the user home directory (hello.repo is null → the stream carries all sessions;
 * per-repo filtering belongs to the client). Each line is JSON.parse'd into the snapshot table with
 * the same semantics as the client reducer (src/client/reducer.ts): hello resets to unsynced, lines
 * before synced only enter the baseline, synced swaps the baseline in wholesale — the "baseline is a
 * new baseline, not an update" rule lives in the client reducer; the server just forwards lines
 * verbatim and maintains this table plus the link state.
 *
 * Restart semantics follow zcode-executor's CC mod (hooks/register.mjs keepWatching): exiting
 * before synced = failed (it won't start; retrying won't help, so no retry); exiting after synced =
 * down, restarted after restartMs (default 5 seconds). The subscription interface hands every line
 * verbatim to subscribers ({ kind: 'line' }), and link-state transitions are delivered separately
 * ({ kind: 'link' }). In on-demand mode the stream route's active-connection count drives start/stop
 * (addStreamClient / removeStreamClient); always mode ignores the count and runs from apply until
 * fiber dispose.
 */
/** The four link states: starting = attempting, live = synced and running, down = lost, waiting to restart, failed = won't start. */
export type WatchLink = 'starting' | 'live' | 'down' | 'failed';
/** The externally visible status: link state, a human-readable reason (set on down/failed), and whether the first sync has completed. */
export interface WatchStatus {
    link: WatchLink;
    message: string | null;
    synced: boolean;
}
/** One-shot full snapshot: status plus the snapshot table (session id → the watch session snapshot; field table in zcode-executor PRD section 4). */
export interface WatchSnapshot extends WatchStatus {
    table: Record<string, unknown>;
}
/** Events subscribers receive: a watch line forwarded verbatim, or one link-state transition. */
export type WatchStreamEvent = {
    kind: 'line';
    line: unknown;
} | {
    kind: 'link';
    link: WatchLink;
    message: string | null;
};
/** The minimal shape the route layer needs (WatchProcess satisfies it; tests satisfy it with a stub). */
export interface WatchSource {
    getSnapshot(): WatchSnapshot;
    subscribe(listener: (event: WatchStreamEvent) => void): () => void;
    addStreamClient(): void;
    removeStreamClient(): void;
}
export interface WatchProcessOptions {
    /** Executable path for the watch CLI. On Windows a .mjs/.cjs/.js is run through node and a .cmd/.bat through cmd.exe (see watch-launch.ts); argv is always watch --json. */
    execPath: string;
    /** Child-process cwd: the user home directory (hello.repo is null, so the stream carries all sessions). */
    cwd: string;
    /** How long after an unexpected post-synced exit to restart; default 5000 (the CC mod's RESTART_MS). */
    restartMs?: number;
    /** always (default) means the process is managed by apply/dispose; on-demand starts/stops by active-connection count. */
    mode?: 'always' | 'on-demand';
    /** Optional logger (cordis ctx.logger shape): bad lines log at debug. */
    logger?: {
        debug?(format: string, ...args: unknown[]): void;
    };
}
export declare class WatchProcess {
    private readonly execPath;
    private readonly cwd;
    private readonly restartMs;
    private readonly mode;
    private readonly logger?;
    private child;
    private readonly subscribers;
    private restartTimer;
    private link;
    private message;
    private table;
    private baseline;
    private synced;
    private refs;
    private disposed;
    private intentionalStop;
    /** Whether this run (one spawn-to-exit cycle) has been settled: 'error' and 'exit' can both arrive; only the first counts. */
    private settled;
    /** Whether this run has seen synced: the boundary for the restart decision (same as the CC mod's keepWatching). */
    private runSynced;
    private stderrTail;
    private stdoutBuffer;
    constructor(options: WatchProcessOptions);
    /** Current status and snapshot table (the table is shallow-copied so outsiders cannot mutate the internals). */
    getSnapshot(): WatchSnapshot;
    /** Test-only: current child pid (null when not running). Pure read; the race regression case uses it to assert a stale exit did not clear the new process. */
    get childPidForTest(): number | null;
    /** Subscribe to lines and link state; returns the unsubscribe function (called when the stream route disconnects). */
    subscribe(listener: (event: WatchStreamEvent) => void): () => void;
    /** Stream route: one active connection. Under on-demand, 0→1 starts the process; always only counts. */
    addStreamClient(): void;
    /** Stream route: one connection closed. Under on-demand, reaching zero kills the process without entering the restart loop; always only counts. */
    removeStreamClient(): void;
    /** Start watch once (no-op when already running or disposed). */
    start(): void;
    /** Unload: kill the child, clear the timer and subscribers; no further restarts afterwards. */
    dispose(): void;
    /** On-demand count reached zero: kill the process, stop the restart timer, record down (not running). Does not overwrite the reason when already failed. */
    private stopForIdle;
    private clearRestartTimer;
    private onStdout;
    /** Fold one line into the table (same semantics as src/client/reducer.ts; the server keeps its own full copy for the snapshot route). */
    private applyLine;
    private onChildError;
    private onChildExit;
    /** Lost after synced: report down with the reason, restart after restartMs (lines between the restart and the next synced only form the new baseline). */
    private scheduleRestart;
    private setLink;
    private emit;
}
//# sourceMappingURL=watch-process.d.ts.map