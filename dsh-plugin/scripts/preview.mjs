// scripts/preview.mjs — watch pane "real-render preview" harness: without starting the DSH
// host, it renders the real lib/client.js bundle, the real store, and the real styles into a
// static HTML page a browser can open directly (.preview/pane.html), for T6 visual polish and
// side-by-side comparison with mockup/pane.html.
//
// Usage: node scripts/preview.mjs (or npm run preview). Reads existing build output only and
// writes only .preview/.
//
// Correspondence with the real host:
// · window.__ModuleLoader__.load({ id, factory }): a fake loader receives the factory, and this
//   script calls factory(require) with its own module table — react and react/jsx-runtime use
//   dsh-web-mobile's react@18.3.1 / react-dom@18.3.1 (the same copy, guarding against the
//   dual-React hooks crash; asserted in the script);
//   @deepseek-ai/dsh-client-ui-primitives is not provided, so its require throws and
//   host-modules.ts's try/catch probe lands on null — the pane uses the self-drawn icons and
//   the self-drawn Markdown fallback, which is the real fallback code path.
// · document: a minimal fake object (createElement('style') returns a lightweight node with
//   dataset/textContent/remove, and head.appendChild collects them), just enough for apply's
//   style injection.
// · ctx: a minimal fake context — effects run immediately and their disposers are collected;
//   inject(['sidebarRightTabs']) hands over the service on the spot (cordis's "wait for
//   service" semantics are out of preview scope); sessions/workspaces each get an observable
//   that never changes, and the main-view row carries the sample repo's cwd so apply's scope
//   derivation really exercises the repo routing.
// · Data: a node:http stub server feeds the store's stream endpoint; the sample rows are taken
//   from test/reducer.test.mjs:154-203, the set aligned with mockup/pane.html
//   (hello → pending approval / running / off-peak queued / just-ended card /
//   five ended rows → synced); the only change is making since relative to the current clock,
//   so card/row segmentation and duration badges match the mockup, plus two ask-flagged tweaks
//   (see the comment above SAMPLE_SESSIONS).
// · Rendering: react-dom/server's renderToStaticMarkup renders the Body registered at the
//   slot; before rendering it waits for the store to reach synced. useSyncExternalStore's
//   third argument getServerSnapshot is provided by src/client/pane/index.tsx (used only to
//   take the SSR snapshot; client behavior is unchanged; see the comment there for why).
// A failing self-check assertion exits non-zero.
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const bundlePath = join(root, 'lib', 'client.js');
const outDir = join(root, '.preview');
const outPath = join(outDir, 'pane.html');

// Repo the samples belong to (same as reducer.test.mjs:155): apply's scope derivation routes the repo to it.
const SAMPLE_REPO = '/Volumes/MacData/projects/zcode-executor';

// ---- React 18.3.1: taken from dsh-web-mobile's .pnpm; react and react-dom must be the same copy ----
const pnpmDir = join(dirname(root), 'dsh-web-mobile', 'node_modules', '.pnpm');
const reactDir = join(pnpmDir, 'react@18.3.1', 'node_modules', 'react');
const pnpmEntries = await readdir(pnpmDir).catch(() => []);
const reactDomEntry = pnpmEntries.find((name) => name.startsWith('react-dom@18.3.1'));
if (!reactDomEntry) {
  console.error(`[preview] react-dom@18.3.1 not found under ${pnpmDir} (found: ${pnpmEntries.filter((n) => n.startsWith('react-dom')).join(', ') || 'none'})`);
  process.exit(1);
}
const reactDomDir = join(pnpmDir, reactDomEntry, 'node_modules', 'react-dom');
// Resolve anchored inside the react-dom directory: its internal require('react') goes through exactly here, so it must get the same copy
const reqFromDom = createRequire(join(reactDomDir, 'index.js'));
const React = reqFromDom('react');
const jsxRuntime = reqFromDom('react/jsx-runtime');
const ReactDOMServer = reqFromDom('react-dom/server');
const ReactDirect = createRequire(join(reactDir, 'index.js'))('react');
assert.equal(React.version, '18.3.1', `react version should be 18.3.1, got ${React.version}`);
assert.equal(ReactDirect, React, 'react and react-dom must be the same copy (guards the dual-React hooks crash)');

