// Behavior tests for lib/errors.mjs and lib/appserver.mjs.
// Pure-function cases (classify / findZcode / builtinProviderConfigPath / ExecutorError) get inputs directly;
// client cases always run against test/mock-appserver.mjs (T0.3): no real zcode spawn, no quota spent.
// The mock replicates 3.12.2 (verified.md "3.12.2 direct-probe measurements"): the provider table comes from the
// personal file written by startMock, create carries a model, and every turn plus generateText starts with one
// interaction/requestProviderRuntimeHeaders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ExecutorError } from '../lib/errors.mjs';
import { findZcode, classify, builtinProviderConfigPath, probeHandshake, AppServerClient, runtimeProviderPlatform } from '../lib/appserver.mjs';
import { buildPersonalProviderConfig } from '../lib/providers.mjs';
import { startMock, waitFor, readRecord, killAll } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 2026-09-29: when npm test runs inside a ZCode App session, the host environment carries variables such as
// ZCODE_BUILTIN_PROVIDER_CONFIG_FILE and ZCODE_PERSONAL_PROVIDER_CONFIG_FILE. Many cases in this file verify
// "should throw / fall back when these are unset"; leakage would skew them, and spawn cases would actually launch an
// app-server child that never completes its handshake, so the whole file never exits (the root cause of the full
// suite hanging). Tests always assume the host's ZCODE_* variables are absent (ZCODE_BIN is kept: users may
// intentionally point it at a dev build).
for (const k of Object.keys(process.env)) {
  if (k.startsWith('ZCODE_') && k !== 'ZCODE_BIN') delete process.env[k];
}

// after() safety net: reap stray processes and temp dirs (RULES §9)
const pids = [];
const mockDirs = [];
test.after(async () => {
  killAll(pids);
  for (const dir of mockDirs) await rm(dir, { recursive: true, force: true });
});

// Common shell for mock + client: collect notifications and stderr, register the pid, clean up in finally.
// providerAuth defaults to answering with startMock's apiKey (passing opts.providerAuth = null explicitly means no key).
// A spawn failure must still clean temp dirs and shut down the half-started client (T2.7 item 3)
async function withMock(script, opts, fn) {
  const mock = await startMock({ script });
  mockDirs.push(mock.dir);
  const notifications = [];
  const stderrLines = [];
  let client = null;
  try {
    client = await AppServerClient.spawn({
      zcodePath: mock.zcodePath,
      cwd: mock.dir,
      env: mock.env,
      secrets: opts.secrets ?? [],
      providerAuth: opts.providerAuth === undefined ? () => mock.apiKey : opts.providerAuth ?? undefined,
      onServerRequest: opts.onServerRequest,
      onNotification: (n) => notifications.push(n),
      onStderr: (line) => stderrLines.push(line),
    });
    pids.push(client.pid);
    return await fn({ client, notifications, stderrLines, recordPath: mock.recordPath, mock });
  } finally {
    if (client) await client.close({ timeoutMs: 2000 }).catch(() => {});
    await mock.cleanup();
  }
}

const WORKSPACE = { workspacePath: '/tmp/probe-ws', workspaceKey: '/tmp/probe-ws' };
// Model from startMock's default personal file (providerId fixed to zcode-executor)
const FLASH = { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } };
const createParams = (extra = {}) => ({ workspace: WORKSPACE, mode: 'build', titleGenerationEnabled: false, ...extra });
const create = (client, extra) => client.request('session/create', createParams(extra), { timeoutMs: 2000 });

const isResponse = (m) => m.id !== undefined && m.method === undefined;
const HEADERS_METHOD = 'interaction/requestProviderRuntimeHeaders';

test('ExecutorError: carries exitCode and details', () => {
  const err = new ExecutorError('cwd outside the allowlist, use the worktree directory instead', 2, { cwd: '/tmp/x' });
  assert.ok(err instanceof Error);
  assert.equal(err.message, 'cwd outside the allowlist, use the worktree directory instead');
  assert.equal(err.name, 'ExecutorError');
  assert.equal(err.exitCode, 2);
  assert.deepEqual(err.details, { cwd: '/tmp/x' });
});

test('ExecutorError: exitCode defaults to 1, details to an empty object', () => {
  const err = new ExecutorError('something went wrong');
  assert.equal(err.exitCode, 1);
  assert.deepEqual(err.details, {});
});

test('ExecutorError: object as second argument is treated as details, exit code stays default (review item 7)', () => {
  const err = new ExecutorError('the protocol layer does not set an exit code', { method: 'x' });
  assert.equal(err.exitCode, 1);
  assert.deepEqual(err.details, { method: 'x' });
});

test('classify: id + method is a server request', () => {
  assert.equal(classify({ id: 7, method: 'interaction/requestPermission', params: {} }), 'request');
});

test('classify: id without method is a response', () => {
  assert.equal(classify({ id: 7, result: { ok: 1 } }), 'response');
  assert.equal(classify({ id: 7, error: { code: 1, message: 'x' } }), 'response');
});

test('classify: no id with method is a notification', () => {
  assert.equal(classify({ method: 'session/event', params: {} }), 'notification');
});

test('classify: neither id nor method is classified as invalid', () => {
  // id without method always counts as a response (classification only checks field presence; malformed responses land here too)
  assert.equal(classify({ id: 7 }), 'response');
  assert.equal(classify({ params: {} }), 'invalid');
  assert.equal(classify(null), 'invalid');
  assert.equal(classify('hello'), 'invalid');
});

test('findZcode: prefers an explicit ZCODE_BIN argument (no global env change)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(dir);
  const bin = path.join(dir, 'zcode-bin.cjs');
  await writeFile(bin, '// fake\n');
  assert.equal(findZcode({ zcodeBin: bin }), path.resolve(bin));
});

test('findZcode: throws ExecutorError(1) when ZCODE_BIN points at a missing file', () => {
  assert.throws(() => findZcode({ zcodeBin: '/nonexistent/zcode-bin.cjs' }), (err) => err instanceof ExecutorError && err.exitCode === 1);
});

test('builtinProviderConfigPath: derives ../config/provider/zcode-builtin.json from zcode.cjs per the App directory layout', async () => {
  // Replicates <App>/Contents/Resources/{glm/zcode.cjs, config/provider/zcode-builtin.json} (docs/reference/zcode-app-server-protocol.md "3.12.2 changes")
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(dir);
  await mkdir(path.join(dir, 'glm'), { recursive: true });
  await mkdir(path.join(dir, 'config', 'provider'), { recursive: true });
  const zcode = path.join(dir, 'glm', 'zcode.cjs');
  await writeFile(zcode, '// fake\n');
  const builtin = path.join(dir, 'config', 'provider', 'zcode-builtin.json');
  // File not there yet: pre-3.12 Apps look like this, so it throws with a message that names the version gate and the env-var escape hatch.
  // env points at a temp dir: a real machine's ~/.zcode may hold a 4.0.0 runtime provider copy that would win first
  const opts = { builtinFile: '', env: { ZCODE_DATA_BASE_DIR: dir } };
  assert.throws(() => builtinProviderConfigPath(zcode, opts), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.match(err.message, /3\.12/);
    assert.match(err.message, /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE/);
    assert.equal(err.details.file, builtin);
    return true;
  });
  await writeFile(builtin, '{}');
  assert.equal(builtinProviderConfigPath(zcode, opts), builtin);
});

