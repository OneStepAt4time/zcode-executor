// src/client/pane/index.tsx — the watch pane Body: the component body of the right-sidebar tab
// (register-tab.ts mounts it into the sidebar.right.pane.tab slot). The information architecture
// follows view.ts's three-section semantics and the layout of mockup/pane.html: a summary count
// row (clickable to jump to a section) + live indicator + clock, scope switch (this project / all
// projects, chip state held inside the component), disconnect banner, three sections (sticky
// headers with counts; pending/stale/running/off-peak queued/just ended become cards, the rest
// one row each, click a row to expand into a card with the reply, capped at 20), and empty-state
// copy. Data comes from the store; filtering and copy all go through view.ts pure functions.
// The pane watches only and never answers: the whole tree has no approve/deny/answer controls (a
// hard boundary from AGENTS.md).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { SnapshotStore, SnapshotStoreState } from '../store.ts';
import { filterByRepo, sectionsOf } from '../view.ts';
import type { SessionSnapshot } from '../view.ts';
import { EndedRow, PendingCard, QueueCard, RecentCard, RunningCard, StaleCard, repoNameOf } from './cards.tsx';
import { PulseIcon } from './icons.tsx';

/** The pane's cap on the "ended" count (CC mod is 5, the pane widens it to 20; SPEC user story 13). */
export const PANE_DONE_LIMIT = 20;

type Link = SnapshotStoreState['link'];
type ScopeChip = 'proj' | 'all';
type SectionKey = 'todo' | 'doing' | 'done';

/** Current time ticking every tickMs: the fuel for elapsed badges ("Running N min"). */
function useNow(tickMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, tickMs);
    return () => {
      clearInterval(timer);
    };
  }, [tickMs]);
  return now;
}

const twoDigits = (n: number): string => String(n).padStart(2, '0');

/** Live clock HH:MM:SS, ticking every second (an isolated widget so the whole pane need not re-render each second). */
function LiveClock(): ReactElement {
  const now = useNow(1000);
  const d = new Date(now);
  return (
    <span className="zxe-mono">
      {twoDigits(d.getHours())}:{twoDigits(d.getMinutes())}:{twoDigits(d.getSeconds())}
    </span>
  );
}

/** Summary row: three section counts (click to scroll to the section) + live indicator (colored by
 * connection state, live with a pulse dot and clock) + data clock (the moment of the last data
 * change — compare it against the ticking local clock to see whether the data stream has stalled;
 * added while debugging on 2026-10-07). */
function SummaryRow(props: {
  counts: { todo: number; doing: number; done: number };
  link: Link;
  dataAt: number;
  onJump: (section: SectionKey) => void;
}): ReactElement {
  const { counts, link, dataAt, onJump } = props;
  const chip = (key: SectionKey, cls: string, label: string, n: number): ReactElement => (
    <button type="button" className={`zxe-count ${cls}`} onClick={() => onJump(key)}>
      <span className="zxe-dot" />
      {label} <b>{n}</b>
    </button>
  );
  const d = dataAt > 0 ? new Date(dataAt) : null;
  const dataClock = d
    ? `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}:${twoDigits(d.getSeconds())}`
    : '--:--:--';
  return (
    <div className="zxe-summary">
      {chip('todo', 'zxe-c-todo', 'Pending', counts.todo)}
      {chip('doing', 'zxe-c-doing', 'Running', counts.doing)}
      {chip('done', 'zxe-c-done', 'Ended', counts.done)}
      <span className="zxe-live" data-link={link} title='"Data" is the moment the last data arrived: if the gap to the second-ticking local clock on the right grows, the data stream has stalled'>
        <span className="zxe-dclock">Data {dataClock}</span>
        <PulseIcon size={12} />
        <LiveClock />
      </span>
    </div>
  );
}

/** Scope switch: this project / all projects (chip state held in Body); a side note with the current repo name or "showing all projects". */
function ScopeBar(props: {
  scope: ScopeChip;
  scopeRepo: string | null;
  onChange: (scope: ScopeChip) => void;
}): ReactElement {
  const { scope, scopeRepo, onChange } = props;
  const note =
    scope === 'all' ? 'Showing all projects' : scopeRepo !== null ? repoNameOf(scopeRepo) : 'Current project not recognized, showing all';
  return (
    <div className="zxe-scopebar">
      <span className="zxe-seg" role="group" aria-label="Display scope">
        <button type="button" aria-pressed={scope === 'proj'} onClick={() => onChange('proj')}>
          This project
        </button>
        <button type="button" aria-pressed={scope === 'all'} onClick={() => onChange('all')}>
          All projects
        </button>
      </span>
      <span className="zxe-scope-note">{note}</span>
    </div>
  );
}

/** Section: sticky title (jump targets of the summary row counts) + count + content. */
function Section(props: {
  title: string;
  count: string;
  innerRef: (el: HTMLElement | null) => void;
  empty: string;
  children: ReactElement | Array<ReactElement>;
  isEmpty: boolean;
}): ReactElement {
  return (
    <>
      <section className="zxe-sechead" ref={props.innerRef}>
        {props.title} <span className="zxe-n">{props.count}</span>
      </section>
      {props.isEmpty ? <div className="zxe-empty">{props.empty}</div> : props.children}
    </>
  );
}

/** Copy of the disconnected / start-failed banner: down uses the reason from the server, failed points at the execPath setting. */
function bannerOf(state: SnapshotStoreState): string | null {
  if (state.link === 'down') return state.message ?? 'Live connection lost, reconnecting. Changes made before the reconnect completes are not backfilled.';
  if (state.link === 'failed') return state.message ?? 'watch process failed to start: check execPath in the plugin settings (the zcode-executor executable path).';
  return null;
}