// ---- Fake window / fake loader: receives the factory (the real host activates the bundle here) ----
const loaded = { id: null, factory: null };
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      loaded.id = def.id;
      loaded.factory = def.factory;
    },
  },
};
// Fake document: just enough for apply's <style data-plugin> injection
const styleTags = [];
globalThis.document = {
  head: {
    appendChild(tag) {
      styleTags.push(tag);
    },
  },
  createElement(tag) {
    return {
      tagName: tag,
      dataset: {},
      textContent: '',
      remove() {
        const at = styleTags.indexOf(this);
        if (at !== -1) styleTags.splice(at, 1);
      },
    };
  },
};

const source = await readFile(bundlePath, 'utf8');
new Function(source)(); // top level only calls window.__ModuleLoader__.load; the factory is held for later
if (typeof loaded.factory !== 'function') {
  console.error('[preview] bundle did not hand a factory to __ModuleLoader__.load — has lib/client.js changed shape?');
  process.exit(1);
}

// The factory's module table: react supplied as the same copy; primitives deliberately absent (the real shape on old hosts; the probe naturally lands on null)
const provided = { react: React, 'react/jsx-runtime': jsxRuntime };
const hostRequire = (id) => {
  if (id in provided) return provided[id];
  throw new Error(`[preview] module table has no ${id} (not provided by the host; the pane probe lands on null and uses the self-drawn fallback)`);
};
const plugin = loaded.factory(hostRequire); // { name, inject, apply }

