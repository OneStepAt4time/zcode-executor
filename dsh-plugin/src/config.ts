/**
 * Config received by the plugin row: the schema (settings-page field table) and parsing at read
 * time; the public export surface is re-exported in src/index.ts.
 */

import z from '@deepseek-ai/schemastery'

/** Config received by the plugin row (the shape after the loader hands it over). */
export interface RowConfig {
  /** Executable path of the watch CLI; by default `zcode-executor` is looked up from PATH. */
  execPath?: unknown
  /** watch spawn mode: always (resident, default) / on-demand (started/stopped by stream subscription count). */
  watchMode?: unknown
  /** Whether to attach the dispatch announcement to the system prompt. */
  announceToAgent?: unknown
}

/**
 * The loader's Config schema: the settings-page field table. Two hard rules (following the
 * conclusions in dsh-zen-remote src/config.ts):
 * 1. `z.any()` on every field is intentional — a schemastery type mismatch makes the loader drop
 *    the whole row and the plugin never loads; validity checking belongs to the read site
 *    (resolveWatchSettings); the schema only tells the settings page which fields exist.
 * 2. `.volatile()` on every field is not an optimization but a requirement — DSH's settings service
 *    renders forms only for volatile fields; non-volatile fields are invisible on the settings page
 *    and cannot be saved. The cost is that apply receives a `{ get() }` live reference instead of a
 *    value: reading must unwrap on the spot (unwrapVolatile).
 *
 * No `.default()`: schema defaults would be written into every row at load time; the fallback
 * semantics of the config (such as execPath falling back to PATH) are covered by resolveWatchSettings.
 */
export const Config = z.object({
  execPath: z.any().volatile(),
  watchMode: z.any().volatile(),
  announceToAgent: z.any().volatile(),
})

/**
 * Strips the `{ get() }` reference the loader wraps around volatile fields (duck-typing, following
 * dsh-zen-remote src/config.ts's unwrapVolatile); non-wrapped values pass through unchanged.
 */
export function unwrapVolatile(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => unknown }).get()
  }
  return value
}

/** The three settings resolved from the row config at apply time. A change to any of them reloads the plugin row via the fingerprint guard in src/reload.ts. */
export interface WatchSettings {
  /** watch CLI path: a non-empty string from the config is used as-is; otherwise falls back to `zcode-executor` from PATH. */
  execPath: string
  watchMode: 'always' | 'on-demand'
  /** Dispatch announcement switch: on by default, off only on explicit false (consumed by systemPrompt.section). */
  announceToAgent: boolean
}

/** Row config → settings. Garbage in/fallback out: a non-string or empty execPath falls back to the default; watchMode only accepts the literal 'on-demand'. */
export function resolveWatchSettings(config: RowConfig): WatchSettings {
  const execPath = unwrapVolatile(config.execPath)
  const watchMode = unwrapVolatile(config.watchMode)
  const announceToAgent = unwrapVolatile(config.announceToAgent)
  return {
    execPath: typeof execPath === 'string' && execPath.trim() ? execPath.trim() : 'zcode-executor',
    watchMode: watchMode === 'on-demand' ? 'on-demand' : 'always',
    announceToAgent: announceToAgent !== false,
  }
}
