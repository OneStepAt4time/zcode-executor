import type { ReactNode } from 'react';
/**
 * Recognize a "renderable as a React element" component inside a module object: a function
 * component is accepted directly; React.memo's return is an object with $$typeof — accept it
 * when its type is a function.
 * @param mod - The module object (possibly null or any unknown shape).
 * @param name - The export name.
 * @returns The component itself, or null when not recognized.
 */
export declare function pickComponent(mod: unknown, name: string): ((props: never) => unknown) | null;
/** Minimal props mirror of the host MarkdownText component (@deepseek-ai/dsh-client-ui-primitives MarkdownText). */
export interface HostMarkdownTextProps {
    text: string;
    labels: {
        code: {
            copyLabel: string;
            copiedLabel: string;
        };
        footnotes: string;
    };
    variant?: 'body' | 'compact';
}
/** The host MarkdownText component type (has a value only when the probe succeeds). */
export type HostMarkdownText = (props: HostMarkdownTextProps) => ReactNode;
/**
 * Probe the host MarkdownText (a memo-wrapped export).
 * @param mod - The module object to probe.
 * @returns The component, or null when unavailable (the caller falls back to the self-drawn lightweight renderer).
 */
export declare function pickMarkdownText(mod: unknown): HostMarkdownText | null;
/** The primitives module probed in the current host environment (possibly null). */
export declare function hostModules(): Record<string, unknown> | null;
//# sourceMappingURL=host-modules.d.ts.map
