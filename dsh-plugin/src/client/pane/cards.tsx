// src/client/pane/cards.tsx — the pane's card family and reply rendering. The information
// architecture and copy come from view.ts's pure functions (headOf/outcomeOf/cornerOf/replyFold);
// layout follows the card section of mockup/pane.html; style classes live in styles.ts.
// Replies have two render paths: the host MarkdownText (probed in pane/host-modules.ts,
// preferred) and a self-drawn lightweight renderer (paragraphs/bold/inline code/lists/fenced
// code blocks); when replyMarkdown is missing, fall back to reply line-by-line (semantics
// already defined in view.ts).
// The pane watches only and never answers: no card may show approve/deny/answer controls (a
// hard boundary from AGENTS.md).
import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { Outcome, SessionSnapshot, ToolCall } from '../view.ts';
import { cornerOf, headOf, outcomeOf, replyFold } from '../view.ts';
import { hostModules, pickMarkdownText } from './host-modules.ts';
import { PulseIcon, QueueIcon, StatusIcon } from './icons.tsx';
import type { StatusIconKey } from './icons.tsx';

/** Props shared by cards: one snapshot plus the current time for elapsed text (minute precision; pane/index.tsx ticks once a minute). */
export interface CardProps {
  s: SessionSnapshot;
  now: number;
}

/** meta line: session id and task-sheet name; whichever is missing is skipped. */
function metaOf(s: SessionSnapshot): string {
  return [s.id, s.task].filter((part) => typeof part === 'string' && part !== '').join(' · ');
}

/** Display text of the heading line: session title first (a human-written task name), task second (the task-sheet file name); an empty string does not count as a hit, and undefined is returned when both are missing (CardHead draws nothing). */
function headTitleOf(s: SessionSnapshot): string | undefined {
  if (typeof s.title === 'string' && s.title !== '') return s.title;
  if (typeof s.task === 'string' && s.task !== '') return s.task;
  return undefined;
}

/** Display name of the owning repo: the last path segment. */
export function repoNameOf(repo: string | null | undefined): string {
  if (typeof repo !== 'string' || repo === '') return '';
  const parts = repo.split('/').filter(Boolean);
  return parts.length > 0 ? (parts[parts.length - 1] ?? repo) : repo;
}