// The runtime copy's endpoint directory name = 'endpoint-' + first 32 hex chars of sha256(endpoint origin) (upstream zcode-builtin-cache-paths.ts)
const endpointKeyFor = (origin) => `endpoint-${createHash('sha256').update(origin).digest('hex').slice(0, 32)}`;

// Fixture replicating <dataBaseDir>/.zcode/v2/runtime/provider/<platform>/<version>/<endpointKey>/zcode-builtin.json.
// The platform defaults to runtimeProviderPlatform() (same algorithm as production): hardcoding darwin-aarch64 makes
// Linux CI miss the fixture, and the "other platform" fixture becomes the hit instead (exactly how the 3 failures in
// the v0.6.5 publish CI happened).
// OTHER_PLATFORM is guaranteed to differ from the current platform: linux-x86_64 on darwin, darwin-aarch64 elsewhere.
const OTHER_PLATFORM = runtimeProviderPlatform() === 'darwin-aarch64' ? 'linux-x86_64' : 'darwin-aarch64';
const mkRuntimeFile = async (home, { version, origin = 'https://zcode.z.ai', platform = runtimeProviderPlatform(), endpointKey } = {}) => {
  const dir = path.join(home, '.zcode', 'v2', 'runtime', 'provider', platform, version, endpointKey ?? endpointKeyFor(origin));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'zcode-builtin.json');
  await writeFile(file, '{}');
  return file;
};

test('builtinProviderConfigPath: from 4.0.0 on, prefers the newest version under runtime/provider for the current endpoint', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(home);
  const env = { ZCODE_DATA_BASE_DIR: home, ZCODE_ENV: 'production' };
  const old = await mkRuntimeFile(home, { version: '3.18.2' });
  const dev = await mkRuntimeFile(home, { version: '0.0.0-dev' });
  const latest = await mkRuntimeFile(home, { version: '4.0.0' });
  // Even rolling the old version's mtime forward must not win — sorting is version first, time second
  const now = new Date();
  await import('node:fs/promises').then((fs) => fs.utimes(old, now, now));
  const zcode = path.join(home, 'glm', 'zcode.cjs');
  await mkdir(path.dirname(zcode), { recursive: true });
  await writeFile(zcode, '// fake\n');
  // No App static files next to zcode.cjs and it still works: the runtime file hits first
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env }), latest);
  assert.ok(dev !== latest); // dev builds like 0.0.0-dev always lose to a real release
});

test('builtinProviderConfigPath: caches from another platform or endpoint are not candidates (review repro: same version, different endpoint, no cross-pick)', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(home);
  const env = { ZCODE_DATA_BASE_DIR: home, ZCODE_ENV: 'production' };
  // Cache with same platform and version but a different endpoint: even a newer mtime must not win (review High repro)
  const otherEndpoint = await mkRuntimeFile(home, { version: '4.0.0', origin: 'https://qa.example.invalid' });
  const now = new Date();
  await import('node:fs/promises').then((fs) => fs.utimes(otherEndpoint, now, now));
  // A cache on another platform does not count either
  await mkRuntimeFile(home, { version: '4.0.0', platform: OTHER_PLATFORM });
  const dir = path.join(home, 'app');
  await mkdir(path.join(dir, 'glm'), { recursive: true });
  await mkdir(path.join(dir, 'config', 'provider'), { recursive: true });
  const zcode = path.join(dir, 'glm', 'zcode.cjs');
  await writeFile(zcode, '// fake\n');
  const builtin = path.join(dir, 'config', 'provider', 'zcode-builtin.json');
  await writeFile(builtin, '{}');
  // Current endpoint (default https://zcode.z.ai) has no cache → falls to the App static file, never another endpoint's
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env }), builtin);
  // Only when env points at the other endpoint does it hit (the endpoint follows env, not cache freshness)
  const envQa = { ...env, ZCODE_ENDPOINT_ORIGIN: 'https://qa.example.invalid' };
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env: envQa }), otherEndpoint);
});

test('builtinProviderConfigPath: env that only swaps HOME resolves the cache under the new HOME (POSIX isolation, review r2 repro)', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(home);
  const homeB = path.join(home, 'B');
  const fileB = await mkRuntimeFile(homeB, { version: '4.0.0' });
  // env gives only HOME=B, no ZCODE_DATA_BASE_DIR: the data root must resolve to B, seeing no host caches
  const env = { HOME: homeB, ZCODE_ENV: 'production' };
  const zcode = path.join(home, 'glm', 'zcode.cjs');
  await mkdir(path.dirname(zcode), { recursive: true });
  await writeFile(zcode, '// fake\n');
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env }), fileB);
});

test('builtinProviderConfigPath: explicit ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in the injected env wins (review r2 repro)', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(home);
  // env has both a data-dir cache and an explicit file: the explicit file wins (same semantics as the CLI)
  await mkRuntimeFile(home, { version: '4.0.0' });
  const explicit = path.join(home, 'custom-builtin.json');
  await writeFile(explicit, '{}');
  const env = { ZCODE_DATA_BASE_DIR: home, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: explicit };
  const zcode = path.join(home, 'glm', 'zcode.cjs');
  await mkdir(path.dirname(zcode), { recursive: true });
  await writeFile(zcode, '// fake\n');
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env }), explicit);
  // A wrong path still throws (injected env paths are validated the same as process.env)
  assert.throws(
    () => builtinProviderConfigPath(zcode, { builtinFile: '', env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(home, 'nope.json') } }),
    (err) => err instanceof ExecutorError && /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE/.test(err.message),
  );
});

test('builtinProviderConfigPath: falls back to the App static file when runtime/provider has no builtin file', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-executor-test-'));
  mockDirs.push(home);
  const env = { ZCODE_DATA_BASE_DIR: home, ZCODE_ENV: 'production' };
  // runtime dir exists but the endpoint dir name is not our endpoint hash → not a candidate
  await mkRuntimeFile(home, { version: '4.0.0', endpointKey: 'endpoint-notourshash' });
  const dir = path.join(home, 'app');
  await mkdir(path.join(dir, 'glm'), { recursive: true });
  await mkdir(path.join(dir, 'config', 'provider'), { recursive: true });
  const zcode = path.join(dir, 'glm', 'zcode.cjs');
  await writeFile(zcode, '// fake\n');
  const builtin = path.join(dir, 'config', 'provider', 'zcode-builtin.json');
  await writeFile(builtin, '{}');
  assert.equal(builtinProviderConfigPath(zcode, { builtinFile: '', env }), builtin);
});

