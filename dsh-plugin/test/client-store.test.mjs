// Tests for src/client/store.ts: a node:http stub server (the stream endpoint can emit lines / cut off mid-stream / reject connections,
// the snapshot endpoint serves fixed JSON), all timers injected as small values (pollMs=20 / retryMs=30).
// Assertions only look at external behavior — feed lines / cut the stream → store state comes out; no real DSH touched, no sessions created, no tokens spent.
// routes.ts is imported too only for the route-constant anti-drift assertions (the node test environment may import node:*, the client may not).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSnapshotStore, STREAM_PATH, SNAPSHOT_PATH, REPO_PATH, unbridgedMessageOf } from '../src/client/store.ts';
import { STREAM_ROUTE, SNAPSHOT_ROUTE, REPO_ROUTE } from '../src/routes.ts';

const POLL_MS = 20;
const RETRY_MS = 30;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await sleep(4);
  }
}

/** Handle for one stream connection: send emits one NDJSON line, cut kills the connection mid-stream (res.destroy). */

/**
 * Stub server. onStream(ctx, url) is called once per stream connection (ctx is stored in ctxs so tests can push lines later,
 * and removed when the connection closes; url is the full request URL, used by the PB-6 sessionId parameter assertions); snapshot() computes
 * { status, headers?, body } fresh for each polling request. Returns baseUrl, the hit counters hits (stream/snapshot),
 * the live connections ctxs, the URL ledgers urls for both request kinds, and close().
 */
