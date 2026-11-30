// Tests for the three HTTP routes (src/routes.ts): fake deps collect the webServer.register
// calls, with a fake admit and a fake watch (same structure as WatchProcess); assertions only
// look at external behavior — what was registered, whether admit refused, what was written in
// responses, subscribe/unsubscribe and the connection count, and repo resolution plus caching.
// Real git repos use temp directories (git init + worktree), costing zero quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync as realExecFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRepoResolver, registerRoutes } from '../src/routes.ts';

const STREAM = '/zcode-executor/stream';
const SNAPSHOT = '/zcode-executor/snapshot';
const REPO = '/zcode-executor/repo';

/** Fake response: records headers, the status code and written chunks; 'close' is simulated by emitting. */
class FakeRes extends EventEmitter {
  headers = {};
  status = null;
  chunks = [];
  ended = false;
  setHeader(key, value) { this.headers[key.toLowerCase()] = value; }
  writeHead(status) { this.status = status; }
  write(chunk) { this.chunks.push(String(chunk)); return true; }
  end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); this.ended = true; }
  jsonLines() { return this.body().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  body() { return this.chunks.join(''); }
}

const fakeReq = (url) => ({ method: 'GET', url, headers: {} });

/** Fake watch: same structure as WatchProcess, able to hand-feed lines and link events, recording subscriptions and counts. */
function fakeWatch(snapshot = { link: 'live', message: null, synced: true, table: { a: { id: 'a', phase: 'running' } } }) {
  const listeners = new Set();
  const counts = { add: 0, remove: 0 };
  return {
    watch: {
      getSnapshot: () => snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      addStreamClient() { counts.add += 1; },
      removeStreamClient() { counts.remove += 1; },
    },
    emitLine: (line) => { for (const fn of listeners) fn({ kind: 'line', line }); },
    emitLink: (link, message = null) => { for (const fn of listeners) fn({ kind: 'link', link, message }); },
    listenerCount: () => listeners.size,
    counts,
  };
}

/** Collects register calls (shaped like the real webServer.register), returning a probe that fetches routes by path. */
function mounted({ admit, watch, ...over } = {}) {
  const registered = [];
  registerRoutes({
    register: (route) => { registered.push(route); return () => {}; },
    admit: admit ?? (() => ({ peer: null })),
    watch: watch ?? fakeWatch().watch,
    ...over,
  });
  return { registered, byPath: (p) => registered.find((r) => r.path === p) };
}

/** A temp real git repo + one worktree, returning both real paths. */
function gitRepo(t) {
  const main = mkdtempSync(path.join(tmpdir(), 'zexec-repo-'));
  const git = (...args) => realExecFileSync('git', ['-C', main, ...args], { stdio: ['ignore', 'ignore', 'ignore'] });
  git('init');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init');
  const wtParent = mkdtempSync(path.join(tmpdir(), 'zexec-wt-'));
  const wt = path.join(wtParent, 'wt');
  git('worktree', 'add', wt, '-b', 'wt');
  t.after(() => {
    rmSync(main, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
  });
  return { main: realpathSync(main), wt: realpathSync(wt) };
}

test('registers the three exact routes: stream / snapshot / repo', () => {
  const { registered } = mounted();
  assert.deepEqual(registered.map((r) => r.path).sort(), [REPO, SNAPSHOT, STREAM].sort());
  for (const route of registered) assert.equal(route.kind, 'exact');
  for (const route of registered) assert.equal(typeof route.handler, 'function');
});

test('admit refusal: all three routes return 401/403/503 verbatim and stream does not count connections', () => {
  const expectedCode = {
    401: 'unauthorized',
    403: 'forbidden',
    503: 'authentication-unavailable',
  };
  for (const rejection of [401, 403, 503]) {
    const fake = fakeWatch();
    const { byPath } = mounted({ admit: () => ({ rejection }) , watch: fake.watch });
    for (const pathName of [STREAM, SNAPSHOT, REPO]) {
      const res = new FakeRes();
      byPath(pathName).handler(fakeReq(pathName), res);
      assert.equal(res.status, rejection, pathName);
      const body = JSON.parse(res.body());
      assert.equal(body.ok, false);
      assert.equal(body.error.code, expectedCode[rejection]);
    }
    assert.deepEqual(fake.counts, { add: 0, remove: 0 }); // refused requests do not occupy the connection count
  }
});

test('method check: POST / HEAD always get 405 + Allow: GET (blocked even when admit lets them through, the same wall as zen-remote)', () => {
  for (const method of ['POST', 'HEAD']) {
    const fake = fakeWatch();
    const { byPath } = mounted({ watch: fake.watch });
    for (const pathName of [STREAM, SNAPSHOT, REPO]) {
      const res = new FakeRes();
      byPath(pathName).handler({ method, url: pathName, headers: {} }, res);
      assert.equal(res.status, 405, `${method} ${pathName}`);
      assert.equal(res.headers.allow, 'GET', `${method} ${pathName}`);
      const body = JSON.parse(res.body());
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'method-not-allowed');
      assert.equal(body.error.message, 'Use GET');
    }
    assert.deepEqual(fake.counts, { add: 0, remove: 0 }); // requests stopped by the method wall do not count as stream connections
  }
});