test('builtinProviderConfigPath: a relative path in the env var comes back absolute (off-peak version hashing uses the absolute path the child sees)', async () => {
  // The fixture has to be reachable from cwd by a relative path: on Windows the temp directory can sit on another
  // drive, from which path.relative has no relative answer, so the fixture is put under cwd there
  const base = path.isAbsolute(path.relative(process.cwd(), os.tmpdir())) ? process.cwd() : os.tmpdir();
  const dir = await mkdtemp(path.join(base, 'zcode-executor-test-'));
  mockDirs.push(dir);
  const builtin = path.join(dir, 'zcode-builtin.json');
  await writeFile(builtin, '{}');
  const rel = path.relative(process.cwd(), builtin);
  assert.ok(!path.isAbsolute(rel));
  assert.equal(builtinProviderConfigPath(null, { builtinFile: rel }), path.resolve(rel));
});

test('spawn: no personal provider file (neither argument nor env) → throws ExecutorError without spawning', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  const env = { ...mock.env };
  delete env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  assert.equal(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined); // absent from this test process too
  try {
    await assert.rejects(AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env }), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.match(err.message, /personal provider file/);
      assert.match(err.message, /ZCODE_PERSONAL_PROVIDER_CONFIG_FILE/);
      return true;
    });
  } finally {
    await mock.cleanup();
  }
});

test('spawn: builtin provider env var pointing at a missing file → throws ExecutorError before spawn (no child process)', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  const env = { ...mock.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/nonexistent/zcode-builtin.json' };
  try {
    await assert.rejects(
      AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env }),
      (err) => err instanceof ExecutorError && /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE env var points at a file that does not exist/.test(err.message),
    );
    assert.deepEqual(readRecord(mock.recordPath), []); // mock never started, record empty
  } finally {
    await mock.cleanup();
  }
});

test('mock: without the builtin provider env var it prints the verbatim cannot-locate line and exits 1 (layer-1 replica, spawns the mock directly)', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  const { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: _dropped, ...env } = mock.env;
  const proc = spawn(process.execPath, [mock.zcodePath, 'app-server', '--stdio'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  pids.push(proc.pid);
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const [code, signal] = await once(proc, 'exit');
    assert.deepEqual({ code, signal }, { code: 1, signal: null });
    assert.match(stderr, /无法定位 CLI ZCode Built-in Provider Config/); // CJK data (B): the real app's stderr line, reproduced by the mock
  } finally {
    proc.stdin.end();
    await mock.cleanup();
  }
});

test('spawn: explicit personalProviderFile overrides the one in env (model table follows the explicit file)', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  const other = path.join(mock.dir, 'other-provider.json');
  await writeFile(
    other,
    JSON.stringify(
      buildPersonalProviderConfig({
        providerId: 'x',
        apiFormat: 'anthropic-messages',
        baseURL: 'https://x.invalid',
        apiKey: { source: 'inline', value: 'mock-api-key-other' },
        models: [{ modelId: 'GLM-OTHER' }],
      }),
    ),
  );
  const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env, personalProviderFile: other });
  pids.push(client.pid);
  try {
    const created = await create(client, { model: { providerId: 'zcode-executor', modelId: 'GLM-OTHER', options: { reasoningLevel: 'high' } } });
    assert.deepEqual(created.settings.model.available.map((m) => m.ref.modelId), ['GLM-OTHER']);
    await assert.rejects(create(client, { model: FLASH }), (err) => err.details.code === -32603); // the env file's model is not in the table
  } finally {
    await client.close({ timeoutMs: 2000 });
    await mock.cleanup();
  }
});

test('spawn: the credential env vars of the host proxy itself never reach the child, even when the whole env is forwarded via opts.env; other vars pass through (audit D4)', async () => {
  const withheld = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
    // Off-list but stripped by name pattern (*_TOKEN / *_KEY / *_SECRET, case-insensitive)
    'ZCX_TEST_CLOUD_API_TOKEN', 'ZCX_TEST_SIGNING_KEY', 'zcx_test_session_secret'];
  const kept = ['ZCX_TEST_ORDINARY_VAR', 'ZCX_TEST_TOKENIZER', 'ZCODE_ZCX_TEST_SECRET', 'PATH'];
  const extraKept = kept.filter((name) => name !== 'PATH');
  const saved = Object.fromEntries([...withheld, ...extraKept].map((name) => [name, process.env[name]]));
  for (const name of withheld) process.env[name] = `host-secret-${name}`;
  for (const name of extraKept) process.env[name] = '1';
  const mock = await startMock({ script: { reportEnv: [...withheld, ...kept] } });
  mockDirs.push(mock.dir);
  try {
    // Both origins must be stripped: no env at all (runner, inherits process.env), and process.env passed wholesale as opts.env (doctor, off-peak self-check)
    for (const env of [mock.env, { ...process.env, ...mock.env }]) {
      const stderrLines = [];
      let client = null;
      try {
        client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env, onStderr: (line) => stderrLines.push(line) });
        pids.push(client.pid);
        await create(client); // wait for the mock to come up and finish printing those lines
        const reported = (name) => stderrLines.find((l) => l.includes(`mock: env ${name}=`))?.split('=').pop();
        for (const name of withheld) assert.equal(reported(name), 'unset', name);
        for (const name of kept) assert.equal(reported(name), 'set', name);
        // Stripped names get one line on our own stderr (names only), visible when debugging
        const note = stderrLines.find((l) => l.startsWith('appserver: ') && l.includes('GITHUB_TOKEN'));
        assert.ok(note, `stderr should have a line listing the stripped variable names, got: ${stderrLines.join(' | ')}`);
        assert.equal(stderrLines.some((l) => l.includes('host-secret-')), false, 'values must not leak into any output');
      } finally {
        if (client) await client.close({ timeoutMs: 2000 }).catch(() => {});
      }
    }
  } finally {
    await mock.cleanup();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('server requests without requestId: different params make two requests, each with its own handler, no shared answer (audit D9-3)', async () => {
  // The earlier fallback key was "method|session": a second approval request without requestId in the same session
  // would merge into the first and inherit its approval
  const seen = [];
  const ask = (command) => ({
    method: 'interaction/requestPermission',
    omitRequestId: true,
    params: { sessionId: 'sess_x', toolName: 'Bash', input: { command } },
  });
  await withMock(
    { serverRequests: [ask('ls'), ask('rm -rf ~')], resendIntervalMs: 40 },
    {
      onServerRequest: async (req) => {
        if (req.method !== 'interaction/requestPermission') return undefined;
        assert.equal(req.params.requestId, undefined);
        seen.push(req.params.input.command);
        await sleep(150); // stall until each request has been resent a few rounds: resends of the same request (params identical) still run the handler only once
        return req.params.input.command === 'ls' ? { decision: 'allow' } : { decision: 'deny', reason: 'denied by a human' };
      },
    },
    async ({ stderrLines }) => {
      const answered = () => stderrLines.filter((l) => l.includes('serverRequest interaction/requestPermission answered'));
      await waitFor(() => (answered().length >= 2 ? true : undefined), { timeoutMs: 3000 });
      assert.deepEqual([...seen].sort(), ['ls', 'rm -rf ~'], 'each request runs the handler once; resends do not re-run it');
      assert.deepEqual(
        answered().map((l) => JSON.parse(l.slice(l.indexOf('answered: ') + 'answered: '.length)).decision).sort(),
        ['allow', 'deny'],
      );
      const resent = stderrLines.filter((l) => l.includes('server-request interaction/requestPermission'));
      assert.ok(resent.length >= 4, `150ms handler + 40ms resend: both requests were resent (got ${resent.length})`);
      assert.ok(resent.every((l) => l.includes('requestId=(none)')));
    },
  );
});

test('create → runtimePreferences: handler runs once, every envelope gets the same default answer', async () => {
  let handlerCalls = 0;
  await withMock(
    { resendIntervalMs: 40 },
    {
      // Stall 150ms before handing back the default answer: meanwhile the mock resends like the real app (same requestId, new envelope id)
      onServerRequest: (req) => {
        if (req.method === 'session/requestRuntimePreferences') {
          handlerCalls += 1;
          return sleep(150).then(() => undefined);
        }
        return undefined;
      },
    },
    async ({ client, recordPath, stderrLines }) => {
      const created = await create(client, { persistence: 'immediate', thoughtLevel: 'high', model: FLASH });
      assert.match(created.session.sessionId, /^sess_/);
      assert.equal(created.settings.thoughtLevel.current, 'high'); // top-level thoughtLevel echoed
      // Real app 3.12.2 (2026-09-18): model.current echoes the ref, options.reasoningLevel follows top-level thoughtLevel
      assert.deepEqual(created.settings.model.current, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } });
      assert.deepEqual(created.session.model, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash' });
      // Server requests the mock sends do not enter the record file (it only records what it receives); count sends from stderr logs instead.
      // Wait for "answered" (resend loop stopped) before counting, otherwise new resends keep appearing during the snapshot
      await waitFor(() => (stderrLines.some((l) => l.includes('runtimePreferences answered')) ? true : undefined), { timeoutMs: 3000 });
      const sent = stderrLines.filter((l) => l.includes('server-request session/requestRuntimePreferences'));
      const envelopeIds = sent.map((l) => Number(l.match(/envelope=(\d+)/)?.[1]));
      assert.ok(envelopeIds.length >= 3); // 150ms handler + 40ms resend: at least 3 sends
      assert.equal(new Set(sent.map((l) => l.match(/requestId=(\S+)/)?.[1])).size, 1); // resends reuse one requestId
      assert.equal(new Set(envelopeIds).size, envelopeIds.length); // envelope ids all differ
      // The record file holds the received answers: exactly one per envelope, all with the built-in defaults (T0.2c: a missed answer leaves zcode hanging)
      const expected = {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      };
      const answers = await waitFor(() => {
        const r = readRecord(recordPath).filter(isResponse);
        return r.length >= envelopeIds.length ? r : undefined;
      }, { timeoutMs: 3000 });
      assert.equal(handlerCalls, 1); // handler ran exactly once
      assert.equal(answers.length, envelopeIds.length);
      assert.ok(answers.every((m) => JSON.stringify(m.result) === JSON.stringify(expected)));
      assert.deepEqual(new Set(answers.map((m) => m.id)), new Set(envelopeIds)); // every envelope answered
    },
  );
});

