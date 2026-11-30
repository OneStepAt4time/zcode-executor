/**
 * The three GET routes of dsh-zcode-executor, all passing connection.admit before being registered
 * into the host webServer (webServer enables auth: 'required' by default since DSH 0.2.2-rc.2; the
 * explicit admit is kept for compatibility with 0.2.1 / 0.2.2-rc.1; an admit rejection is returned to
 * the browser as-is, and the whole block is not mounted when the service is absent — whether it mounts
 * is decided by index.ts's ctx.inject); after admit there is also a method wall: anything but GET
 * gets 405 + Allow: GET.
 *
 * - GET /zcode-executor/stream: NDJSON stream. A new connection immediately reports the current
 *   connection state; if already synced, a full round of hello+table+synced follows so a new client
 *   gets the full picture without waiting for the next change. After that, watch lines are forwarded
 *   as-is, and connection-state transitions become { type:'connection' } lines (the client reducer
 *   recognizes both shapes). The active connection count is reported to the watch process (on-demand
 *   mode starts/stops by the count, always ignores it); disconnect unsubscribes and decrements.
 * - GET /zcode-executor/snapshot: one-shot full state (connection state + snapshot table), the
 *   polling fallback when the stream is unavailable.
 * - GET /zcode-executor/repo?cwd=…: resolves the owning repository via the git common data dir,
 *   with the same rules as zcode-executor's worktreeStatus().repo (lib/cli/common.mjs): if the
 *   common dir is named .git, take its parent (real path); non-git directories, bare repositories,
 *   and bad paths all answer { repo: null }.
 *   Cached per cwd in-process (cache successes only; a transient git error must not be remembered
 *   forever as no repository).
 *   Also supports `?sessionId=<id>`: resolves the session working directory from the header.cwd of
 *   the host sessions service get(id), then runs the same resolution and cache — remote sessions
 *   forwarded by the zen-remote plugin bridge carry only sessionId (cwd is a path on the primary
 *   server, which the child client cannot know). When both parameters are given, sessionId wins;
 *   missing session / service absent / no cwd all answer { repo: null }, the cwd branch is unaffected.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WatchSource } from './watch-process.ts'

/** GET /zcode-executor/stream: NDJSON push. */
export const STREAM_ROUTE = '/zcode-executor/stream'
/** GET /zcode-executor/snapshot: one-shot full snapshot. */
export const SNAPSHOT_ROUTE = '/zcode-executor/snapshot'
/** GET /zcode-executor/repo?cwd=…: the repository owning cwd. */
export const REPO_ROUTE = '/zcode-executor/repo'

/** connection.admit's answer: admit (with operator info) or a rejection status (PeerAdmission: 401 | 403 | 503). */
export type Admission = { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }

/** Minimal shape required by webServer.register (wired to the host services by index.ts; tests collect calls). */
export type RouteRegistrar = (route: {
  kind: 'exact'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void
}) => () => void

export interface RouteDeps {
  register: RouteRegistrar
  /** The DSH connection service's admit, injected by index.ts; faked in tests. */
  admit: (req: IncomingMessage) => Admission
  watch: WatchSource
  /** Defaults to the module-level shared instance (its cache lives for the process lifetime and survives row reloads). */
  repoResolver?: RepoResolver
  /**
   * Session id → cwd (used by the repo route's sessionId branch). Wired by index.ts: the header.cwd of
   * the host sessions service get(id), queried per request (the service may become ready later than this
   * injection); when the host provides no sessions service this is omitted entirely — the sessionId
   * branch always answers { repo: null }, the cwd branch is unaffected. Faked in tests.
   */
  resolveSessionCwd?: (sessionId: string) => string | null
}

/** Resolution and caching of the git common data dir (tests inject a fake execFileSync and count calls). */
export interface RepoResolver {
  resolve(cwd: unknown): string | null
}

/** git hooks carry GIT_DIR and friends which override -C; strip them before detecting the repository (same list as zcode-executor). */
const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']

/** The single JSON response exit: no-store, nosniff, following zen-remote's envelope. */
function responseJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body))
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

/** Returns an admit rejection to the browser as-is (unified envelope for 401/403/503). */
function refuse(res: ServerResponse, rejection: 401 | 403 | 503): void {
  const code =
    rejection === 401 ? 'unauthorized' : rejection === 403 ? 'forbidden' : 'authentication-unavailable'
  responseJson(res, rejection, {
    ok: false,
    error: { code },
  })
}

/**
 * Method wall: the three routes accept GET only. webServer treats requests without a method
 * as GET; other methods get 405 + Allow: GET with a JSON error body. Placed after admit,
 * so the GET semantics after admit passes stay unchanged.
 */
function requireGet(req: IncomingMessage, res: ServerResponse): boolean {
  if ((req.method ?? 'GET') === 'GET') return true
  res.setHeader('Allow', 'GET')
  responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
  return false
}

