// src/client/register-tab.ts — official right-sidebar integration (two-stage registration, SPEC
// client half):
//   1. Type: ctx.sidebarRightTabs.register({ id, kind, priority: 'extension', title, guide });
//   2. Body: the sidebar.right.pane.tab slot mounts pane/index.tsx's Body with key = type id.
// The registration surface and lifecycle mirror dsh-better-sidebar's native integration (the
// working sample of the official API): sidebarRightTabs is a service the host
// (@deepseek-ai/dsh-client-ui-sidebar-right) provides inside the client fiber, and this plugin's
// registration runs inside the child fiber of ctx.inject(['sidebarRightTabs']) — register as
// soon as the service appears, plugin unload clears it via fiber cascade; slot injection uses
// ctx.slots.inject (waits for the host to declare the slot; the declaration precedes the
// service, so both are waited on).
// Older DSH versions lack sidebarRightTabs: inject never resolves, one console note is printed
// when the deadline passes, the whole block stays unmounted, and the rest of the plugin carries
// on as usual (missingServiceNote in tab-def.ts, asserted by test/register-tab.test.mjs).
import type { Context } from '@deepseek-ai/cordis';
import { Body } from './pane/index.tsx';
import { TabGlyph } from './pane/icons.tsx';
import type { SnapshotStore } from './store.ts';
import { TAB_ID, missingServiceNote, tabDefinition } from './tab-def.ts';

// Type-only imports: pull the sidebar-right service declarations on cordis Context
// (sidebarRight/sidebarRightTabs) and the SlotMap right-sidebar slot declarations into this
// program without producing runtime code. The package is not required at runtime —
// older DSH versions lack it, and a static require would blow up the whole bundle in the module
// table.
import type {} from '@deepseek-ai/dsh-client-ui-slots/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';

/**
 * Register the right-sidebar tab and the body slot. On mount failure (e.g. the context is
 * already disposed during plugin reload) the type registration is rolled back too, leaving no
 * half-mounted state occupying the id (the same defensive measure as better-sidebar).
 * @param ctx - The client root context.
 * @param store - The pane data store, handed to Body as its business surface via the slot inject factory.
 */
export function registerTasksTab(ctx: Context, store: SnapshotStore): void {
  let registered = false;
  ctx.inject(['sidebarRightTabs'], (inner) => {
    // inject has already waited for the service; the runtime value is still not bound by type
    // annotations, so verify the value before storing (the better-sidebar mirror approach)
    const tabs = inner.get('sidebarRightTabs') as typeof inner.sidebarRightTabs | undefined;
    if (tabs === undefined) return;
    let disposeType: () => void;
    try {
      disposeType = tabs.register(tabDefinition(TabGlyph));
    } catch (error) {
      // A register throw only logs one console line and is not rethrown: cordis swallows
      // exceptions inside the fiber, so rethrowing equals failing silently; the flag is also
      // not flipped, matching the rollback defensive measure in slots.inject below
      console.error('[dsh-zcode-executor] sidebarRightTabs.register threw; the right-sidebar "zcode tasks" tab is not mounted', error);
      return;
    }
    registered = true;
    let disposeSlots: (() => void) | null = null;
    try {
      // Keyed slot: key = type id (stage two of the official two-stage registration); the
      // slots.inject effect lives inside this inject child fiber and is cascaded away on plugin
      // unload; the register business surface hands the store to Body.
      disposeSlots = inner.slots.inject('sidebar.right.pane.tab', () =>
        inner.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: () => ({ store }),
          },
          Body,
        ),
      );
    } catch (error) {
      disposeType();
      throw error;
    }
    return () => {
      disposeSlots?.();
      disposeType();
    };
  });
  // Deadline note: skipped when registered was already flipped true before the deadline (the
  // service appeared and registered); the wording is "still absent" rather than "host does not
  // provide" — when a slow host supplies the service only after 10-15 seconds, this line is
  // just a snapshot at the deadline moment, not a version verdict
  const timer = setTimeout(() => {
    const note = missingServiceNote(registered);
    if (note !== null) console.info(note);
  }, 10_000);
  ctx.effect(
    () => () => {
      clearTimeout(timer);
    },
    'zcode-executor: sidebar right fallback note',
  );
}
