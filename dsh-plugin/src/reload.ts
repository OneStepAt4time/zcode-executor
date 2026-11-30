/**
 * Config hot-reload guard. The three Config fields execPath / watchMode / announceToAgent
 * are all volatile (DSH's settings service renders only volatile fields, src/config.ts), so
 * "saving config that needs a reload to take effect" cannot ride on the volatility flag: for
 * volatile-only saves DSH **does not restart the plugin row**, it only broadcasts the
 * `loader/volatile-update` event on this row's context (verified on cordis-plugin-loader 1.0.5 /
 * DSH 0.2.0-rc.1, see dsh-zen-remote src/index.ts:949-997 comments). This module listens for that
 * event and compares fingerprints of the **resolved** setting values, reloading the plugin row via
 * `fiber.restart` on change — apply() reruns, and the watch process and three routes are rebuilt
 * with the new config; announceToAgent changes likewise go through a row reload (the systemPrompt
 * announcement's lifecycle is tied to the row, not fine-grained to just the announcement).
 *
 * Following zen-remote's precedent (src/restart-watcher.ts + src/index.ts:970-997):
 * - What is compared is the product of resolveWatchSettings, not the raw config — garbage in/fallback
 *   out is the parser's job; a raw-text change with an unchanged resolved value (e.g. extra spaces
 *   typed into execPath) is not worth a row reload;
 * - Dual trigger: immediate comparison on the event + a 2-second polling fallback (polling still
 *   works when older hosts do not emit the event);
 * - fire-at-most-once: the trigger disarms itself; the row reload itself reruns apply() and starts
 *   a new guard.
 *
 * Pure logic + injectable timing (tests drive every tick); the ctx face is the minimal structure
 * (ReloadCtxFace).
 */

import { resolveWatchSettings } from './config.ts'
import type { RowConfig, WatchSettings } from './config.ts'

/**
 * Reload fingerprint: the three resolved values as a JSON string in stable key order. Keys are
 * sorted, so deeply equal configs always yield the same string regardless of the order the keys
 * are written in (same as zen-remote's restartKey).
 */
export function settingsKey(values: WatchSettings): string {
  const picked: Record<string, unknown> = {}
  const fields: ReadonlyArray<keyof WatchSettings> = ['announceToAgent', 'execPath', 'watchMode']
  for (const field of fields) picked[field] = values[field]
  return JSON.stringify(picked)
}

/** Duck type for the timing half: at runtime Node's setInterval/clearInterval; tests inject a fake clock. */
type StartInterval = (callback: () => void, ms: number) => unknown
type ClearInterval = (handle: unknown) => void

export interface ReloadWatcherOptions {
  /** Reads the current resolved settings; read once at startup as the baseline, then once per trigger. */
  getValues: () => WatchSettings
  /** Called when the fingerprint deviates from the baseline, at most once (self-stops before calling; the callback can neither retrigger nor race the next tick). */
  onChange: () => void
  /** Polling fallback cadence, default 2000ms. */
  intervalMs?: number
  /** Injectable timing (tests drive ticks). */
  setIntervalImpl?: StartInterval
  clearIntervalImpl?: ClearInterval
}

export interface ReloadWatcher {
  /** The polling stop function (the host half hands it to ctx.effect as a disposer). */
  stop(): void
  /** Runs one fingerprint comparison immediately, with the same semantics as a polling tick that sees a change: fires at most once, then disarms itself. */
  checkNow(): void
}

/**
 * Watches the reload fingerprint and calls onChange once when the resolved values deviate from the
 * startup baseline. The two triggers (`checkNow()` — the loader/volatile-update event listener body —
 * and the polling tick) share one "at most once" gate. Neither a throwing baseline read nor a throwing
 * comparison read is fatal: a failed baseline is backfilled at the first successful trigger (without
 * firing), and a failed comparison waits for the next trigger.
 * The polling timer is unref'd: the fallback polling alone does not keep the host process alive.
 */