test('create with legacy runtimeModel field → -32602 Unrecognized key (layer-3 verbatim)', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(create(client, { runtimeModel: { model: FLASH } }), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.details.code, -32602);
      assert.match(err.message, /Invalid params — \(root\): Unrecognized key: "runtimeModel"/);
      return true;
    });
  });
});

test('create with a model missing from the table → -32603 verbatim Provider Registry error', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(create(client, { model: { providerId: 'zcode-executor', modelId: 'GLM-9', options: { reasoningLevel: 'high' } } }), (err) => {
      assert.equal(err.details.code, -32603);
      assert.match(err.message, /Provider Registry 中不存在 Model: zcode-executor\/GLM-9/); // CJK data (B): the app's own error text
      assert.equal(err.details.data.name, 'ModelProtocolError');
      return true;
    });
    // A wrong providerId gets the same message (real app 2026-09-18)
    await assert.rejects(create(client, { model: { providerId: 'nope', modelId: 'GLM-5.3', options: { reasoningLevel: 'high' } } }), (err) => {
      assert.match(err.message, /Provider Registry 中不存在 Model: nope\/GLM-5\.3/); // CJK data (B): the app's own error text
      return true;
    });
  });
});

test('create with model missing options.reasoningLevel → -32603 Reasoning level is required', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(create(client, { model: { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash' } }), (err) => {
      assert.equal(err.details.code, -32603);
      assert.match(err.message, /Reasoning level is required for zcode-executor\/GLM-5\.3-Flash/);
      return true;
    });
  });
});

test('create without model → first model in the table, level from top-level thoughtLevel or default max (real app 2026-09-18)', async () => {
  await withMock({}, {}, async ({ client }) => {
    const withLevel = await create(client, { thoughtLevel: 'low' });
    assert.deepEqual(withLevel.settings.model.current, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } });
    assert.equal(withLevel.settings.thoughtLevel.current, 'low');
    const bare = await create(client);
    assert.deepEqual(bare.settings.model.current, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'max' } });
    assert.equal(bare.settings.thoughtLevel.current, 'max');
  });
});

test('create with the level only in model.options and no top-level thoughtLevel → current has no options, thoughtLevel.current missing (real app 2026-09-18)', async () => {
  await withMock({}, {}, async ({ client }) => {
    const created = await create(client, { model: { providerId: 'zcode-executor', modelId: 'GLM-5.3', options: { reasoningLevel: 'max' } } });
    assert.deepEqual(created.settings.model.current, { providerId: 'zcode-executor', modelId: 'GLM-5.3' });
    assert.equal('current' in created.settings.thoughtLevel, false);
    assert.equal(created.settings.thoughtLevel.enabled, true);
  });
});

// ---------- v4/command (2026-09-21, checked against ZCode source + local probes, App 3.12.2) ----------

test('command(): stop against an idle session → ACK accepted with all envelope fields present (checked via the record file)', async () => {
  await withMock({}, {}, async ({ client, recordPath }) => {
    const created = await create(client);
    const ack = await client.command(created.session.sessionId, 'stop', {});
    // Local probe (App 3.12.2, 2026-09-21): type:"stop", payload:{} against an idle session → {status:"accepted"}
    assert.equal(ack.status, 'accepted');
    const envelope = readRecord(recordPath).filter((m) => m.method === 'v4/command').pop();
    assert.equal(envelope.params.clientId, 'zcode-executor');
    assert.equal(envelope.params.sessionId, created.session.sessionId);
    assert.equal(envelope.params.type, 'stop');
    assert.deepEqual(envelope.params.payload, {});
    // commandId is crypto.randomUUID(), issuedAt a millisecond timestamp
    assert.match(envelope.params.commandId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(typeof envelope.params.issuedAt, 'number');
  });
});

test('command(): sendText to a nonexistent session → throws ExecutorError, details carry proto.sessionNotFound', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(
      client.command('sess_missing', 'sendText', { text: 'a steer line', requestedDelivery: 'guide' }),
      (err) => {
        assert.ok(err instanceof ExecutorError);
        // Local probe (App 3.12.2, 2026-09-21): nonexistent sessionId → {status:"rejected", reasonCode:"proto.sessionNotFound"}
        assert.match(err.message, /v4 command sendText not accepted: rejected \(proto\.sessionNotFound\)/);
        assert.equal(err.details.reasonCode, 'proto.sessionNotFound');
        assert.equal(err.details.type, 'sendText');
        assert.equal(err.details.status, 'rejected');
        assert.equal(typeof err.details.commandId, 'string');
        return true;
      },
    );
  });
});

