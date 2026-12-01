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

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { watchLaunch } from './watch-launch.ts'

/** The four link states: starting = attempting, live = synced and running, down = lost, waiting to restart, failed = won't start. */
export type WatchLink = 'starting' | 'live' | 'down' | 'failed'

/** The externally visible status: link state, a human-readable reason (set on down/failed), and whether the first sync has completed. */
export interface WatchStatus {
  link: WatchLink
  message: string | null
  synced: boolean
}

/** One-shot full snapshot: status plus the snapshot table (session id → the watch session snapshot; field table in zcode-executor PRD section 4). */
export interface WatchSnapshot extends WatchStatus {
  table: Record<string, unknown>
}

/** Events subscribers receive: a watch line forwarded verbatim, or one link-state transition. */
export type WatchStreamEvent =
  | { kind: 'line'; line: unknown }
  | { kind: 'link'; link: WatchLink; message: string | null }

/** The minimal shape the route layer needs (WatchProcess satisfies it; tests satisfy it with a stub). */
export interface WatchSource {
  getSnapshot(): WatchSnapshot
  subscribe(listener: (event: WatchStreamEvent) => void): () => void
  addStreamClient(): void
  removeStreamClient(): void
}

export interface WatchProcessOptions {
  /** Executable path for the watch CLI. On Windows a .mjs/.cjs/.js is run through node and a .cmd/.bat through cmd.exe (see watch-launch.ts); argv is always watch --json. */
  execPath: string
  /** Child-process cwd: the user home directory (hello.repo is null, so the stream carries all sessions). */
  cwd: string
  /** How long after an unexpected post-synced exit to restart; default 5000 (the CC mod's RESTART_MS). */
  restartMs?: number
  /** always (default) means the process is managed by apply/dispose; on-demand starts/stops by active-connection count. */
  mode?: 'always' | 'on-demand'
  /** Optional logger (cordis ctx.logger shape): bad lines log at debug. */
  logger?: { debug?(format: string, ...args: unknown[]): void }
}

/** The pane-facing explanation when watch fails to start; only mentions the execPath setting when the error clearly is a missing executable. */
function startFailure(reason: string): string {
  const text = reason.trim() || 'watch exited without any output'
  const noPath = /ENOENT|No such file|not found/i.test(text)
  return `Failed to start watch: ${text}${noPath ? '. Check execPath (the watch CLI path) in the plugin settings' : ''}`
}

export class WatchProcess {
  private readonly execPath: string
  private readonly cwd: string
  private readonly restartMs: number
  private readonly mode: 'always' | 'on-demand'
  private readonly logger?: { debug?(format: string, ...args: unknown[]): void }

  private child: ChildProcess | null = null
  private readonly subscribers = new Set<(event: WatchStreamEvent) => void>()
  private restartTimer: ReturnType<typeof setTimeout> | null = null

  private link: WatchLink = 'starting'
  private message: string | null = null
  private table: Record<string, unknown> = {}
  private baseline: Record<string, unknown> = {}
  private synced = false

  private refs = 0
  private disposed = false
  private intentionalStop = false
  /** Whether this run (one spawn-to-exit cycle) has been settled: 'error' and 'exit' can both arrive; only the first counts. */
  private settled = false
  /** Whether this run has seen synced: the boundary for the restart decision (same as the CC mod's keepWatching). */
  private runSynced = false
  private stderrTail = ''
  private stdoutBuffer = ''

  constructor(options: WatchProcessOptions) {
    this.execPath = options.execPath
    this.cwd = options.cwd
    this.restartMs = options.restartMs ?? 5000
    this.mode = options.mode ?? 'always'
    this.logger = options.logger
  }

  /** Current status and snapshot table (the table is shallow-copied so outsiders cannot mutate the internals). */
  getSnapshot(): WatchSnapshot {
    return { link: this.link, message: this.message, synced: this.synced, table: { ...this.table } }
  }

  /** Test-only: current child pid (null when not running). Pure read; the race regression case uses it to assert a stale exit did not clear the new process. */
  get childPidForTest(): number | null {
    return this.child?.pid ?? null
  }