// ---- Stub stream server: sample rows taken from test/reducer.test.mjs:154-203 (aligned with mockup/pane.html) ----
// Two deviations from the fixture (both have ask/comparison rationale):
// 1. since is made relative to the current clock (the fixture is pinned to 2026-10-02; only a
//    since relative to render time reproduces the mockup's card/row segmentation and badges
//    like "waited 3 minutes" — the reducer test comments already say each row's times are
//    conversions from a relative clock face).
// 2. The running card's replyMarkdown extends the fixture's first two sentences into the full
//    reply text from mockup/pane.html:435-449
//    (the ask requires "replyMarkdown contains a code block": a fenced code block plus list
//    rows, which also honestly exposes the self-drawn Markdown fallback of not rendering lists).
const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const snap = (over) => ({
  id: 'x_00000001',
  sessionId: 'sess_2b195e9f-4a10-40d1-bb00-3f5278864ef2',
  title: 'T1',
  cwd: '/wt/app',
  lastOutcome: null,
  repo: '/repo/app',
  phase: 'idle',
  task: null,
  since: null,
  lastEndOutcome: null,
  lastEndedAt: null,
  reply: [],
  replyMarkdown: null,
  activeTool: null,
  recentTools: [],
  pendingDetail: null,
  offpeakQueue: null,
  ...over,
});
const SAMPLE_SESSIONS = [
  snap({ id: 'x_9f31c2a0', title: 'T4-board', task: 'tasks/T4-board.md', phase: 'pending', since: ago(3), repo: SAMPLE_REPO,
    replyMarkdown: ['The board skeleton is in place; all four columns drag.', '', '`npm test` 12 cases all green; interaction polish comes next round.'].join('\n'),
    pendingDetail: { kind: 'permission', toolName: 'Bash', summary: 'rm -rf node_modules && npm ci',
      reason: 'Contains a delete operation; the slow review escalated to a human — any write or delete reaching outside the worktree escalates to a human.' } }),
  snap({ id: 'x_a1b2c3d4', title: 'T2-auth-flow', task: 'tasks/T2-auth.md', phase: 'running', since: ago(6), repo: SAMPLE_REPO,
    replyMarkdown: [
      'Found the session-expiry problem:',
      '',
      '`refresh()` doesn\'t retry after a 401, so the token just breaks.',
      '',
      'The fix is a retry queue on the client — on expiry renew the token first, then replay the original request. Key points:',
      '',
      '- wrap `authFetch()` so a 401 enqueues the request to await renewal;',
      '- concurrent requests trigger `refresh()` only once, the rest sharing the same Promise;',
      '- a failed renewal throws `SessionExpired` uniformly, and the routing layer jumps to login.',
      '',
      '```',
      'const r = await fetch(url, init);',
      'if (r.status === 401 && !init.__retried) {',
      '  await refreshOnce();',
      '  return authFetch(url, { ...init, __retried: true });',
      '}',
      '```',
      '',
      'After the change run `npm test`; two old cases need their mocks updated to match.',
    ].join('\n'),
    activeTool: { toolName: 'Edit', summary: 'src/auth/session.ts' },
    recentTools: [
      { toolName: 'Bash', summary: 'npm test -- --runInBand', ok: true },
      { toolName: 'Edit', summary: 'src/auth/session.ts', ok: true },
      { toolName: 'Read', summary: 'docs/SPEC.md', ok: true },
      { toolName: 'Bash', summary: 'npm run lint', ok: false },
    ] }),
  snap({ id: 'x_77aa01ff', title: 'T5-rename', task: 'tasks/T5-rename.md', phase: 'running', since: ago(12), repo: SAMPLE_REPO,
    offpeakQueue: { phase: 'queued', position: 2 } }),
  snap({ id: 'x_4e0b19cc', title: 'T1-api-client', task: 'tasks/T1-api.md', phase: 'exited', lastOutcome: 'done', since: ago(2), repo: SAMPLE_REPO,
    reply: ['Client wrapper done; all four endpoints have test coverage, npm test 41 cases all green.'] }),
  // Five ended rows (same as reducer.test.mjs:176-182): timed out (40 min, stably outside the 30-min window; avoids the 30-min boundary to prevent jitter) / failed / cancelled (zeta-base, filtered out by this project's scope) / idle / exited
  snap({ id: 'x_11aaaaaa', title: 'T0-probe', phase: 'exited', lastOutcome: 'timeout', since: ago(40), repo: SAMPLE_REPO }),
  snap({ id: 'x_22bbbbbb', title: 'T3-flaky-test', phase: 'exited', lastOutcome: 'failed', since: ago(48), repo: SAMPLE_REPO }),
  snap({ id: 'x_33cccccc', title: 'T6-bench', phase: 'exited', lastOutcome: 'cancelled', since: ago(101), repo: '/Volumes/MacData/projects/zeta-base' }),
  snap({ id: 'x_44dddddd', title: 'T9-scratch', phase: 'idle', since: ago(192), repo: SAMPLE_REPO }),
  snap({ id: 'x_5f0d21ab', title: '', phase: 'exited', lastOutcome: null, since: ago(329), repo: SAMPLE_REPO }),
];
const sampleTable = Object.fromEntries(SAMPLE_SESSIONS.map((s) => [s.id, s]));

const stubBase = await new Promise((resolveServer) => {
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://stub');
    if (pathname === '/zcode-executor/stream') {
      // Replay shape mirrors routes.ts's stream route: connection live + hello + table + synced
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const send = (line) => res.write(`${JSON.stringify(line)}\n`);
      send({ type: 'connection', link: 'live', message: null });
      send({ type: 'hello', repo: null }); // plugin spawns from the user's home directory, so the scope repo is null
      for (const session of SAMPLE_SESSIONS) send({ type: 'session', session });
      send({ type: 'synced' });
      return;
    }
    if (pathname === '/zcode-executor/snapshot') {
      // While the stream is healthy the store should never poll here; serves a full fallback of the same table so a stray poll never rolls state back
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ link: 'live', message: null, synced: true, table: sampleTable }));
      return;
    }
    if (pathname === '/zcode-executor/repo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ repo: SAMPLE_REPO }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1', () => {
    resolveServer(`http://127.0.0.1:${server.address().port}`);
    globalThis.__previewServer = server;
  });
});
// The store's baseUrl is an empty string (same-origin relative paths, browser semantics); Node's fetch needs absolute URLs, so the stub root is prepended here
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? input);
  return realFetch(new URL(url, stubBase), init);
};