async function startStub({ onStream, snapshot }) {
  const hits = { stream: 0, snapshot: 0 };
  const urls = { stream: [], snapshot: [] };
  const ctxs = [];
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://stub');
    if (pathname === '/zcode-executor/stream') {
      hits.stream += 1;
      urls.stream.push(req.url);
      // The 200 head is written lazily at the first data line: rejectUnbridged must answer 503, and writing the head earlier would hit ERR_HTTP_HEADERS_SENT
      let headed = false;
      const ensureHead = () => {
        if (!headed && !res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          headed = true;
        }
      };
      const ctx = {
        send: (line) => {
          ensureHead();
          res.write(`${JSON.stringify(line)}\n`);
        },
        // Write verbatim, bypassing JSON.stringify: to test a half line across chunks (string or UTF-8 byte block)
        sendRaw: (chunk) => {
          ensureHead();
          res.write(chunk);
        },
        cut: () => res.destroy(),
        // PB-6: the child client's interception layer answers "unbridged" (503 + x-zen-remote: unbridged + a reason body)
        rejectUnbridged: (reason) => {
          res.writeHead(503, { 'Content-Type': 'application/json', 'x-zen-remote': 'unbridged' });
          res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-unbridged', reason, plugin: 'dsh-zcode-executor' } }));
        },
      };
      ctxs.push(ctx);
      res.on('close', () => {
        const at = ctxs.indexOf(ctx);
        if (at !== -1) ctxs.splice(at, 1);
      });
      onStream(ctx, req.url);
      return;
    }
    if (pathname === '/zcode-executor/snapshot') {
      hits.snapshot += 1;
      urls.snapshot.push(req.url);
      // snapshot() may return a Promise (tests hold the response to control timing) or return synchronously; normalize through then
      void Promise.resolve(snapshot()).then(({ status, headers, body }) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    hits,
    urls,
    ctxs,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The equivalent shape of the route's connection replay: connection live + hello + table + synced (same as the stream handler in src/routes.ts). */
const replay = (...sessions) => (ctx) => {
  ctx.send({ type: 'connection', link: 'live', message: null });
  ctx.send({ type: 'hello', repo: null });
  for (const session of sessions) ctx.send({ type: 'session', session });
  ctx.send({ type: 'synced' });
};

const liveSnapshot = (table) => () => ({ status: 200, body: { link: 'live', message: null, synced: true, table } });

test('full stream pipeline: connection/hello/session/synced enter state line by line, with later session/removed updates following', async () => {
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    const seen = [];
    const unsubscribe = store.subscribe(() => seen.push(store.getState()));
    store.start();
    await waitFor(() => store.getState().synced && store.getState().table.a, 'first sync round');
    const same = store.getState();
    assert.equal(same.link, 'live');
    assert.equal(same.table.a.phase, 'running');
    assert.equal(store.getState(), same); // useSyncExternalStore: same reference while unchanged
    assert.ok(seen.length > 0);

    stub.ctxs[0].send({ type: 'session', session: { id: 'a', repo: '/r', phase: 'idle', lastOutcome: 'done' } });
    await waitFor(() => store.getState().table.a?.phase === 'idle', 'session update');
    stub.ctxs[0].send({ type: 'removed', id: 'a' });
    await waitFor(() => store.getState().table.a === undefined, 'removed deletes the row');

    assert.deepEqual(stub.hits.snapshot, 0); // never polls while the stream is healthy

    unsubscribe();
    const calls = seen.length;
    stub.ctxs[0].send({ type: 'session', session: { id: 'b', repo: '/r', phase: 'running' } });
    await waitFor(() => store.getState().table.b !== undefined, 'state still advances after unsubscribing');
    assert.equal(seen.length, calls); // no more notifications after unsubscribing
  } finally {
    store.stop();
    await stub.close();
  }
});

test('one line of JSON arriving as two writes: a half line across chunks is parsed as usual once reassembled', async () => {
  const stub = await startStub({
    onStream: (ctx) => {
      ctx.send({ type: 'connection', link: 'live', message: null });
      ctx.send({ type: 'hello', repo: null });
      void (async () => {
        const line = `${JSON.stringify({ type: 'session', session: { id: 'a', repo: '/r', phase: 'running' } })}\n`;
        const at = Math.floor(line.length / 2); // split point in the middle of the line (all ASCII, so splitting by character is splitting by byte)
        ctx.sendRaw(line.slice(0, at));
        await sleep(10); // separate the two writes so the client receives two independent chunks (same as stub-watch.mjs)
        ctx.sendRaw(line.slice(at));
        ctx.send({ type: 'synced' });
      })();
    },
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced && store.getState().table.a, 'the split-in-half line is reassembled and parsed into the table');
    assert.equal(store.getState().table.a.phase, 'running');
  } finally {
    store.stop();
    await stub.close();
  }
});

test('a line containing Chinese split mid-character at UTF-8 byte boundaries: multi-byte characters across chunk edges survive (mirrors the matching case in the server-side watch-process)', async () => {
  // the split point lands inside the three UTF-8 bytes of the session id's first character: 1 byte arrives first, then the remaining 2
  const splitAt = Buffer.byteLength('{"type":"session","session":{"id":"', 'utf8') + 1;
  const stub = await startStub({
    onStream: (ctx) => {
      ctx.send({ type: 'connection', link: 'live', message: null });
      ctx.send({ type: 'hello', repo: null });
      void (async () => {
        // CJK data (C): the session id has to be multibyte so the split lands inside one of its characters
        const line = Buffer.from(
          `${JSON.stringify({ type: 'session', session: { id: '中文会话', phase: 'running' } })}\n`,
          'utf8',
        );
        ctx.sendRaw(line.subarray(0, splitAt));
        await sleep(10);
        ctx.sendRaw(line.subarray(splitAt));
        ctx.send({ type: 'synced' });
      })();
    },
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    // CJK data (C): the half-split multibyte id must come back intact
    await waitFor(() => store.getState().synced && store.getState().table['中文会话'], 'the half-split Chinese line still parses into the table');
    assert.equal(store.getState().table['中文会话'].phase, 'running'); // not mojibake; enters the table as usual
    assert.ok(!JSON.stringify(store.getState()).includes('\uFFFD')); // no replacement character U+FFFD anywhere in the state
  } finally {
    store.stop();
    await stub.close();
  }
});

test('a connection line drives connection state: both failed and message enter state', async () => {
  const stub = await startStub({
    onStream: (ctx) => {
      ctx.send({ type: 'connection', link: 'failed', message: 'Failed to start watch: ENOENT' });
    },
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().link === 'failed', 'failed enters state');
    assert.equal(store.getState().message, 'Failed to start watch: ENOENT');
  } finally {
    store.stop();
    await stub.close();
  }
});

test('a connection line with an invalid link: zero side effects for the whole line (message is not updated either)', async () => {
  const stub = await startStub({
    onStream: (ctx) => {
      ctx.send({ type: 'connection', link: 'live', message: null });
      ctx.send({ type: 'connection', link: 'unknown-state', message: 'what a bad line wanted to write' });
    },
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().link === 'live', 'the valid line still enters state');
    await sleep(POLL_MS * 2); // give the bad line's handling time to run
    assert.equal(store.getState().link, 'live'); // link was not led astray
    assert.equal(store.getState().message, null); // the bad line's message was not stored
  } finally {
    store.stop();
    await stub.close();
  }
});

test('stream drop degrades to polling while state still advances (visible via snapshot), and polling stops once the stream recovers', async () => {
  let connections = 0;
  let liveCtx = null;
  const stub = await startStub({
    onStream: (ctx) => {
      connections += 1;
      if (connections === 1) {
        replay({ id: 'a', repo: '/r', phase: 'running' })(ctx);
        ctx.cut(); // cut mid-stream after the first replay
        return;
      }
      liveCtx = ctx;
      replay({ id: 'c', repo: '/r', phase: 'running' })(ctx); // healthy replay after reconnect
    },
    snapshot: liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'idle' }, b: { id: 'b', repo: '/r', phase: 'running' } }),
  });
  // this case deliberately enlarges retryMs: degraded polling must get through several rounds to observe "polling advances, stops after recovery"
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: 120, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().table.b, 'after the stream drops, polling gets snapshot\'s b');
    assert.equal(store.getState().synced, true); // snapshot feeding takes the reducer-equivalent path
    await waitFor(() => stub.hits.snapshot >= 2, 'indeed polling at cadence');
    await waitFor(() => store.getState().table.c, 'the stream recovers and replays c');
    assert.ok(stub.hits.snapshot >= 2);
    const frozen = stub.hits.snapshot;
    liveCtx.send({ type: 'session', session: { id: 'c', repo: '/r', phase: 'idle' } });
    await waitFor(() => store.getState().table.c?.phase === 'idle', 'the recovered stream\'s update enters state');
    await sleep(POLL_MS * 4);
    assert.equal(stub.hits.snapshot, frozen); // polling stops after the stream recovers (the safety net is off in this case)
  } finally {
    store.stop();
    await stub.close();
  }
});

