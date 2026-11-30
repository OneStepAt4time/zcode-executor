// src/client/store.ts — the pane's snapshot data store: fetch GET /zcode-executor/stream and read it as a stream
// (ReadableStream + TextDecoder splitting by line, each line run through the reducer); when the stream drops or fetch throws, degrade to
// GET /zcode-executor/snapshot polling every pollMs as a fallback, retry the stream every retryMs, and stop polling as soon as the stream recovers.
// Public surface: getState / subscribe (useSyncExternalStore compatible) / start / stop / setScopeRepo;
// internal state = the reducer's three keys (table/baseline/synced, src/client/reducer.ts) + connection state link/message
// + the repo filter scopeRepo (the filtering itself is done by the consumer; the store only stores it).
//
// Browser target: no node:* imports; fetch/ReadableStream/TextDecoder/AbortController are all available as globals.
// So the stream/snapshot path constants are duplicated in this file (src/routes.ts pulls in node:child_process etc.,
// which the client cannot import; inlining it at build time would blow up); when the two disagree, routes.ts wins.
//
// Feeding a snapshot is equivalent to the stream: first feed one connection event from the response body, then, once synced, run a full
// hello + table + synced round (the replay shape routes.ts's stream route uses for a new client that is already synced) — under the reducer's semantics
// this is exactly "replace the whole table + return to synced", aligning everything missed while the stream was down.
//
// Connection-state semantics: link/message are driven only by server events (the stream's connection line, the snapshot response body),
// entering state per the reducer's semantics; only when the transport layer itself breaks does the store synthesize a connection line, and the three causes are expressed separately:
// even snapshot unreachable → down "Live stream connection lost" (not overwritten when the server already reported failed — the cannot-start diagnosis wins);
// snapshot returns 401/403 → down "Access denied (admit rejected)" (the transport works, the root cause is auth, so no "connection lost" wording).
// fetch gets a first-response deadline of firstResponseMs: when the server accepts the TCP connection but never answers, fetch hangs forever,
// on timeout treat it as a connection failure and degrade; the alarm is disarmed as soon as response headers arrive, and later stream/body reads are unlimited (idleness is normal).
// Degradations such as a hung stream or hung polling each console.warn once (a dedupe flag blocks periodic repeats, reset on recovery); everything else stays silent.

import { applyEvent, emptyState } from './reducer.ts';
import type { Link, ReducerState } from './reducer.ts';
import { sideEquals, sideOfSessionId } from './session-cwd.ts';
import type { SessionSide } from './session-cwd.ts';

/** Matches STREAM_ROUTE in src/routes.ts (that file imports node:*, which the client cannot import; tests assert the two stay equal to prevent drift). */
export const STREAM_PATH = '/zcode-executor/stream';
/** Matches SNAPSHOT_ROUTE in src/routes.ts (same as above; tests assert equality). */
export const SNAPSHOT_PATH = '/zcode-executor/snapshot';
/** Matches REPO_ROUTE in src/routes.ts (same as above; GET /…?cwd=… returns { repo }). */
export const REPO_PATH = '/zcode-executor/repo';

/** The store's public state: the reducer's three keys + connection state + repo filter. */
export interface SnapshotStoreState extends ReducerState {
  /** The watch connection's four states (driven by the stream's connection line / the snapshot response body). */
  link: Link;
  /** A human-readable connection reason (present on down/failed), passed through verbatim from the server. */
  message: string | null;
  /** Repo filter (full path of the repo to scope to); null shows everything. */
  scopeRepo: string | null;
  /** Time of the last data-state change (epoch ms, 0 = no data has arrived yet). The pane renders "data HH:MM:SS",
   *  and comparing it against the ticking local clock tells whether the data stream has frozen (added during 2026-10-07 on-device debugging). */
  dataAt: number;
}