test('command(): sendText with an empty body → throws, details carry proto.invalidPayload and the real-app message', async () => {
  await withMock({}, {}, async ({ client }) => {
    const created = await create(client);
    // Local probe (App 3.12.2, 2026-09-21): empty body →
    // {status:"failed", reasonCode:"proto.invalidPayload", message:"input must not be empty"}
    await assert.rejects(client.command(created.session.sessionId, 'sendText', { text: '' }), (err) => {
      assert.match(err.message, /v4 command sendText not accepted: failed \(proto\.invalidPayload\): input must not be empty/);
      assert.equal(err.details.reasonCode, 'proto.invalidPayload');
      assert.equal(err.details.message, 'input must not be empty');
      return true;
    });
  });
});

test('missing personal file → empty model table, create with model rejected, create without model has no current', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  const env = { ...mock.env, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/nonexistent/provider.json' };
  const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env });
  pids.push(client.pid);
  try {
    await assert.rejects(create(client, { model: FLASH }), (err) => err.details.code === -32603);
    const bare = await create(client);
    assert.deepEqual(bare.settings.model.available, []);
    assert.equal('current' in bare.settings.model, false);
    assert.equal(bare.settings.thoughtLevel.enabled, false);
  } finally {
    await client.close({ timeoutMs: 2000 });
    await mock.cleanup();
  }
});

test('removed workspace/updateProviderRegistry and workspace/readState → -32601 Method not found (layer-2 verbatim)', async () => {
  await withMock({}, {}, async ({ client }) => {
    for (const method of ['workspace/updateProviderRegistry', 'workspace/readState']) {
      await assert.rejects(client.request(method, { workspace: WORKSPACE }, { timeoutMs: 2000 }), (err) => {
        assert.equal(err.details.code, -32601);
        assert.match(err.message, new RegExp(`Method not found: ${method.replace('/', '\\/')}`));
        return true;
      });
    }
  });
});

test('scenario hangs a method → request times out and the message names the method', async () => {
  await withMock({ hangMethods: ['session/list'] }, {}, async ({ client }) => {
    const startedAt = Date.now();
    await assert.rejects(client.request('session/list', {}, { timeoutMs: 200 }), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.match(err.message, /timed out waiting/);
      assert.match(err.message, /session\/list/);
      return true;
    });
    assert.ok(Date.now() - startedAt < 2000); // timed out as configured, not the default 30s
  });
});

test('exitAfter crashes the child: all pending requests reject, exited code 3', async () => {
  await withMock({ exitAfter: 'session/subscribe' }, {}, async ({ client }) => {
    const answered = client.request('session/subscribe', { sessionId: 'sess_x', deliveryKind: 'desktop-continuous' }, { timeoutMs: 3000 });
    const pending = client.request('session/list', {}, { timeoutMs: 3000 });
    assert.deepEqual(await answered, { eventSeq: 0, snapshot: {} }); // the exitAfter method itself gets its answer
    await assert.rejects(pending, (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.match(err.message, /exited/);
      assert.equal(err.details.method, 'session/list');
      return true;
    });
    const exitInfo = await client.exited;
    assert.deepEqual(exitInfo, { code: 3, signal: null });
  });
});

test('junkStdoutLine does not crash it; valid responses still flow', async () => {
  const junk = '<html>server busy</html>';
  await withMock({ junkStdoutLine: junk }, {}, async ({ client, stderrLines }) => {
    const result = await client.request('session/subscribe', { deliveryKind: 'desktop-continuous' }, { timeoutMs: 2000 });
    assert.deepEqual(result, { eventSeq: 0, snapshot: {} });
    await waitFor(() => (stderrLines.some((l) => l.includes(junk)) ? true : undefined));
    assert.ok(stderrLines.some((l) => l.startsWith('zcode: ')));
  });
});

test('close with ignoreEof escalates to SIGKILL and reports signal SIGKILL', async () => {
  await withMock({ ignoreEof: true }, {}, async ({ client }) => {
    const info = await client.close({ timeoutMs: 200 });
    assert.deepEqual(info, { code: null, signal: 'SIGKILL' });
  });
});

test('request rejects immediately once stdin is closed, without waiting out the timeout', async () => {
  // ignoreEof keeps the mock alive past EOF, simulating the "process not yet dead after close" window
  await withMock({ ignoreEof: true }, {}, async ({ client }) => {
    const startedAt = Date.now();
    void client.close({ timeoutMs: 5000 }); // stdin closed, process still alive
    await assert.rejects(client.request('anything', {}, { timeoutMs: 30_000 }), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.match(err.message, /the connection is closed/);
      assert.match(err.message, /anything/);
      return true;
    });
    assert.ok(Date.now() - startedAt < 2000); // failed immediately, no 30s wait
    await client.close({ timeoutMs: 200 }); // finish with SIGKILL
  });
});

test('unknown server request is answered -32601 and the answer lands in the record file', async () => {
  await withMock(
    { serverRequests: [{ method: 'mock/unknown', params: { reason: 'testing' } }] },
    { onServerRequest: () => undefined }, // nobody handles it → client answers -32601
    async ({ recordPath }) => {
      const record = await waitFor(() => {
        const r = readRecord(recordPath);
        const answers = r.filter((m) => isResponse(m) && m.error !== undefined);
        return answers.length >= 1 ? answers : undefined;
      });
      assert.equal(record[0].error.code, -32601);
      assert.match(record[0].error.message, /mock\/unknown/);
    },
  );
});

test('child stderr arrives via onStderr with the zcode: prefix', async () => {
  await withMock({}, {}, async ({ stderrLines }) => {
    await waitFor(() => (stderrLines.some((l) => l.startsWith('zcode: mock: started')) ? true : undefined));
    // When the host env has credential-shaped variables, the first line may be the "not passed to zcode" notice; find the started line by content
    assert.ok(stderrLines.find((l) => l.startsWith('zcode: mock: started')).includes('version='));
  });
});

test('after session/send the events arrive in order: turn.started, tool.updated, turn.completed', async () => {
  await withMock(
    {
      turns: [
        {
          events: [{ type: 'tool.updated', payload: { toolName: 'Bash', input: { command: 'ls' } } }],
        },
      ],
    },
    {},
    async ({ client, notifications }) => {
      const created = await create(client, { model: FLASH });
      const sessionId = created.session.sessionId;
      await client.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' }, { timeoutMs: 2000 });
      const sent = await client.request('session/send', { sessionId }, { timeoutMs: 2000 });
      assert.deepEqual(sent, { accepted: true });
      await waitFor(() =>
        notifications.some((n) => n.method === 'session/event' && n.params.type === 'turn.completed') ? true : undefined,
      );
      const events = notifications.filter((n) => n.method === 'session/event');
      assert.deepEqual(
        events.map((n) => n.params.type),
        ['turn.started', 'tool.updated', 'turn.completed'],
      );
      // T0.3c item 10: seq strictly increasing, all values pinned down
      assert.deepEqual(events.map((n) => n.params.seq), [1, 2, 3]);
      assert.equal(events.find((n) => n.params.type === 'turn.completed').params.payload.resultType, 'success');
    },
  );
});