test('safety-net polling: the stream is connected but stops emitting lines (host buffering shape), and low-frequency snapshot brings mid-stream output in', async () => {
  // 2026-10-07 real-device shape: the stream's fetch is fine and the first replay arrives, but mid-stream incremental lines seem to be held by the transport — the stream
  // is not down (link stays live, degraded polling never starts) and the pane just freezes. The safety net also pulls snapshot per safetyPollMs while the stream is alive:
  // when the stream is healthy it matches the server and is effectively a no-op; when buffered it guarantees state arrives within the interval.
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running', replyMarkdown: '' }),
    snapshot: liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'running', replyMarkdown: 'First paragraph of the mid-stream output.' } }),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: POLL_MS });
  try {
    store.start();
    await waitFor(() => store.getState().synced, 'first sync round');
    assert.equal(store.getState().table.a?.replyMarkdown, '');
    // the stream stays connected but sends no lines (simulated buffering): the safety net brings the mid-stream reply from snapshot in
    await waitFor(() => store.getState().table.a?.replyMarkdown === 'First paragraph of the mid-stream output.', 'the safety-net poll brings the mid-stream reply in');
    assert.equal(store.getState().link, 'live'); // the stream never dropped, so no down
    assert.ok(stub.hits.snapshot >= 1);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('an in-flight polling response is discarded once the stream recovers: a late stale full table must not roll back newer state already delivered on the stream', async () => {
  let streamAttempts = 0;
  let snapshotCalls = 0;
  let release = null; // release the held first-round snapshot response
  const staleSnapshot = {
    status: 200,
    body: { link: 'live', message: null, synced: true, table: { a: { id: 'a', repo: '/r', phase: 'running' } } },
  };
  const stub = await startStub({
    onStream: (ctx) => {
      streamAttempts += 1;
      if (streamAttempts === 1) {
        replay({ id: 'a', repo: '/r', phase: 'running' })(ctx);
        setTimeout(() => ctx.cut(), 10); // let the replay reach the client first, then cut, entering polling fallback
        return;
      }
      replay({ id: 'b', repo: '/r', phase: 'idle' })(ctx); // healthy replay after recovery: the new table only has b
    },
    snapshot: () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) {
        return new Promise((resolve) => { release = () => resolve(staleSnapshot); }); // deliberately hold the first round
      }
      return { status: 503, body: {} };
    },
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().table.a, 'the stream\'s first-round a enters the table');
    await waitFor(() => stub.hits.snapshot >= 1 && release !== null, 'stream dropped into polling, first response held in flight');
    await waitFor(() => store.getState().table.b && store.getState().synced, 'stream recovered and replayed the new table (polling response still in flight)');
    const frozen = store.getState();
    assert.equal(frozen.table.a, undefined); // a is not in the recovered new table

    release(); // release now: the late stale full table (only a in it)
    await sleep(POLL_MS * 3); // give the discard path time to finish; if the guard broke, the stale table would swap state here
    assert.equal(store.getState(), frozen); // the table does not roll back: not even the reference changed (in-flight response discarded)
    assert.equal(store.getState().table.b.phase, 'idle');
    assert.equal(store.getState().table.a, undefined);
    assert.equal(store.getState().synced, true);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('snapshot replay replaces the whole table: rows that existed during the stream era are removed when absent from the snapshot table (the equivalent path of removed semantics)', async () => {
  const stub = await startStub({
    onStream: (ctx) => {
      if (stub.hits.stream > 1) { ctx.cut(); return; } // later reconnects stay empty: a must not come back and flip the table
      ctx.send({ type: 'connection', link: 'live', message: null });
      ctx.send({ type: 'hello', repo: null });
      ctx.send({ type: 'session', session: { id: 'a', repo: '/r', phase: 'running' } });
      ctx.send({ type: 'synced' });
      setTimeout(() => ctx.cut(), 10); // let the first sync reach the client first, then cut, entering polling fallback
    },
    snapshot: liveSnapshot({ b: { id: 'b', repo: '/r', phase: 'idle' } }), // the full table only has b: a already ended
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  let sawA = false;
  const unsubscribe = store.subscribe(() => { if (store.getState().table.a) sawA = true; }); // sampling can miss the short-lived state; subscribe sees every change
  try {
    store.start();
    await waitFor(() => sawA, 'a from the stream era entered the table');
    await waitFor(
      () => store.getState().synced && store.getState().table.b && !store.getState().table.a,
      'snapshot replacement: a removed, b enters the table',
    );
    assert.deepEqual(Object.keys(store.getState().table), ['b']);
    assert.equal(store.getState().synced, true);
  } finally {
    unsubscribe();
    store.stop();
    await stub.close();
  }
});

test('the stream keeps refusing connections: polling alone drives the whole pipeline; when snapshot is unreachable too, down is synthesized, and polling brings recovery back', async () => {
  let snap = liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'running' } })();
  const stub = await startStub({
    onStream: (ctx) => ctx.cut(),
    snapshot: () => snap,
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced && store.getState().table.a, 'polling alone completes the hello+table+synced equivalent path');
    assert.equal(store.getState().link, 'live');

    snap = { status: 503, body: { ok: false } };
    await waitFor(() => store.getState().link === 'down', 'snapshot unreachable synthesizes down');
    assert.equal(store.getState().synced, false); // reducer semantics: down returns to unsynced
    assert.ok(store.getState().table.a); // old table kept

    snap = liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'idle' } })();
    await waitFor(() => store.getState().synced && store.getState().link === 'live', 'after recovery polling brings sync back');
    assert.equal(store.getState().table.a.phase, 'idle');
  } finally {
    store.stop();
    await stub.close();
  }
});