// ---- Fake ctx: effects run immediately and their disposers are collected; inject hands over sidebarRightTabs on the spot; both observables never change ----
const disposables = [];
const captured = { body: null, slotDef: null, tabDef: null };
const makeObservable = (snapshot) => ({
  getSnapshot: () => snapshot,
  subscribe: (fn) => {
    void fn; // cwd never changes, no notifications during the preview
    return () => {};
  },
});
const ctx = {
  effect(fn, name) {
    void name;
    const dispose = fn();
    if (typeof dispose === 'function') disposables.push(dispose);
  },
  inject(_services, fn) {
    const tabsService = {
      register(def) {
        captured.tabDef = def;
        return () => {};
      },
    };
    const slots = {
      inject(_slotName, factory) {
        return factory();
      },
      register(def, component) {
        captured.slotDef = def;
        captured.body = component;
        return () => {};
      },
    };
    const dispose = fn({ get: (name) => (name === 'sidebarRightTabs' ? tabsService : undefined), slots });
    if (typeof dispose === 'function') disposables.push(dispose);
  },
  // The main-view row carries the sample repo's cwd: mainSessionCwdOf picks it → repo routing → store.setScopeRepo
  sessions: { list: makeObservable({ byId: { 'host-main': { id: 'host-main', cwd: SAMPLE_REPO, retainedBy: { mainView: 1 } } } }) },
  workspaces: { list: makeObservable({ items: [] }) },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, label, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await sleep(10);
  }
}

plugin.apply(ctx);
const store = captured.slotDef?.inject?.().store;
if (!store) {
  console.error('[preview] no sidebar.right.pane.tab slot registration captured (Body / inject) — fake ctx slots shape mismatch?');
  process.exit(1);
}

// Before rendering, wait for the store to reach synced (the stub polls getState after finishing its lines); the scope derivation also lands
await waitFor(() => store.getState().synced, 'store synced (stub finished emitting hello→session×9→synced)');
await waitFor(() => Object.keys(store.getState().table).length === SAMPLE_SESSIONS.length, 'all 9 sample sessions entered the table');
await waitFor(() => store.getState().scopeRepo === SAMPLE_REPO, 'scope derived to the sample repo');

// ---- SSR render: Body's props follow the shape pane/index.tsx expects (the store is passed down via slot inject) ----
const Body = captured.body;
assert.equal(typeof Body, 'function', 'Body registered at the slot should be a function component');
const dom = ReactDOMServer.renderToStaticMarkup(React.createElement(Body, captured.slotDef.inject()));

// Snapshot the style text before teardown: dispose really calls tag.remove() (faithful behavior), so styleTags is empty after teardown
const paneCss = styleTags.map((t) => t.textContent).join('\n');

// Teardown: stop the store, clear timers, close the server (everything expiring at 10 seconds confirms timers are disposed too)
for (const dispose of disposables.reverse()) dispose();
globalThis.fetch = realFetch;
globalThis.__previewServer.closeAllConnections();
await new Promise((resolve) => globalThis.__previewServer.close(resolve));

// ---- Assemble the full document: mockup theme tokens (copied verbatim) + preview controls + plugin styles + rendered DOM ----
if (!paneCss) {
  console.error('[preview] no plugin-injected <style> captured (did apply\'s style effect not run?)');
  process.exit(1);
}

