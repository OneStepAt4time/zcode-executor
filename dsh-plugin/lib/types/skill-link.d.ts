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
/**
 * Everything ensureSkillLink needs from ctx: the ability to attach an effect (a real ctx is a
 * cordis Context; only the structural face is needed here — tests can pass a fake ctx that
 * collects disposers).
 */
export interface EffectHost {
    effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
}
/** The ensure outcome: created / already this package's link / the name is taken by someone else / link creation failed (already warned). */
export type SkillLinkOutcome = 'created' | 'existing' | 'foreign' | 'error';
/** ensureSkillLink's return: the two paths plus the outcome, for tests and the status route. */
export interface SkillLinkHandle {
    /** The symlink itself: `<dshHome>/skills/zcode-executor`. */
    linkPath: string;
    /** The in-package skill directory the link points at (absolute path). */
    target: string;
    outcome: SkillLinkOutcome;
}
/** Which DSH home directory the symlink lands in: DSH_HOME wins (tests and multi-profile setups), defaulting to ~/.dsh (same as llm-verifier). */
export declare function defaultDshHome(): string;
/**
 * Creates the link idempotently and attaches the dispose. Already exists and points at this
 * package → leave it alone; points elsewhere or is a regular file/directory → console.warn and
 * keep it as-is; does not exist → create it. dispose (runs when the fiber unloads) removes only
 * links still pointing at this package. Every exception is swallowed into a warn, never rethrown.
 */
export declare function ensureSkillLink(ctx: EffectHost, dshHome?: string): Promise<SkillLinkHandle>;
//# sourceMappingURL=skill-link.d.ts.map