test('setScopeRepo: only changes scopeRepo in state, triggers no fetching', async () => {
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced, 'synced');
    const hits = { ...stub.hits };
    store.setScopeRepo('/r');
    assert.equal(store.getState().scopeRepo, '/r');
    store.setScopeRepo(null);
    assert.equal(store.getState().scopeRepo, null);
    await sleep(POLL_MS * 4 + RETRY_MS * 2);
    assert.deepEqual(stub.hits, hits); // no reconnect, no polling: filtering is the consumer's job, the store only stores
  } finally {
    store.stop();
    await stub.close();
  }
});

test('stop: cuts the stream connection, stops timers, requests and state freeze; start reconnects from scratch', async () => {
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced, 'first sync round');
    store.stop();
    await waitFor(() => stub.ctxs.length === 0, 'the stub-side stream connection was closed (AbortController works)');
    const hitsAtStop = { ...stub.hits };
    const stateAtStop = store.getState();
    await sleep(RETRY_MS * 3 + POLL_MS * 5);
    assert.deepEqual(stub.hits, hitsAtStop); // no reconnect, no polling: no leftover timers
    assert.equal(store.getState(), stateAtStop); // state frozen (reference unchanged)

    store.start();
    store.start(); // a repeated start does not connect again
    await waitFor(() => stub.hits.stream === hitsAtStop.stream + 1, 'reconnects the stream from scratch once');
    stub.ctxs.at(-1).send({ type: 'session', session: { id: 'z', repo: '/r', phase: 'running' } });
    await waitFor(() => store.getState().table.z, 'the row after restart enters state');
  } finally {
    store.stop();
    await stub.close();
  }
});