test('stream: the current link state is written on connect; when already synced, a replay of hello+table+synced hands a new client the full picture immediately', () => {
  const fake = fakeWatch(); // default snapshot synced:true, table containing a
  const { byPath } = mounted({ watch: fake.watch });
  const res = new FakeRes();
  byPath(STREAM).handler(fakeReq(STREAM), res);
  const lines = res.jsonLines();
  assert.deepEqual(lines[0], { type: 'connection', link: 'live', message: null });
  assert.deepEqual(lines[1], { type: 'hello', repo: null });
  assert.deepEqual(lines[2], { type: 'session', session: { id: 'a', phase: 'running' } });
  assert.deepEqual(lines[3], { type: 'synced' });
  assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8');
  assert.deepEqual(fake.counts, { add: 1, remove: 0 });
});

test('stream: while unsynced there is no baseline replay, only the link state', () => {
  const fake = fakeWatch({ link: 'starting', message: null, synced: false, table: {} });
  const { byPath } = mounted({ watch: fake.watch });
  const res = new FakeRes();
  byPath(STREAM).handler(fakeReq(STREAM), res);
  assert.deepEqual(res.jsonLines(), [{ type: 'connection', link: 'starting', message: null }]);
});

test('stream: subscribed lines are forwarded verbatim and link events become connection lines', () => {
  const fake = fakeWatch();
  const { byPath } = mounted({ watch: fake.watch });
  const res = new FakeRes();
  byPath(STREAM).handler(fakeReq(STREAM), res);
  const before = res.chunks.length;
  fake.emitLine({ type: 'session', session: { id: 'a', phase: 'pending' } });
  fake.emitLink('down', 'Live stream connection lost; reconnecting in 5 s');
  const lines = res.jsonLines().slice(before);
  assert.deepEqual(lines[0], { type: 'session', session: { id: 'a', phase: 'pending' } });
  assert.deepEqual(lines[1], { type: 'connection', link: 'down', message: 'Live stream connection lost; reconnecting in 5 s' });
});

test('stream: closing the response unsubscribes and returns the connection count', () => {
  const fake = fakeWatch();
  const { byPath } = mounted({ watch: fake.watch });
  const res = new FakeRes();
  byPath(STREAM).handler(fakeReq(STREAM), res);
  assert.equal(fake.listenerCount(), 1);
  res.emit('close');
  assert.equal(fake.listenerCount(), 0);
  assert.deepEqual(fake.counts, { add: 1, remove: 1 });
  const before = res.chunks.length; // the initial replay lines do not count: lines fed after unsubscribing are no longer written
  fake.emitLine({ type: 'synced' });
  assert.equal(res.chunks.length, before);
});

test('snapshot: one-shot full state (link state + snapshot table) as a JSON response', () => {
  const snapshot = { link: 'down', message: 'Live stream connection lost; reconnecting in 5 s', synced: false, table: { a: { id: 'a' } } };
  const { byPath } = mounted({ watch: fakeWatch(snapshot).watch });
  const res = new FakeRes();
  byPath(SNAPSHOT).handler(fakeReq(SNAPSHOT), res);
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^application\/json/);
  assert.deepEqual(JSON.parse(res.body()), snapshot);
});

test('repo: both the main repo and its worktree resolve to the main repo root (the git common-data-dir rule)', (t) => {
  const { main, wt } = gitRepo(t);
  const { byPath } = mounted();
  const ask = (cwd) => {
    const res = new FakeRes();
    byPath(REPO).handler(fakeReq(`${REPO}?cwd=${encodeURIComponent(cwd)}`), res);
    return JSON.parse(res.body()).repo;
  };
  assert.equal(ask(main), main);
  assert.equal(ask(wt), main);
});

