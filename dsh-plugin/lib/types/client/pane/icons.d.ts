import type { ReactElement } from 'react';
/** Static status icon keys (view.ts picks the copy and color in its outer components). */
export type StatusIconKey = 'pause' | 'question' | 'warn' | 'done' | 'timeout' | 'fail' | 'cancel' | 'idle' | 'exited';
/**
 * Static status icon: the unified self-drawn family (the host mapping was removed, see the file
 * header note). Color follows currentColor (the outer .zxe-sticon/.zxe-row sets it).
 * @param props - k is the status key; size is the pixel edge, default 16.
 */
export declare function StatusIcon(props: {
    k: StatusIconKey;
    size?: number | undefined;
}): ReactElement;
/**
 * The running state's dynamic pulse (breathing dot + expanding ring, green): the card head at 16
 * and the summary live indicator at 12 both use it. The animation lives in the .zxe-apulse
 * section of styles.ts and is disabled under prefers-reduced-motion.
 */
export declare function PulseIcon(props: {
    size?: number | undefined;
}): ReactElement;
/** The off-peak queue's dynamic spinner arc (a blue constant-speed arc + a faint track ring); the animation is likewise governed by prefers-reduced-motion. */
export declare function QueueIcon(props: {
    size?: number | undefined;
}): ReactElement;
/** Self-drawn glyph for the right-sidebar guide entry (no matching square-handle shape among the host Icon* icons; the mockup's #i-tab). */
export declare function TabGlyph(props: {
    size?: number | undefined;
}): ReactElement;
//# sourceMappingURL=icons.d.ts.map
