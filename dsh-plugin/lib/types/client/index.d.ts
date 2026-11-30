/**
 * dsh-zcode-executor, the browser half.
 *
 * Four things happen in apply (all lifecycles hang off this fiber and are cleared by cascade on
 * plugin unload):
 * 1. Styles: the template-string CSS is injected once into <style data-plugin="dsh-zcode-executor"> (same as zen-remote);
 * 2. Data: createSnapshotStore (baseUrl is the same-origin root, route constants aligned with store.ts) and start it;
 * 3. Scope and side: subscribe to ctx.sessions.list / ctx.workspaces.list and derive the current
 *    main session id and cwd — the id goes to store.setSession (a side change reopens the stream
 *    inside the store: remote sessions' fetches carry `?sessionId=` which the zen-remote plugin
 *    bridge reroutes to the main server; local/no session omits it); the repo route resolves by
 *    sessionId when a main session exists (the server uses that session's cwd to decide the
 *    repo), and falls back to the workspace path `?cwd=` when there is no main session —
 *    on failure or a null repo the scope is null = show all and note it in the pane;
 * 4. Right sidebar: registerTasksTab mounts the official "zcode tasks" tab (register-tab.ts,
 *    including the old-host fallback).
 * The pane watches only and never answers: this half registers no approve/deny/answer controls
 * (a hard boundary from AGENTS.md).
 */
import type { Context } from '@deepseek-ai/cordis';
/** Client-half plugin name (same-named package identifier as the host half, per in-house plugin convention). */
export declare const name = "dsh-zcode-executor";
/** Required client services: slots mounts the slot; sessions/workspaces derive the current project's filter repo. */
export declare const inject: string[];
/**
 * Browser-half entry point. ctx.slots is provided by the renderer, and ctx.sessions /
 * ctx.workspaces by the host controllers (types come from the two controller packages' /client
 * declarations, type-only imports at the end of the file).
 * @param ctx - The client root context.
 */
export declare function apply(ctx: Context): void;
//# sourceMappingURL=index.d.ts.map
