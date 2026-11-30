/**
 * Skill symlink: exposes the bundled skills/zcode-executor as ~/.dsh/skills/zcode-executor.
 *
 * The rc.6 host does not consume the package's dsh.skills declaration (verified with
 * dsh-llm-verifier on 2026-08-19: skill discovery is dsh-skill-filesystem scanning directory
 * roots — ~/.dsh/skills, ~/.agents/skills), so the plugin maintains this idempotent symlink
 * itself. The precedent is dsh-llm-verifier's src/index.ts ensureSkillLink; this file adds two
 * behaviors on top:
 * - when the name is taken by something not pointing at this package, console.warn explains it
 *   (a user debugging needs to see why the skill is not taking effect); no overwrite, no throw;
 * - on fiber dispose, links still pointing at this package are removed (after the package is
 *   uninstalled or moved, a dead link is worse than none);
 *   other people's files/links are never touched.
 * Every failure is non-fatal: the skill is dispatch-teaching material, not a prerequisite of any
 * feature.
 */

import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Everything ensureSkillLink needs from ctx: the ability to attach an effect (a real ctx is a
 * cordis Context; only the structural face is needed here — tests can pass a fake ctx that
 * collects disposers).
 */
export interface EffectHost {
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown
}

/** The ensure outcome: created / already this package's link / the name is taken by someone else / link creation failed (already warned). */
export type SkillLinkOutcome = 'created' | 'existing' | 'foreign' | 'error'

/** ensureSkillLink's return: the two paths plus the outcome, for tests and the status route. */
export interface SkillLinkHandle {
  /** The symlink itself: `<dshHome>/skills/zcode-executor`. */
  linkPath: string
  /** The in-package skill directory the link points at (absolute path). */
  target: string
  outcome: SkillLinkOutcome
}

/** Which DSH home directory the symlink lands in: DSH_HOME wins (tests and multi-profile setups), defaulting to ~/.dsh (same as llm-verifier). */
export function defaultDshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * Creates the link idempotently and attaches the dispose. Already exists and points at this
 * package → leave it alone; points elsewhere or is a regular file/directory → console.warn and
 * keep it as-is; does not exist → create it. dispose (runs when the fiber unloads) removes only
 * links still pointing at this package. Every exception is swallowed into a warn, never rethrown.
 */
export async function ensureSkillLink(ctx: EffectHost, dshHome: string = defaultDshHome()): Promise<SkillLinkHandle> {
  // Two levels up: when running from src, src/skill-link.ts → src → the plugin directory; when
  // compiled, lib/skill-link.js → lib → the plugin directory. The skill location differs between
  // the two installation modes, so pick whichever actually exists:
  // - link: the dev install (the plugin directory is the package root): skills/zcode-executor is a
  //   symlink into the repo root's skills/;
  // - npm package-name install (the package root is the repo root, code in dsh-plugin/lib/): npm
  //   packing skips symlinks, so the skill entity lives in the root skills/.
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const nested = join(packageRoot, 'skills', 'zcode-executor')
  const target = existsSync(nested)
    ? nested
    : join(dirname(packageRoot), 'skills', 'zcode-executor')
  const linkDir = join(dshHome, 'skills')
  const linkPath = join(linkDir, 'zcode-executor')

  let outcome: SkillLinkOutcome = 'error'
  try {
    await mkdir(linkDir, { recursive: true })
    const existing = await lstat(linkPath).catch(() => undefined)
    if (existing === undefined) {
      await symlink(target, linkPath, 'dir')
      outcome = 'created'
    } else if (existing.isSymbolicLink() && (await pointsAtSelf(linkPath, target))) {
      outcome = 'existing'
    } else {
      outcome = 'foreign'
      console.warn(
        `[dsh-zcode-executor] ${linkPath} already exists and does not point at this plugin's skill (${target}), left untouched; `
        + 'to enable dispatch teaching, move it away and reload the plugin row',
      )
    }
  } catch (e) {
    outcome = 'error'
    console.warn(`[dsh-zcode-executor] Failed to create the skill symlink (non-fatal, skill teaching unavailable): ${e instanceof Error ? e.message : String(e)}`)
  }

  // dispose: clear our own link when the package unloads, preventing a dangling link. The disposer
  // may return a Promise; cordis unload awaits it (fiber.d.ts Disposable: "may be async, in which
  // case unloading awaits them").
  try {
    ctx.effect(() => () => removeOwnLink(linkPath, target), 'zcode-executor: skill link')
  } catch (e) {
    console.warn(`[dsh-zcode-executor] Failed to register the skill-link dispose (non-fatal): ${e instanceof Error ? e.message : String(e)}`)
  }

  return { linkPath, target, outcome }
}

/**
 * Whether linkPath is "the one we created": it literally points at target (readlink does not
 * require the target to exist, covering an already-dangling link), or dereferences to the same
 * place as target (realpath normalizes aliased paths).
 */
async function pointsAtSelf(linkPath: string, target: string): Promise<boolean> {
  const literal = await readlink(linkPath).catch(() => '')
  if (literal === target) return true
  const [linkReal, targetReal] = await Promise.all([
    realpath(linkPath).catch(() => ''),
    realpath(target).catch(() => target),
  ])
  return linkReal !== '' && linkReal === targetReal
}

/** Deletes only symlinks that still point at this package's directory; missing, not a link, or pointing elsewhere — always leave it alone. Failures are swallowed (dispose is non-fatal). */
async function removeOwnLink(linkPath: string, target: string): Promise<void> {
  const existing = await lstat(linkPath).catch(() => undefined)
  if (existing === undefined || !existing.isSymbolicLink()) return
  if (!(await pointsAtSelf(linkPath, target))) return
  await rm(linkPath).catch(() => {})
}
