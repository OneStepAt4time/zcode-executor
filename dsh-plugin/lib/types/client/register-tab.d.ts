import type { Context } from '@deepseek-ai/cordis';
import type { SnapshotStore } from './store.ts';
/**
 * Register the right-sidebar tab and the body slot. On mount failure (e.g. the context is
 * already disposed during plugin reload) the type registration is rolled back too, leaving no
 * half-mounted state occupying the id (the same defensive measure as better-sidebar).
 * @param ctx - The client root context.
 * @param store - The pane data store, handed to Body as its business surface via the slot inject factory.
 */
export declare function registerTasksTab(ctx: Context, store: SnapshotStore): void;
//# sourceMappingURL=register-tab.d.ts.map
