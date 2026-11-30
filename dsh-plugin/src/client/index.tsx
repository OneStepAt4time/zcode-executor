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

import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, isUnbridgedResponse, REPO_PATH } from './store.ts'
import { mainSessionIdOf, pickWorkspacePath } from './session-cwd.ts'
import { registerTasksTab } from './register-tab.ts'
import { PANE_CSS } from './pane/styles.ts'

/** Client-half plugin name (same-named package identifier as the host half, per in-house plugin convention). */
export const name = 'dsh-zcode-executor'

/** Required client services: slots mounts the slot; sessions/workspaces derive the current project's filter repo. */
export const inject = ['slots', 'sessions', 'workspaces']

/** Same-origin root: route constants are all hardcoded with a leading slash (duplicated in store.ts and src/routes.ts; tests guard against drift). */
const BASE_URL = ''

/**
 * The repo-swap action when "the current project" changes: call the repo route to resolve the
 * owning repo into the store. When a main session exists, resolve via
 * `?sessionId=<main session id>` (the server uses that session's cwd to decide the repo; remote
 * sessions are forwarded to the main server by the plugin bridge, local session ids reach the
 * local routes as-is); without a main session, fall back to the workspace path `?cwd=`.
 * On resolution failure / not a git repo (repo null) / neither present, scopeRepo is set to
 * null and the pane shows all with a note (the other side of SPEC user story 14).
 * @param isCurrent - Generation guard: after dispose or a session switch, an older response must not roll the new scope back.
 */
async function routeScopeRepo(
  store: ReturnType<typeof createSnapshotStore>,
  target: { sessionId: string } | { cwd: string } | null,
  isCurrent: () => boolean,
): Promise<void> {
  if (target === null) {
    if (isCurrent()) store.setScopeRepo(null);
    return;
  }
  const query =
    'sessionId' in target
      ? `sessionId=${encodeURIComponent(target.sessionId)}`
      : `cwd=${encodeURIComponent(target.cwd)}`;
  try {
    const res = await fetch(`${BASE_URL}${REPO_PATH}?${query}`);
    if (isUnbridgedResponse(res)) {
      // Unbridged: the pane banner already carries the reason copy (synthesized on the store
      // side); the unresolvable repo is the other half of the same story, so no extra
      // "resolution failed" warn is logged to duplicate the report; scope falls through the
      // failure path to "show all".
      if (isCurrent()) store.setScopeRepo(null);
      return;
    }
    if (!res.ok) throw new Error(`repo HTTP ${res.status}`);
    const body = (await res.json()) as { repo?: unknown };
    if (!isCurrent()) return;
    store.setScopeRepo(typeof body.repo === 'string' && body.repo !== '' ? body.repo : null);
  } catch (error) {
    if (!isCurrent()) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[zcode-executor] failed to resolve the current project's repo; the pane shows all: ${message}`);
    store.setScopeRepo(null);
  }
}

/**
 * Browser-half entry point. ctx.slots is provided by the renderer, and ctx.sessions /
 * ctx.workspaces by the host controllers (types come from the two controller packages' /client
 * declarations, type-only imports at the end of the file).
 * @param ctx - The client root context.
 */
export function apply(ctx: Context): void {
  // Build number: for live debugging (the host module cache serves a stale bundle per app
  // session; two rounds of stumbling over this on 2026-10-07) — in the devtools Console one can
  // see at a glance which version is running; change markers live in git/build time, format
  // YYYYMMDD-HHMM.
  console.info('[zcode-executor] pane build 20261128-0535 (targets DSH 0.2.3-alpha.3 / React 19)');
  // Pane data store: one per plugin activation; start/stop follow the fiber and state is not
  // cleared (after a reload the pane keeps the old data until the stream reconnects, and the
  // first reconnect round aligns against the baseline — reducer semantics). The side switch's
  // clear-and-reopen lives in store.setSession.
  const store = createSnapshotStore({ baseUrl: BASE_URL });
  ctx.effect(() => {
    store.start();
    return () => {
      store.stop();
    };
  }, 'zcode-executor: snapshot store');

  // Styles: injected once at apply (same as zen-remote); removed with the style tag on dispose.
  ctx.effect(() => {
    const tag = document.createElement('style');
    tag.dataset.plugin = 'dsh-zcode-executor';
    tag.textContent = PANE_CSS;
    document.head.appendChild(tag);
    return () => {
      tag.remove();
    };
  }, 'zcode-executor: pane styles');

  // Current project -> data side and filter repo: both directories are observable, and any
  // change re-derives. When the main session id changes, store.setSession (a side change reopens
  // the stream; the same side only swaps the parameter); the change-detection key for repo is
  // "the main session id, or the workspace path when there is no main session" — the repo route
  // has an in-process cache, but this guards against duplicate requests on the client side.
  ctx.effect(() => {
    let lastKey: string | null = null;
    let routed = false; // even when the key is null the first round must still settle the scope to "show all"
    let sequence = 0; // generation number of in-flight requests: after dispose or a session switch, an older response must not roll the new scope back
    const rederive = (): void => {
      // Pass arguments directly (no intermediate variables): the rows' host type lines up with SessionRowLike via contextual inference at the parameter position
      const sessionId = mainSessionIdOf(Object.values(ctx.sessions.list.getSnapshot().byId));
      // Side detection and reopening live inside the store (they do not interfere with this effect's repo generations)
      store.setSession(sessionId);
      // The repo target: with a main session the sessionId branch (the server decides the repo
      // by the session's cwd); without one, fall back to the existing workspace path cwd branch.
      // The change-detection key follows the same logic: main session id first, workspace path
      // when there is no main session.
      const workspaceCwd = sessionId !== null ? null : pickWorkspacePath(ctx.workspaces.list.getSnapshot().items);
      const target = sessionId !== null ? { sessionId } : workspaceCwd !== null ? { cwd: workspaceCwd } : null;
      const key = sessionId ?? workspaceCwd;
      if (routed && key === lastKey) return; // no change means no re-route, and in-flight requests are not invalidated either
      const mine = ++sequence;
      lastKey = key;
      routed = true;
      void routeScopeRepo(store, target, () => mine === sequence);
    };
    const unsubscribeSessions = ctx.sessions.list.subscribe(rederive);
    const unsubscribeWorkspaces = ctx.workspaces.list.subscribe(rederive);
    rederive();
    return () => {
      sequence++; // invalidate in-flight routeScopeRepo responses
      unsubscribeSessions();
      unsubscribeWorkspaces();
    };
  }, 'zcode-executor: scope repo');

  // The official right-sidebar "zcode tasks" tab (two-stage registration + the old-host fallback
  // note; see register-tab.ts).
  registerTasksTab(ctx, store);
}

// Type-only imports that only pull the declaration merging into this program without producing
// runtime code:
// renderer/client declares ctx.slots (SlotRegistry) on the cordis Context;
// sidebar-right/client declares the sidebarRightTabs service and the right-sidebar slots
// (register-tab.ts needs it too);
// the two controller/client modules declare ctx.sessions and ctx.workspaces respectively.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
