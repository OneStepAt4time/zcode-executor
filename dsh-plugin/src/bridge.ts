/**
 * The dsh-zen-remote plugin bridge (2.1) cooperative-plugin declaration.
 *
 * In a remote session, zen-remote's child client diverts declared plugin routes to the primary
 * server for execution (the primary server requests our routes over the local loopback with a
 * valid DSH cookie; connection.admit lets them through as usual). This module handles only the
 * "declaration" part: the version is read from this package's package.json at runtime, the decl is
 * built from the three routes, and it is registered through the `zenRemote` service. The bridge's
 * registration/comparison/forwarding logic lives in the zen-remote repo (its src/plugin-bridge.ts
 * is the protocol authority): `decl = { plugin, version, routes }`, unknown fields error out, path
 * must be an exact path we registered on the webServer, and `scope:'server'` whole-machine data is
 * forwarded only after the primary server's owner consents on the zen-remote settings page.
 *
 * When zen-remote is not installed, `ctx.inject(['zenRemote'], …)` never fires (cordis
 * optional-service semantics) and the plugin loads as usual — the bridge is a purely additive
 * capability; this repo's entire dependency surface on it is that single inject.
 */

import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'

import { REPO_ROUTE, SNAPSHOT_ROUTE, STREAM_ROUTE } from './routes.ts'

/** The declaration of one forwardable route (the shape zen-remote's normalizeDeclaration accepts; unknown fields error out). */
export interface BridgeRouteDecl {
  /** The exact path we registered on the webServer. */
  path: string
  /** 'session' = forwarded shared per session; 'server' = whole-machine data, requires the primary server owner's consent. */
  scope: 'session' | 'server'
  /** Name of the query parameter carrying the session id; defaults to 'sessionId' (which is exactly what we use, so it need not be set). */
  sessionParam?: string
  /** Streaming routes set true (2.1 only forwards GET). */
  stream?: boolean
}

/** The declaration handed to zenRemote.bridge(…) (zen-remote's normalizeDeclaration validates it on its side). */
export interface BridgeDeclaration {
  plugin: string
  version: string
  routes: BridgeRouteDecl[]
}

/** Minimal structural face of the zenRemote service (mirroring the SystemPromptSlice approach: no extra package pulled in just for types).
 *  bridge returns a dispose that undoes this registration (same shape as zen-remote's ZenRemoteService), placed in the inject's
 *  effect so it is withdrawn with the fiber. */
export interface ZenRemoteSlice {
  zenRemote?: { bridge(declaration: BridgeDeclaration): () => void }
}

/**
 * This package's version, read from the package-root package.json at runtime (never hardcoded):
 * both bridge ends count as bridged only when "plugin + version + declaration digest" all match;
 * on a version mismatch the child client falls back to not bridged. The path hops two levels up to
 * the package root — the npm package ships only dsh-plugin/lib, dsh-plugin/package.json is not in
 * the tarball, so reading it ENOENTs and falls back to '0.0.0', and the bridge is judged
 * version-mismatch by zen-remote (hit on a real machine on 2026-10-28); skill-link.ts locates the
 * package root the same way. When unreadable (artifacts copied away separately and similar
 * extremes) return '0.0.0' — registration will be judged version-mismatch by zen-remote and stay
 * unbridged, which is better than a hardcoded version number that goes stale and fakes the
 * handshake between the ends.
 */
export const PACKAGE_VERSION: string = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: unknown
    }
    return typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})();

/**
 * Bridge declaration: the three routes.
 * - stream / snapshot carry whole-machine data (watch spawns from the user home directory, so the stream is all sessions) → scope 'server';
 * - repo carries a sessionId (a remote session is forwarded by the bridge to the server, which resolves its repo per session) → scope 'session'.
 * sessionParam uses the default 'sessionId': the client's stream/snapshot/repo requests all carry this parameter.
 */
export function bridgeDeclaration(version: string = PACKAGE_VERSION): BridgeDeclaration {
  return {
    plugin: 'dsh-zcode-executor',
    version,
    routes: [
      { path: STREAM_ROUTE, scope: 'server', stream: true },
      { path: SNAPSHOT_ROUTE, scope: 'server' },
      { path: REPO_ROUTE, scope: 'session' },
    ],
  }
}

/**
 * Registers the bridge declaration. cordis semantics: when zen-remote is not installed the inject
 * callback never runs (no branch code); when the zenRemote service exists but has the wrong shape
 * (an old version) or the declaration is rejected (an invalid path or similar — protocol errors
 * should blow up in this repo) degrade to a warn without touching the rest of the plugin. The
 * dispose is attached to the inject child fiber's effect: the registration is withdrawn with the
 * fiber on row unload or on a zen-remote row reload (service replacement).
 * @param ctx - The plugin row context.
 * @param logger - Optional logger (cordis ctx.logger shape).
 */
export function registerBridgeDeclaration(
  ctx: Context,
  logger?: { info?(format: string, ...args: unknown[]): void; warn?(format: string, ...args: unknown[]): void },
): void {
  ctx.inject(['zenRemote'], (bridgeCtx) => {
    // inject has already waited for the service; runtime values are still not bound by the type
    // annotation, so accept the value before calling (the same mirroring as register-tab.ts)
    const service = (bridgeCtx as Context & ZenRemoteSlice).zenRemote
    if (typeof service?.bridge !== 'function') {
      logger?.warn?.('zenRemote service exists but has no bridge method (zen-remote version too old); plugin bridge not registered')
      return
    }
    try {
      const dispose = service.bridge(bridgeDeclaration())
      bridgeCtx.effect(() => dispose, 'zcode-executor: zenRemote bridge declaration')
      logger?.info?.('Plugin bridge declaration registered (%s routes, version %s)', 3, PACKAGE_VERSION)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger?.warn?.('Plugin bridge declaration rejected: %s (the remote-session pane will show as not bridged; other features are unaffected)', message)
    }
  })
}