test('stop also stops in the polling state: polling and stream retries are both cleaned up', async () => {
  const stub = await startStub({
    onStream: (ctx) => ctx.cut(),
    snapshot: liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'running' } }),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => stub.hits.snapshot >= 1, 'entered polling');
    store.stop();
    const hitsAtStop = { ...stub.hits };
    const stateAtStop = store.getState();
    await sleep(RETRY_MS * 3 + POLL_MS * 5);
    assert.deepEqual(stub.hits, hitsAtStop); // both the polling and retry timers are gone
    assert.equal(store.getState(), stateAtStop);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('createSnapshotStore: non-positive pollMs / retryMs / firstResponseMs throw a clear error at construction', () => {
  assert.throws(() => createSnapshotStore({ baseUrl: '', pollMs: 0 }), /pollMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', pollMs: -20 }), /pollMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', retryMs: 0 }), /retryMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', retryMs: Number.NaN }), /retryMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', firstResponseMs: 0 }), /firstResponseMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', firstResponseMs: -1 }), /firstResponseMs/);
});

test('route constants duplicated in two places do not drift: each store PATH equals its routes.ts ROUTE', () => {
  assert.equal(STREAM_PATH, STREAM_ROUTE);
  assert.equal(SNAPSHOT_PATH, SNAPSHOT_ROUTE);
  assert.equal(REPO_PATH, REPO_ROUTE);
});

test('stream accepts TCP but never answers: the first-response timeout degrades to polling as a connection failure, and polling stops once the retried stream recovers', async () => {
  // T4 handover ⑤: the server writes no response headers after accept, so fetch hangs forever — before the fix the stream would hang forever and
  // polling would never start. The stub answers nothing on the first round; inject a 40ms first-response timeout.
  // retryMs is deliberately enlarged: polling must get through one visible round first, to observe "the hung stream no longer blocks the fallback".
  let attempts = 0;
  let liveCtx = null;
  const stub = await startStub({
    onStream: (ctx) => {
      attempts += 1;
      if (attempts === 1) return; // accept the connection and write nothing: the client's fetch hangs (the target)
      liveCtx = ctx;
      replay({ id: 'a', repo: '/r', phase: 'running' })(ctx); // the retried stream: healthy replay
    },
    snapshot: liveSnapshot({ s: { id: 's', repo: '/r', phase: 'running' } }),
  });
  const store = createSnapshotStore({
    baseUrl: stub.baseUrl,
    pollMs: POLL_MS,
    retryMs: 120,
    firstResponseMs: 40,
  });
  try {
    store.start();
    await waitFor(() => stub.hits.snapshot >= 1, 'the stream is still hanging, the timeout already started the polling fallback');
    await waitFor(() => store.getState().table.s, 'polling gets the full table (the hung stream no longer blocks the fallback)');
    await waitFor(() => store.getState().table.a, 'the retried stream recovers and replays (a retry really happened)');
    const frozen = stub.hits.snapshot;
    liveCtx.send({ type: 'session', session: { id: 'a', repo: '/r', phase: 'idle' } });
    await waitFor(() => store.getState().table.a?.phase === 'idle', 'the recovered stream\'s update enters state');
    await sleep(POLL_MS * 4);
    assert.equal(stub.hits.snapshot, frozen); // polling stops after the stream recovers
  } finally {
    store.stop();
    await stub.close();
  }
});