export function startReloadWatcher(options: ReloadWatcherOptions): ReloadWatcher {
  const { getValues, onChange, intervalMs = 2_000 } = options
  const setIntervalImpl: StartInterval = options.setIntervalImpl ?? ((callback, ms) => setInterval(callback, ms))
  const clearIntervalImpl: ClearInterval =
    options.clearIntervalImpl ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  // A failed baseline read does not blow up (apply() must not die because of the guard): undefined
  // means "not recorded yet"; the first successful trigger backfills without firing
  let lastKey: string | undefined
  try {
    lastKey = settingsKey(getValues())
  } catch {
    lastKey = undefined
  }
  let stopped = false
  // let on purpose: a fake timer may fire the first tick synchronously inside setIntervalImpl, before the handle is assigned
  let handle: unknown
  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearIntervalImpl(handle)
  }
  // Both triggers share one body: an event dispatch and a polling tick are the same comparison; stopped guarantees exactly one fire
  const checkNow = (): void => {
    if (stopped) return
    let key: string
    try {
      key = settingsKey(getValues())
    } catch {
      return
    }
    if (lastKey === undefined) {
      lastKey = key
      return
    }
    if (key === lastKey) return
    stop() // Self-stop before the callback: the row reload reruns apply(), the old guard must not fire again
    onChange()
  }
  handle = setIntervalImpl(checkNow, intervalMs)
  if (typeof handle === 'object' && handle !== null && typeof (handle as { unref?: unknown }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
  return { stop, checkNow }
}

/**
 * The minimal ctx face installReloadWatcher depends on. A cordis row context satisfies it
 * structurally (effect/on/logger are inherent; fiber is the row's own Fiber — attached by cordis
 * 4.0.4 in the Fiber constructor, and restart() is its public unload-and-reload entry);
 * a fake ctx with the same shape is enough for tests.
 */
export interface ReloadCtxFace {
  effect(execute: () => unknown, name?: string): unknown
  // string | symbol: cordis 4.0.6-alpha.2 (since DSH 0.2.2-alpha.2) added a symbol index signature to
  // Events; once keyof Events includes symbol, an event parameter written as string is unassignable in
  // both directions under method bivariance (TS2345).
  on(event: string | symbol, listener: (payload?: unknown) => void): unknown
  fiber?: { restart?: () => Promise<unknown> }
  logger?: { warn?(format: unknown, ...args: unknown[]): void }
}

/**
 * Wires "config change → plugin row reload" into a plugin row context: the fingerprint guard is
 * attached to the row effect (stops automatically on row unload), and a failed loader/volatile-update
 * listener registration only degrades to a warn (the polling fallback remains and the guard works as
 * usual). Row reload matches zen-remote: a missing fiber.restart (fake ctx / unusual host) only warns,
 * and a restart rejection only warns too — a failed reload must not become an unhandled rejection that
 * crashes the host.
 */
export function installReloadWatcher(
  ctx: ReloadCtxFace,
  config: RowConfig,
  timing: { intervalMs?: number; setIntervalImpl?: StartInterval; clearIntervalImpl?: ClearInterval } = {},
): void {
  const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const reload = (): void => {
    const fiber = ctx.fiber
    if (fiber?.restart === undefined) {
      ctx.logger?.warn?.('zcode-executor: a config change needs a plugin row reload, but the current context has no usable fiber.restart')
      return
    }
    try {
      Promise.resolve(fiber.restart()).catch((error) => {
        ctx.logger?.warn?.('zcode-executor: plugin row reload failed: %s', describe(error))
      })
    } catch (error) {
      ctx.logger?.warn?.('zcode-executor: plugin row reload failed: %s', describe(error))
    }
  }
  ctx.effect(() => {
    const watcher = startReloadWatcher({ getValues: () => resolveWatchSettings(config), onChange: reload, ...timing })
    try {
      ctx.on('loader/volatile-update', () => {
        watcher.checkNow()
      })
    } catch (error) {
      ctx.logger?.warn?.('zcode-executor: cannot listen on loader/volatile-update: %s', describe(error))
    }
    return watcher.stop
  }, 'zcode-executor: reload watcher')
}