export interface SnapshotStoreOptions {
  /** Base URL of the routes; a trailing slash (if any) is stripped; '' means same-origin relative paths. */
  baseUrl: string;
  /** Interval for snapshot polling after the stream drops, default 1000 (the cadence SPEC suggests). */
  pollMs?: number;
  /** Interval for retrying the stream connection after it drops, default 3000. */
  retryMs?: number;
  /**
   * First-response timeout: how long after fetch is issued to wait for response headers before treating it as a connection failure and degrading, default 15000 (
   * the magnitude follows the same precedent as DEFAULT_REQUEST_TIMEOUT_MS in zen-remote relay-client.ts:70).
   * When the server accepts the TCP connection but never answers, fetch hangs forever — a hung stream means polling never starts, and hung polling cannot synthesize down.
   * The deadline covers only up to the response headers: once the stream is up it can legitimately go a long time without lines (watch idle), and deadlining the body would choke a healthy stream.
   */
  firstResponseMs?: number;
  /**
   * Safety-net polling interval while the stream is healthy, default 2000, 0 disables (found on real hardware 2026-10-07). The host's transport from webServer to
   * webview may hold the streaming response in a buffer instead of emitting it line by line (the big first-replay chunk arrives, but the small incremental lines
   * mid-stream are never seen, and the stream is not down and fetch is fine, so degraded polling never starts). The safety net also pulls snapshot at low frequency while the stream is alive:
   * when the stream is healthy it matches the server and is effectively a no-op; when the stream is buffered it guarantees state arrives within this interval.
   * While degraded polling (stream down) is running, the safety net pauses and degraded polling takes over; when the stream recovers, the safety-net cadence resumes.
   */
  safetyPollMs?: number;
  /**
   * Lower bound on the retry cadence while unbridged (503 zr-plugin-unbridged), default 5000 (task guidance: no frantic retries,
   * longest interval at least 5 seconds). In a remote session, when the plugin bridge is not bridged (the server missing the same version / consent not given / relay offline
   * etc.), the child client answers 503; the stream and polling keep retrying as usual (they reconnect automatically once the bridge recovers), but the cadence widens to the larger of this value and the regular
   * interval; tests inject small values to drive it. Validated as positive at construction.
   */
  unbridgedRetryMs?: number;
}

export interface SnapshotStore {
  /** Current state. Same reference while content is unchanged (the anti-infinite-loop requirement of useSyncExternalStore). */
  getState(): SnapshotStoreState;
  /** Subscribe to state changes; returns an unsubscribe function. Callbacks fire synchronously, one by one (iterates a snapshot, so unsubscribing does not affect the current round). */
  subscribe(fn: () => void): () => void;
  /** Start fetching: connect the stream from scratch. A no-op while already running. */
  start(): void;
  /** Stop fetching: abort in-flight requests (AbortController), clear the polling and retry timers. State is kept, not cleared. */
  stop(): void;
  /**
   * Switch the current primary session: the id is stored and used as the `?sessionId=` parameter on stream/snapshot requests; when its
   * "side" (sideOfSessionId in session-cwd.ts) differs from the side of the running connection — local ↔ remote,
   * or between two remote primary servers — close the current stream, clear the pane data, and reopen on the new side; switching sessions within the same side does not reopen
   * the stream (data is whole-machine; only later requests use the new parameter). When not fetching, only records the parameter, effective on the next start.
   */
  setSession(sessionId: string | null): void;
  /** Switch the repo filter: only changes state, does not touch fetching. */
  setScopeRepo(repo: string | null): void;
}

const LINKS: ReadonlyArray<string> = ['starting', 'live', 'down', 'failed'];

/** Connection note synthesized when admit rejects (snapshot returns 401/403): the transport works, the root cause is auth. */
const AUTH_DENIED_MESSAGE = 'Access denied (admit rejected): your local login may have expired; it recovers automatically once you sign in to DSH again';

