import type { ReactElement } from 'react';
import type { SessionSnapshot } from '../view.ts';
/** Props shared by cards: one snapshot plus the current time for elapsed text (minute precision; pane/index.tsx ticks once a minute). */
export interface CardProps {
    s: SessionSnapshot;
    now: number;
}
/** Display name of the owning repo: the last path segment. */
export declare function repoNameOf(repo: string | null | undefined): string;
/** HH:MM of the end time (card corner and ended rows); null when unparseable (not shown). */
export declare function endClockOf(iso: string | null | undefined): string | null;
/**
 * Reply area: mirrors CC mod replyOf's fold semantics — with at most 2 content-bearing lines
 * (decided by replyFold) the whole text renders as Markdown with no button (zxe-flat, CSS shows
 * it the same as the expanded state); past 2 lines it defaults to collapsed as the first two
 * lines + "Expand reply", and expanded shows the full text + "Collapse". fold=false showing the
 * whole text is CC mod's original behavior, fixed the evening of 2026-10-07: before that the
 * branch rendered into .zxe-full but was unconditionally hidden by CSS with no expand button —
 * single-paragraph replies without line breaks (about a tenth of real data) and the start of
 * each new message while running were entirely invisible.
 * Source is resolveReply (replyMarkdown first, sticky to the previous value across gaps;
 * falls back to reply line-by-line when missing).
 */
export declare function ReplyView(props: {
    s: SessionSnapshot;
}): ReactElement | null;
/** Pending card (todo section): approval requests carry the tool name and full command, questions the count and question texts; the latest reply below (added at the user's request on 2026-10-07; the original had none). */
export declare function PendingCard(props: CardProps): ReactElement;
/** Stale card (todo section): the turn did not finish cleanly; re-dispatch or cancel remains handled by the dispatching agent in the conversation. */
export declare function StaleCard(props: CardProps): ReactElement;
/** Off-peak queue card (doing section): spinner icon + queue position; once ready the copy switches to "Off-peak slot ready". */
export declare function QueueCard(props: CardProps): ReactElement;
/** Running card: pulse icon, reply (Markdown + fold), running and recently finished tools. */
export declare function RunningCard(props: CardProps): ReactElement;
/**
 * Just-ended card (ended section, within 30 minutes; ended rows reuse it when expanded): outcome
 * color + last reply (default one line + expand). When onCollapse is present an extra "Collapse"
 * button appears — the collapse entry for an ended row expanded into a card.
 */
export declare function RecentCard(props: CardProps & {
    onCollapse?: (() => void) | undefined;
}): ReactElement;
/** One ended row (past the 30-minute window): icon + outcome + title + (repo name when showing all projects, falling back to cwd when repo is missing) + time; click the row to expand into a card. */
export declare function EndedRow(props: CardProps & {
    onToggle?: (() => void) | undefined;
}): ReactElement;
//# sourceMappingURL=cards.d.ts.map
