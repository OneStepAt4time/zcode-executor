// src/client/pane/icons.tsx — the pane's status icon family, uniformly self-drawn as one set.
// 20x20 viewBox, outer ring r=7.2, inner core confined to an inner frame about 5.2 wide, 1.6px
// round-cap strokes (based on the <symbol> table in mockup/pane.html; two normalizations were
// made from live-device feedback on 2026-10-07: the done checkmark was inset into the inner
// frame, and the idle outer ring went 6.4 -> 7.2).
//
// Why the host Icon*Regular set is no longer used for the static mapping: on a real device the
// two families coexist with mismatched optical sizes (decisions D28) — the host icons have their
// own viewBox and stroke conventions, and mixed in with the self-drawn fail/cancel/idle/exited
// the "Done" icon was visibly oversized (user feedback from a live device on 2026-10-07);
// unifying on self-drawn shapes buys back the mockup's tidiness at the cost of no longer
// automatically following host icon revisions. The MarkdownText host probe is unaffected
// (host-modules.ts now has only that one probe).
// The two dynamic ones (the running pulse, the off-peak queue spinner) are self-drawn + CSS key
// frames (end of styles.ts; disabled under prefers-reduced-motion).
import type { ReactElement } from 'react';

/** Static status icon keys (view.ts picks the copy and color in its outer components). */
export type StatusIconKey =
  | 'pause'
  | 'question'
  | 'warn'
  | 'done'
  | 'timeout'
  | 'fail'
  | 'cancel'
  | 'idle'
  | 'exited';

/** Common stroke attributes of the 20x20 viewBox (the mockup symbol's g attributes). */
const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** Self-drawn shape table: the <symbol> contents of mockup/pane.html (viewBox 0 0 20 20), with the done/idle entries normalized per live-device feedback. */
const SELF_DRAWN: Record<StatusIconKey, ReactElement> = {
  pause: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M8 7.7v4.6M12 7.7v4.6" />
    </g>
  ),
  question: (
    <>
      <g {...STROKE}>
        <circle cx="10" cy="10" r="7.2" />
        <path d="M7.6 7.9c.2-1.5 1.2-2.4 2.5-2.4 1.4 0 2.4.9 2.4 2.1 0 .8-.4 1.3-1.1 1.8-.7.5-1 1-1 1.7" />
      </g>
      <circle cx="10" cy="13.9" r="1" fill="currentColor" />
    </>
  ),
  warn: (
    <>
      <g {...STROKE}>
        <path d="M10 3.7 17.2 16.3H2.8Z" />
        <path d="M10 8.3v3.4" />
      </g>
      <circle cx="10" cy="14.2" r="1" fill="currentColor" />
    </>
  ),
  done: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="m7.1 10.2 2 2 3.7-4.1" />
    </g>
  ),
  timeout: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M10 6.2v4l2.8 1.7" />
    </g>
  ),
  fail: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="m7.4 7.4 5.2 5.2M12.6 7.4 7.4 12.6" />
    </g>
  ),
  cancel: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M7.4 10h5.2" />
    </g>
  ),
  idle: (
    <>
      <g fill="none" stroke="currentColor" strokeWidth="1.6">
        <circle cx="10" cy="10" r="7.2" />
      </g>
      <circle cx="10" cy="10" r="1.6" fill="currentColor" />
    </>
  ),
  exited: (
    <g {...STROKE}>
      <circle cx="10" cy="10" r="7.2" />
      <path d="M7.7 12.3l4.6-4.6M8.5 7.7h3.8v3.8" />
    </g>
  ),
};

/**
 * Static status icon: the unified self-drawn family (the host mapping was removed, see the file
 * header note). Color follows currentColor (the outer .zxe-sticon/.zxe-row sets it).
 * @param props - k is the status key; size is the pixel edge, default 16.
 */
export function StatusIcon(props: { k: StatusIconKey; size?: number | undefined }): ReactElement {
  const size = props.size ?? 16;
  return (
    <svg className="zxe-icon" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      {SELF_DRAWN[props.k]}
    </svg>
  );
}

/**
 * The running state's dynamic pulse (breathing dot + expanding ring, green): the card head at 16
 * and the summary live indicator at 12 both use it. The animation lives in the .zxe-apulse
 * section of styles.ts and is disabled under prefers-reduced-motion.
 */
export function PulseIcon(props: { size?: number | undefined }): ReactElement {
  const size = props.size ?? 16;
  return (
    <svg className="zxe-apulse" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle className="zxe-p-ring" cx="10" cy="10" r="4.4" />
      <circle className="zxe-p-dot" cx="10" cy="10" r="4" />
    </svg>
  );
}

/** The off-peak queue's dynamic spinner arc (a blue constant-speed arc + a faint track ring); the animation is likewise governed by prefers-reduced-motion. */
export function QueueIcon(props: { size?: number | undefined }): ReactElement {
  const size = props.size ?? 16;
  return (
    <svg className="zxe-aqueue" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle className="zxe-q-track" cx="10" cy="10" r="6.6" />
      <circle className="zxe-q-arc" cx="10" cy="10" r="6.6" strokeDasharray="10.4 31" />
    </svg>
  );
}

/** Self-drawn glyph for the right-sidebar guide entry (no matching square-handle shape among the host Icon* icons; the mockup's #i-tab). */
export function TabGlyph(props: { size?: number | undefined }): ReactElement {
  const size = props.size ?? 16;
  return (
    <svg className="zxe-icon" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <g {...STROKE}>
        <rect x="3.5" y="3.5" width="13" height="13" rx="3" />
        <path d="M7 12.5V10c0-1.7 1.3-3 3-3s3 1.3 3 3v2.5" />
      </g>
    </svg>
  );
}