export function createRepoResolver(deps: { execFileSync?: typeof execFileSync } = {}): RepoResolver {
  const runGit = deps.execFileSync ?? execFileSync
  const repoByCwd = new Map<string, string | null>()
  return {
    resolve(cwd) {
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd)) return null
      const hit = repoByCwd.get(cwd)
      if (hit !== undefined) return hit
      let repo: string | null = null
      try {
        const env = { ...process.env }
        for (const key of GIT_LOCATION_ENV) delete env[key]
        const out = runGit('git', ['rev-parse', '--git-common-dir'], {
          cwd,
          env,
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'], // keep git's native errors from leaking out
        })
        const commonDir = String(out).trim().split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? ''
        const abs = isAbsolute(commonDir) ? commonDir : resolve(cwd, commonDir)
        if (basename(abs) === '.git') {
          try {
            repo = realpathSync(dirname(abs)) // real path: same denominator as repo in watch's hello and each session snapshot
          } catch {
            repo = null // realpath failed (directory gone, etc.): prefer missing over wrong
          }
        }
      } catch {
        repo = null // not a git repo, bare repo (a common dir not named .git lands in this shape too), or git unavailable
      }
      if (repo === null) return null
      repoByCwd.set(cwd, repo)
      return repo
    },
  }
}

/** The in-process shared resolver: its cache lives forever (the resident watch uses it too; sessions whose execution copies were deleted have already ended). */
const sharedRepoResolver = createRepoResolver()

/** Mounts the three routes onto the given register; returns a one-shot cleanup function (unregisters all). */
export function registerRoutes(deps: RouteDeps): () => void {
  const repoResolver = deps.repoResolver ?? sharedRepoResolver
  const writeLine = (res: ServerResponse, line: unknown): void => {
    // Backpressure conclusion (full text in SPEC "Implementation Decisions"): write's return
    // value is deliberately not checked and there is no drain handling — single-user desktop client,
    // local loopback, the browser keeps reading (the response headers already carry
    // X-Accel-Buffering: no to keep reverse proxies from batching), the table is bounded (first
    // replay ~240 entries ≈ a few hundred KB, measured 244 lines complete within 1.0s), and a false
    // return from write only means the user-space buffer is waiting for the loopback to drain (milliseconds).
    res.write(`${JSON.stringify(line)}\n`)
  }
  const disposers = [
    deps.register({
      kind: 'exact',
      path: STREAM_ROUTE,
      handler: (req, res) => {
        const admission = deps.admit(req)
        if ('rejection' in admission) {
          refuse(res, admission.rejection)
          return
        }
        if (!requireGet(req, res)) return
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Accel-Buffering', 'no') // keep reverse proxies from batching up the NDJSON
        res.writeHead(200)
        // Headers first: if middleware/proxies buffer the body, at least do not buffer the headers
        // (added while diagnosing real-device stream buffering on 2026-10-07).
        // Call only when present: the test stub's fake res and some host wrapper layers lack this method.
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
        let closed = false
        const unsubscribe = deps.watch.subscribe((event) => {
          if (closed || res.destroyed) return
          if (event.kind === 'line') writeLine(res, event.line)
          else writeLine(res, { type: 'connection', link: event.link, message: event.message })
        })
        const close = (): void => {
          if (closed) return
          closed = true
          unsubscribe()
          deps.watch.removeStreamClient()
        }
        res.on('close', close)
        // Subscribe first, then count, then read the snapshot: process start and disconnect cannot slip into the gap and drop lines
        deps.watch.addStreamClient()
        const snapshot = deps.watch.getSnapshot()
        writeLine(res, { type: 'connection', link: snapshot.link, message: snapshot.message })
        if (snapshot.synced) {
          // Replay one round of hello+table+synced (hello's repo does not participate in filtering per the reducer convention; each session snapshot carries its own repo)
          writeLine(res, { type: 'hello', repo: null })
          for (const session of Object.values(snapshot.table)) writeLine(res, { type: 'session', session })
          writeLine(res, { type: 'synced' })
        }
      },
    }),
    deps.register({
      kind: 'exact',
      path: SNAPSHOT_ROUTE,
      handler: (req, res) => {
        const admission = deps.admit(req)
        if ('rejection' in admission) {
          refuse(res, admission.rejection)
          return
        }
        if (!requireGet(req, res)) return
        responseJson(res, 200, deps.watch.getSnapshot())
      },
    }),
    deps.register({
      kind: 'exact',
      path: REPO_ROUTE,
      handler: (req, res) => {
        const admission = deps.admit(req)
        if ('rejection' in admission) {
          refuse(res, admission.rejection)
          return
        }
        if (!requireGet(req, res)) return
        const url = new URL(req.url ?? REPO_ROUTE, 'http://dsh.internal')
        // sessionId takes precedence over cwd (bridge forwarding carries only sessionId; cwd stays for
        // local calls without a session). When cwd cannot be resolved (missing session / sessions absent
        // / header.cwd missing), answer { repo: null } directly.
        const sessionId = url.searchParams.get('sessionId')
        if (sessionId !== null && sessionId !== '') {
          const cwd = deps.resolveSessionCwd?.(sessionId) ?? null
          responseJson(res, 200, { repo: cwd === null ? null : repoResolver.resolve(cwd) })
          return
        }
        responseJson(res, 200, { repo: repoResolver.resolve(url.searchParams.get('cwd')) })
      },
    }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