test('snapshot accepts TCP but never answers: the first-round timeout synthesizes down, and the next polling round recovers as soon as it gets a response', async () => {
  let snapshotCalls = 0;
  const stub = await startStub({
    onStream: (ctx) => ctx.cut(), // the stream never connects: polling fallback the whole way
    snapshot: () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) return new Promise(() => {}); // hold the first round without answering (never resolves)
      return liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'running' } })();
    },
  });
  // the down window is only one pollMs round: the subscriber records the connection-state trajectory, and after recovery we assert it appeared
  const links = [];
  const store = createSnapshotStore({
    baseUrl: stub.baseUrl,
    pollMs: POLL_MS,
    retryMs: RETRY_MS,
    firstResponseMs: 40,
  });
  const unsubscribe = store.subscribe(() => links.push(store.getState().link));
  try {
    store.start();
    await waitFor(() => store.getState().link === 'live' && store.getState().synced, 'the next round gets a response and recovers');
    assert.ok(snapshotCalls >= 2, 'the timeout does not swallow the polling cadence: the next round is scheduled as usual');
    assert.ok(links.includes('down'), 'the first-round timeout synthesized down as a connection failure');
    assert.ok(store.getState().table.a);
  } finally {
    unsubscribe();
    store.stop();
    await stub.close();
  }
});

test('when even snapshot is unreachable: a failed state already reported by the server is not overwritten by the synthesized down (⑥: the cannot-start diagnosis wins)', async () => {
  const stub = await startStub({
    onStream: (ctx) => {
      ctx.send({ type: 'connection', link: 'failed', message: 'Failed to start watch: ENOENT' });
      setTimeout(() => ctx.cut(), 10); // report failed, then cut the stream, entering polling fallback
    },
    snapshot: () => ({ status: 503, body: {} }), // the transport layer is thoroughly unreachable too
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().link === 'failed', 'the server-reported failed enters state first');
    const failedMessage = store.getState().message;
    assert.match(failedMessage, /Failed to start watch/);
    await sleep(POLL_MS * 6); // leave time for several rounds of unreachable polling
    assert.equal(store.getState().link, 'failed'); // the synthesized down must not overwrite failed
    assert.equal(store.getState().message, failedMessage);
  } finally {
    store.stop();
    await stub.close();
  }
});

for (const status of [401, 403]) {
  test(`snapshot returning ${status} (admit rejected): the message explains the auth problem instead of saying "connection lost"; recovers automatically once allowed through again`, async () => {
    let denied = true;
    const stub = await startStub({
      onStream: (ctx) => ctx.cut(), // the stream never connects: 401/403 can only be seen via polling
      snapshot: () =>
        denied ? { status, body: { ok: false, error: { code: status === 401 ? 'unauthorized' : 'forbidden' } } } : liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'running' } })(),
    });
    const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
    try {
      store.start();
      await waitFor(() => store.getState().message !== null, 'the auth-rejected message enters state');
      assert.equal(store.getState().link, 'down'); // the banner slot is unchanged (connection state is still disconnected)
      assert.match(store.getState().message, /Access denied/);
      assert.ok(!/Live stream connection lost/.test(store.getState().message), 'no more misleading debugging with "connection lost" wording');
      denied = false; // after the user signs in again the server stops rejecting
      await waitFor(() => store.getState().link === 'live' && store.getState().synced, 'the next polling round recovers automatically once allowed through');
      assert.ok(store.getState().table.a);
    } finally {
      store.stop();
      await stub.close();
    }
  });
}

// ---- PB-6: session "side" (local / remote primary server) and unbridged 503 ----

test('setSession side change (local → remote): closes the old stream, clears the pane data, reopens on the new side, and requests carry sessionId', async () => {
  const seenUrls = [];
  const stub = await startStub({
    onStream: (ctx, url) => {
      seenUrls.push(url);
      replay({ id: 'a', repo: '/r', phase: 'running' })(ctx);
    },
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced && store.getState().table.a, 'first sync round on the local side');
    store.setSession('zr~abc12345~sess_remote'); // switch to a remote session: the local table is wrong for the remote side
    assert.equal(store.getState().table.a, undefined); // clears synchronously (no old-side data left behind)
    assert.equal(store.getState().link, 'starting');
    await waitFor(() => stub.hits.stream === 2, 'a side change reopens the stream');
    await waitFor(() => store.getState().synced && store.getState().table.a, 'the new side syncs again');
    assert.ok(seenUrls.at(-1).includes('sessionId=zr~abc12345~sess_remote'), `request should carry the virtual id (~ literal after URL normalization), got ${seenUrls.at(-1)}`); // rerouted by the bridge
  } finally {
    store.stop();
    await stub.close();
  }
});

