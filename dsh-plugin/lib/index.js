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
import { homedir } from 'node:os';
import { registerBridgeDeclaration } from "./bridge.js";
import { resolveWatchSettings } from "./config.js";
import { installReloadWatcher } from "./reload.js";
import { registerRoutes } from "./routes.js";
import { defaultDshHome, ensureSkillLink } from "./skill-link.js";
import { WatchProcess } from "./watch-process.js";
/** Plugin name: the identity of the cordis object plugin (same convention as in-house plugins like dsh-auto-approve: use the package name). */
export const name = 'dsh-zcode-executor';
/**
 * Required services: intentionally empty here. The webServer / connection the routes need go through
 * lazy ctx.inject inside apply — declaring them here would make compositions without these services
 * (such as Electron) fail to load the whole row.
 */
export const inject = [];
export { Config, resolveWatchSettings } from "./config.js";
/**
 * The dispatch announcement in the agent's system prompt. Two or three sentences covering what the
 * channel is, where to find details, the working mode and the authorization boundaries; the specific
 * routing and reply-safety conditions follow the skill.
 */
const ANNOUNCE_TO_AGENT = [
    'This machine has a zcode-executor dispatch channel: write a well-thought-out development task into a task sheet and dispatch it to the local ZCode (GLM)'
        + ' to execute in an isolated execution copy (git worktree), with acceptance judged objectively via git diff and tests.',
    'Before dispatching, read the skill "zcode-executor": the main agent orchestrates; rework goes to the original execution session and re-review goes to the original review session; after submission, advance independent work first and wait only when there is nothing to do.',
    'For pending items, first judge by the task authorization and follow the reply-safety conditions and upper-level approval limits of the skill; only out-of-bounds, unverifiable, or human-decision-required cases go to the user.',
].join('');
/**
 * @param ctx - Plugin row context.
 * @param config - Plugin row config (volatile references).
 */
export function apply(ctx, config = {}) {
    // Read once at apply time; changes to the three volatile fields go through the hot-reload guard
    // below (fingerprint changed → fiber.restart reloads the plugin row, apply reruns and reads the new values here).
    const settings = resolveWatchSettings(config);
    // Config hot reload: when a settings-page save touches only volatile fields the host does not
    // restart the plugin row and only broadcasts loader/volatile-update — listen for it and compare
    // fingerprints of the resolved values, reloading the row on change; the watch process and routes
    // are then rebuilt with the new execPath/watchMode; announceToAgent likewise goes through a row
    // reload (the announcement's section lifecycle is tied to the row), not fine-grained to just the announcement.
    installReloadWatcher(ctx, config);
    // Teaching piece one: the skill symlink. Idempotent; a path occupied by something not pointing at
    // this package only warns; dispose is attached internally by ensureSkillLink on the row effect
    // (cleans only its own link). Failure is non-fatal and does not block plugin loading. When the
    // symlink is not ready (foreign/error) the announcement still references the skill "zcode-executor",
    // so add a warn tying the two together.
    void ensureSkillLink(ctx, defaultDshHome()).then((handle) => {
        if (handle.outcome !== 'foreign' && handle.outcome !== 'error')
            return;
        ctx.logger.warn('skill symlink not ready (%s: %s), the announcement still references the skill "zcode-executor"; the agent may not find the teaching material', handle.outcome, handle.linkPath);
    });
    // Teaching piece two: the systemPrompt announcement. The section carries its own cordis effect
    // lifecycle (registered into this row's scope, undone automatically on row unload and broadcast as
    // system-prompt/change); inject is lazy — in host compositions without the systemPrompt service the
    // callback never runs at all and the plugin loads as usual.
    ctx.inject(['systemPrompt'], (promptCtx) => {
        const host = promptCtx;
        if (!settings.announceToAgent || !host.systemPrompt)
            return;
        try {
            host.systemPrompt.section({ name: 'zcode-executor', order: 150, text: ANNOUNCE_TO_AGENT });
            ctx.logger.info('dispatch announcement attached to the system prompt (announceToAgent)');
        }
        catch (e) {
            console.warn(`[dsh-zcode-executor] Failed to register the system prompt announcement: ${e instanceof Error ? e.message : String(e)}`);
        }
    });
    // Plugin bridge: registers the bridge declaration with dsh-zen-remote 2.1 (forward permission for
    // the three routes). Kept as a separate branch outside the webServer injection: whether zen-remote
    // is installed, and in which role, is unrelated to this plugin's route half. dispose is attached
    // internally by registerBridgeDeclaration on the inject sub-fiber's effect.
    registerBridgeDeclaration(ctx, ctx.logger);
    ctx.inject(['webServer', 'connection'], (webCtx) => {
        webCtx.effect(() => {
            const watch = new WatchProcess({
                execPath: settings.execPath,
                cwd: homedir(), // hello.repo is null → the stream carries all sessions; filtering by repository is left to the client
                mode: settings.watchMode,
                logger: ctx.logger,
            });
            if (settings.watchMode === 'always')
                watch.start();
            const unregister = registerRoutes({
                register: (route) => webCtx.webServer.register(route),
                admit: (req) => webCtx.connection.admit(req),
                watch,
                // The repo route's sessionId branch: queries the host sessions service per request (it may
                // become ready later than this injection; when absent return null → the route answers
                // {repo:null}, the cwd branch is unaffected). get(id)'s header.cwd is the session's current
                // working directory.
                resolveSessionCwd: (sessionId) => {
                    const sessions = webCtx.get('sessions');
                    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
                    const cwd = session?.header?.cwd;
                    return typeof cwd === 'string' && cwd !== '' ? cwd : null;
                },
            });
            return () => {
                // Order: remove the routes first (no new connections get in), then kill the watch process
                // (existing subscriptions are cleared with dispose)
                unregister();
                watch.dispose();
            };
        }, 'zcode-executor: watch process and routes');
    });
}
//# sourceMappingURL=index.js.map
