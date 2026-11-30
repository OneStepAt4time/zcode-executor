window.__ModuleLoader__.load({ id: "zcode-executor", factory: (require) => {
var __modules = {};
__modules["client/reducer.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.emptyState = emptyState;
exports.applyEvent = applyEvent;
/** Initial state (the display-field-stripped version of CC mod EMPTY_PANEL: connection state and timestamps used for display belong to the render layer). */
function emptyState() {
    return { table: {}, baseline: {}, synced: false };
}
/**
 * Apply one event, returning the new state (the input is left untouched). Semantics:
 * hello starts a fresh baseline and returns to unsynced (the old table is kept until synced, so
 * the pane is not cleared during disconnects);
 * while unsynced, session/removed only touch the baseline (first-round changes after a
 * reconnect do not count as pane updates);
 * the synced line swaps the baseline in wholesale to become the authoritative table; when
 * synced, session enters the table and removed deletes from it.
 * connection down / starting likewise return to unsynced (subsequent lines only enter the
 * baseline); live / failed do not change the sync state.
 * Unrecognized lines are returned unchanged.
 */
function applyEvent(state, msg) {
    const { table, baseline, synced } = state;
    if (isEvent(msg, 'hello')) {
        // The repo carried by hello is deliberately not stored in state: each session snapshot
        // carries its own repo, and repo filtering is routed by the client from sessions + repo
        // (SPEC client half), unlike CC mod which records repo on the panel.
        return { table, baseline: {}, synced: false };
    }
    // Only string ids are accepted: JSON.parse lines are not bound by type annotations; a numeric id becomes "42" as a computed key, so such lines are ignored entirely
    if (isEvent(msg, 'session') && typeof msg.session?.id === 'string') {
        const s = msg.session;
        if (!synced)
            return { table, baseline: { ...baseline, [s.id]: s }, synced };
        return { table: { ...table, [s.id]: s }, baseline, synced };
    }
    if (isEvent(msg, 'removed') && typeof msg.id === 'string') {
        if (!synced) {
            const { [msg.id]: _gone, ...rest } = baseline;
            return { table, baseline: rest, synced };
        }
        const { [msg.id]: _gone, ...rest } = table;
        return { table: rest, baseline, synced };
    }
    if (isEvent(msg, 'synced')) {
        return { table: { ...baseline }, baseline: {}, synced: true };
    }
    if (isEvent(msg, 'connection') && (msg.link === 'down' || msg.link === 'starting')) {
        return { table, baseline, synced: false };
    }
    return state;
}
/** Event type guard: lines reaching the client are JSON.parse output of unknown shape; check type first, then fields. */
function isEvent(msg, type) {
    return typeof msg === 'object' && msg !== null && msg.type === type;
}
};
__modules["client/session-cwd.js"] = function (require, module, exports) {
"use strict";
// src/client/session-cwd.ts — derivation of "the current project" (SPEC client half: prefer the
// main session row, fall back to the workspace list when there is no session). Pure function: no
// imports, no fetch, no DOM access, tolerant of missing fields (typeof guards).
//
// Row shape follows the structural mirror approach of dsh-zen-remote src/client/compat/types.ts:
// the two host versions have different types (0.1.1 SessionSummary in dsh-client-runtime, from
// 0.1.2 on in dsh-api-session-controller) and neither package is among this plugin's
// dependencies, so only the actually-read fields are mirrored — the mainView reading matches
// that file's mainSessionIdOf: retainedBy.mainView > 0 means "the main view currently has this
// session open", the same pick as the official uiSession publishMain (the first mainView retain
// in the table). Workspace fields match Workspace from ~/.dsh/profiles/node_modules/
// @deepseek-ai/dsh-workspace/lib/types/types.d.ts (path, updatedAt ISO-8601).
//
// Derive the "main session id" and the "side": remote sessions (via the dsh-zen-remote plugin
// bridge) use virtual ids of the form `zr~<serverId>~<original id>` inside the sub-client (the
// shape from zen-remote src/virtual-id.ts; serverId is 8 hex digits — only the prefix and the
// separator are checked here, the hex validation is not duplicated: if the bridge ever loosens
// the shape, a false positive could quietly make the pane show local data, which is more
// dangerous than tolerating a non-standard serverId). The side decides the pane's data source:
// fetch requests on the remote side carry `?sessionId=<virtual id>` and the bridge reroutes them
// to the main server; the local side omits it (requests hit the local routes).
Object.defineProperty(exports, "__esModule", { value: true });
exports.VIRTUAL_ID_PREFIX = void 0;
exports.mainSessionCwdOf = mainSessionCwdOf;
exports.mainSessionIdOf = mainSessionIdOf;
exports.sideOfSessionId = sideOfSessionId;
exports.sideEquals = sideEquals;
exports.pickWorkspacePath = pickWorkspacePath;
/**
 * The cwd of the main-view session: the first row in the directory with retainedBy.mainView > 0.
 * A row without cwd (sub-agent rows and the like) likewise counts as absent — returns null and the
 * caller falls back to the workspace path.
 * rows is a plain array, first come first served in order (the same pick as the official
 * publishMain); the wiring may pass ctx.sessions.list() in its original order or
 * Object.values(byId); this function does not sort.
 * @param rows - The rows of ctx.sessions.list.
 * @returns The cwd of the main-view session, or null when there is no main-view row or the cwd is missing.
 */
function mainSessionCwdOf(rows) {
    const row = firstMainViewRow(rows);
    if (row === null)
        return null;
    return typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : null;
}
/**
 * The main-view session's id: the same row as mainSessionCwdOf (the first row with
 * retainedBy.mainView > 0). The id is the sessionId parameter of the store's fetch requests (for
 * remote sessions the virtual `zr~<serverId>~<id>` form, which the bridge reroutes by). Both id
 * shapes of a row are accepted (see the SessionRowLike note); when both are missing, null — no
 * parameter means local behavior.
 * @param rows - The rows of ctx.sessions.list.
 * @returns The main-view session's id, or null when there is no main-view row or the id is missing.
 */
function mainSessionIdOf(rows) {
    const row = firstMainViewRow(rows);
    if (row === null)
        return null;
    if (typeof row.sessionId === 'string' && row.sessionId !== '')
        return row.sessionId;
    return typeof row.id === 'string' && row.id !== '' ? row.id : null;
}
/** The first main-view row in the directory (same first-come-first-served as the official publishMain), or null. */
function firstMainViewRow(rows) {
    for (const row of rows) {
        if ((row.retainedBy?.mainView ?? 0) > 0)
            return row;
    }
    return null;
}
/** The virtual session id prefix of the zen-remote plugin bridge (`zr~<serverId>~<original id>`, same as src/virtual-id.ts). */
exports.VIRTUAL_ID_PREFIX = 'zr~';
/**
 * Session id → side: the `zr~` prefix + a non-empty serverId segment = remote side; local ids
 * (session-…), null, and bad shapes with no serverId segment after the prefix all count as local
 * (a bad virtual id hitting the local routes fails naturally and never hangs the pane). The
 * same-side check only compares the serverId string, without interpreting it.
 * @param id - The main session id (mainSessionIdOf's output; null = no main session).
 * @returns The side.
 */
function sideOfSessionId(id) {
    if (id === null || !id.startsWith(exports.VIRTUAL_ID_PREFIX))
        return { kind: 'local' };
    const rest = id.slice(exports.VIRTUAL_ID_PREFIX.length);
    const separator = rest.indexOf('~');
    if (separator <= 0)
        return { kind: 'local' };
    return { kind: 'remote', serverId: rest.slice(0, separator) };
}
/** Whether the two sides are the same: local only matches local; two remote sides also compare serverId (switching sessions on the same server is the same side). */
function sideEquals(a, b) {
    if (a.kind !== b.kind)
        return false;
    return a.kind === 'remote' && b.kind === 'remote' ? a.serverId === b.serverId : true;
}
/**
 * The workspace-list cwd fallback: a single entry is taken via path directly; with several
 * entries the most recent updatedAt wins (ISO-8601 strings sort lexicographically in time order;
 * a missing updatedAt counts as oldest, same instant first come first served). Returns null for
 * an empty list or a winner without a path.
 * @param items - The rows of ctx.workspaces.list.
 * @returns The workspace path, or null when nothing is usable.
 */
function pickWorkspacePath(items) {
    let best = null;
    for (const item of items) {
        if (best === null || String(item.updatedAt ?? '') > String(best.updatedAt ?? ''))
            best = item;
    }
    if (best === null)
        return null;
    return typeof best.path === 'string' && best.path !== '' ? best.path : null;
}
};
__modules["client/store.js"] = function (require, module, exports) {
"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.REPO_PATH = exports.SNAPSHOT_PATH = exports.STREAM_PATH = void 0;
exports.isUnbridgedResponse = isUnbridgedResponse;
exports.unbridgedMessageOf = unbridgedMessageOf;
exports.createSnapshotStore = createSnapshotStore;
const reducer_ts_1 = require("./client/reducer.js");
const session_cwd_ts_1 = require("./client/session-cwd.js");
/** Matches STREAM_ROUTE in src/routes.ts (that file imports node:*, which the client cannot import; tests assert the two stay equal to prevent drift). */
exports.STREAM_PATH = '/zcode-executor/stream';
/** Matches SNAPSHOT_ROUTE in src/routes.ts (same as above; tests assert equality). */
exports.SNAPSHOT_PATH = '/zcode-executor/snapshot';
/** Matches REPO_ROUTE in src/routes.ts (same as above; GET /…?cwd=… returns { repo }). */
exports.REPO_PATH = '/zcode-executor/repo';
const LINKS = ['starting', 'live', 'down', 'failed'];
/** Connection note synthesized when admit rejects (snapshot returns 401/403): the transport works, the root cause is auth. */
const AUTH_DENIED_MESSAGE = 'Access denied (admit rejected): your local login may have expired; it recovers automatically once you sign in to DSH again';
/** Response marker when the child client's zen-remote interception layer answers unbridged: 503 + this header (decisions D28). */
const UNBRIDGED_HEADER = 'x-zen-remote';
const UNBRIDGED_HEADER_VALUE = 'unbridged';
/** Error code in the unbridged body (fixed by the protocol; the header is the shorthand, the body carries the finer reason). */
const UNBRIDGED_CODE = 'zr-plugin-unbridged';
/** Whether the response is the child client interception layer's "unbridged". The store's fetch paths and index.tsx's repo path share this one check. */
function isUnbridgedResponse(res) {
    return res.status === 503 && res.headers.get(UNBRIDGED_HEADER) === UNBRIDGED_HEADER_VALUE;
}
/**
 * Unbridged reason → the banner reason shown in the pane (four named kinds + others carry the raw reason). Exported for tests to compare against.
 * not-on-server and version-mismatch both map to "the server does not have the same version installed" — the former is not installed at all, the latter
 * is installed at a different version; to the user it is the same thing: have the same version on both ends.
 */
function unbridgedMessageOf(reason) {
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
/** Connection-state guard: fields arriving as JSON are not bound by type annotations; check the value before storing. */
function isLink(value) {
    return typeof value === 'string' && LINKS.includes(value);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null;
}
/** Turns an unknown thrown value into one readable line (for console notes). */
function describeError(err) {
    return err instanceof Error ? err.message : String(err);
}
/**
 * Build a snapshot store. It does not fetch at construction; start() connects; after stop(), start() can connect again from scratch.
 * @param options - baseUrl plus the two injectable timers (tests pass small values).
 * @returns The store.
 */
function createSnapshotStore(options) {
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
    let state = { ...(0, reducer_ts_1.emptyState)(), link: 'starting', message: null, scopeRepo: null, dataAt: 0 };
    const listeners = new Set();
    let running = false;
    let polling = false;
    /**
     * Current primary session id (stored by setSession): stream/snapshot requests carry `?sessionId=<id>`, null omits it
     * (local behavior). A remote session's id is the virtual `zr~<serverId>~<id>` form, rerouted by the bridge.
     */
    let sessionId = null;
    /** Side of the currently running fetch connection (recorded at connection time): the criterion for reopening on a side change. null = never connected. */
    let liveSide = null;
    /** Whether the last response was "unbridged" (503 + x-zen-remote: unbridged): widens the retry cadence + switches the banner text. */
    let unbridged = false;
    /** Dedupe flag for degradation notices: only one console line per degradation, reset when the stream recovers (don't let polling/retry's periodic failures flood the console). */
    let warnedDegraded = false;
    /** Separate dedupe flag for safety-net failures: a safety-net failure does not change connection state (the stream is still alive), but a warning line is a must —
     *  2026-10-07 on-device lesson: silent failure made the "stream buffered and safety net also failing" combination completely invisible. */
    let warnedSafety = false;
    let streamController = null;
    let pollController = null;
    let pollTimer = null;
    let retryTimer = null;
    let safetyTimer = null;
    const notify = () => {
        // Iterate a snapshot: unsubscribing (or subscribing) inside a callback does not affect this round (same as dsh-zen-remote compat/store.ts)
        for (const fn of [...listeners])
            fn();
    };
    /** Session parameter for fetch requests: carried only when there is a primary session (the bridge reroutes by it; the local route's sessionId branch also honors it). */
    const sessionQuery = () => (sessionId !== null ? `?sessionId=${encodeURIComponent(sessionId)}` : '');
    /** While unbridged, widen the cadence to no shorter than unbridgedRetryMs ("no frantic retries"); otherwise the regular cadence. */
    const retryDelayNow = () => (unbridged ? Math.max(retryMs, unbridgedRetryMs) : retryMs);
    const pollDelayNow = () => (unbridged ? Math.max(pollMs, unbridgedRetryMs) : pollMs);
    /** Whether the response is the child client interception layer's "unbridged" (503 + x-zen-remote: unbridged). */
    const isUnbridged = isUnbridgedResponse;
    /** The reason in the unbridged body (protocol shape {"ok":false,"error":{"code","reason"}}); returns 'unknown' when it cannot be read. */
    const reasonOfUnbridged = async (res) => {
        try {
            const body = (await res.json());
            if (body?.error?.code === UNBRIDGED_CODE && typeof body.error.reason === 'string' && body.error.reason !== '') {
                return body.error.reason;
            }
        }
        catch {
            // Body is not JSON / already consumed: the header already proved unbridged, reason unknown
        }
        return 'unknown';
    };
    /** Unbridged into the pane: synthesize down + a human-readable reason (reusing the banner slot); do not feed the 503 body (it is not snapshot data). */
    const noteUnbridged = (reason) => {
        unbridged = true;
        const message = unbridgedMessageOf(reason);
        if (state.link === 'down' && state.message === message)
            return; // same reason: don't disturb subscribers again
        const before = state;
        accept({ type: 'connection', link: 'down', message });
        if (state !== before)
            notify();
    };
    /**
     * First-response alarm: arms a per-fetch timer for "how long to wait for response headers before aborting".
     * It must be disarmed as soon as headers arrive (later body/stream reads are unlimited — stream idleness can legitimately last long); a timed-out abort
     * and stop()'s deliberate abort both end fetch with a rejection; timedOut() tells them apart: the former counts as a connection failure
     * and degrades, the latter is a deliberate stop and stays silent.
     */
    const armFirstResponse = (controller) => {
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
    const accept = (msg) => {
        const prev = state;
        const core = (0, reducer_ts_1.applyEvent)(prev, msg);
        let link = prev.link;
        let message = prev.message;
        // An unrecognized link invalidates the whole line: a malformed connection line does not update even message (the reducer likewise has zero side effects on it)
        if (isRecord(msg) && msg.type === 'connection' && isLink(msg.link)) {
            link = msg.link;
            message = typeof msg.message === 'string' ? msg.message : null;
        }
        if (core === prev && link === prev.link && message === prev.message)
            return;
        state = { ...core, link, message, scopeRepo: prev.scopeRepo, dataAt: Date.now() };
    };
    /** The snapshot response body takes the same reducer path as the stream: connection event + (when synced) a hello+table+synced replay. */
    const acceptSnapshot = (body) => {
        if (!isRecord(body))
            return;
        const { link, message, synced, table } = body;
        if (!isLink(link))
            return;
        const before = state;
        accept({ type: 'connection', link, message: typeof message === 'string' ? message : null });
        if (synced === true && isRecord(table)) {
            accept({ type: 'hello', repo: null });
            for (const session of Object.values(table))
                accept({ type: 'session', session });
            accept({ type: 'synced' });
        }
        if (state !== before)
            notify();
    };
    /** Stream down: fall back to polling and retry the stream every retryMs (cadence widened while unbridged). */
    const onStreamDown = () => {
        if (!running)
            return;
        startPolling();
        retryTimer = setTimeout(() => {
            retryTimer = null;
            void connectStream();
        }, retryDelayNow());
    };
    const startPolling = () => {
        if (polling || !running)
            return;
        polling = true;
        pollTimer = setTimeout(() => void runPoll('degraded'), pollDelayNow());
    };
    /** Safety-net polling while the stream is alive: pull snapshot at low frequency so the transport layer cannot buffer the stream shut (see options.safetyPollMs). */
    const startSafetyPoll = () => {
        if (safetyPollMs <= 0 || safetyTimer !== null || !running)
            return;
        safetyTimer = setTimeout(() => void runPoll('safety'), safetyPollMs);
    };
    const stopPolling = () => {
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
    const runPoll = async (mode) => {
        if (mode === 'degraded') {
            pollTimer = null;
            if (!running || !polling)
                return;
        }
        else {
            safetyTimer = null;
            if (!running)
                return;
        }
        const controller = new AbortController();
        pollController = controller;
        const alarm = armFirstResponse(controller);
        try {
            const res = await fetch(`${baseUrl}${exports.SNAPSHOT_PATH}${sessionQuery()}`, {
                signal: controller.signal,
                cache: 'no-store', // keep any HTTP caching layer from holding the GET response (added during 2026-10-07 on-device debugging)
            });
            alarm.disarm(); // headers arrived: this round is no longer time-limited
            if (isUnbridged(res)) {
                // The plugin bridge is not bridged (remote session): the banner explains why, the cadence widens, and it never degrades to local data
                //(requests always carry sessionId; it reconnects automatically once the bridge recovers)
                noteUnbridged(await reasonOfUnbridged(res));
            }
            else if (res.status === 401 || res.status === 403) {
                // The server explicitly rejected auth: the transport actually works, "connection lost" would mislead debugging
                noteAuthDenied();
            }
            else {
                if (!res.ok)
                    throw new Error(`snapshot HTTP ${res.status}`);
                unbridged = false; // normal response: unbridged cleared (e.g. the owner just consented on the server), cadence back to regular
                const body = await res.json();
                if (running && (mode === 'safety' || polling))
                    acceptSnapshot(body);
            }
        }
        catch (err) {
            alarm.disarm();
            // stop's deliberate abort (running already false) stays silent; a timed-out abort counts as a connection failure, not swallowed
            if (!running || (controller.signal.aborted && !alarm.timedOut()))
                return;
            // Safety-net failures don't disturb connection state (the stream is still alive), but each cause gets one warning (deduped): silent failure once made
            // the "stream buffered + safety net also down" combination invisible for a whole day (2026-10-07 lesson)
            if (mode === 'safety' && !warnedSafety) {
                warnedSafety = true;
                console.warn(`[zcode-executor] Safety-net snapshot fetch failed (stream still connected, mid-stream output may not refresh): ${alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)}`);
            }
            if (mode === 'degraded') {
                // One notice per degradation: the dedupe flag blocks repeated failures from later polling cycles, avoiding console flooding
                if (!warnedDegraded) {
                    warnedDegraded = true;
                    console.warn(`[zcode-executor] snapshot polling unreachable, connection state going down: ${alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)}`);
                }
                noteTransportDown();
            }
        }
        finally {
            if (pollController === controller)
                pollController = null;
        }
        if (mode === 'degraded') {
            if (running && polling)
                pollTimer = setTimeout(() => void runPoll('degraded'), pollDelayNow());
        }
        else if (running && !polling) {
            // The safety net doesn't schedule while degraded polling owns the loop; the recovery point reschedules after the stream recovers (stopPolling)
            safetyTimer = setTimeout(() => void runPoll('safety'), safetyPollMs);
        }
    };
    /** Even snapshot unreachable: the whole data source is gone, synthesize down (no repeat disturbance when already down / failed). */
    const noteTransportDown = () => {
        // failed is the server's own diagnosis (watch failed to start + reason); a full transport outage must not erase it —
        // "cannot start" is closer to the root cause than "cannot see"; overwriting it would mislead debugging
        if (state.link === 'down' || state.link === 'failed')
            return;
        const before = state;
        accept({ type: 'connection', link: 'down', message: 'Live stream connection lost, retrying' });
        if (state !== before)
            notify();
    };
    /** Admit rejection (401/403): connection state still records down (banner slot unchanged), and message explains the root cause and the way out;
     *  polling continues as usual, and the next round recovers automatically after the user signs in again.
     *  The guard asymmetry vs noteTransportDown is intentional: 401/403 is the server's authoritative response, not a down synthesized by this
     *  function — a response coming back at all proves the transport works and the root cause is auth; so it may update failed (the stale
     *  "cannot start" diagnosis yields to the truer account when the server itself re-judges it as "request rejected"), while a full transport outage is only
     *  "cannot see", a guess that must not erase the server's own failed diagnosis. */
    const noteAuthDenied = () => {
        if (state.link === 'down' && state.message === AUTH_DENIED_MESSAGE)
            return;
        const before = state;
        accept({ type: 'connection', link: 'down', message: AUTH_DENIED_MESSAGE });
        if (state !== before)
            notify();
    };
    /** Connect the stream once: feed the reducer line by line; every kind of ending (read to EOF, error, aborted, first-response timeout) goes through stream-down handling. */
    const connectStream = async () => {
        if (!running)
            return;
        const controller = new AbortController();
        streamController = controller;
        const alarm = armFirstResponse(controller);
        liveSide = (0, session_cwd_ts_1.sideOfSessionId)(sessionId); // this connection's side: later setSession side changes are judged against it for reopening
        try {
            const res = await fetch(`${baseUrl}${exports.STREAM_PATH}${sessionQuery()}`, {
                signal: controller.signal,
                headers: { accept: 'application/x-ndjson' },
                cache: 'no-store', // same as above: no caching layer may touch the stream request either
            });
            alarm.disarm(); // headers arrived: later stream reads are unlimited (long gaps between lines are normal while watch is idle)
            if (isUnbridged(res))
                noteUnbridged(await reasonOfUnbridged(res));
            if (!res.ok || res.body === null)
                throw new Error(`stream HTTP ${res.status}`);
            unbridged = false; // stream connected: unbridged cleared, cadence back to regular
            stopPolling(); // stream recovered: stop degraded polling; if it drops again right away, onStreamDown reschedules
            startSafetyPoll(); // the safety net returns to its low-frequency cadence (it yields during degradation)
            warnedDegraded = false; // stream alive: reset the degradation notice flag; only a new degradation notifies again
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            for (;;) {
                const { done, value } = await reader.read();
                if (controller.signal.aborted)
                    return;
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                let newline = buffer.indexOf('\n');
                while (newline !== -1) {
                    const line = buffer.slice(0, newline).trim();
                    buffer = buffer.slice(newline + 1);
                    newline = buffer.indexOf('\n');
                    if (!line)
                        continue;
                    let parsed;
                    try {
                        parsed = JSON.parse(line);
                    }
                    catch {
                        continue; // skip malformed lines (the server tolerates them the same way)
                    }
                    const before = state;
                    accept(parsed);
                    if (state !== before)
                        notify();
                }
            }
            // Reading to EOF normally is also a stream drop (the server closed the stream); a truncated last line without a newline is treated as cut off and discarded
        }
        catch (err) {
            alarm.disarm();
            // The connection has already been replaced (a side switch aborted the old stream and a new connection has taken over, so streamController is no longer
            // this connection) or stop() was called deliberately: end silently — an old connection's ending says nothing about the data source's health,
            // and a side switch hits this every time, so a "degraded" warn would be a false positive (decisions D28). The rest (real failures and timeouts)
            // each get one line, with the dedupe flag blocking periodic repeats during the retry window.
            if (streamController !== controller || !running)
                return;
            if (!warnedDegraded) {
                warnedDegraded = true;
                console.warn(`[zcode-executor] Live stream connection failed, falling back to snapshot polling: ${alarm.timedOut() ? `no response within ${firstResponseMs}ms` : describeError(err)}`);
            }
        }
        finally {
            if (streamController === controller)
                streamController = null;
        }
        if (!running)
            return;
        if (controller.signal.aborted && !alarm.timedOut())
            return; // stop()'s deliberate abort is not a degradation
        onStreamDown();
    };
    /** Halt in-flight fetches (timers and both aborts) without touching running: shared by stop and side-switch restarts. */
    const halt = () => {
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
    /** The side-switch clear: table/baseline/synced reset to zero and connection state back to starting; scopeRepo is the outer filter intent and is kept. */
    const resetForSide = () => {
        state = { ...(0, reducer_ts_1.emptyState)(), link: 'starting', message: null, scopeRepo: state.scopeRepo, dataAt: 0 };
        unbridged = false;
        notify();
    };
    return {
        getState: () => state,
        subscribe: (fn) => {
            listeners.add(fn);
            return () => {
                listeners.delete(fn);
            };
        },
        start: () => {
            if (running)
                return;
            running = true;
            startSafetyPoll();
            void connectStream();
        },
        stop: () => {
            running = false;
            halt();
        },
        setSession: (next) => {
            const side = (0, session_cwd_ts_1.sideOfSessionId)(next);
            // Reopen only when the running connection's side differs from the new side (local ↔ remote, or between two primary servers); switching
            // sessions within the same side only changes the parameter of later requests — the data is whole-machine, the stream stays untouched.
            // When liveSide is null (never connected / stopped) no reopen: start's next connection naturally uses the new parameter.
            const restart = running && liveSide !== null && !(0, session_cwd_ts_1.sideEquals)(liveSide, side);
            sessionId = next;
            if (!restart)
                return;
            halt(); // shut the current stream and fallbacks (in-flight parameterless/old-side requests are voided)
            resetForSide(); // clear the pane data: the old side's whole-machine data is wrong for the new side
            void connectStream();
        },
        setScopeRepo: (repo) => {
            if (state.scopeRepo === repo)
                return;
            state = { ...state, scopeRepo: repo };
            notify();
        },
    };
}
};
__modules["client/view.js"] = function (require, module, exports) {
"use strict";
// SPDX-License-Identifier: Apache-2.0
// Derived from zcode-executor (github.com/kyomio/zcode-executor) hooks/view.mjs (Apache-2.0);
// moved here on 2026-10-07. This file remains under Apache-2.0; see the upstream LICENSE for the
// full text.
// src/client/view.ts — pure computations for the watch pane: filter by owning repo, split into
// three sections, outcome and heading copy, elapsed badge, and the reply fold decision. Moved
// verbatim from zcode-executor's hooks/view.mjs (2026-10-07), adding TypeScript types without
// changing logic; semantics match its test/view.test.mjs (this plugin's test/view.test.mjs is an
// equivalent rewrite).
// CC mod-specific toastsFor / statusLine / applyLine / EMPTY_PANEL / startFailure were not
// carried over; scopeNote / repoName were also left off the move list (the pane layer handles
// those itself).
// The input is a watch --json snapshot; see the field table in zcode-executor PRD section 4 and
// lib/snapshot.mjs:242-260.
// Pure functions: no lib/ imports (keeping the mod-runtime convention of assuming no Node), no
// DOM access, no fetch.
Object.defineProperty(exports, "__esModule", { value: true });
exports.filterByRepo = filterByRepo;
exports.outcomeOf = outcomeOf;
exports.headOf = headOf;
exports.elapsed = elapsed;
exports.cornerOf = cornerOf;
exports.sectionsOf = sectionsOf;
exports.plainLine = plainLine;
exports.replyFold = replyFold;
// 30-minute window for an ended session to still render as a card (spec changed by the user on
// 2026-10-07; the CC mod original was 10 minutes); ended rows can be expanded into a card (the
// interaction lives in the pane/cards layer; this file only handles sectioning). For the reply
// fold threshold see the replyFold comment.
const RECENT_MS = 30 * 60 * 1000; // sessions ended within 30 minutes render as cards in the "ended" section
const DONE_LIMIT = 5;
const OUTCOMES = {
    done: { glyph: '✓', label: 'Done', color: 'success' },
    timeout: { glyph: '◷', label: 'Timed out', color: 'warning' },
    failed: { glyph: '✕', label: 'Failed', color: 'error' },
    exited: { glyph: '✕', label: 'Failed', color: 'error' },
    cancelled: { glyph: '–', label: 'Cancelled', color: 'inactive' },
};
const timeOf = (iso) => (iso ? Date.parse(iso) : NaN);
/** Keep only sessions whose owning repo equals repo; when repo is null (a session not inside a git repo), keep all. Sessions with a null repo are hidden by the filter. */
function filterByRepo(sessions, repo) {
    if (repo === null || repo === undefined)
        return [...sessions];
    return sessions.filter((s) => s.repo === repo);
}
/** Outcome copy for ended sessions: exited with no outcome record shows "Exited"; idle with no outcome shows "Idle". */
function outcomeOf(session) {
    const known = OUTCOMES[session.lastOutcome ?? ''];
    if (known)
        return known;
    if (session.phase === 'idle')
        return { glyph: '○', label: 'Idle', color: 'inactive' };
    if (session.lastOutcome === null || session.lastOutcome === undefined)
        return { glyph: '–', label: 'Exited', color: 'inactive' };
    return { glyph: '?', label: String(session.lastOutcome), color: 'inactive' };
}
/** Status copy and color for the card heading; kind tells the layout which icon to use (pulse, wait spinner, otherwise glyph). */
function headOf(session) {
    if (session.phase === 'stale')
        return { kind: 'glyph', glyph: '⚠', label: 'Run interrupted', color: 'error' };
    if (session.phase === 'pending') {
        const p = session.pendingDetail;
        const label = p?.kind === 'question'
            ? `Pending: ${p.questionTexts?.length ?? 0} question(s)`
            : `Pending: approval request (${p?.toolName ?? 'unknown tool'})`;
        return { kind: 'glyph', glyph: '⏸', label, color: 'warning' };
    }
    const q = session.offpeakQueue;
    if (session.phase === 'running' && q?.phase === 'queued') {
        return { kind: 'wait', label: q.position === null || q.position === undefined ? 'Off-peak queued' : `Off-peak queued (#${q.position})`, color: 'suggestion' };
    }
    if (session.phase === 'running' && q?.phase === 'ready')
        return { kind: 'wait', label: 'Off-peak slot ready, waiting to start', color: 'suggestion' };
    return { kind: 'pulse', label: 'Running', color: 'success' };
}
/** "N min" / "H h M min"; null when since is missing or unparseable (the card corner then shows nothing). */
function elapsed(since, now) {
    const t = timeOf(since);
    if (Number.isNaN(t))
        return null;
    const m = Math.max(0, Math.floor((now - t) / 60000));
    if (m < 1)
        return 'under 1 min';
    if (m < 60)
        return `${m} min`;
    return `${Math.floor(m / 60)} h ${m % 60} min`;
}
/** Card corner: running shows "Running <span>", pending "Waited <span>", queued "Queued <span>"; stale shows just the duration. */
function cornerOf(session, now) {
    const span = elapsed(session.since, now);
    if (span === null)
        return null;
    if (session.phase === 'stale')
        return span;
    if (session.phase === 'pending')
        return `Waited ${span}`;
    if (headOf(session).kind === 'wait')
        return `Queued ${span}`;
    return `Running ${span}`;
}
/**
 * Split into three sections: todo (pending, stale), doing (running, including off-peak queued),
 * ended (exited, idle). Ended sessions sort newest-first by since with missing-since last, and
 * only the first limit are kept (the pane passes 20; leaving it out keeps the CC mod value of
 * 5); those ended within 30 minutes go to recent (cards), the rest to rows (one line, expandable
 * into a card). counts.done is the total number of ended sessions and ignores limit.
 */
function sectionsOf(sessions, now, limit = DONE_LIMIT) {
    const newestFirst = (a, b) => {
        const ta = timeOf(a.since);
        const tb = timeOf(b.since);
        if (Number.isNaN(ta) && Number.isNaN(tb))
            return 0;
        if (Number.isNaN(ta))
            return 1;
        if (Number.isNaN(tb))
            return -1;
        return tb - ta;
    };
    const todo = sessions.filter((s) => s.phase === 'pending' || s.phase === 'stale').sort(newestFirst);
    const doing = sessions.filter((s) => s.phase === 'running').sort(newestFirst);
    const ended = sessions.filter((s) => s.phase === 'exited' || s.phase === 'idle').sort(newestFirst);
    const shown = ended.slice(0, limit);
    const isRecent = (s) => {
        const t = timeOf(s.since);
        return !Number.isNaN(t) && now - t <= RECENT_MS;
    };
    return {
        todo,
        doing,
        recent: shown.filter(isRecent),
        rows: shown.filter((s) => !isRecent(s)),
        counts: { todo: todo.length, doing: doing.length, done: ended.length },
    };
}
/**
 * One line of a reply (used when collapsed): strips only layout-only Markdown markers and leaves
 * every content symbol untouched. Line-leading headings `# `, unordered list `- ` `* ` `+ `,
 * quote `> ` (the marker must be followed by a space to count); leading and trailing pipes on
 * table rows (lines starting with `|`); paired `**bold**` markers outside backtick code. Ordered
 * list numbers are kept (they express step order); `__` is never touched (often content like
 * `__init__`).
 * Layout-only lines return '': blank lines, `…`, code fences, table separator rows, and full-line
 * rules (`---` `***` `___`).
 */
function plainLine(raw) {
    const line = String(raw ?? '').trim();
    if (!line || line === '…' || /^(```|~~~)/.test(line))
        return '';
    if (line.startsWith('|') && /^[\s|:-]+$/.test(line))
        return ''; // table separator row | --- | :-: |
    if (/^([-*_])(\s*\1){2,}\s*$/.test(line))
        return ''; // horizontal rule
    let text = line.replace(/^(#{1,6}|[-*+]|>)\s+/, '');
    if (line.startsWith('|'))
        text = text.replace(/^\|/, '').replace(/\|$/, '');
    return text.split(/(`[^`]*`)/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1'))).join('').trim();
}
/**
 * Whether to fold a reply: counts content-bearing lines of the raw text (plainLine non-empty)
 * and folds only past limit lines. Returns { fold, lines }: when fold is false the whole reply
 * renders as Markdown with no button; when true, lines holds the first limit lines shown while
 * collapsed.
 * limit = 2 mirrors the CC mod original value (settled the evening of 2026-10-07: the earlier
 * same-day change to 1 line was decided under the bad behavior where the non-fold branch was
 * hidden by CSS and short replies became entirely invisible; back to CC mod semantics — ≤2 lines
 * shown whole, >2 lines collapsed to two plus an expand button).
 */
function replyFold(markdown, limit = 2) {
    const lines = String(markdown ?? '').split('\n').map(plainLine).filter(Boolean);
    return { fold: lines.length > limit, lines: lines.slice(0, limit) };
}
};
__modules["client/pane/host-modules.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pickComponent = pickComponent;
exports.pickMarkdownText = pickMarkdownText;
exports.hostModules = hostModules;
/** The probed primitives module (null = the module table lacks it; everything self-drawn/self-rendered). */
let hostPrimitives = null;
try {
    hostPrimitives = require('@deepseek-ai/dsh-client-ui-primitives');
}
catch {
    hostPrimitives = null; // older hosts lack primitives: the pane degrades to self-drawn icons and self-drawn Markdown
}
/**
 * Recognize a "renderable as a React element" component inside a module object: a function
 * component is accepted directly; React.memo's return is an object with $$typeof — accept it
 * when its type is a function.
 * @param mod - The module object (possibly null or any unknown shape).
 * @param name - The export name.
 * @returns The component itself, or null when not recognized.
 */
function pickComponent(mod, name) {
    if (typeof mod !== 'object' || mod === null)
        return null;
    const value = mod[name];
    if (typeof value === 'function')
        return value;
    if (typeof value === 'object' && value !== null) {
        const memo = value;
        if (typeof memo.type === 'function')
            return memo.type;
    }
    return null;
}
/**
 * Probe the host MarkdownText (a memo-wrapped export).
 * @param mod - The module object to probe.
 * @returns The component, or null when unavailable (the caller falls back to the self-drawn lightweight renderer).
 */
function pickMarkdownText(mod) {
    return pickComponent(mod, 'MarkdownText');
}
/** The primitives module probed in the current host environment (possibly null). */
function hostModules() {
    return hostPrimitives;
}
};
__modules["client/pane/icons.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.StatusIcon = StatusIcon;
exports.PulseIcon = PulseIcon;
exports.QueueIcon = QueueIcon;
exports.TabGlyph = TabGlyph;
const jsx_runtime_1 = require("react/jsx-runtime");
/** Common stroke attributes of the 20x20 viewBox (the mockup symbol's g attributes). */
const STROKE = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
};
/** Self-drawn shape table: the <symbol> contents of mockup/pane.html (viewBox 0 0 20 20), with the done/idle entries normalized per live-device feedback. */
const SELF_DRAWN = {
    pause: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "M8 7.7v4.6M12 7.7v4.6" })] })),
    question: ((0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "M7.6 7.9c.2-1.5 1.2-2.4 2.5-2.4 1.4 0 2.4.9 2.4 2.1 0 .8-.4 1.3-1.1 1.8-.7.5-1 1-1 1.7" })] }), (0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "13.9", r: "1", fill: "currentColor" })] })),
    warn: ((0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("path", { d: "M10 3.7 17.2 16.3H2.8Z" }), (0, jsx_runtime_1.jsx)("path", { d: "M10 8.3v3.4" })] }), (0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "14.2", r: "1", fill: "currentColor" })] })),
    done: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "m7.1 10.2 2 2 3.7-4.1" })] })),
    timeout: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "M10 6.2v4l2.8 1.7" })] })),
    fail: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "m7.4 7.4 5.2 5.2M12.6 7.4 7.4 12.6" })] })),
    cancel: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "M7.4 10h5.2" })] })),
    idle: ((0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsx)("g", { fill: "none", stroke: "currentColor", strokeWidth: "1.6", children: (0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }) }), (0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "1.6", fill: "currentColor" })] })),
    exited: ((0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("circle", { cx: "10", cy: "10", r: "7.2" }), (0, jsx_runtime_1.jsx)("path", { d: "M7.7 12.3l4.6-4.6M8.5 7.7h3.8v3.8" })] })),
};
/**
 * Static status icon: the unified self-drawn family (the host mapping was removed, see the file
 * header note). Color follows currentColor (the outer .zxe-sticon/.zxe-row sets it).
 * @param props - k is the status key; size is the pixel edge, default 16.
 */