test('session/list and session/close: created sessions are listed, close removes them', async () => {
  await withMock({}, {}, async ({ client }) => {
    const created = await create(client, { model: FLASH });
    const sessionId = created.session.sessionId;
    const list = await client.request('session/list', { workspace: WORKSPACE }, { timeoutMs: 2000 });
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].sessionId, sessionId);
    assert.equal(list.sessions[0].status, 'idle');
    const closed = await client.request('session/close', { sessionId }, { timeoutMs: 2000 });
    assert.deepEqual(closed, { closed: true });
    const afterClose = await client.request('session/list', { workspace: WORKSPACE }, { timeoutMs: 2000 });
    assert.deepEqual(afterClose.sessions, []);
  });
});

test('create builds settings.model.available from the personal file: one entry per model, levels low/high/max, default max (real app 2026-09-18)', async () => {
  await withMock({}, {}, async ({ client }) => {
    const { settings } = await create(client, { model: FLASH, thoughtLevel: 'high' });
    assert.deepEqual(
      settings.model.available.map((m) => m.ref),
      [
        { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash' },
        { providerId: 'zcode-executor', modelId: 'GLM-5.3' },
      ],
    );
    const first = settings.model.available[0];
    assert.equal(first.label, 'GLM-5.3-Flash');
    assert.equal(first.providerLabel, 'zcode-executor');
    assert.deepEqual(first.reasoning.levels.map((l) => l.value), ['low', 'high', 'max']);
    assert.equal(first.reasoning.defaultLevel, 'max');
    // 3.12.2's thoughtLevel has exactly these keys (no 3.11 defaultLevel)
    assert.deepEqual(settings.thoughtLevel, {
      available: [
        { value: 'low', label: 'low' },
        { value: 'high', label: 'high' },
        { value: 'max', label: 'max' },
      ],
      current: 'high',
      enabled: true,
    });
  });
});

test('probeHandshake: create(deferred) + close, returns settings; no session left in list, no send in the record', async () => {
  const mock = await startMock({});
  mockDirs.push(mock.dir);
  try {
    const settings = await probeHandshake({
      zcodePath: mock.zcodePath,
      env: mock.env,
      cwd: mock.dir,
      personalProviderFile: mock.personalProviderFile,
      providerAuth: () => mock.apiKey,
      model: FLASH,
      thoughtLevel: 'high',
    });
    assert.deepEqual(settings.model.current, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } });
    assert.equal(settings.model.available.length, 2);
    const record = readRecord(mock.recordPath);
    const methods = record.filter((m) => m.method !== undefined).map((m) => m.method);
    assert.deepEqual(methods, ['session/create', 'session/close']);
    assert.equal(record.find((m) => m.method === 'session/create').params.persistence, 'deferred');
  } finally {
    await mock.cleanup();
  }
});

test('sessions created deferred do not appear in session/list (real app 2026-09-18)', async () => {
  await withMock({}, {}, async ({ client }) => {
    const deferred = await create(client, { model: FLASH, persistence: 'deferred' });
    const listed = await create(client, { model: FLASH, persistence: 'immediate' });
    const list = await client.request('session/list', { workspace: WORKSPACE }, { timeoutMs: 2000 });
    assert.deepEqual(list.sessions.map((s) => s.sessionId), [listed.session.sessionId]);
    assert.deepEqual(await client.request('session/close', { sessionId: deferred.session.sessionId }, { timeoutMs: 2000 }), { closed: true });
  });
});

test('scenario with runtimeHeaders: requestProviderRuntimeHeaders arrives after turn.started, built-in answer carries the key, recorded as [REDACTED]', async () => {
  const seen = [];
  await withMock(
    { runtimeHeaders: true, turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'x' } }] }] },
    {
      onServerRequest: (req) => {
        if (req.method === HEADERS_METHOD) seen.push(req.params);
        return undefined; // hand over to the client's built-in answer
      },
    },
    async ({ client, notifications, recordPath, mock }) => {
      const created = await create(client, { model: FLASH });
      const sessionId = created.session.sessionId;
      await client.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' }, { timeoutMs: 2000 });
      await client.request('session/send', { sessionId, content: 'hi' }, { timeoutMs: 2000 });
      await waitFor(() => (notifications.some((n) => n.params?.type === 'turn.completed') ? true : undefined));
      assert.equal(seen.length, 1);
      // Only assert the two fields the client truly depends on (providerId selects the key, requestId dedupes); the rest of
      // params is mock replication whose real-app shape is pending checkpoint 5 (docs/reference "3.12.2 changes")
      assert.equal(seen[0].providerId, 'zcode-executor');
      assert.equal(typeof seen[0].requestId, 'string');
      // The turn still completes normally
      const types = notifications.filter((n) => n.method === 'session/event').map((n) => n.params.type);
      assert.deepEqual(types, ['turn.started', 'model.streaming', 'turn.completed']);
      // Answer in the record: headersApplied true, apiKey redacted
      const answers = readRecord(recordPath).filter((m) => isResponse(m) && m.result?.headersApplied !== undefined);
      assert.equal(answers.length, 1);
      assert.deepEqual(answers[0].result, { headersApplied: true, requestAuth: { apiKey: '[REDACTED]' } });
      assert.equal(JSON.stringify(readRecord(recordPath)).includes(mock.apiKey), false);
    },
  );
});

test('scenario with runtimeHeaders: providerAuth provides no key → answer is headersApplied:false plus a stderr line, and the turn.failed message is the errorMessage from the answer', async () => {
  await withMock(
    { runtimeHeaders: true, turns: [{ events: [{ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'must not arrive' } }] }] },
    { providerAuth: null },
    async ({ client, notifications, recordPath, stderrLines }) => {
      const created = await create(client, { model: FLASH });
      const sessionId = created.session.sessionId;
      await client.request('session/send', { sessionId, content: 'hi' }, { timeoutMs: 2000 });
      await waitFor(() => (notifications.some((n) => n.params?.type === 'turn.failed') ? true : undefined));
      const types = notifications.filter((n) => n.method === 'session/event').map((n) => n.params.type);
      assert.deepEqual(types, ['turn.started', 'turn.failed']);
      const failed = notifications.find((n) => n.params?.type === 'turn.failed');
      const answer = readRecord(recordPath).find((m) => isResponse(m) && m.result?.headersApplied !== undefined);
      assert.deepEqual(answer.result, { headersApplied: false, errorMessage: 'zcode-executor has no API key for provider zcode-executor, the model request cannot be sent' });
      // zcode.cjs: the failure message comes from the answer's errorMessage; only without one does the fixed verbatim text appear
      assert.equal(failed.params.payload.error.message, answer.result.errorMessage);
      assert.ok(stderrLines.some((l) => l.includes('appserver: no API key for provider zcode-executor')));
    },
  );
});