// Theme tokens: copied verbatim from mockup/pane.html:24-69 (light :root and dark body[data-ds-dark-theme])
const THEME_CSS = `  /* ---- Theme tokens: copied from mockup/pane.html:24-69 (the real plugin gets them from the host; approximate values bundled here so the preview stands alone) ---- */
  :root {
    --dsw-alias-bg-base: #f4f5f7;            /* app base */
    --dsw-alias-bg-layer-1: #ffffff;         /* pane/card surfaces */
    --dsw-alias-bg-layer-2: #eef0f3;         /* secondary surfaces (code blocks, segmented-control slots) */
    --dsw-alias-bg-layer-3: #e4e7ec;
    --dsw-alias-border-l1: #e6e8ec;
    --dsw-alias-border-l2: #d6dae1;
    --dsw-alias-label-primary: #1b1f26;
    --dsw-alias-label-secondary: #4d5462;
    --dsw-alias-label-tertiary: #767e8c;
    --dsw-alias-label-dimmed: #9aa1ad;
    --dsw-alias-label-caption: #aab0ba;
    --dsw-alias-interactive-bg-hover: rgba(27, 31, 38, .055);
    --dsw-alias-state-success-primary: #1a7f37;
    --dsw-alias-state-warn-primary: #9a6700;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-alias-state-idle-primary: #6e7681;
    --dsw-alias-state-business-primary: #4f6ef7;
    --dsw-focus-ring-color: #4176e6;
    /* Plugin-owned derived colors (state colors in the same style, paired light/dark) */
    --zxe-ok: var(--dsw-alias-state-success-primary);
    --zxe-warn: var(--dsw-alias-state-warn-primary);
    --zxe-err: var(--dsw-alias-state-error-primary);
    --zxe-dim: var(--dsw-alias-state-idle-primary);
    --zxe-acc: var(--dsw-alias-state-business-primary);
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #101318;
    --dsw-alias-bg-layer-1: #161a21;
    --dsw-alias-bg-layer-2: #1d222b;
    --dsw-alias-bg-layer-3: #262c36;
    --dsw-alias-border-l1: #262c36;
    --dsw-alias-border-l2: #333a46;
    --dsw-alias-label-primary: #e8ebf0;
    --dsw-alias-label-secondary: #aeb6c2;
    --dsw-alias-label-tertiary: #828b99;
    --dsw-alias-label-dimmed: #5d6570;
    --dsw-alias-label-caption: #4d545e;
    --dsw-alias-interactive-bg-hover: rgba(232, 235, 240, .07);
    --dsw-alias-state-success-primary: #3fb950;
    --dsw-alias-state-warn-primary: #d29922;
    --dsw-alias-state-error-primary: #f85149;
    --dsw-alias-state-idle-primary: #8b929d;
    --dsw-alias-state-business-primary: #7aaaff;
    --dsw-focus-ring-color: #7aaaff;
  }`;

// Stage and right-sidebar containers: copied from mockup/pane.html's .stage/.sidebar/.tabbar (.pane becomes the slot container)
const SHELL_CSS = `
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    font: 12.5px/1.55 -apple-system, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    color: var(--dsw-alias-label-primary);
    background: var(--dsw-alias-bg-base);
    -webkit-font-smoothing: antialiased;
  }
  code, pre, .mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 11.5px; }
  .stage { display: flex; justify-content: flex-end; height: 100vh; }
  .preview-note {
    position: fixed; left: 16px; bottom: 14px; color: var(--dsw-alias-label-dimmed);
    font-size: 11px; user-select: none; max-width: 340px;
  }
  .sidebar {
    width: 348px; height: 100%;
    background: var(--dsw-alias-bg-layer-1);
    border-left: 1px solid var(--dsw-alias-border-l2);
    display: flex; flex-direction: column;
  }
  .tabbar { /* host-provided tab title row, for illustration only (copied from the mockup) */
    display: flex; align-items: center; gap: 8px;
    height: 38px; padding: 0 12px; flex: none;
    border-bottom: 1px solid var(--dsw-alias-border-l1);
  }
  .tabbar .t-ico { display: grid; place-items: center; color: var(--dsw-alias-label-secondary); }
  .tabbar .t-title { font-weight: 600; font-size: 12.5px; }
  .tabbar .t-sp { flex: 1; }
  .tabbar .t-btn {
    width: 24px; height: 24px; border: 0; border-radius: 6px; background: none;
    color: var(--dsw-alias-label-dimmed); display: grid; place-items: center; cursor: default;
  }
  .tabbar .icon { display: block; }
  .pane-slot { flex: 1; min-height: 0; } /* host slot container: .zxe-pane gets height:100% inside */

  /* ---- Preview controls (modeled on the mockup controls area, theme toggle only) ---- */
  .controls {
    position: fixed; left: 16px; top: 16px; width: 250px;
    background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2);
    border-radius: 12px; padding: 12px 14px; font-size: 12px;
    box-shadow: 0 8px 28px rgba(0,0,0,.14);
  }
  .controls h3 { margin: 0 0 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
  .controls .btns { display: flex; flex-wrap: wrap; gap: 6px; }
  .controls button {
    font: inherit; font-size: 11.5px; cursor: pointer; border-radius: 7px;
    border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
    color: var(--dsw-alias-label-secondary); padding: 3px 9px;
  }
  .controls button:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .controls .cap { margin-top: 8px; color: var(--dsw-alias-label-dimmed); font-size: 11px; }
  @media (max-width: 900px) { .controls { display: none; } }`;