/** Response marker when the child client's zen-remote interception layer answers unbridged: 503 + this header (decisions D28). */
const UNBRIDGED_HEADER = 'x-zen-remote';
const UNBRIDGED_HEADER_VALUE = 'unbridged';
/** Error code in the unbridged body (fixed by the protocol; the header is the shorthand, the body carries the finer reason). */
const UNBRIDGED_CODE = 'zr-plugin-unbridged';

/** Whether the response is the child client interception layer's "unbridged". The store's fetch paths and index.tsx's repo path share this one check. */
export function isUnbridgedResponse(res: Response): boolean {
  return res.status === 503 && res.headers.get(UNBRIDGED_HEADER) === UNBRIDGED_HEADER_VALUE;
}

/**
 * Unbridged reason → the banner reason shown in the pane (four named kinds + others carry the raw reason). Exported for tests to compare against.
 * not-on-server and version-mismatch both map to "the server does not have the same version installed" — the former is not installed at all, the latter
 * is installed at a different version; to the user it is the same thing: have the same version on both ends.
 */
export function unbridgedMessageOf(reason: string): string {
  switch (reason) {
    case 'not-on-server':
    case 'version-mismatch':
      return 'Remote pane temporarily unavailable: the server does not have the same version installed (it recovers automatically once both ends run the same version of this plugin).';
    case 'consent-off':
      return 'Remote pane temporarily unavailable: the server has not allowed forwarding whole-machine data (it recovers automatically once the primary server owner consents in zen-remote settings).';
    case 'offline':
      return 'Remote pane temporarily unavailable: the relay is offline (it retries automatically once the remote link is back).';
    case 'server-too-old':
      return 'Remote pane temporarily unavailable: the server version is too old (upgrade zen-remote on the server to recover automatically).';
    default:
      return `Remote pane temporarily unavailable (Plugin bridge not bridged, reason: ${reason}); it retries automatically once service is restored.`;
  }
}

