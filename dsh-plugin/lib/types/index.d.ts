/**
 * dsh-zcode-executor, host half (Node).
 *
 * Spawns the `zcode-executor watch --json` child process according to watchMode (src/watch-process.ts:
 * always stays resident until fiber dispose; on-demand is started/stopped by the stream route's active
 * connection count) and mounts the three routes into the host webServer (src/routes.ts, all behind
 * connection.admit). webServer / connection are injected lazily via ctx.inject (following dsh-zen-remote's
 * absent-half pattern): when the composition lacks these two services the callback never runs at all —
 * the plugin row loads as usual, just without routes or a watch process.
 *
 * Dispatch teaching: ensureSkillLink idempotently symlinks ~/.dsh/skills/zcode-executor → the in-package
 * skill directory (src/skill-link.ts), and the systemPrompt announcement writes the dispatch channel and
 * "pending items routed per authorization" into the agent's system prompt.
 * The browser half goes through package.json's dsh.client declaration via exports["./client"].
 *
 * Plugin bridge: a separate ctx.inject(['zenRemote'], …) registers a bridge declaration with
 * dsh-zen-remote 2.1 (src/bridge.ts); in remote sessions zen-remote's child client redirects the three
 * routes to the primary server for execution; without zen-remote installed that inject never fires and
 * the plugin works as usual.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { RowConfig } from './config.ts';
/** Plugin name: the identity of the cordis object plugin (same convention as in-house plugins like dsh-auto-approve: use the package name). */
export declare const name = "dsh-zcode-executor";
/**
 * Required services: intentionally empty here. The webServer / connection the routes need go through
 * lazy ctx.inject inside apply — declaring them here would make compositions without these services
 * (such as Electron) fail to load the whole row.
 */
export declare const inject: string[];
export { Config, resolveWatchSettings } from './config.ts';
export type { RowConfig } from './config.ts';
/**
 * @param ctx - Plugin row context.
 * @param config - Plugin row config (volatile references).
 */
export declare function apply(ctx: Context, config?: RowConfig): void;
//# sourceMappingURL=index.d.ts.map