// Static icon <symbol>s: copied from mockup/pane.html:350-363 (for the tabbar illustration icons; the pane body inlines its own SVG and does not depend on these)
const SYMBOLS = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>
    <symbol id="i-tab" viewBox="0 0 20 20"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="13" height="13" rx="3"/><path d="M7 12.5V10c0-1.7 1.3-3 3-3s3 1.3 3 3v2.5"/></g></symbol>
    <symbol id="i-idle" viewBox="0 0 20 20"><g fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="10" cy="10" r="6.4"/></g><circle cx="10" cy="10" r="1.6" fill="currentColor"/></symbol>
    <symbol id="i-cancel" viewBox="0 0 20 20"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7.2"/><path d="M7.4 10h5.2"/></g></symbol>
  </defs>
</svg>`;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>zcode tasks · real-render preview (scripts/preview.mjs)</title>
<!--
  dsh-zcode-executor watch pane "real-render preview": generated by node scripts/preview.mjs, do not edit by hand.
  Difference from mockup/pane.html: the pane DOM is not hand-arranged; it is the output of rendering the real
  lib/client.js Body component through react-dom/server. The primitives module is not provided, so the pane's
  self-drawn icons and self-drawn Markdown fallback apply (the real fallback code path). Data comes from sample
  rows fed by the stub stream (the test/reducer.test.mjs set aligned with the mockup).
-->
<style>
${THEME_CSS}
${SHELL_CSS}
</style>
<style data-plugin="dsh-zcode-executor">
${paneCss}
</style>
</head>
<body>
${SYMBOLS}
<div class="stage">
  <aside class="sidebar" data-link="live">
    <div class="tabbar">
      <span class="t-ico"><svg class="icon" width="16" height="16"><use href="#i-tab"/></svg></span>
      <span class="t-title">zcode tasks</span>
      <span class="t-sp"></span>
      <span class="t-btn"><svg class="icon" width="14" height="14"><use href="#i-idle"/></svg></span>
      <span class="t-btn"><svg class="icon" width="14" height="14"><use href="#i-cancel"/></svg></span>
    </div>
    <!-- Body rendered DOM: renderToStaticMarkup(<Body store={store}/>), props passed down via slot inject -->
    <div class="pane-slot">
${dom}
    </div>
  </aside>
</div>

<!-- ======== Preview controls (not part of the pane) ======== -->
<div class="controls">
  <h3>Preview controls · not part of the pane</h3>
  <div class="btns">
    <button type="button" id="btnTheme">Toggle light / dark</button>
  </div>
  <div class="cap">The theme hook mirrors the mockup: body[data-ds-dark-theme] flips the --dsw-alias-* tokens. The pane body is a statically rendered snapshot; scope switching and the expand-reply button do not respond to clicks.</div>
</div>

<div class="preview-note">Real lib/client.js render · primitives absent (self-drawn fallback) · sample rows taken from the test/reducer.test.mjs set aligned with mockup/pane.html · generated at ${new Date().toISOString()}</div>

<script>
  // Preview controls: theme toggle (in the real implementation the host has already set body[data-ds-dark-theme]; the plugin only consumes the tokens)
  document.getElementById('btnTheme').addEventListener('click', () => {
    const dark = document.body.toggleAttribute('data-ds-dark-theme');
    document.getElementById('btnTheme').textContent = dark ? 'Dark now · click for light' : 'Toggle light / dark';
  });
</script>
</body>
</html>
`;

