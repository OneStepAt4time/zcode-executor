/**
 * Pure launch-command helper for the watch CLI child process: turns execPath into the
 * command, args and spawn flag that work on the given platform. Windows cannot spawn a
 * .mjs/.cjs/.js script directly (EFTYPE) nor a .cmd (EINVAL), so those are wrapped in
 * node or cmd; everything else runs as-is. No I/O, no spawn — the caller wires this into
 * the child-process spawn call.
 */

/** How to start the watch CLI on a platform: spawn(command, args, { windowsVerbatimArguments }). */
export interface WatchLaunch {
  command: string
  args: string[]
  windowsVerbatimArguments: boolean
}
export interface WatchLaunchEnv {
  platform?: NodeJS.Platform   // default process.platform
  nodePath?: string            // default process.execPath
  comSpec?: string             // default process.env.ComSpec ?? 'cmd.exe'
}

/** Pure: pick the spawn command/args for the watch CLI on the given platform (no I/O). */
export function watchLaunch(execPath: string, env: WatchLaunchEnv = {}): WatchLaunch {
  const platform = env.platform ?? process.platform
  const base = ['watch', '--json']
  const lower = execPath.toLowerCase()
  if (platform !== 'win32') {
    return { command: execPath, args: base, windowsVerbatimArguments: false }
  }
  if (lower.endsWith('.mjs') || lower.endsWith('.cjs') || lower.endsWith('.js')) {
    return { command: env.nodePath ?? process.execPath, args: [execPath, ...base], windowsVerbatimArguments: false }
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const comSpec = env.comSpec ?? process.env.ComSpec ?? 'cmd.exe'
    return { command: comSpec, args: ['/d', '/s', '/c', '"' + '"' + execPath + '" watch --json' + '"'], windowsVerbatimArguments: true }
  }
  // shortcut: a bare name or extensionless file is passed through; on Windows only an .exe resolves from PATH
  return { command: execPath, args: base, windowsVerbatimArguments: false }
}