test('generateText: legacy modelRef field / missing selection / model not in the table are each rejected with the real-app verbatim message (layer 4)', async () => {
  await withMock({}, {}, async ({ client }) => {
    const base = { workspace: WORKSPACE, messages: [{ role: 'user', content: 'x' }], querySource: 'zcode-executor.review', maxOutputTokens: 1, operationId: 'review_x' };
    await assert.rejects(client.request('workspace/generateText', { ...base, modelRef: FLASH }, { timeoutMs: 2000 }), (err) => {
      assert.equal(err.details.code, -32602);
      assert.match(err.message, /selection: Invalid input: expected object, received undefined; \(root\): Unrecognized key: "modelRef"/);
      return true;
    });
    await assert.rejects(client.request('workspace/generateText', base, { timeoutMs: 2000 }), (err) => {
      assert.equal(err.details.code, -32602);
      assert.match(err.message, /selection: Invalid input: expected object, received undefined$/);
      return true;
    });
    await assert.rejects(
      client.request('workspace/generateText', { ...base, selection: { providerId: 'zcode-executor', modelId: 'NOPE', options: { reasoningLevel: 'high' } } }, { timeoutMs: 2000 }),
      (err) => {
        assert.equal(err.details.code, -32603);
        assert.match(err.message, /Provider Registry 中不存在 Model: zcode-executor\/NOPE/); // CJK data (B): the app's own error text
        return true;
      },
    );
  });
});

test('scenario with runtimeHeaders: generateText gets requestProviderRuntimeHeaders before its answer, result echoes selection', async () => {
  const seen = [];
  await withMock(
    { runtimeHeaders: true, generateText: { replies: ['Y'] } },
    {
      onServerRequest: (req) => {
        if (req.method === HEADERS_METHOD) seen.push(req.params);
        return undefined;
      },
    },
    async ({ client }) => {
      const result = await client.request(
        'workspace/generateText',
        { workspace: WORKSPACE, selection: FLASH, messages: [{ role: 'user', content: 'x' }], querySource: 'zcode-executor.review', maxOutputTokens: 1, operationId: 'review_x' },
        { timeoutMs: 2000 },
      );
      assert.equal(result.text, 'Y');
      assert.deepEqual(result.selection, FLASH);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].providerId, 'zcode-executor');
      assert.equal(typeof seen[0].requestId, 'string');
    },
  );
});

test('scenario with runtimeHeaders: generateText with headers not applied → -32031, message from the errorMessage in the answer', async () => {
  await withMock({ runtimeHeaders: true }, { providerAuth: null }, async ({ client }) => {
    await assert.rejects(
      client.request(
        'workspace/generateText',
        { workspace: WORKSPACE, selection: FLASH, messages: [{ role: 'user', content: 'x' }], querySource: 'zcode-executor.review', maxOutputTokens: 1, operationId: 'review_x' },
        { timeoutMs: 2000 },
      ),
      (err) => {
        assert.equal(err.details.code, -32031);
        assert.match(err.message, /has no API key for provider zcode-executor/);
        return true;
      },
    );
  });
  // Handler answers headersApplied:false itself with no errorMessage → fixed verbatim text
  await withMock({ runtimeHeaders: true }, { onServerRequest: (req) => (req.method === HEADERS_METHOD ? { headersApplied: false } : undefined) }, async ({ client }) => {
    await assert.rejects(
      client.request(
        'workspace/generateText',
        { workspace: WORKSPACE, selection: FLASH, messages: [{ role: 'user', content: 'x' }], querySource: 'zcode-executor.review', maxOutputTokens: 1, operationId: 'review_x' },
        { timeoutMs: 2000 },
      ),
      (err) => {
        assert.equal(err.details.code, -32031);
        assert.match(err.message, /Provider runtime headers were not applied before model request attempt\./);
        return true;
      },
    );
  });
});

test('scenario with runtimeHeaders: keys returned by providerAuth automatically join the stderr redaction list', async () => {
  await withMock(
    { runtimeHeaders: true, turns: [{ permission: { toolName: 'Bash', input: { command: 'ls' }, reason: 'test' } }] },
    {
      // The approval answer's reason deliberately embeds the key: the mock prints the whole answer to stderr
      // (permission answered: …), exercising the child stderr → client forwarding path, verifying redaction by
      // secrets before forwarding
      onServerRequest: () => undefined,
    },
    async ({ client, notifications, stderrLines, mock }) => {
      client.setHandlers({
        onServerRequest: (req) => (req.method === 'interaction/requestPermission' ? { decision: 'allow', reason: mock.apiKey } : undefined),
        onNotification: (n) => notifications.push(n),
      });
      const created = await create(client, { model: FLASH });
      await client.request('session/send', { sessionId: created.session.sessionId, content: 'hi' }, { timeoutMs: 2000 });
      // stderr and stdout are separate pipes; the forwarded line may still be in flight after completed arrives (2-core CI): wait for it
      const forwarded = await waitFor(() => {
        const lines = stderrLines.filter((l) => l.includes('permission answered'));
        return lines.length > 0 ? lines : undefined;
      });
      assert.equal(forwarded.length, 1);
      assert.ok(forwarded[0].includes('<redacted>'));
      assert.equal(stderrLines.some((l) => l.includes(mock.apiKey)), false);
    },
  );
});

test('server requests stop being resent once answered; the recorded answer count stops growing', async () => {
  await withMock({ resendIntervalMs: 50 }, {}, async ({ client, recordPath, stderrLines }) => {
    await create(client, { model: FLASH });
    // Wait for the first round of answers to land (mock logging "answered" means the resend loop stopped)
    await waitFor(() => (stderrLines.some((l) => l.includes('runtimePreferences answered')) ? true : undefined));
    const countAt = () => readRecord(recordPath).filter(isResponse).length;
    const before = countAt();
    await sleep(300); // enough for two mock resend rounds — if it were still resending
    assert.equal(countAt(), before); // T0.3c item 1: no new envelopes, no new answers after the answer
  });
});

test('subscribe without deliveryKind is rejected by the mock with -32602', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(client.request('session/subscribe', {}, { timeoutMs: 2000 }), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.details.code, -32602);
      assert.match(err.message, /deliveryKind/);
      return true;
    });
  });
});

test('mock exits with code 1 when its scenario file is unreadable', async () => {
  const mock = await startMock({ script: {} });
  mockDirs.push(mock.dir);
  // Point the scenario path handed to the child at a nonexistent location (T0.3c item 3: must not silently become all-defaults).
  // Mutate the env object itself, not process.env — spawn's env option overrides the global environment
  mock.env.MOCK_APPSERVER_SCRIPT = '/nonexistent/mock-script.json';
  const client = await AppServerClient.spawn({ zcodePath: mock.zcodePath, cwd: mock.dir, env: mock.env });
  pids.push(client.pid);
  try {
    const exitInfo = await client.exited;
    assert.deepEqual(exitInfo, { code: 1, signal: null });
  } finally {
    await client.close({ timeoutMs: 500 }).catch(() => {});
    await mock.cleanup();
  }
});