// ---- Self-check assertions: the six T6 visual-difference fixes plus the earlier cheap bonus checks; failure exits non-zero ----
// Token reconciliation: every --dsw-* name referenced by the plugin styles must be defined in THEME_CSS (the
// name set is based on measurements of the host app.asar) — prevents inventing short names the host
// does not have (root cause of the 2026-10-07 all-grayscale incident on a real machine)
const usedTokens = [...new Set([...paneCss.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]))];
const definedTokens = new Set([...THEME_CSS.matchAll(/--dsw-[a-z0-9-]+(?=\s*:)/g)].map((m) => m[0]));
const missingTokens = usedTokens.filter((t) => !definedTokens.has(t));
const checks = [
  ['Sample pending title "Pending: approval request (Bash)"', html.includes('Pending: approval request (Bash)')],
  ['Off-peak queued "#2"', html.includes('#2')],
  ['Ended row title prefers title: "T3-flaky-test" appears (that fixture row has a title and no task)', html.includes('T3-flaky-test')],
  ['Ended rows no longer expose the raw local id: "x_22bbbbbb" absent', !html.includes('x_22bbbbbb')],
  ['Ended row id fallback still works: "x_5f0d21ab" appears (an empty title does not count as a hit, no task)', html.includes('x_5f0d21ab')],
  ['Failed tool row visible: recentTools #4 (ok:false) gets zxe-bad (the tools area draws all 5 rows)', html.includes('zxe-bad')],
  ['Self-drawn Markdown list rendering: replyMarkdown "-" lines gather into <ul> (renderToStaticMarkup emits lowercase tags)', html.includes('<ul>')],
  ['Queued card task stays out of the title row: "tasks/T5-rename.md" appears exactly once (only the meta line)', (html.match(/tasks\/T5-rename\.md/g) ?? []).length === 1],
  ['Running card title row shows the session title: "T2-auth-flow" appears', html.includes('T2-auth-flow')],
  ['zxe- root class "zxe-pane"', html.includes('zxe-pane')],
  ['Plugin <style> captured and contains the pane root styles', paneCss.includes('.zxe-pane {')],
  ['Self-drawn icon fallback in use (zxe-icon, the real path when host icons are absent)', html.includes('zxe-icon')],
  ['Reply collapsing in use (the running card has exactly 1 "Expand reply" button; pending and ended cards with ≤2 lines render flat with no button. The style comments also mention "Expand reply", so only button elements are counted)', (html.match(/>Expand reply<\/button>/g) ?? []).length === 1],
  ['Reply collapsed to its first two lines by default (mirrors the CC mod): the running card has exactly one zxe-peek containing two <p>', (html.match(/<div class="zxe-peek"><p>[^<]*<\/p><p>[^<]*<\/p><\/div>/g) ?? []).length === 1],
  ['Unfolded replies render flat (mirrors the CC mod): short replies of pending and ended cards use zxe-flat to show the whole text (exactly 2 DOM classes; CSS rule text not counted)', (html.match(/class="zxe-reply zxe-flat"/g) ?? []).length === 2],
  ['Ended card reply no longer hidden: reply text "Client wrapper done" appears directly in the HTML (fold=false, flat)', html.includes('Client wrapper done')],
  ['Ended rows clickable (2026-10-07 spec): row carries role="button"', html.includes('role="button"')],
  [`Every --dsw-* token referenced by the plugin styles is defined in THEME_CSS (missing ${missingTokens.join(', ') || 'none'})`, missingTokens.length === 0],
];
const failed = checks.filter(([, ok]) => !ok);
for (const [label] of failed) console.error(`[preview] self-check failed: not found in HTML: ${label}`);
if (failed.length > 0) process.exit(1);

await mkdir(outDir, { recursive: true });
await writeFile(outPath, html);
console.log(`[preview] pane tab "${captured.tabDef ? captured.tabDef.id : '?'}" Body rendered, plugin styles ${paneCss.length} bytes`);
console.log(`[preview] output: ${outPath} (${html.length} bytes; self-check ${checks.length}/${checks.length} passed)`);
