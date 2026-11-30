import type { ReactNode } from 'react';
/** Implementation id of the right-sidebar tab (must be unique across registrations per the official requirement, prefixed with the package name); kind matches the id (pages open by kind). */
export declare const TAB_ID = "zcode-executor:tasks";
export declare const TAB_KIND = "zcode-executor:tasks";
/** The tab title and menu-entry copy. */
export declare const TAB_TITLE = "zcode tasks";
export declare const TAB_DESCRIPTION = "Live watch pane for local zcode-executor sessions";
/** Where the guide entry sits in the menu: after the host's own entries (the files/changes 10–30 band). */
export declare const TAB_GUIDE_ORDER = 50;
/** Structural mirror of the guide entry icon (the subset of primitives IconProps that is used; the same mirror approach as better-sidebar). */
export interface GuideIconLike {
    (props: {
        size?: number | undefined;
    }): ReactNode;
}
/**
 * The tab type definition (pure data): page type (no patterns, opened by kind), extension band
 * highest priority. The guide entry's id must be unique within the provider per the official
 * requirement (required since DSH 0.1.6-alpha.2).
 * @param icon - The menu entry's glyph (the wiring layer supplies TabGlyph; tests may omit it, the entry falls back to the host's square placeholder).
 * @returns The definition ready to hand to sidebarRightTabs.register.
 */
export declare function tabDefinition(icon?: GuideIconLike): {
    id: string;
    kind: string;
    priority: 'extension';
    title: (address: string) => string;
    guide: Array<{
        id: string;
        order: number;
        title: () => string;
        description?: () => string;
        icon?: GuideIconLike;
    }>;
};
/**
 * The note line when registration has still not happened by the deadline: true (registered) gives
 * null, false gives one console note.
 * @param registered - Whether the sidebarRightTabs service completed registration before the deadline.
 * @returns The note text or null.
 */
export declare function missingServiceNote(registered: boolean): string | null;
//# sourceMappingURL=tab-def.d.ts.map
