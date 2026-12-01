/**
 * Pure launch-command helper for the watch CLI child process: turns execPath into the
 * command, args and spawn flag that work on the given platform. Windows cannot spawn a
 * .mjs/.cjs/.js script directly (EFTYPE) nor a .cmd (EINVAL), so those are wrapped in
 * node or cmd; everything else runs as-is. No I/O, no spawn — the caller wires this into
 * the child-process spawn call.
 */
/** How to start the watch CLI on a platform: spawn(command, args, { windowsVerbatimArguments }). */
export interface WatchLaunch {
    command: string;
    args: string[];
    windowsVerbatimArguments: boolean;
}
export interface WatchLaunchEnv {
    platform?: NodeJS.Platform;
    nodePath?: string;
    comSpec?: string;
}
/** Pure: pick the spawn command/args for the watch CLI on the given platform (no I/O). */
export declare function watchLaunch(execPath: string, env?: WatchLaunchEnv): WatchLaunch;
//# sourceMappingURL=watch-launch.d.ts.map