test('setSession switching sessions within one side does not reopen the stream (data is whole-machine); later requests use the new parameter', async () => {
  let snapshotQuery = null;
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({ b: { id: 'b', repo: '/r', phase: 'idle' } }),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced, 'first sync round on the local side');
    store.setSession('zr~abc12345~s1'); // local → machine A: side change, reopen once
    await waitFor(() => stub.hits.stream === 2 && store.getState().synced, 'switched to machine A, reopened and synced');
    store.setSession('zr~abc12345~s2'); // switching sessions on the same machine: data is whole-machine, the stream stays
    await sleep(POLL_MS * 2);
    assert.equal(stub.hits.stream, 2); // no third connection
    // drop the stream once, and assert the fallback polling uses the new session parameter
    stub.ctxs[0].cut();
    await waitFor(() => stub.hits.snapshot >= 1, 'stream dropped into polling');
    snapshotQuery = stub.urls.snapshot.at(-1);
    assert.ok(snapshotQuery.includes('sessionId=zr~abc12345~s2'), `polling should carry the new session parameter, got ${snapshotQuery}`);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('setSession reopens for a different serverId; switching from remote back to local reopens and requests carry no sessionId', async () => {
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().synced, 'first sync round');
    store.setSession('zr~abc12345~s1');
    await waitFor(() => stub.hits.stream === 2 && store.getState().synced, 'switched to host A: reopen');
    store.setSession('zr~def67890~s1');
    await waitFor(() => stub.hits.stream === 3 && store.getState().synced, 'switched to host B: a different machine, reopen');
    store.setSession(null); // switch back to local (no primary session)
    await waitFor(() => stub.hits.stream === 4 && store.getState().synced, 'back to local: reopen');
    assert.ok(!stub.urls.stream.at(-1).includes('sessionId='), 'local requests carry no sessionId');
    // setSession(null) again on the same side (local): no reopen
    store.setSession(null);
    await sleep(POLL_MS * 2);
    assert.equal(stub.hits.stream, 4);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('503 unbridged (both stream and polling answer): the pane shows the reason, does not degrade to local data, and the retry cadence widens', async () => {
  let snapshotCalls = 0;
  let bridged = false; // simulate the primary server owner consenting mid-run
  const stamps = [];
  const unbridged = () => ({
    status: 503,
    headers: { 'x-zen-remote': 'unbridged' },
    body: { ok: false, error: { code: 'zr-plugin-unbridged', reason: 'consent-off', plugin: 'dsh-zcode-executor' } },
  });
  const stub = await startStub({
    onStream: (ctx) => (bridged ? replay({ id: 'a', repo: '/r', phase: 'running' })(ctx) : ctx.rejectUnbridged('consent-off')),
    snapshot: () => {
      snapshotCalls += 1;
      stamps.push(Date.now());
      if (!bridged) return unbridged();
      return liveSnapshot({ a: { id: 'a', repo: '/r', phase: 'idle' } })();
    },
  });
  const store = createSnapshotStore({
    baseUrl: stub.baseUrl,
    pollMs: POLL_MS,
    retryMs: RETRY_MS,
    safetyPollMs: 0,
    unbridgedRetryMs: 80, // production default is 5000; tests inject a small value to drive it
  });
  try {
    store.start();
    store.setSession('zr~abc12345~sess_remote'); // unbridged inside a remote session (the stream reconnects with the parameter and is rejected again)
    await waitFor(() => stub.hits.stream >= 2, 'rejected again after the remote-side reopen');
    await waitFor(() => store.getState().message !== null, 'the unbridged reason enters the pane');
    assert.equal(store.getState().link, 'down'); // the banner slot is unchanged
    assert.match(store.getState().message, /the server has not allowed forwarding whole-machine data/);
    const snapAtDown = stub.hits.snapshot;
    await sleep(200); // at the pollMs=20 cadence this span would accumulate ~10 rounds; at the 80ms cadence it should only be 2-3
    const pollsDuringDown = stub.hits.snapshot - snapAtDown;
    assert.ok(pollsDuringDown <= 4, `polling should slow its cadence while unbridged, but polled ${pollsDuringDown} times within 200ms`);
    if (stamps.length >= 2) {
      const gap = stamps.at(-1) - stamps.at(-2);
      assert.ok(gap >= 60, `the gap between adjacent polls should be close to unbridgedRetryMs(80ms), got ${gap}ms`);
    }
    // crucial: no degradation to local data — every request while unbridged still carries the remote session parameter, ready to reconnect once the bridge recovers
    for (const url of stub.urls.snapshot) {
      assert.ok(url.includes('sessionId=zr~'), `requests should still carry sessionId while unbridged, got ${url}`);
    }
    bridged = true; // bridged: whichever arrives first, the stream retry or the next polling round, should recover
    await waitFor(() => store.getState().link === 'live' && store.getState().synced, 'reconnects automatically once the bridge recovers');
    assert.equal(store.getState().message, null); // the banner is cleared after recovery
    assert.ok(store.getState().table.a);
  } finally {
    store.stop();
    await stub.close();
  }
});

test('503 unbridged: when the reason cannot be read from the body, fall to the "other" wording via unknown; each reason\'s wording compared against the table', async () => {
  const stub = await startStub({
    onStream: (ctx) => ctx.rejectUnbridged('declaration-mismatch'), // the body has a reason (not a named kind → the "other" wording)
    snapshot: () => ({ status: 503, headers: { 'x-zen-remote': 'unbridged' }, body: 'not json' }), // the body is not JSON → unknown
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: 5_000, safetyPollMs: 0 });
  try {
    store.start();
    await waitFor(() => store.getState().message !== null, 'the unbridged reason enters the pane');
    assert.match(store.getState().message, /Plugin bridge not bridged, reason: declaration-mismatch/, 'a non-named reason carries the raw text');
  } finally {
    store.stop();
    await stub.close();
  }
});

test('unbridgedMessageOf: wording for the four named kinds + others carrying the raw reason', () => {
  assert.match(unbridgedMessageOf('not-on-server'), /does not have the same version installed/);
  assert.match(unbridgedMessageOf('version-mismatch'), /does not have the same version installed/);
  assert.match(unbridgedMessageOf('consent-off'), /the server has not allowed forwarding whole-machine data/);
  assert.match(unbridgedMessageOf('offline'), /the relay is offline/);
  assert.match(unbridgedMessageOf('server-too-old'), /the server version is too old/);
  assert.match(unbridgedMessageOf('weird-reason'), /weird-reason/); // other: carries the raw text
  assert.match(unbridgedMessageOf('not-shared'), /not-shared/);
});

test('createSnapshotStore: non-positive unbridgedRetryMs throws a clear error at construction', () => {
  assert.throws(() => createSnapshotStore({ baseUrl: '', unbridgedRetryMs: 0 }), /unbridgedRetryMs/);
  assert.throws(() => createSnapshotStore({ baseUrl: '', unbridgedRetryMs: -5 }), /unbridgedRetryMs/);
});

test('side-switch race: a line pushed by the old connection after the switch does not enter the new side\'s state, and aborting the old stream does not false-alarm the degraded warn', async () => {
  const stub = await startStub({
    onStream: replay({ id: 'a', repo: '/r', phase: 'running' }),
    snapshot: liveSnapshot({}),
  });
  const store = createSnapshotStore({ baseUrl: stub.baseUrl, pollMs: POLL_MS, retryMs: RETRY_MS, safetyPollMs: 0 });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    store.start();
    await waitFor(() => store.getState().synced && store.getState().table.a, 'local side synced');
    const staleCtx = stub.ctxs.at(-1); // the stub-side handle of the local stream: after the switch the client has aborted this connection
    store.setSession('zr~abc12345~s1'); // switch to remote: halt (abort the old stream) + clear + reopen a new stream
    await waitFor(() => stub.hits.stream === 2 && store.getState().synced, 'the new side reopens and syncs');
    staleCtx.send({ type: 'session', session: { id: 'ghost', repo: '/r', phase: 'running' } }); // a late line on the old connection
    await sleep(POLL_MS * 3);
    assert.equal(store.getState().table.ghost, undefined, 'a line from the old side must not enter the new side\'s state');
    assert.ok(
      !warnings.some((w) => /Live stream connection failed/.test(w)),
      `an aborted old stream must not false-alarm "fell back to polling", but warned: ${warnings.join(' | ')}`,
    );
    stub.ctxs.at(-1).send({ type: 'session', session: { id: 'b', repo: '/r', phase: 'running' } });
    await waitFor(() => store.getState().table.b, 'the new side\'s stream is still alive as usual (also proving the switch did not break the new stream)');
  } finally {
    console.warn = originalWarn;
    store.stop();
    await stub.close();
  }
});
