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
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import process from 'node:process';
/** GET /zcode-executor/stream: NDJSON push. */
export const STREAM_ROUTE = '/zcode-executor/stream';
/** GET /zcode-executor/snapshot: one-shot full snapshot. */
export const SNAPSHOT_ROUTE = '/zcode-executor/snapshot';
/** GET /zcode-executor/repo?cwd=…: the repo owning the cwd. */
export const REPO_ROUTE = '/zcode-executor/repo';
/** Git hooks carry GIT_DIR and friends which override -C; strip them before resolving the repo (the same list as zcode-executor). */
const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];
/** The single JSON response outlet: no-store, nosniff, following zen-remote's envelope. */
function responseJson(res, status, body) {
    const bytes = Buffer.from(JSON.stringify(body));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.writeHead(status);
    res.end(bytes);
}
/** Returns an admit refusal verbatim to the browser (the shared 401/403/503 envelope). */
function refuse(res, rejection) {
    const code = rejection === 401 ? 'unauthorized' : rejection === 403 ? 'forbidden' : 'authentication-unavailable';
    responseJson(res, rejection, {
        ok: false,
        error: { code },
    });
}
/**
 * The method wall: the three routes accept only GET. webServer treats requests
 * without a method as GET; other methods get 405 + Allow: GET with a JSON error body. Placed after
 * admit, so the GET semantics after admit passes are unchanged.
 */
function requireGet(req, res) {
    if ((req.method ?? 'GET') === 'GET')
        return true;
    res.setHeader('Allow', 'GET');
    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
    return false;
}
export function createRepoResolver(deps = {}) {
    const runGit = deps.execFileSync ?? execFileSync;
    const repoByCwd = new Map();
    return {
        resolve(cwd) {
            if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd))
                return null;
            const hit = repoByCwd.get(cwd);
            if (hit !== undefined)
                return hit;
            let repo = null;
            try {
                const env = { ...process.env };
                for (const key of GIT_LOCATION_ENV)
                    delete env[key];
                const out = runGit('git', ['rev-parse', '--git-common-dir'], {
                    cwd,
                    env,
                    encoding: 'utf8',
                    timeout: 5000,
                    stdio: ['ignore', 'pipe', 'ignore'], // keep git's native error output from leaking
                });
                const commonDir = String(out).trim().split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? '';
                const abs = isAbsolute(commonDir) ? commonDir : resolve(cwd, commonDir);
                if (basename(abs) === '.git') {
                    try {
                        repo = realpathSync(dirname(abs)); // the real path: same convention as the repo in watch's hello and each session snapshot
                    }
                    catch {
                        repo = null; // the directory is gone and realpath failed: prefer missing over wrong
                    }
                }
            }
            catch {
                repo = null; // not a git repo, a bare repo (a common dir not named .git lands in this shape too), or git unavailable
            }
            if (repo === null)
                return null;
            repoByCwd.set(cwd, repo);
            return repo;
        },
    };
}
/** The in-process shared resolver: the cache lives forever (the resident watch uses it too; sessions whose execution copies were deleted have already ended). */
const sharedRepoResolver = createRepoResolver();
/** Mounts the three routes onto the given register; returns a one-shot cleanup function (unmounts every registration). */
export function registerRoutes(deps) {
    const repoResolver = deps.repoResolver ?? sharedRepoResolver;
    const writeLine = (res, line) => {
        // Backpressure verdict (full text in SPEC "Implementation Decisions"): write's return
        // value is deliberately not checked and there is no drain wait — single-user desktop, local
        // loopback, the browser reads continuously (the response headers already carry
        // X-Accel-Buffering: no to keep the reverse proxy from buffering), the table is bounded
        // (a first-round replay of 240 entries ≈ a few hundred KB; measured: 244 lines complete
        // within 1.0s), and write returning false just means user-space buffering until the
        // loopback drains (milliseconds).
        res.write(`${JSON.stringify(line)}\n`);
    };
    const disposers = [
        deps.register({
            kind: 'exact',
            path: STREAM_ROUTE,
            handler: (req, res) => {
                const admission = deps.admit(req);
                if ('rejection' in admission) {
                    refuse(res, admission.rejection);
                    return;
                }
                if (!requireGet(req, res))
                    return;
                res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.setHeader('X-Accel-Buffering', 'no'); // do not let the reverse proxy buffer the NDJSON
                res.writeHead(200);
                // Headers first: when middleware/proxies buffer the body, at least do not buffer the headers (added while debugging real-machine stream buffering on 2026-10-07).
                // Call only when present: the test stub's fake res and some host wrapper layers lack this method.
                if (typeof res.flushHeaders === 'function')
                    res.flushHeaders();
                let closed = false;
                const unsubscribe = deps.watch.subscribe((event) => {
                    if (closed || res.destroyed)
                        return;
                    if (event.kind === 'line')
                        writeLine(res, event.line);
                    else
                        writeLine(res, { type: 'connection', link: event.link, message: event.message });
                });
                const close = () => {
                    if (closed)
                        return;
                    closed = true;
                    unsubscribe();
                    deps.watch.removeStreamClient();
                };
                res.on('close', close);
                // Subscribe, count, then read the snapshot: process starts and disconnects never fall through the cracks and lose lines
                deps.watch.addStreamClient();
                const snapshot = deps.watch.getSnapshot();
                writeLine(res, { type: 'connection', link: snapshot.link, message: snapshot.message });
                if (snapshot.synced) {
                    // replay a round of hello+table+synced (per the reducer's convention, hello's repo does not participate in filtering; each session snapshot carries its own repo)
                    writeLine(res, { type: 'hello', repo: null });
                    for (const session of Object.values(snapshot.table))
                        writeLine(res, { type: 'session', session });
                    writeLine(res, { type: 'synced' });
                }
            },
        }),
        deps.register({
            kind: 'exact',
            path: SNAPSHOT_ROUTE,
            handler: (req, res) => {
                const admission = deps.admit(req);
                if ('rejection' in admission) {
                    refuse(res, admission.rejection);
                    return;
                }
                if (!requireGet(req, res))
                    return;
                responseJson(res, 200, deps.watch.getSnapshot());
            },
        }),
        deps.register({
            kind: 'exact',
            path: REPO_ROUTE,
            handler: (req, res) => {
                const admission = deps.admit(req);
                if ('rejection' in admission) {
                    refuse(res, admission.rejection);
                    return;
                }
                if (!requireGet(req, res))
                    return;
                const url = new URL(req.url ?? REPO_ROUTE, 'http://dsh.internal');
                // sessionId takes priority over cwd (bridge forwarding carries only a sessionId; cwd is reserved for local calls without a session).
                // When the cwd cannot be resolved (session missing / sessions absent / header.cwd missing), return { repo: null } directly.
                const sessionId = url.searchParams.get('sessionId');
                if (sessionId !== null && sessionId !== '') {
                    const cwd = deps.resolveSessionCwd?.(sessionId) ?? null;
                    responseJson(res, 200, { repo: cwd === null ? null : repoResolver.resolve(cwd) });
                    return;
                }
                responseJson(res, 200, { repo: repoResolver.resolve(url.searchParams.get('cwd')) });
            },
        }),
    ];
    return () => {
        for (const dispose of disposers)
            dispose();
    };
}
//# sourceMappingURL=routes.js.map
