/**
 * The three GET routes of dsh-zcode-executor; before registering into the host webServer they all
 * pass through connection.admit (the webServer has enabled auth: 'required' by default since DSH
 * 0.2.2-rc.2; the explicit admit is kept for compatibility with 0.2.1 / 0.2.2-rc.1, an admit
 * refusal is returned verbatim to the browser, and when the service is absent the whole block is
 * not mounted — whether it mounts is decided by index.ts's ctx.inject); after admit there is also
 * a method wall: anything but GET gets 405 + Allow: GET.
 *
 * - GET /zcode-executor/stream: the NDJSON stream. Connecting immediately reports the current link
 *   state; when already synced it also replays a round of hello+table+synced so a new client gets
 *   the full picture without waiting for the next change. Afterwards the watch lines are forwarded
 *   verbatim and link-state transitions become { type:'connection' } lines (the client reducer
 *   accepts both shapes). The active connection count is reported to the watch process (on-demand
 *   mode starts/stops by count, always ignores it); disconnecting unsubscribes and decrements.
 * - GET /zcode-executor/snapshot: one-shot full state (link state + snapshot table), the polling
 *   fallback when the stream is unavailable.
 * - GET /zcode-executor/repo?cwd=…: resolves the owning repo by the git common data directory,
 *   with the same rules as zcode-executor's worktreeStatus().repo (lib/cli/common.mjs): if the
 *   common dir is named .git its parent (the real path) is used; not a git repo, a bare repo, or a
 *   bad path all return { repo: null }.
 *   Cached in-process by cwd (only successes are cached — a transient git error should not be
 *   permanently recorded as "no repo").
 *   Also supports `?sessionId=<id>`: the session working directory comes from the host sessions
 *   service get(id) header.cwd and then runs through the same resolution and cache — a remote
 *   session forwarded by the zen-remote plugin bridge carries only a sessionId (cwd is a path on
 *   the primary server that the child client cannot know). When both parameters are given,
 *   sessionId wins; missing session / absent service / no cwd all return { repo: null } without
 *   affecting the cwd branch.
 */
import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WatchSource } from './watch-process.ts';
/** GET /zcode-executor/stream: NDJSON push. */
export declare const STREAM_ROUTE = "/zcode-executor/stream";
/** GET /zcode-executor/snapshot: one-shot full snapshot. */
export declare const SNAPSHOT_ROUTE = "/zcode-executor/snapshot";
/** GET /zcode-executor/repo?cwd=…: the repo owning the cwd. */
export declare const REPO_ROUTE = "/zcode-executor/repo";
/** connection.admit's answer: allowed (with operator info) or a rejection status (PeerAdmission: 401 | 403 | 503). */
export type Admission = {
    readonly peer: unknown;
} | {
    readonly rejection: 401 | 403 | 503;
};
/** The minimal shape webServer.register needs (bound to the host services by index.ts's wiring; tests collect the calls). */
export type RouteRegistrar = (route: {
    kind: 'exact';
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => void;
}) => () => void;
export interface RouteDeps {
    register: RouteRegistrar;
    /** The DSH connection service's admit, injected by index.ts; tests fake it. */
    admit: (req: IncomingMessage) => Admission;
    watch: WatchSource;
    /** Defaults to the module-level shared instance (the cache lives forever in-process and survives row reloads). */
    repoResolver?: RepoResolver;
    /**
     * Session id → cwd (used by the repo route's sessionId branch). Wired by index.ts from the
     * host sessions service get(id) header.cwd, looked up per request (the service may become
     * ready later than this injection); when the host provides no sessions service this is omitted
     * entirely — the sessionId branch always answers { repo: null } and the cwd branch is
     * unaffected. Tests fake it.
     */
    resolveSessionCwd?: (sessionId: string) => string | null;
}
/** Resolution and caching of the git common data directory (tests inject a fake execFileSync and count calls). */
export interface RepoResolver {
    resolve(cwd: unknown): string | null;
}
export declare function createRepoResolver(deps?: {
    execFileSync?: typeof execFileSync;
}): RepoResolver;
/** Mounts the three routes onto the given register; returns a one-shot cleanup function (unmounts every registration). */
export declare function registerRoutes(deps: RouteDeps): () => void;
//# sourceMappingURL=routes.d.ts.map
