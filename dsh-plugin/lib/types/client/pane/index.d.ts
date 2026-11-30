import type { ReactElement } from 'react';
import type { SnapshotStore } from '../store.ts';
/** The pane's cap on the "ended" count (CC mod is 5, the pane widens it to 20; SPEC user story 13). */
export declare const PANE_DONE_LIMIT = 20;
/**
 * The pane Body. The other props members are injected by the slot framework (hooks/useSession
 * etc.); only the store is used here. The inject factory is provided by register-tab.ts as
 * { store }.
 * @param props - The store plus the slot framework's standard injections.
 */
export declare function Body(props: {
    store: SnapshotStore;
}): ReactElement;
//# sourceMappingURL=index.d.ts.map