function StatusIcon(props) {
    const size = props.size ?? 16;
    return ((0, jsx_runtime_1.jsx)("svg", { className: "zxe-icon", width: size, height: size, viewBox: "0 0 20 20", "aria-hidden": "true", children: SELF_DRAWN[props.k] }));
}
/**
 * The running state's dynamic pulse (breathing dot + expanding ring, green): the card head at 16
 * and the summary live indicator at 12 both use it. The animation lives in the .zxe-apulse
 * section of styles.ts and is disabled under prefers-reduced-motion.
 */
function PulseIcon(props) {
    const size = props.size ?? 16;
    return ((0, jsx_runtime_1.jsxs)("svg", { className: "zxe-apulse", width: size, height: size, viewBox: "0 0 20 20", "aria-hidden": "true", children: [(0, jsx_runtime_1.jsx)("circle", { className: "zxe-p-ring", cx: "10", cy: "10", r: "4.4" }), (0, jsx_runtime_1.jsx)("circle", { className: "zxe-p-dot", cx: "10", cy: "10", r: "4" })] }));
}
/** The off-peak queue's dynamic spinner arc (a blue constant-speed arc + a faint track ring); the animation is likewise governed by prefers-reduced-motion. */
function QueueIcon(props) {
    const size = props.size ?? 16;
    return ((0, jsx_runtime_1.jsxs)("svg", { className: "zxe-aqueue", width: size, height: size, viewBox: "0 0 20 20", "aria-hidden": "true", children: [(0, jsx_runtime_1.jsx)("circle", { className: "zxe-q-track", cx: "10", cy: "10", r: "6.6" }), (0, jsx_runtime_1.jsx)("circle", { className: "zxe-q-arc", cx: "10", cy: "10", r: "6.6", strokeDasharray: "10.4 31" })] }));
}
/** Self-drawn glyph for the right-sidebar guide entry (no matching square-handle shape among the host Icon* icons; the mockup's #i-tab). */
function TabGlyph(props) {
    const size = props.size ?? 16;
    return ((0, jsx_runtime_1.jsx)("svg", { className: "zxe-icon", width: size, height: size, viewBox: "0 0 20 20", "aria-hidden": "true", children: (0, jsx_runtime_1.jsxs)("g", { ...STROKE, children: [(0, jsx_runtime_1.jsx)("rect", { x: "3.5", y: "3.5", width: "13", height: "13", rx: "3" }), (0, jsx_runtime_1.jsx)("path", { d: "M7 12.5V10c0-1.7 1.3-3 3-3s3 1.3 3 3v2.5" })] }) }));
}
};
__modules["client/pane/cards.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.repoNameOf = repoNameOf;
exports.endClockOf = endClockOf;
exports.ReplyView = ReplyView;
exports.PendingCard = PendingCard;
exports.StaleCard = StaleCard;
exports.QueueCard = QueueCard;
exports.RunningCard = RunningCard;
exports.RecentCard = RecentCard;
exports.EndedRow = EndedRow;
const jsx_runtime_1 = require("react/jsx-runtime");
// src/client/pane/cards.tsx — the pane's card family and reply rendering. The information
// architecture and copy come from view.ts's pure functions (headOf/outcomeOf/cornerOf/replyFold);
// layout follows the card section of mockup/pane.html; style classes live in styles.ts.
// Replies have two render paths: the host MarkdownText (probed in pane/host-modules.ts,
// preferred) and a self-drawn lightweight renderer (paragraphs/bold/inline code/lists/fenced
// code blocks); when replyMarkdown is missing, fall back to reply line-by-line (semantics
// already defined in view.ts).
// The pane watches only and never answers: no card may show approve/deny/answer controls (a
// hard boundary from AGENTS.md).
const react_1 = require("react");
const view_ts_1 = require("./client/view.js");
const host_modules_ts_1 = require("./client/pane/host-modules.js");
const icons_tsx_1 = require("./client/pane/icons.js");
/** meta line: session id and task-sheet name; whichever is missing is skipped. */
function metaOf(s) {
    return [s.id, s.task].filter((part) => typeof part === 'string' && part !== '').join(' · ');
}
/** Display text of the heading line: session title first (a human-written task name), task second (the task-sheet file name); an empty string does not count as a hit, and undefined is returned when both are missing (CardHead draws nothing). */
function headTitleOf(s) {
    if (typeof s.title === 'string' && s.title !== '')
        return s.title;
    if (typeof s.task === 'string' && s.task !== '')
        return s.task;
    return undefined;
}
/** Display name of the owning repo: the last path segment. */
function repoNameOf(repo) {
    if (typeof repo !== 'string' || repo === '')
        return '';
    const parts = repo.split('/').filter(Boolean);
    return parts.length > 0 ? (parts[parts.length - 1] ?? repo) : repo;
}
/** HH:MM of the end time (card corner and ended rows); null when unparseable (not shown). */
function endClockOf(iso) {
    const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
    if (Number.isNaN(t))
        return null;
    const d = new Date(t);
    const two = (n) => String(n).padStart(2, '0');
    return `${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** Outcome to icon key: one-to-one with outcomeOf's copy; unrecognized outcomes draw as exited. */
function outcomeIconOf(outcome) {
    if (outcome.label === 'Done')
        return 'done';
    if (outcome.label === 'Timed out')
        return 'timeout';
    if (outcome.label === 'Failed')
        return 'fail';
    if (outcome.label === 'Cancelled')
        return 'cancel';
    if (outcome.label === 'Idle')
        return 'idle';
    return 'exited';
}
/** Outcome to card data-outcome / row class name (styles.ts colors the status from it). */
function outcomeAttrOf(outcome) {
    if (outcome.color === 'success')
        return 'done';
    if (outcome.color === 'warning')
        return 'timeout';
    if (outcome.color === 'error')
        return 'failed';
    if (outcome.label === 'Idle')
        return 'idle';
    if (outcome.label === 'Cancelled')
        return 'cancel';
    return 'exited';
}
// ---- Reply rendering ----
/** Probe result of the host MarkdownText plus fixed copy: probed once at module load; labels has a stable reference (an official requirement). */
const HOST_MARKDOWN = (0, host_modules_ts_1.pickMarkdownText)((0, host_modules_ts_1.hostModules)());
const MARKDOWN_LABELS = {
    code: { copyLabel: 'Copy', copiedLabel: 'Copied' },
    footnotes: 'Footnotes',
};
/** Minimal split of inline markers: backtick code and bold; everything else verbatim. */
function renderInline(text, keyBase) {
    const parts = text.split(/(`[^`]*`|\*\*[^*]+\*\*)/g).filter((part) => part !== '');
    return parts.map((part, i) => {
        const key = `${keyBase}-${i}`;
        if (part.startsWith('`') && part.endsWith('`') && part.length >= 2)
            return (0, jsx_runtime_1.jsx)("code", { children: part.slice(1, -1) }, key);
        if (part.startsWith('**') && part.endsWith('**') && part.length >= 4)
            return (0, jsx_runtime_1.jsx)("strong", { children: part.slice(2, -2) }, key);
        return part;
    });
}
/** Self-drawn lightweight Markdown: paragraphs, bold, inline code, lists, fenced code blocks — the fallback path when the host is unavailable. */
function SelfMarkdown(props) {
    const blocks = (0, react_1.useMemo)(() => {
        const out = [];
        let paragraph = [];
        let list = null;
        let fence = null;
        const flush = () => {
            if (paragraph.length > 0) {
                out.push({ kind: 'p', text: paragraph.join('\n') });
                paragraph = [];
            }
        };
        const flushList = () => {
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
                }
                else {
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
                const kind = ulItem !== null ? 'ul' : 'ol';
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
            }
            else {
                flushList();
                paragraph.push(line);
            }
        }
        if (fence !== null)
            out.push({ kind: 'pre', text: fence.join('\n') });
        flush();
        flushList();
        return out;
    }, [props.text]);
    return ((0, jsx_runtime_1.jsx)(jsx_runtime_1.Fragment, { children: blocks.map((block, i) => {
            if (block.kind === 'pre') {
                // The content is a plain text node, escaped by React; there is no HTML injection surface
                return ((0, jsx_runtime_1.jsx)("pre", { className: "zxe-mono", children: (0, jsx_runtime_1.jsx)("code", { children: block.text }) }, i));
            }
            if (block.kind === 'p')
                return (0, jsx_runtime_1.jsx)("p", { children: renderInline(block.text, String(i)) }, i);
            // What remains is ul | ol (pre and p already returned above)
            const items = block.items.map((item, j) => (0, jsx_runtime_1.jsx)("li", { children: renderInline(item, `${i}-${j}`) }, j));
            return block.kind === 'ul' ? (0, jsx_runtime_1.jsx)("ul", { children: items }, i) : (0, jsx_runtime_1.jsx)("ol", { children: items }, i);
        }) }));
}
/** Render the full text as Markdown: host MarkdownText first, falling back to SelfMarkdown when not detected. */
function MarkdownBody(props) {
    if (HOST_MARKDOWN === null)
        return (0, jsx_runtime_1.jsx)(SelfMarkdown, { text: props.text });
    const HostMarkdownText = HOST_MARKDOWN;
    return ((0, jsx_runtime_1.jsx)("div", { className: "zxe-md", children: (0, jsx_runtime_1.jsx)(HostMarkdownText, { text: props.text, labels: MARKDOWN_LABELS, variant: "compact" }) }));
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
const lastReplyOf = new Map();
const REPLY_CACHE_CAP = 200;
/** Session to the reply full text that should currently show; null = draw no reply area. */
function resolveReply(s) {
    const md = typeof s.replyMarkdown === 'string' && s.replyMarkdown.trim() !== '' ? s.replyMarkdown : null;
    const lines = Array.isArray(s.reply) && s.reply.length > 0 ? s.reply.join('\n') : null;
    const fresh = md ?? lines;
    if (fresh !== null) {
        if (lastReplyOf.size >= REPLY_CACHE_CAP)
            lastReplyOf.clear();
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
function ReplyView(props) {
    const [open, setOpen] = (0, react_1.useState)(false);
    const s = props.s;
    const markdown = resolveReply(s);
    if (markdown === null)
        return null;
    const { fold, lines } = (0, view_ts_1.replyFold)(markdown);
    if (!fold) {
        return ((0, jsx_runtime_1.jsx)("div", { className: "zxe-reply zxe-flat", children: (0, jsx_runtime_1.jsx)("div", { className: "zxe-full", children: (0, jsx_runtime_1.jsx)(MarkdownBody, { text: markdown }) }) }));
    }
    return ((0, jsx_runtime_1.jsxs)("div", { className: open ? 'zxe-reply zxe-open' : 'zxe-reply', children: [(0, jsx_runtime_1.jsx)("div", { className: "zxe-peek", children: lines.map((line, i) => ((0, jsx_runtime_1.jsx)("p", { children: line }, i))) }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-full", children: (0, jsx_runtime_1.jsx)(MarkdownBody, { text: markdown }) }), (0, jsx_runtime_1.jsx)("button", { className: "zxe-fold", type: "button", onClick: () => setOpen(!open), children: open ? 'Collapse' : 'Expand reply' })] }));
}
// ---- Tool rows ----
/** One tool row: ▸ running (green) / ✓ done / ✕ failed; overlong summaries are ellipsized. */
function ToolRow(props) {
    const bad = props.tool.ok === false;
    const cls = props.active ? 'zxe-tool zxe-active' : bad ? 'zxe-tool zxe-bad' : 'zxe-tool zxe-ok';
    return ((0, jsx_runtime_1.jsxs)("div", { className: cls, children: [(0, jsx_runtime_1.jsx)("span", { className: "zxe-g", children: props.active ? '▸' : bad ? '✕' : '✓' }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-tn", children: props.tool.toolName ?? 'unknown tool' }), typeof props.tool.summary === 'string' && props.tool.summary !== '' ? ((0, jsx_runtime_1.jsx)("span", { className: "zxe-ts zxe-mono", children: props.tool.summary })) : null] }));
}
/** The tools area of a running card: the running row plus at most five recently finished ones (snapshot recentTools caps at 5); when both are empty the whole area goes undrawn. */
function ToolsView(props) {
    const { activeTool, recentTools } = props.s;
    const recent = Array.isArray(recentTools) ? recentTools.slice(0, 5) : [];
    if ((activeTool === undefined || activeTool === null) && recent.length === 0)
        return null;
    return ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-tools", children: [activeTool !== undefined && activeTool !== null ? (0, jsx_runtime_1.jsx)(ToolRow, { tool: activeTool, active: true }) : null, recent.map((tool, i) => ((0, jsx_runtime_1.jsx)(ToolRow, { tool: tool, active: false }, `${tool.toolName ?? 'tool'}-${i}`)))] }));
}
// ---- Cards ----
/** Card head: status icon chip + copy (headOf) + title + elapsed badge (cornerOf). */
function CardHead(props) {
    return ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-chead", children: [(0, jsx_runtime_1.jsx)("span", { className: "zxe-sticon", children: props.icon }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-clabel", children: props.label }), typeof props.title === 'string' && props.title !== '' ? (0, jsx_runtime_1.jsx)("span", { className: "zxe-ctitle", children: props.title }) : null, props.corner !== null ? (0, jsx_runtime_1.jsx)("span", { className: "zxe-corner", children: props.corner }) : null] }));
}
/** Pending card (todo section): approval requests carry the tool name and full command, questions the count and question texts; the latest reply below (added at the user's request on 2026-10-07; the original had none). */
function PendingCard(props) {
    const { s, now } = props;
    const head = (0, view_ts_1.headOf)(s);
    const p = s.pendingDetail;
    const isQuestion = p?.kind === 'question';
    const body = isQuestion
        ? (p?.questionTexts ?? []).filter((t) => typeof t === 'string' && t !== '').join('\n')
        : (typeof p?.summary === 'string' ? p.summary : '');
    const reason = typeof p?.reason === 'string' && p.reason !== '' ? p.reason : null;
    return ((0, jsx_runtime_1.jsxs)("article", { className: "zxe-card zxe-k-pend", children: [(0, jsx_runtime_1.jsx)(CardHead, { icon: (0, jsx_runtime_1.jsx)(icons_tsx_1.StatusIcon, { k: isQuestion ? 'question' : 'pause', size: 16 }), label: head.label, corner: (0, view_ts_1.cornerOf)(s, now) }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-meta", children: metaOf(s) }), body !== '' ? ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-pend-body", children: [(0, jsx_runtime_1.jsx)("pre", { className: "zxe-mono", children: body }), reason !== null ? (0, jsx_runtime_1.jsxs)("div", { className: "zxe-reason", children: ["Reason: ", reason] }) : null] })) : null, (0, jsx_runtime_1.jsx)(ReplyView, { s: s }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-hint", children: "Handled by the dispatching agent in the conversation" })] }));
}
/** Stale card (todo section): the turn did not finish cleanly; re-dispatch or cancel remains handled by the dispatching agent in the conversation. */
function StaleCard(props) {
    const { s, now } = props;
    return ((0, jsx_runtime_1.jsxs)("article", { className: "zxe-card zxe-k-stale", children: [(0, jsx_runtime_1.jsx)(CardHead, { icon: (0, jsx_runtime_1.jsx)(icons_tsx_1.StatusIcon, { k: "warn", size: 16 }), label: (0, view_ts_1.headOf)(s).label, title: headTitleOf(s), corner: (0, view_ts_1.cornerOf)(s, now) }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-meta", children: metaOf(s) }), (0, jsx_runtime_1.jsx)(ReplyView, { s: s }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-hint", children: "The turn did not finish cleanly; re-dispatch or cancel is handled by the dispatching agent in the conversation" })] }));
}
/** Off-peak queue card (doing section): spinner icon + queue position; once ready the copy switches to "Off-peak slot ready". */
function QueueCard(props) {
    const { s, now } = props;
    const head = (0, view_ts_1.headOf)(s);
    const queued = s.offpeakQueue?.phase === 'queued';
    return ((0, jsx_runtime_1.jsxs)("article", { className: "zxe-card zxe-k-queue", children: [(0, jsx_runtime_1.jsx)(CardHead, { icon: (0, jsx_runtime_1.jsx)(icons_tsx_1.QueueIcon, { size: 16 }), label: head.label, corner: (0, view_ts_1.cornerOf)(s, now) }), (0, jsx_runtime_1.jsxs)("div", { className: "zxe-meta", children: [[s.id, s.task, queued ? 'waiting for the server to free off-peak capacity' : ''].filter((part) => typeof part === 'string' && part !== '').join(' · '), (0, jsx_runtime_1.jsx)("span", { className: "zxe-repotag", children: s.repo ? ` · ${repoNameOf(s.repo)}` : '' })] })] }));
}
/** Running card: pulse icon, reply (Markdown + fold), running and recently finished tools. */
function RunningCard(props) {
    const { s, now } = props;
    return ((0, jsx_runtime_1.jsxs)("article", { className: "zxe-card zxe-k-run", children: [(0, jsx_runtime_1.jsx)(CardHead, { icon: (0, jsx_runtime_1.jsx)(icons_tsx_1.PulseIcon, { size: 16 }), label: (0, view_ts_1.headOf)(s).label, title: headTitleOf(s), corner: (0, view_ts_1.cornerOf)(s, now) }), (0, jsx_runtime_1.jsx)("div", { className: "zxe-meta", children: metaOf(s) }), (0, jsx_runtime_1.jsx)(ReplyView, { s: s }), (0, jsx_runtime_1.jsx)(ToolsView, { s: s })] }));
}
/**
 * Just-ended card (ended section, within 30 minutes; ended rows reuse it when expanded): outcome
 * color + last reply (default one line + expand). When onCollapse is present an extra "Collapse"
 * button appears — the collapse entry for an ended row expanded into a card.
 */
function RecentCard(props) {
    // now exists only for the props signature shared with the other cards (ended cards have no elapsed badge)
    const { s, onCollapse } = props;
    const outcome = (0, view_ts_1.outcomeOf)(s);
    return ((0, jsx_runtime_1.jsxs)("article", { className: "zxe-card zxe-k-recent", "data-outcome": outcomeAttrOf(outcome), children: [(0, jsx_runtime_1.jsx)(CardHead, { icon: (0, jsx_runtime_1.jsx)(icons_tsx_1.StatusIcon, { k: outcomeIconOf(outcome), size: 16 }), label: outcome.label, title: headTitleOf(s), corner: endClockOf(s.since) }), (0, jsx_runtime_1.jsxs)("div", { className: "zxe-meta", children: [metaOf(s), (0, jsx_runtime_1.jsx)("span", { className: "zxe-repotag", children: s.repo ? ` · ${repoNameOf(s.repo)}` : '' })] }), (0, jsx_runtime_1.jsx)(ReplyView, { s: s }), onCollapse !== undefined ? ((0, jsx_runtime_1.jsx)("button", { className: "zxe-fold", type: "button", onClick: onCollapse, children: "Collapse" })) : null] }));
}
/** One ended row (past the 30-minute window): icon + outcome + title + (repo name when showing all projects, falling back to cwd when repo is missing) + time; click the row to expand into a card. */
function EndedRow(props) {
    const { s, onToggle } = props;
    const outcome = (0, view_ts_1.outcomeOf)(s);
    const attr = outcomeAttrOf(outcome);
    const clock = endClockOf(s.since);
    const clickable = onToggle !== undefined;
    return ((0, jsx_runtime_1.jsxs)("div", { className: `zxe-row zxe-r-${attr}`, role: clickable ? 'button' : undefined, tabIndex: clickable ? 0 : undefined, onClick: clickable ? onToggle : undefined, onKeyDown: clickable
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ')
                    onToggle();
            }
            : undefined, children: [(0, jsx_runtime_1.jsx)("span", { className: "zxe-ric", children: (0, jsx_runtime_1.jsx)(icons_tsx_1.StatusIcon, { k: outcomeIconOf(outcome), size: 15 }) }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-rl", children: outcome.label }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-rt", children: headTitleOf(s) ?? s.id }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-rrepo", children: repoNameOf(s.repo ?? s.cwd) }), clock !== null ? (0, jsx_runtime_1.jsx)("span", { className: "zxe-rat zxe-mono", children: clock }) : null] }));
}
};
__modules["client/pane/index.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PANE_DONE_LIMIT = void 0;
exports.Body = Body;
const jsx_runtime_1 = require("react/jsx-runtime");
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
const react_1 = require("react");
const view_ts_1 = require("./client/view.js");
const cards_tsx_1 = require("./client/pane/cards.js");
const icons_tsx_1 = require("./client/pane/icons.js");
/** The pane's cap on the "ended" count (CC mod is 5, the pane widens it to 20; SPEC user story 13). */
exports.PANE_DONE_LIMIT = 20;
/** Current time ticking every tickMs: the fuel for elapsed badges ("Running N min"). */
function useNow(tickMs) {
    const [now, setNow] = (0, react_1.useState)(() => Date.now());
    (0, react_1.useEffect)(() => {
        const timer = setInterval(() => {
            setNow(Date.now());
        }, tickMs);
        return () => {
            clearInterval(timer);
        };
    }, [tickMs]);
    return now;
}
const twoDigits = (n) => String(n).padStart(2, '0');
/** Live clock HH:MM:SS, ticking every second (an isolated widget so the whole pane need not re-render each second). */
function LiveClock() {
    const now = useNow(1000);
    const d = new Date(now);
    return ((0, jsx_runtime_1.jsxs)("span", { className: "zxe-mono", children: [twoDigits(d.getHours()), ":", twoDigits(d.getMinutes()), ":", twoDigits(d.getSeconds())] }));
}
/** Summary row: three section counts (click to scroll to the section) + live indicator (colored by
 * connection state, live with a pulse dot and clock) + data clock (the moment of the last data
 * change — compare it against the ticking local clock to see whether the data stream has stalled;
 * added while debugging on 2026-10-07). */
function SummaryRow(props) {
    const { counts, link, dataAt, onJump } = props;
    const chip = (key, cls, label, n) => ((0, jsx_runtime_1.jsxs)("button", { type: "button", className: `zxe-count ${cls}`, onClick: () => onJump(key), children: [(0, jsx_runtime_1.jsx)("span", { className: "zxe-dot" }), label, " ", (0, jsx_runtime_1.jsx)("b", { children: n })] }));
    const d = dataAt > 0 ? new Date(dataAt) : null;
    const dataClock = d
        ? `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}:${twoDigits(d.getSeconds())}`
        : '--:--:--';
    return ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-summary", children: [chip('todo', 'zxe-c-todo', 'Pending', counts.todo), chip('doing', 'zxe-c-doing', 'Running', counts.doing), chip('done', 'zxe-c-done', 'Ended', counts.done), (0, jsx_runtime_1.jsxs)("span", { className: "zxe-live", "data-link": link, title: '"Data" is the moment the last data arrived: if the gap to the second-ticking local clock on the right grows, the data stream has stalled', children: [(0, jsx_runtime_1.jsxs)("span", { className: "zxe-dclock", children: ["Data ", dataClock] }), (0, jsx_runtime_1.jsx)(icons_tsx_1.PulseIcon, { size: 12 }), (0, jsx_runtime_1.jsx)(LiveClock, {})] })] }));
}
/** Scope switch: this project / all projects (chip state held in Body); a side note with the current repo name or "showing all projects". */
function ScopeBar(props) {
    const { scope, scopeRepo, onChange } = props;
    const note = scope === 'all' ? 'Showing all projects' : scopeRepo !== null ? (0, cards_tsx_1.repoNameOf)(scopeRepo) : 'Current project not recognized, showing all';
    return ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-scopebar", children: [(0, jsx_runtime_1.jsxs)("span", { className: "zxe-seg", role: "group", "aria-label": "Display scope", children: [(0, jsx_runtime_1.jsx)("button", { type: "button", "aria-pressed": scope === 'proj', onClick: () => onChange('proj'), children: "This project" }), (0, jsx_runtime_1.jsx)("button", { type: "button", "aria-pressed": scope === 'all', onClick: () => onChange('all'), children: "All projects" })] }), (0, jsx_runtime_1.jsx)("span", { className: "zxe-scope-note", children: note })] }));
}
/** Section: sticky title (jump targets of the summary row counts) + count + content. */
function Section(props) {
    return ((0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsxs)("section", { className: "zxe-sechead", ref: props.innerRef, children: [props.title, " ", (0, jsx_runtime_1.jsx)("span", { className: "zxe-n", children: props.count })] }), props.isEmpty ? (0, jsx_runtime_1.jsx)("div", { className: "zxe-empty", children: props.empty }) : props.children] }));
}
/** Copy of the disconnected / start-failed banner: down uses the reason from the server, failed points at the execPath setting. */
function bannerOf(state) {
    if (state.link === 'down')
        return state.message ?? 'Live connection lost, reconnecting. Changes made before the reconnect completes are not backfilled.';
    if (state.link === 'failed')
        return state.message ?? 'watch process failed to start: check execPath in the plugin settings (the zcode-executor executable path).';
    return null;
}
/** Card selection for the todo section: pending renders PendingCard, stale renders StaleCard. */
function TodoCard(props) {
    return props.s.phase === 'stale' ? (0, jsx_runtime_1.jsx)(cards_tsx_1.StaleCard, { s: props.s, now: props.now }) : (0, jsx_runtime_1.jsx)(cards_tsx_1.PendingCard, { s: props.s, now: props.now });
}
/** The doing section: off-peak queued renders QueueCard, the rest renders RunningCard. */
function DoingCard(props) {
    return props.s.offpeakQueue !== undefined && props.s.offpeakQueue !== null ? ((0, jsx_runtime_1.jsx)(cards_tsx_1.QueueCard, { s: props.s, now: props.now })) : ((0, jsx_runtime_1.jsx)(cards_tsx_1.RunningCard, { s: props.s, now: props.now }));
}
/**
 * The pane Body. The other props members are injected by the slot framework (hooks/useSession
 * etc.); only the store is used here. The inject factory is provided by register-tab.ts as
 * { store }.
 * @param props - The store plus the slot framework's standard injections.
 */
function Body(props) {
    const { store } = props;
    // The third getServerSnapshot argument is only used when server rendering takes a snapshot
    // (scripts/preview.mjs's static preview goes down that path; without it react-dom/server
    // throws "Missing getServerSnapshot"); after client mount only the second argument is used and
    // behavior is unchanged — both are the same getState.
    const state = (0, react_1.useSyncExternalStore)(store.subscribe, store.getState, store.getState);
    // Elapsed badges tick once a minute; the clock's once-per-second tick lives in LiveClock
    const now = useNow(60_000);
    // Scope chip: this project (filtered by owning repo) / all projects (bypasses the filter and annotates the repo name)
    const [scope, setScope] = (0, react_1.useState)('proj');
    // Set of session ids expanded from ended rows: click a row to expand into a card (to see the reply), "Collapse" on the card folds it back into a row
    const [expandedEnded, setExpandedEnded] = (0, react_1.useState)(() => new Set());
    const toggleEnded = (id) => {
        setExpandedEnded((prev) => {
            const next = new Set(prev);
            if (next.has(id))
                next.delete(id);
            else
                next.add(id);
            return next;
        });
    };
    const sectionRefs = {
        todo: (0, react_1.useRef)(null),
        doing: (0, react_1.useRef)(null),
        done: (0, react_1.useRef)(null),
    };
    const jumpTo = (key) => {
        sectionRefs[key].current?.scrollIntoView();
    };
    const sessions = Object.values(state.table);
    // Filter only when the this-project chip is active and a filter repo was recognized; when the scope repo is null (unrecognized), show all and say so
    const repoActive = scope === 'proj' && state.scopeRepo !== null;
    const visible = repoActive ? (0, view_ts_1.filterByRepo)(sessions, state.scopeRepo) : sessions;
    const sections = (0, view_ts_1.sectionsOf)(visible, now, exports.PANE_DONE_LIMIT);
    const shownDone = sections.recent.length + sections.rows.length;
    const banner = bannerOf(state);
    const isEmptyPane = visible.length === 0;
    return ((0, jsx_runtime_1.jsxs)("div", { className: "zxe-pane", "data-scope": scope, "data-link": state.link, children: [(0, jsx_runtime_1.jsx)(SummaryRow, { counts: sections.counts, link: state.link, dataAt: state.dataAt, onJump: jumpTo }), (0, jsx_runtime_1.jsxs)("div", { className: "zxe-scroll", children: [(0, jsx_runtime_1.jsx)(ScopeBar, { scope: scope, scopeRepo: state.scopeRepo, onChange: setScope }), banner !== null ? (0, jsx_runtime_1.jsx)("div", { className: "zxe-banner", children: banner }) : null, isEmptyPane ? ((0, jsx_runtime_1.jsx)("div", { className: "zxe-empty", children: "No zcode sessions." })) : ((0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsx)(Section, { title: "Pending", count: String(sections.counts.todo), innerRef: (el) => {
                                    sectionRefs.todo.current = el;
                                }, isEmpty: sections.todo.length === 0, empty: "No pending turns.", children: (0, jsx_runtime_1.jsx)("div", { className: "zxe-cards", children: sections.todo.map((s) => ((0, jsx_runtime_1.jsx)(TodoCard, { s: s, now: now }, s.id))) }) }), (0, jsx_runtime_1.jsx)(Section, { title: "Running", count: String(sections.counts.doing), innerRef: (el) => {
                                    sectionRefs.doing.current = el;
                                }, isEmpty: sections.doing.length === 0, empty: "No running turns.", children: (0, jsx_runtime_1.jsx)("div", { className: "zxe-cards", children: sections.doing.map((s) => ((0, jsx_runtime_1.jsx)(DoingCard, { s: s, now: now }, s.id))) }) }), (0, jsx_runtime_1.jsx)(Section, { title: "Ended", count: shownDone > 0 ? `last ${shownDone}` : '0', innerRef: (el) => {
                                    sectionRefs.done.current = el;
                                }, isEmpty: shownDone === 0, empty: "No ended turns yet.", children: (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [sections.recent.length > 0 ? ((0, jsx_runtime_1.jsx)("div", { className: "zxe-cards", children: sections.recent.map((s) => ((0, jsx_runtime_1.jsx)(cards_tsx_1.RecentCard, { s: s, now: now }, s.id))) })) : null, sections.rows.length > 0 ? ((0, jsx_runtime_1.jsx)("div", { className: "zxe-rows", children: sections.rows.map((s) => expandedEnded.has(s.id) ? ((0, jsx_runtime_1.jsx)(cards_tsx_1.RecentCard, { s: s, now: now, onCollapse: () => toggleEnded(s.id) }, s.id)) : ((0, jsx_runtime_1.jsx)(cards_tsx_1.EndedRow, { s: s, now: now, onToggle: () => toggleEnded(s.id) }, s.id))) })) : null] }) })] }))] })] }));
}
};
__modules["client/tab-def.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TAB_GUIDE_ORDER = exports.TAB_DESCRIPTION = exports.TAB_TITLE = exports.TAB_KIND = exports.TAB_ID = void 0;
exports.tabDefinition = tabDefinition;
exports.missingServiceNote = missingServiceNote;
/** Implementation id of the right-sidebar tab (must be unique across registrations per the official requirement, prefixed with the package name); kind matches the id (pages open by kind). */
exports.TAB_ID = 'zcode-executor:tasks';
exports.TAB_KIND = 'zcode-executor:tasks';
/** The tab title and menu-entry copy. */
exports.TAB_TITLE = 'zcode tasks';
exports.TAB_DESCRIPTION = 'Live watch pane for local zcode-executor sessions';
/** Where the guide entry sits in the menu: after the host's own entries (the files/changes 10–30 band). */
exports.TAB_GUIDE_ORDER = 50;
/**
 * The tab type definition (pure data): page type (no patterns, opened by kind), extension band
 * highest priority. The guide entry's id must be unique within the provider per the official
 * requirement (required since DSH 0.1.6-alpha.2).
 * @param icon - The menu entry's glyph (the wiring layer supplies TabGlyph; tests may omit it, the entry falls back to the host's square placeholder).
 * @returns The definition ready to hand to sidebarRightTabs.register.
 */
function tabDefinition(icon) {
    return {
        id: exports.TAB_ID,
        kind: exports.TAB_KIND,
        priority: 'extension',
        title: () => exports.TAB_TITLE,
        guide: [
            {
                id: 'tasks',
                order: exports.TAB_GUIDE_ORDER,
                title: () => exports.TAB_TITLE,
                description: () => exports.TAB_DESCRIPTION,
                ...(icon === undefined ? {} : { icon }),
            },
        ],
    };
}
/**
 * The note line when registration has still not happened by the deadline: true (registered) gives
 * null, false gives one console note.
 * @param registered - Whether the sidebarRightTabs service completed registration before the deadline.
 * @returns The note text or null.
 */
function missingServiceNote(registered) {
    if (registered)
        return null;
    return '[dsh-zcode-executor] sidebarRightTabs service still absent when the deadline passed (host too old or still loading); the right-sidebar "zcode tasks" tab is not mounted';
}
};
__modules["client/register-tab.js"] = function (require, module, exports) {
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerTasksTab = registerTasksTab;
const index_tsx_1 = require("./client/pane/index.js");
const icons_tsx_1 = require("./client/pane/icons.js");
const tab_def_ts_1 = require("./client/tab-def.js");
/**
 * Register the right-sidebar tab and the body slot. On mount failure (e.g. the context is
 * already disposed during plugin reload) the type registration is rolled back too, leaving no
 * half-mounted state occupying the id (the same defensive measure as better-sidebar).
 * @param ctx - The client root context.
 * @param store - The pane data store, handed to Body as its business surface via the slot inject factory.
 */
function registerTasksTab(ctx, store) {
    let registered = false;
    ctx.inject(['sidebarRightTabs'], (inner) => {
        // inject has already waited for the service; the runtime value is still not bound by type
        // annotations, so verify the value before storing (the better-sidebar mirror approach)
        const tabs = inner.get('sidebarRightTabs');
        if (tabs === undefined)
            return;
        let disposeType;
        try {
            disposeType = tabs.register((0, tab_def_ts_1.tabDefinition)(icons_tsx_1.TabGlyph));
        }
        catch (error) {
            // A register throw only logs one console line and is not rethrown: cordis swallows
            // exceptions inside the fiber, so rethrowing equals failing silently; the flag is also
            // not flipped, matching the rollback defensive measure in slots.inject below
            console.error('[dsh-zcode-executor] sidebarRightTabs.register threw; the right-sidebar "zcode tasks" tab is not mounted', error);
            return;
        }
        registered = true;
        let disposeSlots = null;
        try {
            // Keyed slot: key = type id (stage two of the official two-stage registration); the
            // slots.inject effect lives inside this inject child fiber and is cascaded away on plugin
            // unload; the register business surface hands the store to Body.
            disposeSlots = inner.slots.inject('sidebar.right.pane.tab', () => inner.slots.register({
                name: 'sidebar.right.pane.tab',
                key: tab_def_ts_1.TAB_ID,
                inject: () => ({ store }),
            }, index_tsx_1.Body));
        }
        catch (error) {
            disposeType();
            throw error;
        }
        return () => {
            disposeSlots?.();
            disposeType();
        };
    });
    // Deadline note: skipped when registered was already flipped true before the deadline (the
    // service appeared and registered); the wording is "still absent" rather than "host does not
    // provide" — when a slow host supplies the service only after 10-15 seconds, this line is
    // just a snapshot at the deadline moment, not a version verdict
    const timer = setTimeout(() => {
        const note = (0, tab_def_ts_1.missingServiceNote)(registered);
        if (note !== null)
            console.info(note);
    }, 10_000);
    ctx.effect(() => () => {
        clearTimeout(timer);
    }, 'zcode-executor: sidebar right fallback note');
}
};
__modules["client/pane/styles.js"] = function (require, module, exports) {
"use strict";
// src/client/pane/styles.ts — the watch pane's entire stylesheet, a template-string CSS injected
// once by client/index.tsx's apply into <style data-plugin="dsh-zcode-executor"> (the same
// mechanism as zen-remote). Layout and colors were ported section by section against
// mockup/pane.html (the visual baseline confirmed by the user on 2026-10-06), with two
// systematic changes:
//   1. All class names get the zxe- prefix — the pane mounts inside the host page's DOM tree, so
//      the mockup's bare names like .pane/.card/.row would collide with host styles in both
//      directions;
//   2. Colors use only the official var(--dsw-alias-*) tokens (values provided by the host; the
//      names follow the list measured in the 2026-10-07 host app.asar — status colors are the
//      three-part state-*-primary form, no suffixed-free short names exist); the status-derived
//      colors --zxe-* are defined on the pane root class, all aliased to the status tokens with
//      literal fallbacks — dark/light themes follow automatically when the tokens flip under
//      body[data-ds-dark-theme], no second set of values needed (the values carried in the
//      mockup exist only so it can be opened standalone). The only values that leave the token
//      system are the rgba/white shadow tweaks the mockup also uses, copied as-is.
// Intentional differences from the mockup (three rounds of live-device feedback, 2026-10-07): the
// summary row does not go inside the scroll container (in the mockup it is sticky at the top of
// the scroll container) but becomes a fixed row in the flex column — the on-screen effect is the
// same (the summary stays at the top) and section headers can stick visibly at the top of their
// own scroll container (in the mockup both sticky layers sit at top:0, so section headers would
// be covered by the summary); horizontal padding 12 -> 14px (real devices felt cramped against
// the window edge); the muted gray label-dimmed was upgraded to label-tertiary throughout
// (dimmed lacks contrast on dark backgrounds); the icon chip's 6px square radius became a 50%
// circle (the square backing looked jarring on real devices).
// Icons have been uniformly self-drawn since 2026-10-07 (see the icons.tsx header note); the
// mockup remains the historical baseline and is no longer synced value by value.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PANE_CSS = void 0;
/** The pane stylesheet in full; mounted in one piece by apply, removed with the style tag on dispose. */
exports.PANE_CSS = `
.zxe-pane {
  /* Status colors: the host tokens' real names carry a -primary suffix (measured from the host
     app.asar on 2026-10-07: state-success-primary / warn-primary / error-primary / idle-primary /
     business-primary — the short names without a suffix do not exist; using one voids the whole
     declaration and the color falls back to black, which once produced an all-grayscale pane on
     a real device); the fallback literals come from the mockup palette, so a future host rename
     degrades to the fallback instead of smearing black */
  --zxe-ok: var(--dsw-alias-state-success-primary, #1a7f37);
  --zxe-warn: var(--dsw-alias-state-warn-primary, #9a6700);
  --zxe-err: var(--dsw-alias-state-error-primary, #cf222e);
  --zxe-dim: var(--dsw-alias-state-idle-primary, #6e7681);
  --zxe-acc: var(--dsw-alias-state-business-primary, #4f6ef7);
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font: 12.5px/1.55 -apple-system, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
}
.zxe-pane .zxe-mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 11.5px; }

/* ---- Scroll area: everything below the summary row ---- */
.zxe-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.zxe-scroll::-webkit-scrollbar { width: 8px; }
.zxe-scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l2); border-radius: 4px; }

/* ---- Summary row: three section counts + live indicator ---- */
.zxe-summary {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 16px 8px;
  flex-wrap: wrap; /* when the sidebar is narrow the counts and clock wrap as a whole instead of squeezing the chips flat (the root cause of vertically stacked text) */
  row-gap: 6px;
  background: var(--dsw-alias-bg-layer-1);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.zxe-count {
  display: inline-flex;
  flex: none; /* excluded from shrinking: shrinking would squeeze "Pending 1" into vertical text */
  white-space: nowrap;
  align-items: center;
  gap: 5px;
  padding: 1px 8px 1px 6px;
  border-radius: 999px;
  text-decoration: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.zxe-count b { font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.zxe-count .zxe-dot { width: 6px; height: 6px; border-radius: 50%; }
.zxe-count.zxe-c-todo .zxe-dot { background: var(--zxe-warn); }
.zxe-count.zxe-c-doing .zxe-dot { background: var(--zxe-ok); }
.zxe-count.zxe-c-done .zxe-dot { background: var(--zxe-dim); }
.zxe-count:hover { background: var(--dsw-alias-interactive-bg-hover); }
.zxe-live {
  margin-left: auto;
  display: inline-flex;
  flex: none;
  white-space: nowrap;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.zxe-live .zxe-mono { letter-spacing: .2px; }
.zxe-dclock { white-space: nowrap; }
.zxe-live[data-link="down"], .zxe-live[data-link="failed"] { color: var(--zxe-err); }

/* ---- Scope switch (this project / all projects) ---- */
.zxe-scopebar {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px 16px 0;
}
.zxe-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.zxe-seg button {
  border: 0;
  background: none;
  cursor: pointer;
  border-radius: 6px;
  padding: 2px 10px;
  font: inherit;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.zxe-seg button[aria-pressed="true"] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgba(0,0,0,.10);
  font-weight: 500;
}
.zxe-scope-note { font-size: 11px; color: var(--dsw-alias-label-tertiary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---- Disconnect / failure banner ---- */
.zxe-banner {
  display: none;
  margin: 8px 16px 0;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  color: var(--zxe-err);
  background: color-mix(in srgb, var(--zxe-err) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--zxe-err) 28%, transparent);
}
.zxe-pane[data-link="down"] .zxe-banner, .zxe-pane[data-link="failed"] .zxe-banner { display: block; }

/* ---- Section headers (sticky, stuck to the top of their own scroll area) ---- */
.zxe-sechead {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 14px 16px 6px;
  background: var(--dsw-alias-bg-layer-1);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-secondary);
}
.zxe-sechead .zxe-n { color: var(--dsw-alias-label-tertiary); font-weight: 400; }

/* ---- Empty state ---- */
.zxe-empty { padding: 10px 16px 14px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }

/* ---- Cards ---- */
.zxe-cards { padding: 8px 16px 4px; display: flex; flex-direction: column; gap: 8px; }
.zxe-card {
  --c: var(--zxe-dim);
  --tint: color-mix(in srgb, var(--c) 6%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--c);
  background: linear-gradient(90deg, var(--tint), transparent 42%), var(--dsw-alias-bg-layer-1);
  border-radius: 10px;
  padding: 9px 10px 9px 11px;
}
.zxe-card.zxe-k-pend  { --c: var(--zxe-warn); }
.zxe-card.zxe-k-stale { --c: var(--zxe-err); }
.zxe-card.zxe-k-run   { --c: var(--zxe-ok); }
.zxe-card.zxe-k-queue { --c: var(--zxe-acc); }
.zxe-card.zxe-k-recent { --c: var(--zxe-dim); }
.zxe-card.zxe-k-recent[data-outcome="done"]    { --c: var(--zxe-ok); }
.zxe-card.zxe-k-recent[data-outcome="timeout"] { --c: var(--zxe-warn); }
.zxe-card.zxe-k-recent[data-outcome="failed"]  { --c: var(--zxe-err); }
/* exited (no outcome record / unrecognized) gets no separate override: it falls back to the default dim of .zxe-k-recent above, matching the row-side zxe-r-exited */

.zxe-chead { display: flex; align-items: center; gap: 7px; min-width: 0; }
/* The icon backing was removed on 2026-10-07 per user feedback (neither square nor round wanted): only the 22px slot remains to align the icon, colored via --c */
.zxe-sticon {
  flex: none;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  color: var(--c);
}
.zxe-clabel { font-weight: 600; font-size: 12.5px; flex: none; white-space: nowrap; }
.zxe-ctitle { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-corner {
  margin-left: auto;
  flex: none;
  max-width: 46%;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  padding: 0 7px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.zxe-meta {
  margin-top: 3px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.zxe-repotag { display: none; }
.zxe-pane[data-scope="all"] .zxe-repotag { display: inline; }

/* Pending body: command/parameter code block */
.zxe-pend-body { margin-top: 7px; }
.zxe-pend-body pre {
  margin: 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--dsw-alias-label-secondary);
}
.zxe-reason { margin-top: 6px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.zxe-hint { margin-top: 6px; font-size: 11px; color: var(--dsw-alias-label-tertiary); }

/* Reply area (Markdown): at most 2 lines render flat as a whole (zxe-flat, mirroring CC mod's
   no-fold full display); beyond that the first two lines show collapsed by default and the
   "Expand reply" button reveals the full text. zxe-full is visible only in the expanded and flat
   states — hidden while folded (the button lives in the cards layer) */
.zxe-reply { margin-top: 8px; border-left: 2px solid color-mix(in srgb, var(--zxe-ok) 45%, transparent); padding-left: 9px; }
.zxe-reply .zxe-peek, .zxe-reply .zxe-full { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.zxe-reply .zxe-peek p { margin: 0 0 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-reply .zxe-peek p:last-child::after { content: " …"; color: var(--dsw-alias-label-tertiary); }
.zxe-reply .zxe-full { display: none; }
.zxe-reply.zxe-open .zxe-full, .zxe-reply.zxe-flat .zxe-full { display: block; }
.zxe-reply.zxe-open .zxe-peek { display: none; }
.zxe-reply .zxe-full p { margin: 0 0 6px; }
.zxe-reply .zxe-full ul, .zxe-reply .zxe-full ol { margin: 0 0 6px; padding-left: 18px; }
.zxe-reply .zxe-full li { margin: 2px 0; }
.zxe-reply code {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 4px;
  padding: 0 4px;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.zxe-reply pre {
  margin: 4px 0 6px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  overflow-x: auto;
  color: var(--dsw-alias-label-secondary);
}
.zxe-reply pre code { background: none; border: 0; padding: 0; }
.zxe-fold {
  margin-top: 4px;
  border: 0;
  background: none;
  cursor: pointer;
  padding: 1px 0;
  font: inherit;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.zxe-fold:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; }
.zxe-fold:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: 1px; border-radius: 4px; }

/* Tool rows */
.zxe-tools { margin-top: 7px; display: flex; flex-direction: column; gap: 2px; }
.zxe-tool { display: flex; gap: 7px; align-items: baseline; min-width: 0; font-size: 11.5px; }
.zxe-tool .zxe-g { flex: none; width: 14px; text-align: center; font-weight: 700; }
.zxe-tool .zxe-tn { flex: none; font-weight: 600; }
.zxe-tool .zxe-ts { flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-tool.zxe-active .zxe-g, .zxe-tool.zxe-active .zxe-tn { color: var(--zxe-ok); }
.zxe-tool.zxe-ok .zxe-g { color: var(--dsw-alias-label-tertiary); }
.zxe-tool.zxe-ok .zxe-tn { color: var(--dsw-alias-label-secondary); }
.zxe-tool.zxe-bad .zxe-g, .zxe-tool.zxe-bad .zxe-tn { color: var(--zxe-err); }
.zxe-tool.zxe-active .zxe-ts { color: var(--dsw-alias-label-secondary); }

/* Ended: one row each; click a row to expand into a card (to see the reply), the card carries "Collapse" to fold back */
.zxe-rows { padding: 4px 16px 14px; display: flex; flex-direction: column; }
.zxe-rows .zxe-card { margin: 6px 0; }
.zxe-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 4px;
  border-radius: 6px;
  cursor: pointer;
  border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 60%, transparent);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.zxe-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.zxe-row:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -2px; }
.zxe-row:last-child { border-bottom: 0; }
.zxe-row .zxe-ric { flex: none; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; }
.zxe-row .zxe-rl { flex: none; width: 52px; font-weight: 600; font-size: 11.5px; }
.zxe-row .zxe-rt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.zxe-row .zxe-rrepo { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); display: none; }
.zxe-pane[data-scope="all"] .zxe-row .zxe-rrepo { display: inline; }
.zxe-row .zxe-rat { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
.zxe-row.zxe-r-done .zxe-ric, .zxe-row.zxe-r-done .zxe-rl { color: var(--zxe-ok); }
.zxe-row.zxe-r-timeout .zxe-ric, .zxe-row.zxe-r-timeout .zxe-rl { color: var(--zxe-warn); }
.zxe-row.zxe-r-failed .zxe-ric, .zxe-row.zxe-r-failed .zxe-rl { color: var(--zxe-err); }
.zxe-row.zxe-r-cancel .zxe-ric, .zxe-row.zxe-r-cancel .zxe-rl,
.zxe-row.zxe-r-idle .zxe-ric, .zxe-row.zxe-r-idle .zxe-rl,
.zxe-row.zxe-r-exited .zxe-ric, .zxe-row.zxe-r-exited .zxe-rl { color: var(--zxe-dim); }

/* ---- Icon family ---- */
.zxe-icon { display: block; }

/* Dynamic icon: running pulse (breathing dot + expanding ring, green) */
.zxe-apulse .zxe-p-dot { animation: zxe-breathe 1.6s ease-in-out infinite; }
.zxe-apulse .zxe-p-ring { transform-origin: 10px 10px; animation: zxe-ring 1.6s ease-out infinite; }
@keyframes zxe-breathe { 0%, 100% { opacity: 1; } 50% { opacity: .6; } }
@keyframes zxe-ring { 0% { transform: scale(1); opacity: .5; } 75%, 100% { transform: scale(2.05); opacity: 0; } }
/* Dynamic icon: off-peak queue (constant-speed spinner arc, blue) */
.zxe-aqueue .zxe-q-arc { transform-origin: 10px 10px; animation: zxe-spin 1.4s linear infinite; }
@keyframes zxe-spin { to { transform: rotate(360deg); } }
.zxe-apulse .zxe-p-ring { fill: none; stroke: var(--zxe-ok); stroke-width: 1.6; }
.zxe-apulse .zxe-p-dot { fill: var(--zxe-ok); stroke: none; }
.zxe-aqueue circle { fill: none; stroke-width: 2; }
.zxe-aqueue .zxe-q-track { stroke: color-mix(in srgb, var(--zxe-acc) 25%, transparent); }
.zxe-aqueue .zxe-q-arc { stroke: var(--zxe-acc); stroke-linecap: round; }
@media (prefers-reduced-motion: reduce) {
  .zxe-apulse .zxe-p-dot, .zxe-apulse .zxe-p-ring, .zxe-aqueue .zxe-q-arc { animation: none; }
}
`;
};
__modules["client/index.js"] = function (require, module, exports) {
"use strict";
/**
 * dsh-zcode-executor, the browser half.
 *
 * Four things happen in apply (all lifecycles hang off this fiber and are cleared by cascade on
 * plugin unload):
 * 1. Styles: the template-string CSS is injected once into <style data-plugin="dsh-zcode-executor"> (same as zen-remote);
 * 2. Data: createSnapshotStore (baseUrl is the same-origin root, route constants aligned with store.ts) and start it;
 * 3. Scope and side: subscribe to ctx.sessions.list / ctx.workspaces.list and derive the current
 *    main session id and cwd — the id goes to store.setSession (a side change reopens the stream
 *    inside the store: remote sessions' fetches carry `?sessionId=` which the zen-remote plugin
 *    bridge reroutes to the main server; local/no session omits it); the repo route resolves by
 *    sessionId when a main session exists (the server uses that session's cwd to decide the
 *    repo), and falls back to the workspace path `?cwd=` when there is no main session —
 *    on failure or a null repo the scope is null = show all and note it in the pane;
 * 4. Right sidebar: registerTasksTab mounts the official "zcode tasks" tab (register-tab.ts,
 *    including the old-host fallback).
 * The pane watches only and never answers: this half registers no approve/deny/answer controls
 * (a hard boundary from AGENTS.md).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.inject = exports.name = void 0;
exports.apply = apply;
const store_ts_1 = require("./client/store.js");
const session_cwd_ts_1 = require("./client/session-cwd.js");
const register_tab_ts_1 = require("./client/register-tab.js");
const styles_ts_1 = require("./client/pane/styles.js");
/** Client-half plugin name (same-named package identifier as the host half, per in-house plugin convention). */
exports.name = 'dsh-zcode-executor';
/** Required client services: slots mounts the slot; sessions/workspaces derive the current project's filter repo. */
exports.inject = ['slots', 'sessions', 'workspaces'];
/** Same-origin root: route constants are all hardcoded with a leading slash (duplicated in store.ts and src/routes.ts; tests guard against drift). */
const BASE_URL = '';
/**
 * The repo-swap action when "the current project" changes: call the repo route to resolve the
 * owning repo into the store. When a main session exists, resolve via
 * `?sessionId=<main session id>` (the server uses that session's cwd to decide the repo; remote
 * sessions are forwarded to the main server by the plugin bridge, local session ids reach the
 * local routes as-is); without a main session, fall back to the workspace path `?cwd=`.
 * On resolution failure / not a git repo (repo null) / neither present, scopeRepo is set to
 * null and the pane shows all with a note (the other side of SPEC user story 14).
 * @param isCurrent - Generation guard: after dispose or a session switch, an older response must not roll the new scope back.
 */
async function routeScopeRepo(store, target, isCurrent) {
    if (target === null) {
        if (isCurrent())
            store.setScopeRepo(null);
        return;
    }
    const query = 'sessionId' in target
        ? `sessionId=${encodeURIComponent(target.sessionId)}`
        : `cwd=${encodeURIComponent(target.cwd)}`;
    try {
        const res = await fetch(`${BASE_URL}${store_ts_1.REPO_PATH}?${query}`);
        if ((0, store_ts_1.isUnbridgedResponse)(res)) {
            // Unbridged: the pane banner already carries the reason copy (synthesized on the store
            // side); the unresolvable repo is the other half of the same story, so no extra
            // "resolution failed" warn is logged to duplicate the report; scope falls through the
            // failure path to "show all".
            if (isCurrent())
                store.setScopeRepo(null);
            return;
        }
        if (!res.ok)
            throw new Error(`repo HTTP ${res.status}`);
        const body = (await res.json());
        if (!isCurrent())
            return;
        store.setScopeRepo(typeof body.repo === 'string' && body.repo !== '' ? body.repo : null);
    }
    catch (error) {
        if (!isCurrent())
            return;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[zcode-executor] failed to resolve the current project's repo; the pane shows all: ${message}`);
        store.setScopeRepo(null);
    }
}
/**
 * Browser-half entry point. ctx.slots is provided by the renderer, and ctx.sessions /
 * ctx.workspaces by the host controllers (types come from the two controller packages' /client
 * declarations, type-only imports at the end of the file).
 * @param ctx - The client root context.
 */
function apply(ctx) {
    // Build number: for live debugging (the host module cache serves a stale bundle per app
    // session; two rounds of stumbling over this on 2026-10-07) — in the devtools Console one can
    // see at a glance which version is running; change markers live in git/build time, format
    // YYYYMMDD-HHMM.
    console.info('[zcode-executor] pane build 20261128-0535 (targets DSH 0.2.3-alpha.3 / React 19)');
    // Pane data store: one per plugin activation; start/stop follow the fiber and state is not
    // cleared (after a reload the pane keeps the old data until the stream reconnects, and the
    // first reconnect round aligns against the baseline — reducer semantics). The side switch's
    // clear-and-reopen lives in store.setSession.
    const store = (0, store_ts_1.createSnapshotStore)({ baseUrl: BASE_URL });
    ctx.effect(() => {
        store.start();
        return () => {
            store.stop();
        };
    }, 'zcode-executor: snapshot store');
    // Styles: injected once at apply (same as zen-remote); removed with the style tag on dispose.
    ctx.effect(() => {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-zcode-executor';
        tag.textContent = styles_ts_1.PANE_CSS;
        document.head.appendChild(tag);
        return () => {
            tag.remove();
        };
    }, 'zcode-executor: pane styles');
    // Current project -> data side and filter repo: both directories are observable, and any
    // change re-derives. When the main session id changes, store.setSession (a side change reopens
    // the stream; the same side only swaps the parameter); the change-detection key for repo is
    // "the main session id, or the workspace path when there is no main session" — the repo route
    // has an in-process cache, but this guards against duplicate requests on the client side.
    ctx.effect(() => {
        let lastKey = null;
        let routed = false; // even when the key is null the first round must still settle the scope to "show all"
        let sequence = 0; // generation number of in-flight requests: after dispose or a session switch, an older response must not roll the new scope back
        const rederive = () => {
            // Pass arguments directly (no intermediate variables): the rows' host type lines up with SessionRowLike via contextual inference at the parameter position
            const sessionId = (0, session_cwd_ts_1.mainSessionIdOf)(Object.values(ctx.sessions.list.getSnapshot().byId));
            // Side detection and reopening live inside the store (they do not interfere with this effect's repo generations)
            store.setSession(sessionId);
            // The repo target: with a main session the sessionId branch (the server decides the repo
            // by the session's cwd); without one, fall back to the existing workspace path cwd branch.
            // The change-detection key follows the same logic: main session id first, workspace path
            // when there is no main session.
            const workspaceCwd = sessionId !== null ? null : (0, session_cwd_ts_1.pickWorkspacePath)(ctx.workspaces.list.getSnapshot().items);
            const target = sessionId !== null ? { sessionId } : workspaceCwd !== null ? { cwd: workspaceCwd } : null;
            const key = sessionId ?? workspaceCwd;
            if (routed && key === lastKey)
                return; // no change means no re-route, and in-flight requests are not invalidated either
            const mine = ++sequence;
            lastKey = key;
            routed = true;
            void routeScopeRepo(store, target, () => mine === sequence);
        };
        const unsubscribeSessions = ctx.sessions.list.subscribe(rederive);
        const unsubscribeWorkspaces = ctx.workspaces.list.subscribe(rederive);
        rederive();
        return () => {
            sequence++; // invalidate in-flight routeScopeRepo responses
            unsubscribeSessions();
            unsubscribeWorkspaces();
        };
    }, 'zcode-executor: scope repo');
    // The official right-sidebar "zcode tasks" tab (two-stage registration + the old-host fallback
    // note; see register-tab.ts).
    (0, register_tab_ts_1.registerTasksTab)(ctx, store);
}
};
var __cache = {};
function __localRequire(id) {
  if (id.charCodeAt(0) !== 46) return require(id);
  id = id.slice(2);
  var cached = __cache[id];
  if (cached) return cached.exports;
  var module = { exports: {} };
  __cache[id] = module;
  __modules[id](__localRequire, module, module.exports);
  return module.exports;
}
var module = { exports: {} };
__modules["client/index.js"](__localRequire, module, module.exports);
return module.exports; } });