/** HH:MM of the end time (card corner and ended rows); null when unparseable (not shown). */
export function endClockOf(iso: string | null | undefined): string | null {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Outcome to icon key: one-to-one with outcomeOf's copy; unrecognized outcomes draw as exited. */
function outcomeIconOf(outcome: Outcome): StatusIconKey {
  if (outcome.label === 'Done') return 'done';
  if (outcome.label === 'Timed out') return 'timeout';
  if (outcome.label === 'Failed') return 'fail';
  if (outcome.label === 'Cancelled') return 'cancel';
  if (outcome.label === 'Idle') return 'idle';
  return 'exited';
}

/** Outcome to card data-outcome / row class name (styles.ts colors the status from it). */
function outcomeAttrOf(outcome: Outcome): 'done' | 'timeout' | 'failed' | 'cancel' | 'idle' | 'exited' {
  if (outcome.color === 'success') return 'done';
  if (outcome.color === 'warning') return 'timeout';
  if (outcome.color === 'error') return 'failed';
  if (outcome.label === 'Idle') return 'idle';
  if (outcome.label === 'Cancelled') return 'cancel';
  return 'exited';
}

// ---- Reply rendering ----

/** Probe result of the host MarkdownText plus fixed copy: probed once at module load; labels has a stable reference (an official requirement). */
const HOST_MARKDOWN = pickMarkdownText(hostModules());
const MARKDOWN_LABELS = {
  code: { copyLabel: 'Copy', copiedLabel: 'Copied' },
  footnotes: 'Footnotes',
} as const;

/** Minimal split of inline markers: backtick code and bold; everything else verbatim. */
function renderInline(text: string, keyBase: string): Array<string | ReactElement> {
  const parts = text.split(/(`[^`]*`|\*\*[^*]+\*\*)/g).filter((part) => part !== '');
  return parts.map((part, i) => {
    const key = `${keyBase}-${i}`;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) return <code key={key}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) return <strong key={key}>{part.slice(2, -2)}</strong>;
    return part;
  });
}

/** Self-drawn lightweight Markdown: paragraphs, bold, inline code, lists, fenced code blocks — the fallback path when the host is unavailable. */
function SelfMarkdown(props: { text: string }): ReactElement {
  const blocks = useMemo(() => {
    type ListBlock = { kind: 'ul' | 'ol'; items: string[] };
    type Block = { kind: 'p'; text: string } | { kind: 'pre'; text: string } | ListBlock;
    const out: Block[] = [];
    let paragraph: string[] = [];
    let list: ListBlock | null = null;
    let fence: string[] | null = null;
    const flush = (): void => {
      if (paragraph.length > 0) {
        out.push({ kind: 'p', text: paragraph.join('\n') });
        paragraph = [];
      }
    };
    const flushList = (): void => {
      if (list !== null) {
        out.push(list);
        list = null;
      }
    };
    for (const line of props.text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) {
        if (fence === null) {
          flush();
          flushList();
          fence = [];
        } else {
          out.push({ kind: 'pre', text: fence.join('\n') });
          fence = null;
        }
        continue;
      }
      if (fence !== null) {
        fence.push(line);
        continue;
      }
      // List lines: `- `/`* ` unordered, `N. `/`N) ` ordered (whitespace must follow `*`, so `**bold**` lines are not swallowed); same-kind lines group into the current list
      const ulItem = /^(?:-|\*)\s+(.+)$/.exec(line);
      const olItem = ulItem === null ? /^\d+[.)]\s+(.+)$/.exec(line) : null;
      const listMatch = ulItem ?? olItem;
      if (listMatch !== null) {
        const kind: ListBlock['kind'] = ulItem !== null ? 'ul' : 'ol';
        const item = listMatch[1] ?? '';
        if (list === null || list.kind !== kind) {
          flushList();
          list = { kind, items: [] };
        }
        const current = list;
        current.items.push(item);
        continue;
      }
      if (line.trim() === '') {
        flush();
        flushList();
      } else {
        flushList();
        paragraph.push(line);
      }
    }
    if (fence !== null) out.push({ kind: 'pre', text: fence.join('\n') });
    flush();
    flushList();
    return out;
  }, [props.text]);
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === 'pre') {
          // The content is a plain text node, escaped by React; there is no HTML injection surface
          return (
            <pre className="zxe-mono" key={i}>
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.kind === 'p') return <p key={i}>{renderInline(block.text, String(i))}</p>;
        // What remains is ul | ol (pre and p already returned above)
        const items = block.items.map((item, j) => <li key={j}>{renderInline(item, `${i}-${j}`)}</li>);
        return block.kind === 'ul' ? <ul key={i}>{items}</ul> : <ol key={i}>{items}</ol>;
      })}
    </>
  );
}

/** Render the full text as Markdown: host MarkdownText first, falling back to SelfMarkdown when not detected. */
function MarkdownBody(props: { text: string }): ReactElement {
  if (HOST_MARKDOWN === null) return <SelfMarkdown text={props.text} />;
  const HostMarkdownText = HOST_MARKDOWN;
  return (
    <div className="zxe-md">
      <HostMarkdownText text={props.text} labels={MARKDOWN_LABELS} variant="compact" />
    </div>
  );
}

/**
 * Where the reply value comes from (settled during live debugging on 2026-10-07): the snapshot's
 * replyMarkdown is "the latest message" and can briefly go empty while tool messages interleave
 * or between message switches — if the pane accepted that verbatim it would wipe out an
 * already-shown mid-turn reply. This takes "the latest non-empty value in the snapshot
 * (replyMarkdown first, the reply lines joined when empty), and if still empty keeps that
 * session's previous non-empty value" (sticky). Only when both are absent and there is no cache
 * does the reply area go undrawn. The module-level cache lives with the pane and is cleared past
 * its cap to prevent bloat.
 */
const lastReplyOf = new Map<string, string>();
const REPLY_CACHE_CAP = 200;

/** Session to the reply full text that should currently show; null = draw no reply area. */
function resolveReply(s: SessionSnapshot): string | null {
  const md = typeof s.replyMarkdown === 'string' && s.replyMarkdown.trim() !== '' ? s.replyMarkdown : null;
  const lines = Array.isArray(s.reply) && s.reply.length > 0 ? s.reply.join('\n') : null;
  const fresh = md ?? lines;
  if (fresh !== null) {
    if (lastReplyOf.size >= REPLY_CACHE_CAP) lastReplyOf.clear();
    lastReplyOf.set(s.id, fresh);
    return fresh;
  }
  return lastReplyOf.get(s.id) ?? null;
}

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
export function ReplyView(props: { s: SessionSnapshot }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const s = props.s;
  const markdown = resolveReply(s);
  if (markdown === null) return null;
  const { fold, lines } = replyFold(markdown);
  if (!fold) {
    return (
      <div className="zxe-reply zxe-flat">
        <div className="zxe-full">
          <MarkdownBody text={markdown} />
        </div>
      </div>
    );
  }
  return (
    <div className={open ? 'zxe-reply zxe-open' : 'zxe-reply'}>
      <div className="zxe-peek">
        {lines.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
      </div>
      <div className="zxe-full">
        <MarkdownBody text={markdown} />
      </div>
      <button className="zxe-fold" type="button" onClick={() => setOpen(!open)}>
        {open ? 'Collapse' : 'Expand reply'}
      </button>
    </div>
  );
}

// ---- Tool rows ----

/** One tool row: ▸ running (green) / ✓ done / ✕ failed; overlong summaries are ellipsized. */
function ToolRow(props: { tool: ToolCall; active: boolean }): ReactElement {
  const bad = props.tool.ok === false;
  const cls = props.active ? 'zxe-tool zxe-active' : bad ? 'zxe-tool zxe-bad' : 'zxe-tool zxe-ok';
  return (
    <div className={cls}>
      <span className="zxe-g">{props.active ? '▸' : bad ? '✕' : '✓'}</span>
      <span className="zxe-tn">{props.tool.toolName ?? 'unknown tool'}</span>
      {typeof props.tool.summary === 'string' && props.tool.summary !== '' ? (
        <span className="zxe-ts zxe-mono">{props.tool.summary}</span>
      ) : null}
    </div>
  );
}

/** The tools area of a running card: the running row plus at most five recently finished ones (snapshot recentTools caps at 5); when both are empty the whole area goes undrawn. */
function ToolsView(props: { s: SessionSnapshot }): ReactElement | null {
  const { activeTool, recentTools } = props.s;
  const recent = Array.isArray(recentTools) ? recentTools.slice(0, 5) : [];
  if ((activeTool === undefined || activeTool === null) && recent.length === 0) return null;
  return (
    <div className="zxe-tools">
      {activeTool !== undefined && activeTool !== null ? <ToolRow tool={activeTool} active /> : null}
      {recent.map((tool, i) => (
        <ToolRow key={`${tool.toolName ?? 'tool'}-${i}`} tool={tool} active={false} />
      ))}
    </div>
  );
}

// ---- Cards ----

/** Card head: status icon chip + copy (headOf) + title + elapsed badge (cornerOf). */
function CardHead(props: {
  icon: ReactElement;
  label: string;
  title?: string | null | undefined;
  corner: string | null;
}): ReactElement {
  return (
    <div className="zxe-chead">
      <span className="zxe-sticon">{props.icon}</span>
      <span className="zxe-clabel">{props.label}</span>
      {typeof props.title === 'string' && props.title !== '' ? <span className="zxe-ctitle">{props.title}</span> : null}
      {props.corner !== null ? <span className="zxe-corner">{props.corner}</span> : null}
    </div>
  );
}

/** Pending card (todo section): approval requests carry the tool name and full command, questions the count and question texts; the latest reply below (added at the user's request on 2026-10-07; the original had none). */
export function PendingCard(props: CardProps): ReactElement {
  const { s, now } = props;
  const head = headOf(s);
  const p = s.pendingDetail;
  const isQuestion = p?.kind === 'question';
  const body = isQuestion
    ? (p?.questionTexts ?? []).filter((t): t is string => typeof t === 'string' && t !== '').join('\n')
    : (typeof p?.summary === 'string' ? p.summary : '');
  const reason = typeof p?.reason === 'string' && p.reason !== '' ? p.reason : null;
  return (
    <article className="zxe-card zxe-k-pend">
      <CardHead
        icon={<StatusIcon k={isQuestion ? 'question' : 'pause'} size={16} />}
        label={head.label}
        corner={cornerOf(s, now)}
      />
      <div className="zxe-meta">{metaOf(s)}</div>
      {body !== '' ? (
        <div className="zxe-pend-body">
          <pre className="zxe-mono">{body}</pre>
          {reason !== null ? <div className="zxe-reason">Reason: {reason}</div> : null}
        </div>
      ) : null}
      <ReplyView s={s} />
      <div className="zxe-hint">Handled by the dispatching agent in the conversation</div>
    </article>
  );
}

/** Stale card (todo section): the turn did not finish cleanly; re-dispatch or cancel remains handled by the dispatching agent in the conversation. */
export function StaleCard(props: CardProps): ReactElement {
  const { s, now } = props;
  return (
    <article className="zxe-card zxe-k-stale">
      <CardHead
        icon={<StatusIcon k="warn" size={16} />}
        label={headOf(s).label}
        title={headTitleOf(s)}
        corner={cornerOf(s, now)}
      />
      <div className="zxe-meta">{metaOf(s)}</div>
      <ReplyView s={s} />
      <div className="zxe-hint">The turn did not finish cleanly; re-dispatch or cancel is handled by the dispatching agent in the conversation</div>
    </article>
  );
}

/** Off-peak queue card (doing section): spinner icon + queue position; once ready the copy switches to "Off-peak slot ready". */
export function QueueCard(props: CardProps): ReactElement {
  const { s, now } = props;
  const head = headOf(s);
  const queued = s.offpeakQueue?.phase === 'queued';
  return (
    <article className="zxe-card zxe-k-queue">
      <CardHead icon={<QueueIcon size={16} />} label={head.label} corner={cornerOf(s, now)} />
      <div className="zxe-meta">
        {[s.id, s.task, queued ? 'waiting for the server to free off-peak capacity' : ''].filter((part) => typeof part === 'string' && part !== '').join(' · ')}
        <span className="zxe-repotag">{s.repo ? ` · ${repoNameOf(s.repo)}` : ''}</span>
      </div>
    </article>
  );
}

/** Running card: pulse icon, reply (Markdown + fold), running and recently finished tools. */
export function RunningCard(props: CardProps): ReactElement {
  const { s, now } = props;
  return (
    <article className="zxe-card zxe-k-run">
      <CardHead icon={<PulseIcon size={16} />} label={headOf(s).label} title={headTitleOf(s)} corner={cornerOf(s, now)} />
      <div className="zxe-meta">{metaOf(s)}</div>
      <ReplyView s={s} />
      <ToolsView s={s} />
    </article>
  );
}

/**
 * Just-ended card (ended section, within 30 minutes; ended rows reuse it when expanded): outcome
 * color + last reply (default one line + expand). When onCollapse is present an extra "Collapse"
 * button appears — the collapse entry for an ended row expanded into a card.
 */
export function RecentCard(props: CardProps & { onCollapse?: (() => void) | undefined }): ReactElement {
  // now exists only for the props signature shared with the other cards (ended cards have no elapsed badge)
  const { s, onCollapse } = props;
  const outcome = outcomeOf(s);
  return (
    <article className="zxe-card zxe-k-recent" data-outcome={outcomeAttrOf(outcome)}>
      <CardHead
        icon={<StatusIcon k={outcomeIconOf(outcome)} size={16} />}
        label={outcome.label}
        title={headTitleOf(s)}
        corner={endClockOf(s.since)}
      />
      <div className="zxe-meta">
        {metaOf(s)}
        <span className="zxe-repotag">{s.repo ? ` · ${repoNameOf(s.repo)}` : ''}</span>
      </div>
      <ReplyView s={s} />
      {onCollapse !== undefined ? (
        <button className="zxe-fold" type="button" onClick={onCollapse}>
          Collapse
        </button>
      ) : null}
    </article>
  );
}

/** One ended row (past the 30-minute window): icon + outcome + title + (repo name when showing all projects, falling back to cwd when repo is missing) + time; click the row to expand into a card. */
export function EndedRow(props: CardProps & { onToggle?: (() => void) | undefined }): ReactElement {
  const { s, onToggle } = props;
  const outcome = outcomeOf(s);
  const attr = outcomeAttrOf(outcome);
  const clock = endClockOf(s.since);
  const clickable = onToggle !== undefined;
  return (
    <div
      className={`zxe-row zxe-r-${attr}`}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? onToggle : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') onToggle();
            }
          : undefined
      }
    >
      <span className="zxe-ric">
        <StatusIcon k={outcomeIconOf(outcome)} size={15} />
      </span>
      <span className="zxe-rl">{outcome.label}</span>
      <span className="zxe-rt">{headTitleOf(s) ?? s.id}</span>
      <span className="zxe-rrepo">{repoNameOf(s.repo ?? s.cwd)}</span>
      {clock !== null ? <span className="zxe-rat zxe-mono">{clock}</span> : null}
    </div>
  );
}
