// src/client/tab-def.ts — the pure data side of right-sidebar tab registration (register-tab.ts
// does the wiring without mixing in react; this file imports nothing at runtime, so node --test
// can feed data assertions directly: test/register-tab.test.mjs).
// Copy v1 is English (as of the 2026-11-30 repo-wide translation; the SPEC originally pinned
// Chinese copy); the locale-pipeline hook stays unfilled, with no dictionary wired in.
import type { ReactNode } from 'react';

/** Implementation id of the right-sidebar tab (officially required to be unique across registrations; package-name prefixed); kind matches id (pages open by kind). */
export const TAB_ID = 'zcode-executor:tasks';
export const TAB_KIND = 'zcode-executor:tasks';
/** Tab title and menu entry copy. */
export const TAB_TITLE = 'zcode tasks';
export const TAB_DESCRIPTION = 'Live watch pane for local zcode-executor sessions';
/** Position of the guide entry in the menu: after the host's own entries (the files/changes etc. 10-30 range). */
export const TAB_GUIDE_ORDER = 50;

/** Structural mirror of the guide entry icon (the used subset of primitives IconProps; the same mirror approach as better-sidebar). */
export interface GuideIconLike {
  (props: { size?: number | undefined }): ReactNode;
}

/**
 * Tab type definition (pure data): page type (no patterns, opens by kind), the extension segment
 * has top priority. The guide entry id must be unique within the provider per the official
 * requirement (mandatory since DSH 0.1.6-alpha.2).
 * @param icon - Glyph for the menu entry (the wiring layer passes a TabGlyph; tests may omit it and the entry falls back to the host's square placeholder).
 * @returns A definition ready to hand to sidebarRightTabs.register.
 */
export function tabDefinition(icon?: GuideIconLike): {
  id: string;
  kind: string;
  priority: 'extension';
  title: (address: string) => string;
  guide: Array<{ id: string; order: number; title: () => string; description?: () => string; icon?: GuideIconLike }>;
} {
  return {
    id: TAB_ID,
    kind: TAB_KIND,
    priority: 'extension',
    title: () => TAB_TITLE,
    guide: [
      {
        id: 'tasks',
        order: TAB_GUIDE_ORDER,
        title: () => TAB_TITLE,
        description: () => TAB_DESCRIPTION,
        ...(icon === undefined ? {} : { icon }),
      },
    ],
  };
}

/**
 * The explanatory note for when the deadline passes without registration: true (registered)
 * yields null, false yields one console line.
 * @param registered - Whether the sidebarRightTabs service completed registration before the deadline.
 * @returns The note text or null.
 */
export function missingServiceNote(registered: boolean): string | null {
  if (registered) return null;
  return '[dsh-zcode-executor] sidebarRightTabs service still absent when the deadline passed (host too old or still loading); the right-sidebar "zcode tasks" tab is not mounted';
}