test('repo: non-git directories, nonexistent paths, non-absolute paths and missing params all return { repo: null }', (t) => {
  const plain = mkdtempSync(path.join(tmpdir(), 'zexec-plain-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  const { byPath } = mounted();
  const ask = (query) => {
    const res = new FakeRes();
    byPath(REPO).handler(fakeReq(`${REPO}${query}`), res);
    assert.equal(res.status, 200);
    return JSON.parse(res.body()).repo;
  };
  assert.equal(ask(`?cwd=${encodeURIComponent(plain)}`), null); // the directory exists but is not a git repo
  assert.equal(ask(`?cwd=${encodeURIComponent(path.join(plain, 'missing'))}`), null);
  assert.equal(ask('?cwd=relative/path'), null);
  assert.equal(ask(''), null);
});

test('repo: git runs at most once per cwd (in-process cache), and a git failure is not cached', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zexec-cache-'));
  mkdirSync(path.join(dir, '.git')); // fake git answers '.git'; the derived real path must exist for realpath
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const execFileSync = () => {
    calls += 1;
    return '.git\n';
  };
  const resolver = createRepoResolver({ execFileSync });
  // when the common dir is named .git, its parent (the repo root) is used, matching zcode-executor's convention
  assert.equal(resolver.resolve(dir), realpathSync(dir));
  assert.equal(resolver.resolve(dir), realpathSync(dir));
  assert.equal(calls, 1);
  const failing = createRepoResolver({ execFileSync: () => { calls += 1; throw new Error('git exploded'); } });
  assert.equal(failing.resolve(dir), null);
  assert.equal(failing.resolve(dir), null); // null is not cached: a transient git error should not be permanently recorded as "no repo"
  assert.equal(calls, 3);
});

// ---- PB-6: the repo route's sessionId branch (remote sessions arrive via the plugin bridge carrying only a sessionId) ----

/** mounted extended for the repo route with resolveSessionCwd attached. */
const askRepo = (deps, query) => {
  const { byPath } = mounted(deps);
  const res = new FakeRes();
  byPath(REPO).handler(fakeReq(`${REPO}${query}`), res);
  assert.equal(res.status, 200);
  return JSON.parse(res.body()).repo;
};

test('repo?sessionId= hit: a session cwd from the host sessions service goes through the same repo resolution', (t) => {
  const { main } = gitRepo(t);
  const resolveSessionCwd = (id) => (id === 'sess_live' ? main : null);
  assert.equal(askRepo({ resolveSessionCwd }, '?sessionId=sess_live'), main);
});

test('repo?sessionId= with the session missing / service absent / an empty resolve: always { repo: null }, git untouched', (t) => {
  let gitCalls = 0;
  const repoResolver = createRepoResolver({ execFileSync: () => { gitCalls += 1; return '.git\n'; } });
  // session missing: resolution returns null
  assert.equal(askRepo({ resolveSessionCwd: () => null, repoResolver }, '?sessionId=sess_gone'), null);
  // sessions service absent (resolveSessionCwd defaulted): also null
  assert.equal(askRepo({ repoResolver }, '?sessionId=sess_any'), null);
  assert.equal(gitCalls, 0); // neither path obtained a cwd, so git must not be invoked
});

test('repo?sessionId= wins when both sessionId and cwd are given (bridge forwarding carries only the sessionId)', (t) => {
  const { main, wt } = gitRepo(t);
  const resolveSessionCwd = (id) => (id === 'sess_live' ? main : null);
  // cwd points at the worktree, sessionId at the main repo: sessionId wins
  assert.equal(askRepo({ resolveSessionCwd }, `?sessionId=sess_live&cwd=${encodeURIComponent(wt)}`), main);
  // when sessionId cannot be resolved there is no fallback to cwd (bridge semantics: the session simply does not exist, cwd is a stale parameter)
  assert.equal(askRepo({ resolveSessionCwd }, `?sessionId=sess_gone&cwd=${encodeURIComponent(wt)}`), null);
});

test('repo?cwd= branch without regression: cwd still resolves when sessionId is absent (including an empty query returning null)', (t) => {
  const { main } = gitRepo(t);
  let sessionAsked = 0;
  const resolveSessionCwd = () => { sessionAsked += 1; return main; };
  assert.equal(askRepo({ resolveSessionCwd }, `?cwd=${encodeURIComponent(main)}`), main);
  assert.equal(askRepo({ resolveSessionCwd }, ''), null);
  assert.equal(sessionAsked, 0); // pure cwd calls never touch session resolution
});