/** Connection-state guard: fields arriving as JSON are not bound by type annotations, so validate the value before storing. */
function isLink(value: unknown): value is Link {
  return typeof value === 'string' && LINKS.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Turn an unknown thrown value into one readable line (for console notes). */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Build a snapshot store. It does not fetch at construction; start() connects; after stop(), start() can connect again from scratch.
 * @param options - baseUrl plus the two injectable timers (tests pass small values).
 * @returns The store.
 */
export function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  // Strip the trailing slash once: if the caller passes 'http://host/', concatenation would yield //zcode-executor/stream, which silently 404s
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const pollMs = options.pollMs ?? 1000;
  const retryMs = options.retryMs ?? 3000;
  // Zero or negative intervals turn polling/retries into a tight loop that hammers the server; reject at construction
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`createSnapshotStore: pollMs must be a positive finite number, got ${pollMs}`);
  }
  if (!Number.isFinite(retryMs) || retryMs <= 0) {
    throw new Error(`createSnapshotStore: retryMs must be a positive finite number, got ${retryMs}`);
  }
  const firstResponseMs = options.firstResponseMs ?? 15_000;
  if (!Number.isFinite(firstResponseMs) || firstResponseMs <= 0) {
    throw new Error(`createSnapshotStore: firstResponseMs must be a positive finite number, got ${firstResponseMs}`);
  }
  const safetyPollMs = options.safetyPollMs ?? 2_000;
  if (!Number.isFinite(safetyPollMs) || safetyPollMs < 0) {
    throw new Error(`createSnapshotStore: safetyPollMs must be a non-negative finite number (0 disables), got ${safetyPollMs}`);
  }
  const unbridgedRetryMs = options.unbridgedRetryMs ?? 5_000;
  if (!Number.isFinite(unbridgedRetryMs) || unbridgedRetryMs <= 0) {
    throw new Error(`createSnapshotStore: unbridgedRetryMs must be a positive finite number, got ${unbridgedRetryMs}`);
  }

  let state: SnapshotStoreState = { ...emptyState(), link: 'starting', message: null, scopeRepo: null, dataAt: 0 };
  const listeners = new Set<() => void>();

  let running = false;
  let polling = false;
  /**
   * Current primary session id (stored by setSession): stream/snapshot requests carry `?sessionId=<id>`, null omits it
   * (local behavior). A remote session's id is the virtual `zr~<serverId>~<id>` form, rerouted by the bridge.
   */
  let sessionId: string | null = null;
  /** Side of the currently running fetch connection (recorded at connection time): the criterion for reopening on a side change. null = never connected. */
  let liveSide: SessionSide | null = null;
  /** Whether the last response was "unbridged" (503 + x-zen-remote: unbridged): widens the retry cadence + switches the banner text. */
  let unbridged = false;
  /** Dedupe flag for degradation notices: only one console line per degradation, reset when the stream recovers (don't let polling/retry's periodic failures flood the console). */
  let warnedDegraded = false;
  /** Separate dedupe flag for safety-net failures: a safety-net failure does not change connection state (the stream is still alive), but a warning line is a must —
   *  2026-10-07 on-device lesson: silent failure made the "stream buffered and safety net also failing" combination completely invisible. */
  let warnedSafety = false;
  let streamController: AbortController | null = null;
  let pollController: AbortController | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  const notify = (): void => {
    // Iterate a snapshot: unsubscribing (or subscribing) inside a callback does not affect this round (same as dsh-zen-remote compat/store.ts)
    for (const fn of [...listeners]) fn();
  };

  /** Session parameter for fetch requests: carried only when there is a primary session (the bridge reroutes by it; the local route's sessionId branch also honors it). */
  const sessionQuery = (): string => (sessionId !== null ? `?sessionId=${encodeURIComponent(sessionId)}` : '');

  /** While unbridged, widen the cadence to no shorter than unbridgedRetryMs ("no frantic retries"); otherwise the regular cadence. */
  const retryDelayNow = (): number => (unbridged ? Math.max(retryMs, unbridgedRetryMs) : retryMs);
  const pollDelayNow = (): number => (unbridged ? Math.max(pollMs, unbridgedRetryMs) : pollMs);

  /** Whether the response is the child client interception layer's "unbridged" (503 + x-zen-remote: unbridged). */
  const isUnbridged = isUnbridgedResponse;

  /** The reason in the unbridged body (protocol shape {"ok":false,"error":{"code","reason"}}); returns 'unknown' when it cannot be read. */
  const reasonOfUnbridged = async (res: Response): Promise<string> => {
    try {
      const body = (await res.json()) as { error?: { code?: unknown; reason?: unknown } };
      if (body?.error?.code === UNBRIDGED_CODE && typeof body.error.reason === 'string' && body.error.reason !== '') {
        return body.error.reason;
      }
    } catch {
      // Body is not JSON / already consumed: the header already proved unbridged, reason unknown
    }
    return 'unknown';
  };

  /** Unbridged into the pane: synthesize down + a human-readable reason (reusing the banner slot); do not feed the 503 body (it is not snapshot data). */
  const noteUnbridged = (reason: string): void => {
    unbridged = true;
    const message = unbridgedMessageOf(reason);
    if (state.link === 'down' && state.message === message) return; // same reason: don't disturb subscribers again
    const before = state;
    accept({ type: 'connection', link: 'down', message });
    if (state !== before) notify();
  };

  /**
   * First-response alarm: arms a per-fetch timer for "how long to wait for response headers before aborting".
   * It must be disarmed as soon as headers arrive (later body/stream reads are unlimited — stream idleness can legitimately last long); a timed-out abort
   * and stop()'s deliberate abort both end fetch with a rejection; timedOut() tells them apart: the former counts as a connection failure
   * and degrades, the latter is a deliberate stop and stays silent.
   */
  const armFirstResponse = (controller: AbortController): { timedOut: () => boolean; disarm: () => void } => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, firstResponseMs);
    return {
      timedOut: () => timedOut,
      disarm: () => {
        clearTimeout(timer);
      },
    };
  };

  /**
   * Feed one event into the reducer (silently, no notify). A connection line also stores link/message into state
   * (the reducer only handles sync semantics; the display-facing connection state belongs to the store). No reference change when nothing happened.
   */
  const accept = (msg: unknown): void => {
    const prev = state;
    const core: ReducerState = applyEvent(prev, msg);
    let link = prev.link;
    let message = prev.message;
    // An unrecognized link invalidates the whole line: a malformed connection line does not update even message (the reducer likewise has zero side effects on it)
    if (isRecord(msg) && msg.type === 'connection' && isLink(msg.link)) {
      link = msg.link;
      message = typeof msg.message === 'string' ? msg.message : null;
    }
    if (core === prev && link === prev.link && message === prev.message) return;
    state = { ...core, link, message, scopeRepo: prev.scopeRepo, dataAt: Date.now() };
  };

  /** The snapshot response body takes the same reducer path as the stream: connection event + (when synced) a hello+table+synced replay. */
  const acceptSnapshot = (body: unknown): void => {
    if (!isRecord(body)) return;
    const { link, message, synced, table } = body;
    if (!isLink(link)) return;
    const before = state;
    accept({ type: 'connection', link, message: typeof message === 'string' ? message : null });
    if (synced === true && isRecord(table)) {
      accept({ type: 'hello', repo: null });
      for (const session of Object.values(table)) accept({ type: 'session', session });
      accept({ type: 'synced' });
    }
    if (state !== before) notify();
  };

  /** Stream down: fall back to polling and retry the stream every retryMs (cadence widened while unbridged). */
  const onStreamDown = (): void => {
    if (!running) return;
    startPolling();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connectStream();
    }, retryDelayNow());
  };

  const startPolling = (): void => {
    if (polling || !running) return;
    polling = true;
    pollTimer = setTimeout(() => void runPoll('degraded'), pollDelayNow());
  };

  /** Safety-net polling while the stream is alive: pull snapshot at low frequency so the transport layer cannot buffer the stream shut (see options.safetyPollMs). */
  const startSafetyPoll = (): void => {
    if (safetyPollMs <= 0 || safetyTimer !== null || !running) return;
    safetyTimer = setTimeout(() => void runPoll('safety'), safetyPollMs);
  };

  const stopPolling = (): void => {
    polling = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  /**
   * One round of snapshot polling: feed the reducer on success, synthesize down on failure/timeout; degraded (the stream-down fallback, spinning
   * every pollMs) and safety (the stream-alive safety net, low-frequency per safetyPollMs) share this body and differ only in
   * "whether to accept the response" and "whether to schedule the next round": degraded discards late responses after the stream recovers (no rolling state backward), while safety accepts
   * as long as it is still running (the response reflects the server's current state, the same data the server would send on the stream; a millisecond-scale in-flight skew is not a rollback).
   */
  const runPoll = async (mode: 'degraded' | 'safety'): Promise<void> => {
    if (mode === 'degraded') {
      pollTimer = null;
      if (!running || !polling) return;
    } else {
      safetyTimer = null;
      if (!running) return;
    }
    const controller = new AbortController();
    pollController = controller;
    const alarm = armFirstResponse(controller);
    try {
      const res = await fetch(`${baseUrl}${SNAPSHOT_PATH}${sessionQuery()}`, {
        signal: controller.signal,
        cache: 'no-store', // keep any HTTP caching layer from holding the GET response (added during 2026-10-07 on-device debugging)
      });
      alarm.disarm(); // headers arrived: this round is no longer time-limited
      if (isUnbridged(res)) {
        // The plugin bridge is not bridged (remote session): the banner explains why, the cadence widens, and it never degrades to local data
        //(requests always carry sessionId; it reconnects automatically once the bridge recovers)
        noteUnbridged(await reasonOfUnbridged(res));
      } else if (res.status === 401 || res.status === 403) {
        // The server explicitly rejected auth: the transport actually works, "connection lost" would mislead debugging
        noteAuthDenied();
      } else {
        if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
        unbridged = false; // normal response: unbridged cleared (e.g. the owner just consented on the server), cadence back to regular
        const body: unknown = await res.json();
        if (running && (mode === 'safety' || polling)) acceptSnapshot(body);
      }
    } catch (err) {
      alarm.disarm();
      // stop's deliberate abort (running already false) stays silent; a timed-out abort counts as a connection failure, not swallowed
      if (!running || (controller.signal.aborted && !alarm.timedOut())) return;
      // Safety-net failures don't disturb connection state (the stream is still alive), but each cause gets one warning (deduped): silent failure once made
      // the "stream buffered + safety net also down" combination invisible for a whole day (2026-10-07 lesson)
      if (mode === 'safety' && !warnedSafety) {
        warnedSafety = true;
        console.warn(
          `[zcode-executor] Safety-net snapshot fetch failed (stream still connected, mid-stream output may not refresh): ${
            alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)
          }`,
        );
      }
      if (mode === 'degraded') {
        // One notice per degradation: the dedupe flag blocks repeated failures from later polling cycles, avoiding console flooding
        if (!warnedDegraded) {
          warnedDegraded = true;
          console.warn(
            `[zcode-executor] snapshot polling unreachable, connection state going down: ${
              alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)
            }`,
          );
        }
        noteTransportDown();
      }
    } finally {
      if (pollController === controller) pollController = null;
    }
    if (mode === 'degraded') {
      if (running && polling) pollTimer = setTimeout(() => void runPoll('degraded'), pollDelayNow());
    } else if (running && !polling) {
      // The safety net doesn't schedule while degraded polling owns the loop; the recovery point reschedules after the stream recovers (stopPolling)
      safetyTimer = setTimeout(() => void runPoll('safety'), safetyPollMs);
    }
  };

  /** Even snapshot unreachable: the whole data source is gone, synthesize down (no repeat disturbance when already down / failed). */
  const noteTransportDown = (): void => {
    // failed is the server's own diagnosis (watch failed to start + reason); a full transport outage must not erase it —
    // "cannot start" is closer to the root cause than "cannot see"; overwriting it would mislead debugging
    if (state.link === 'down' || state.link === 'failed') return;
    const before = state;
    accept({ type: 'connection', link: 'down', message: 'Live stream connection lost, retrying' });
    if (state !== before) notify();
  };

  /** Admit rejection (401/403): connection state still records down (banner slot unchanged), and message explains the root cause and the way out;
   *  polling continues as usual, and the next round recovers automatically after the user signs in again.
   *  The guard asymmetry vs noteTransportDown is intentional: 401/403 is the server's authoritative response, not a down synthesized by this
   *  function — a response coming back at all proves the transport works and the root cause is auth; so it may update failed (the stale
   *  "cannot start" diagnosis yields to the truer account when the server itself re-judges it as "request rejected"), while a full transport outage is only
   *  "cannot see", a guess that must not erase the server's own failed diagnosis. */
  const noteAuthDenied = (): void => {
    if (state.link === 'down' && state.message === AUTH_DENIED_MESSAGE) return;
    const before = state;
    accept({ type: 'connection', link: 'down', message: AUTH_DENIED_MESSAGE });
    if (state !== before) notify();
  };

  /** Connect the stream once: feed the reducer line by line; every kind of ending (read to EOF, error, aborted, first-response timeout) goes through stream-down handling. */
  const connectStream = async (): Promise<void> => {
    if (!running) return;
    const controller = new AbortController();
    streamController = controller;
    const alarm = armFirstResponse(controller);
    liveSide = sideOfSessionId(sessionId); // this connection's side: later setSession side changes are judged against it for reopening
    try {
      const res = await fetch(`${baseUrl}${STREAM_PATH}${sessionQuery()}`, {
        signal: controller.signal,
        headers: { accept: 'application/x-ndjson' },
        cache: 'no-store', // same as above: no caching layer may touch the stream request either
      });
      alarm.disarm(); // headers arrived: later stream reads are unlimited (long gaps between lines are normal while watch is idle)
      if (isUnbridged(res)) noteUnbridged(await reasonOfUnbridged(res));
      if (!res.ok || res.body === null) throw new Error(`stream HTTP ${res.status}`);
      unbridged = false; // stream connected: unbridged cleared, cadence back to regular
      stopPolling(); // stream recovered: stop degraded polling; if it drops again right away, onStreamDown reschedules
      startSafetyPoll(); // the safety net returns to its low-frequency cadence (it yields during degradation)
      warnedDegraded = false; // stream alive: reset the degradation notice flag; only a new degradation notifies again
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue; // skip malformed lines (the server tolerates them the same way)
          }
          const before = state;
          accept(parsed);
          if (state !== before) notify();
        }
      }
      // Reaching EOF normally is also stream-down (the server closed the stream); a truncated final line without a newline is treated as cut off and dropped
    } catch (err) {
      alarm.disarm();
      // The connection was already replaced (a side switch aborted the old stream and a new connection took over, so streamController is no longer this
      // connection) or stop() was called: end silently — the old connection's ending says nothing about the data source's health, and every side switch
      // would trip it once, so the "degraded" warn would be a false positive (decisions D28). The rest (real failures and timeouts) each get one line,
      // with the dedupe flag blocking periodic repeats during the retry period.
      if (streamController !== controller || !running) return;
      if (!warnedDegraded) {
        warnedDegraded = true;
        console.warn(
          `[zcode-executor] Live stream connection failed, falling back to snapshot polling: ${
            alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)
          }`,
        );
      }
    } finally {
      if (streamController === controller) streamController = null;
    }
    if (!running) return;
    if (controller.signal.aborted && !alarm.timedOut()) return; // stop's deliberate cut is not a degradation
    onStreamDown();
  };

  /** Stop in-flight fetching (timers and both aborts) without touching running: shared by stop and the side-switch reopen. */
  const halt = (): void => {
    stopPolling();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    streamController?.abort();
    streamController = null;
    pollController?.abort();
    pollController = null;
  };

  /** Side-switch clearing: table/baseline/sync reset to zero, connection state back to starting; scopeRepo is the outer filter intent, kept. */
  const resetForSide = (): void => {
    state = { ...emptyState(), link: 'starting', message: null, scopeRepo: state.scopeRepo, dataAt: 0 };
    unbridged = false;
    notify();
  };

  return {
    getState: (): SnapshotStoreState => state,
    subscribe: (fn: () => void): (() => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    start: (): void => {
      if (running) return;
      running = true;
      startSafetyPoll();
      void connectStream();
    },
    stop: (): void => {
      running = false;
      halt();
    },
    setSession: (next: string | null): void => {
      const side = sideOfSessionId(next);
      // Reopen only when the running connection's side differs from the new side (local ↔ remote, or between two primary servers); switching
      // sessions within the same side only changes the parameter on later requests — data is whole-machine, the stream stays. When liveSide is null
      // (never connected / already stopped) don't reopen: start's next connection naturally uses the new parameter.
      const restart = running && liveSide !== null && !sideEquals(liveSide, side);
      sessionId = next;
      if (!restart) return;
      halt(); // close the current stream and fallback (in-flight parameter-less/old-side requests are voided)
      resetForSide(); // clear the pane data: the old side's whole-machine data is wrong for the new side
      void connectStream();
    },
    setScopeRepo: (repo: string | null): void => {
      if (state.scopeRepo === repo) return;
      state = { ...state, scopeRepo: repo };
      notify();
    },
  };
}
