// src/client/pane/host-modules.ts — runtime probe of the host browser module table (the require
// of window.__ModuleLoader__) for MarkdownText from @deepseek-ai/dsh-client-ui-primitives.
//
// Why require instead of a static import: primitives is a platform entry that both the 0.1.7 and
// 0.2.0 host versions seed statically (verified on 2026-10-07 in the dsh-web-frontend startup
// script rM() of 0.2.0-rc.2, and corroborated by zen-remote's check-client-externals
// allowlist), so a static import would in principle work; both paths are still kept though:
// the require sits in a try/catch, so when the host module table is truly unavailable the probe
// yields null, the whole pane falls back to self-drawn rendering, and the plugin does not crash.
// The probe functions (pickComponent / pickMarkdownText) are pure, so node --test can feed data
// assertions directly.
// (The icon probe pickIcon used to live here and was removed on 2026-10-07 — the two icon
// families have mismatched optical sizes on a real device, and pane icons are now uniformly
// self-drawn; see the icons.tsx header note.)
//
// Where the browser-side require comes from: the client bundle is wrapped by build-client.mjs in
// __ModuleLoader__.load({ factory: (require) => ... }), and the factory parameter is the module
// table's entry getter; declaring it at the top level of this file exists only to satisfy tsc —
// at runtime the one from the factory scope is used.
import type { ReactNode } from 'react';

/** Shape of the host module table's entry getter (only string indexing is needed). */
declare const require: (id: string) => unknown;

/** The probed primitives module (null = the module table lacks it; everything self-drawn/self-rendered). */
let hostPrimitives: Record<string, unknown> | null = null;
try {
  hostPrimitives = require('@deepseek-ai/dsh-client-ui-primitives') as Record<string, unknown>;
} catch {
  hostPrimitives = null; // older hosts lack primitives: the pane degrades to self-drawn icons and self-drawn Markdown
}

/**
 * Recognize a "renderable as a React element" component inside a module object: a function
 * component is accepted directly; React.memo's return is an object with $$typeof — accept it
 * when its type is a function.
 * @param mod - The module object (possibly null or any unknown shape).
 * @param name - The export name.
 * @returns The component itself, or null when not recognized.
 */
export function pickComponent(mod: unknown, name: string): ((props: never) => unknown) | null {
  if (typeof mod !== 'object' || mod === null) return null;
  const value = (mod as Record<string, unknown>)[name];
  if (typeof value === 'function') return value as (props: never) => unknown;
  if (typeof value === 'object' && value !== null) {
    const memo = value as { type?: unknown };
    if (typeof memo.type === 'function') return memo.type as (props: never) => unknown;
  }
  return null;
}

/** Minimal props mirror of the host MarkdownText component (@deepseek-ai/dsh-client-ui-primitives MarkdownText). */
export interface HostMarkdownTextProps {
  text: string;
  labels: { code: { copyLabel: string; copiedLabel: string }; footnotes: string };
  variant?: 'body' | 'compact';
}

/** The host MarkdownText component type (has a value only when the probe succeeds). */
export type HostMarkdownText = (props: HostMarkdownTextProps) => ReactNode;

/**
 * Probe the host MarkdownText (a memo-wrapped export).
 * @param mod - The module object to probe.
 * @returns The component, or null when unavailable (the caller falls back to the self-drawn lightweight renderer).
 */
export function pickMarkdownText(mod: unknown): HostMarkdownText | null {
  return pickComponent(mod, 'MarkdownText') as HostMarkdownText | null;
}

/** The primitives module probed in the current host environment (possibly null). */
export function hostModules(): Record<string, unknown> | null {
  return hostPrimitives;
}