  /** Subscribe to lines and link state; returns the unsubscribe function (called when the stream route disconnects). */
  subscribe(listener: (event: WatchStreamEvent) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  /** Stream route: one active connection. Under on-demand, 0→1 starts the process; always only counts. */
  addStreamClient(): void {
    this.refs += 1
    if (this.mode === 'on-demand') this.start()
  }

  /** Stream route: one connection closed. Under on-demand, reaching zero kills the process without entering the restart loop; always only counts. */
  removeStreamClient(): void {
    this.refs = Math.max(0, this.refs - 1)
    if (this.mode === 'on-demand' && this.refs === 0) this.stopForIdle()
  }

  /** Start watch once (no-op when already running or disposed). */
  start(): void {
    if (this.disposed || this.child !== null) return
    this.setLink('starting', null)
    this.runSynced = false
    this.settled = false
    // If the previous run was settled by an on-demand stop (intentionalStop), the identity check
    // already blocked its exit and the flag never got cleared; without resetting it, an unexpected
    // exit of the new process would be mistaken for an intentional stop and the loss would go unreported.
    this.intentionalStop = false
    this.stderrTail = ''
    this.stdoutBuffer = ''
    let child: ChildProcess
    try {
      const launch = watchLaunch(this.execPath)
      child = spawn(launch.command, launch.args, { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: launch.windowsVerbatimArguments })
    } catch (error) {
      this.setLink('failed', startFailure(error instanceof Error ? error.message : String(error)))
      return
    }
    this.child = child
    // Set the encoding before attaching data handlers: String()-ing Buffer chunks splits multi-byte
    // characters across chunks into U+FFFD
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-500)
    })
    // The child instance is passed into the callbacks via closure for identity checking: after
    // stopForIdle nulls this.child and the same tick reconnects, a late error/exit from the old
    // process must not clear the new process's reference (otherwise the new process becomes
    // unkillable, leaving orphans and duplicate line feeds)
    child.on('error', (error) => this.onChildError(child, error))
    child.on('exit', (code) => this.onChildExit(child, code))
  }

  /** Unload: kill the child, clear the timer and subscribers; no further restarts afterwards. */
  dispose(): void {
    this.disposed = true
    this.clearRestartTimer()
    this.subscribers.clear()
    const child = this.child
    this.child = null
    child?.kill()
  }

  /** On-demand count reached zero: kill the process, stop the restart timer, record down (not running). Does not overwrite the reason when already failed. */
  private stopForIdle(): void {
    this.clearRestartTimer()
    const child = this.child
    this.child = null
    if (!child) return
    this.intentionalStop = true
    this.setLink('down', null)
    child.kill()
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private onStdout(text: string): void {
    this.stdoutBuffer += text
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      newline = this.stdoutBuffer.indexOf('\n')
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        this.logger?.debug?.('zcode-executor: watch emitted a line that is not JSON; skipping: %s', line.slice(0, 120))
        continue
      }
      this.applyLine(parsed)
      this.emit({ kind: 'line', line: parsed })
    }
  }

  /** Fold one line into the table (same semantics as src/client/reducer.ts; the server keeps its own full copy for the snapshot route). */
  private applyLine(msg: unknown): void {
    if (!isLine(msg)) return
    if (msg.type === 'hello') {
      this.baseline = {}
      this.synced = false
      return
    }
    if (msg.type === 'session') {
      const session = sessionOf(msg)
      if (session === null) return
      if (this.synced) this.table = { ...this.table, [session.id]: session }
      else this.baseline = { ...this.baseline, [session.id]: session }
      return
    }
    if (msg.type === 'removed' && typeof msg.id === 'string') {
      const source = this.synced ? this.table : this.baseline
      const { [msg.id]: _gone, ...rest } = source
      if (this.synced) this.table = rest
      else this.baseline = rest
      return
    }
    if (msg.type === 'synced') {
      this.table = { ...this.baseline }
      this.baseline = {}
      this.synced = true
      this.runSynced = true
      this.setLink('live', null)
    }
  }

  private onChildError(child: ChildProcess, error: Error): void {
    if (child !== this.child) return // stale event: this run was already replaced or intentionally stopped; leave the incumbent alone
    if (this.disposed || this.settled) return
    this.settled = true
    this.child = null // settle this run; exit may not follow error (spawn failure emits only error), and not clearing would block the next start
    if (!this.runSynced) {
      this.setLink('failed', startFailure(error.message))
      return
    }
    this.scheduleRestart(error.message)
  }

  private onChildExit(child: ChildProcess, code: number | null): void {
    if (child !== this.child) return // stale event: a late exit from the old process; leave the incumbent alone
    this.child = null
    if (this.disposed || this.settled) return
    this.settled = true
    if (this.intentionalStop) {
      // Defense in depth: both current intentional-stop paths (stopForIdle / dispose) null
      // this.child before kill, so such an exit is already blocked by the identity check above and
      // this branch is unreachable in practice; it guards against a future stop path that kills
      // without nulling first misreporting an intentional stop as a lost connection.
      this.intentionalStop = false
      return // on-demand stop or unload: not a disconnection (dispose does not even record down)
    }
    const tail = this.stderrTail.trim()
    if (!this.runSynced) {
      this.setLink('failed', startFailure(tail || `exit code ${code ?? 'unknown'}`))
      return
    }
    this.scheduleRestart(tail)
  }

  /** Lost after synced: report down with the reason, restart after restartMs (lines between the restart and the next synced only form the new baseline). */
  private scheduleRestart(tail: string): void {
    const why = tail ? ` (${tail.split('\n').pop()})` : ''
    this.setLink('down', `Live stream connection lost${why}; reconnecting in ${Math.round(this.restartMs / 1000)} s`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.start()
    }, this.restartMs)
  }

  private setLink(link: WatchLink, message: string | null): void {
    this.link = link
    this.message = message
    // down/starting return to unsynced; the old table is kept until the next synced (matching the client reducer's connection-event semantics)
    if (link === 'down' || link === 'starting') this.synced = false
    this.emit({ kind: 'link', link, message })
  }

  private emit(event: WatchStreamEvent): void {
    for (const listener of this.subscribers) listener(event)
  }
}

/** Line guard: JSON.parse'd lines have unknown shape; accept type first, then fields (old CLIs missing fields skip the whole line). */
function isLine(msg: unknown): msg is { type: string } & Record<string, unknown> {
  return typeof msg === 'object' && msg !== null && typeof (msg as { type?: unknown }).type === 'string'
}

/** Narrow a session line's session object: only accept id as string (id keys the reduce and removal; without it the line is skipped). */
function sessionOf(msg: Record<string, unknown>): { id: string } | null {
  const session = msg.session
  if (typeof session === 'object' && session !== null && typeof (session as { id?: unknown }).id === 'string') {
    return session as { id: string }
  }
  return null
}