test('two mocks running side by side keep their scenarios independent', async () => {
  const modelA = [{ ref: { providerId: 'zcode-executor', modelId: 'GLM-A' }, reasoning: { levels: [{ value: 'high', label: 'high' }], defaultLevel: 'high' } }];
  const modelB = [{ ref: { providerId: 'zcode-executor', modelId: 'GLM-B' }, reasoning: { levels: [{ value: 'low', label: 'low' }], defaultLevel: 'low' } }];
  const mockA = await startMock({ script: { models: modelA } });
  const mockB = await startMock({ script: { models: modelB } });
  mockDirs.push(mockA.dir, mockB.dir);
  assert.equal(process.env.MOCK_APPSERVER_SCRIPT, undefined); // startMock does not touch global env
  const clientA = await AppServerClient.spawn({ zcodePath: mockA.zcodePath, cwd: mockA.dir, env: mockA.env });
  const clientB = await AppServerClient.spawn({ zcodePath: mockB.zcodePath, cwd: mockB.dir, env: mockB.env });
  pids.push(clientA.pid, clientB.pid);
  try {
    const stateA = await create(clientA);
    const stateB = await create(clientB);
    assert.equal(stateA.settings.model.available[0].ref.modelId, 'GLM-A');
    assert.equal(stateB.settings.model.available[0].ref.modelId, 'GLM-B');
  } finally {
    await clientA.close({ timeoutMs: 2000 });
    await clientB.close({ timeoutMs: 2000 });
    await mockA.cleanup();
    await mockB.cleanup();
  }
});

test('when models overrides the scenario, thought levels come from the reasoning.levels of each entry, and create checks model existence against them', async () => {
  const models = [
    { ref: { providerId: 'zcode-executor', modelId: 'GLM-9' }, label: 'GLM 9', reasoning: { levels: [{ value: 'high', label: 'high' }, { value: 'max', label: 'max' }], defaultLevel: 'high' } },
  ];
  await withMock({ models }, {}, async ({ client }) => {
    const state = await create(client);
    assert.deepEqual(state.settings.thoughtLevel, {
      available: [
        { value: 'high', label: 'high' },
        { value: 'max', label: 'max' },
      ],
      current: 'high',
      enabled: true,
    });
    await assert.rejects(create(client, { model: FLASH }), (err) => err.details.code === -32603); // the personal file's table was overridden away
  });
});

test('client.request on an unknown method also receives -32601', async () => {
  await withMock({}, {}, async ({ client }) => {
    await assert.rejects(client.request('mock/nope', {}, { timeoutMs: 2000 }), (err) => {
      assert.equal(err.details.code, -32601);
      return true;
    });
  });
});

test('runtimePreferences arrives after the create response, carrying sessionId and scope', async () => {
  const prefsSeen = [];
  await withMock(
    {},
    {
      onServerRequest: (req) => {
        if (req.method === 'session/requestRuntimePreferences') prefsSeen.push(req.params);
        return undefined;
      },
    },
    async ({ client }) => {
      const created = await create(client, { model: FLASH });
      // verified.md "requestRuntimePreferences ordering" row: it is sent after the create response.
      // Not asserting "it was not yet seen at resolve time": if both lines arrive in the same stdout chunk, the client
      // processes the second line synchronously before the await resumes — that happens on slow CI machines and is not an ordering bug
      assert.match(created.session.sessionId, /^sess_/);
      await waitFor(() => (prefsSeen.length >= 1 ? true : undefined)); // it arrives eventually
      assert.match(prefsSeen[0].sessionId, /^sess_/);
      assert.equal(prefsSeen[0].scope, 'runtime-materialization');
    },
  );
});

test('question passes through schema and toolCallId, supporting an ExitPlanMode-shaped payload', async () => {
  const seen = [];
  await withMock(
    {
      turns: [
        {
          question: {
            questions: [{ question: 'How does the plan look?', header: 'Plan', options: [{ label: 'Continue' }] }],
            schema: { interaction: 'plan_approval' },
            toolCallId: 'plan_1',
          },
        },
      ],
    },
    {
      onServerRequest: (req) => {
        if (req.method !== 'interaction/requestUserInput') return undefined; // the leading request goes to the built-in answer
        seen.push(req.params);
        // Valid answer shape for requestUserInput (verified.md "approvals" row)
        return { action: 'accept', content: { answers: {} } };
      },
    },
    async ({ client }) => {
      await create(client, { model: FLASH });
      await client.request('session/send', { sessionId: 'whatever' }, { timeoutMs: 2000 });
      await waitFor(() => (seen.length >= 1 ? true : undefined), { timeoutMs: 3000 });
      assert.equal(seen[0].schema.interaction, 'plan_approval');
      assert.equal(seen[0].toolCallId, 'plan_1');
      assert.equal(seen[0].questions.length, 1);
    },
  );
});

test('mock warns on stderr when an answer has the wrong shape', async () => {
  await withMock(
    {
      turns: [{ permission: { toolName: 'Bash', input: { command: 'ls' }, reason: 'test' } }],
    },
    {
      // Deliberately answer with the wrong shape: a permission answer should be {decision}, here it is {action}
      onServerRequest: (req) => (req.method === 'interaction/requestPermission' ? { action: 'allow' } : undefined),
    },
    async ({ client, stderrLines }) => {
      await create(client, { model: FLASH });
      await client.request('session/send', { sessionId: 'whatever' }, { timeoutMs: 2000 });
      await waitFor(() => (stderrLines.some((l) => l.includes('unexpected answer shape')) ? true : undefined));
      assert.ok(stderrLines.some((l) => l.includes('interaction/requestPermission')));
    },
  );
});

test('while pending, only the last 5 envelope ids are kept and only 5 answers are sent', async () => {
  let calls = 0;
  const notifications = [];
  let stderrRef = null;
  await withMock(
    { resendIntervalMs: 200 },
    {
      // Handler waits for 8 sends from the mock, then settles 50 ms later while the next send is still far off
      onServerRequest: async (req) => {
        if (req.method === 'session/requestRuntimePreferences') {
          calls += 1;
          // Wait for 8 sends from the mock (not for wall-clock time) so the count does not depend on timer drift.
          const deadline = Date.now() + 4000;
          while ((stderrRef?.filter((l) => l.includes('server-request session/requestRuntimePreferences')).length ?? 0) < 8 && Date.now() < deadline) await sleep(10);
          await sleep(50); // the 8th envelope has arrived; at a 200 ms interval the 9th send is ~150 ms away, so the answer count is 5 by construction
        }
        return undefined; // hand back to the client's built-in default answer
      },
      onNotification: (n) => notifications.push(n),
    },
    async ({ client, recordPath, stderrLines }) => {
      stderrRef = stderrLines;
      await client.request('session/create', createParams({ persistence: 'immediate', model: FLASH }), { timeoutMs: 5000 });
      const answers = await waitFor(() => {
        const list = readRecord(recordPath).filter(isResponse);
        return list.length >= 5 ? list : undefined;
      }, { timeoutMs: 3000 });
      await sleep(100); // let any in-flight answers land in the record
      assert.equal(calls, 1); // the handler still ran exactly once
      // T1.1b item 12: RULES §7 exception — of 10 envelopes only the last 5 get answers
      assert.equal(readRecord(recordPath).filter(isResponse).length, 5);
      assert.ok(answers.every((m) => JSON.stringify(m.result) === JSON.stringify({
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      })));
    },
  );
});