/** Card selection for the todo section: pending renders PendingCard, stale renders StaleCard. */
function TodoCard(props: { s: SessionSnapshot; now: number }): ReactElement {
  return props.s.phase === 'stale' ? <StaleCard s={props.s} now={props.now} /> : <PendingCard s={props.s} now={props.now} />;
}

/** The doing section: off-peak queued renders QueueCard, the rest renders RunningCard. */
function DoingCard(props: { s: SessionSnapshot; now: number }): ReactElement {
  return props.s.offpeakQueue !== undefined && props.s.offpeakQueue !== null ? (
    <QueueCard s={props.s} now={props.now} />
  ) : (
    <RunningCard s={props.s} now={props.now} />
  );
}

/**
 * The pane Body. The other props members are injected by the slot framework (hooks/useSession
 * etc.); only the store is used here. The inject factory is provided by register-tab.ts as
 * { store }.
 * @param props - The store plus the slot framework's standard injections.
 */
export function Body(props: { store: SnapshotStore }): ReactElement {
  const { store } = props;
  // The third getServerSnapshot argument is only used when server rendering takes a snapshot
  // (scripts/preview.mjs's static preview goes down that path; without it react-dom/server
  // throws "Missing getServerSnapshot"); after client mount only the second argument is used and
  // behavior is unchanged — both are the same getState.
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  // Elapsed badges tick once a minute; the clock's once-per-second tick lives in LiveClock
  const now = useNow(60_000);
  // Scope chip: this project (filtered by owning repo) / all projects (bypasses the filter and annotates the repo name)
  const [scope, setScope] = useState<ScopeChip>('proj');
  // Set of session ids expanded from ended rows: click a row to expand into a card (to see the reply), "Collapse" on the card folds it back into a row
  const [expandedEnded, setExpandedEnded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleEnded = (id: string): void => {
    setExpandedEnded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const sectionRefs = {
    todo: useRef<HTMLElement | null>(null),
    doing: useRef<HTMLElement | null>(null),
    done: useRef<HTMLElement | null>(null),
  };
  const jumpTo = (key: SectionKey): void => {
    sectionRefs[key].current?.scrollIntoView();
  };

  const sessions = Object.values(state.table);
  // Filter only when the this-project chip is active and a filter repo was recognized; when the scope repo is null (unrecognized), show all and say so
  const repoActive = scope === 'proj' && state.scopeRepo !== null;
  const visible = repoActive ? filterByRepo(sessions, state.scopeRepo) : sessions;
  const sections = sectionsOf(visible, now, PANE_DONE_LIMIT);
  const shownDone = sections.recent.length + sections.rows.length;
  const banner = bannerOf(state);
  const isEmptyPane = visible.length === 0;

  return (
    <div className="zxe-pane" data-scope={scope} data-link={state.link}>
      <SummaryRow counts={sections.counts} link={state.link} dataAt={state.dataAt} onJump={jumpTo} />
      <div className="zxe-scroll">
        <ScopeBar scope={scope} scopeRepo={state.scopeRepo} onChange={setScope} />
        {banner !== null ? <div className="zxe-banner">{banner}</div> : null}
        {isEmptyPane ? (
          <div className="zxe-empty">No zcode sessions.</div>
        ) : (
          <>
            <Section
              title="Pending"
              count={String(sections.counts.todo)}
              innerRef={(el) => {
                sectionRefs.todo.current = el;
              }}
              isEmpty={sections.todo.length === 0}
              empty="No pending turns."
            >
              {/* Same container as the ended section: the card family's horizontal padding and
                  spacing live on .zxe-cards (fixed on 2026-10-07: the two sections previously
                  rendered bare and hugged the edges; the padding added for the ended section did
                  not apply to them) */}
              <div className="zxe-cards">
                {sections.todo.map((s) => (
                  <TodoCard key={s.id} s={s} now={now} />
                ))}
              </div>
            </Section>
            <Section
              title="Running"
              count={String(sections.counts.doing)}
              innerRef={(el) => {
                sectionRefs.doing.current = el;
              }}
              isEmpty={sections.doing.length === 0}
              empty="No running turns."
            >
              <div className="zxe-cards">
                {sections.doing.map((s) => (
                  <DoingCard key={s.id} s={s} now={now} />
                ))}
              </div>
            </Section>
            <Section
              title="Ended"
              count={shownDone > 0 ? `last ${shownDone}` : '0'}
              innerRef={(el) => {
                sectionRefs.done.current = el;
              }}
              isEmpty={shownDone === 0}
              empty="No ended turns yet."
            >
              <>
                {sections.recent.length > 0 ? (
                  <div className="zxe-cards">
                    {sections.recent.map((s) => (
                      <RecentCard key={s.id} s={s} now={now} />
                    ))}
                  </div>
                ) : null}
                {sections.rows.length > 0 ? (
                  <div className="zxe-rows">
                    {sections.rows.map((s) =>
                      expandedEnded.has(s.id) ? (
                        <RecentCard key={s.id} s={s} now={now} onCollapse={() => toggleEnded(s.id)} />
                      ) : (
                        <EndedRow key={s.id} s={s} now={now} onToggle={() => toggleEnded(s.id)} />
                      ),
                    )}
                  </div>
                ) : null}
              </>
            </Section>
          </>
        )}
      </div>
    </div>
  );
}
