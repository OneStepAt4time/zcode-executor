// This file owns: the JSON-RPC client for the zcode app-server — starting the subprocess (since 3.12 it needs
// the env vars pointing at the two provider files), pairing requests by id, sending the v4/command command
// envelopes and judging the ACK (command), deduplicating reverse requests and
// answering them automatically (including the provider runtime headers before a model request), forwarding
// notifications, and wrapping up the subprocess; plus locating the zcode binary and probing its
// version (findZcode / zcodeVersion), locating the built-in provider config (builtinProviderConfigPath,
// also the "App ≥ 3.12" criterion) and the zero-token handshake probe used by doctor and models (probeHandshake: create + close).
// Not responsible: the session lifecycle (when session/create and friends are called — that is lib/session.mjs's
// and the upper layers' business); the personal provider file's content and persistence (lib/providers.mjs); nor
// log persistence. Called by the workflow layer; depends only on lib/errors.mjs and lib/scrub.mjs.
// Protocol facts are in docs/reference/zcode-app-server-protocol.md, docs/verified.md (2026-09-07) and
// docs/verified.md (3.12.2 probes, 2026-09-18).
//
// Origin: parts of the logic are ported from zcode-acp-server 0.17.1 (Apache-2.0, William Wang,
// https://github.com/william0wang/zcode-acp), see NOTICE:
//   dist/backend/client.js — starting the subprocess, read-loop dispatch, request pairing, the stdin error fallback
//   dist/backend/resolve.js — locating zcode.cjs
//   dist/handlers/server-requests.js — deduplicating reverse requests by requestId
// Deviations are marked inline with "changed:".
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { scrubValues } from './scrub.mjs';

// verified.md, "direct-connection probe results", 2026-09-07: this reverse request arrives only after create
// succeeds, with params carrying sessionId and scope:"runtime-materialization"; it is one step of session
// materialization — it cannot be awaited, and should not be.
// Everything defaults to off so the executor side cannot bypass the gate and decide on its own or trigger
// built-in networking/memory side effects.
const RUNTIME_PREFERENCES_METHOD = 'session/requestRuntimePreferences';
const DEFAULT_RUNTIME_PREFERENCES = Object.freeze({
  nativeSearchEnhancementsEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
});

// verified.md, "3.12.2 direct-connection probe results" table row 5 (2026-09-18): zcode.cjs's host mode asks the
// client for runtime headers before a model request, expecting {headersApplied: true, requestAuth: {apiKey?,
// headers?}}; not answering within 180 seconds fails the model request — checkpoint 5 on a real device confirmed
// api-key providers never send it, and it is kept as the fallback for account-type providers. The key is provided
// by the providerAuth given at spawn, by params.providerId; without one, headersApplied:false is said outright, so
// the turn fails immediately rather than waiting out the full 180 seconds.
const RUNTIME_HEADERS_METHOD = 'interaction/requestProviderRuntimeHeaders';

// Since 3.12 the app-server reads the provider table from the files these two env vars point at
// (docs/reference/zcode-app-server-protocol.md, "3.12.2 changes"):
// when both are given, the CLI takes them verbatim, skips the CDN refresh, and never touches the user's
// ~/.zcode/v2/provider_config.json
const BUILTIN_FILE_ENV = 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE';
const PERSONAL_FILE_ENV = 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE';

// Audit D4: the host agent's own credentials are not handed to the zcode subprocess. This process is started from
// a host agent (Claude Code, Codex, Copilot CLI, Gemini CLI, Grok, Kimi), whose keys are often in the
// environment; the executor side's Bash inherits the subprocess environment verbatim, one `env` command reveals
// everything, and combined with WebFetch that becomes "read the host's keys → exfiltrate". zcode's own model keys
// go through the personal provider file and have no use for these (checked on 2026-10-08 against App 3.14.4's
// zcode.cjs: ANTHROPIC_API_KEY / OPENAI_API_KEY are only the AI SDK's fallback when no explicit key is given).
// No allowlist — missing a single HOME, PATH, proxy or locale variable breaks features;
// instead there are two layers, "a fixed list + a name rule": beyond the list, any name ending in _TOKEN / _KEY /
// _SECRET (case-insensitive, e.g. CLOUDFLARE_API_TOKEN, STRIPE_SECRET_KEY, SESSION_SECRET) is stripped, so newly
// appearing host or cloud-vendor credentials cannot slip through. ZCODE_-prefixed names are kept: that is zcode's
// own configuration (e.g. ZCODE_CREDENTIAL_SECRET is needed to decrypt the credentials file).
// GITHUB_TOKEN / GH_TOKEN are also stripped (Copilot CLI's credentials, and they can write to remote repos
// directly): when the executor's task needs GitHub credentials it goes through the machine's logged-in gh / git
// credential helpers, not env vars. Names inside opts.env are stripped the same way — doctor and the off-peak
// self-check pass process.env wholesale as opts.env, and "explicitly given means kept" would leak them.
const HOST_CREDENTIAL_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY', 'CODEX_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'XAI_API_KEY',
  'MOONSHOT_API_KEY', 'KIMI_API_KEY',
  'GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
];
const HOST_CREDENTIAL_SUFFIX = /_(?:TOKEN|KEY|SECRET)$/i;
const OWN_ENV_PREFIX = /^ZCODE_/i;

/** Is this env var name a host credential to strip: on the fixed list, or a name with the credential shape (zcode's own ZCODE_ ones excepted)? */
export function isHostCredentialEnv(name) {
  if (HOST_CREDENTIAL_ENV.includes(name)) return true;
  return HOST_CREDENTIAL_SUFFIX.test(name) && !OWN_ENV_PREFIX.test(name);
}

// The ZCode App installs zcode.cjs under fixed resource paths on macOS/Linux (decisions.md D2) and never puts it
// on PATH; other install locations, and Windows, are specified through the ZCODE_BIN env var.
function zcodeCandidates() {
  return [
    '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    path.join(os.homedir(), 'Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'),
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/usr/share/zcode/resources/glm/zcode.cjs',
  ];
}

/**
 * Returns zcode.cjs's absolute path: ZCODE_BIN first, then the ZCode App's resource directories; throws
 * ExecutorError when not found.
 * zcodeBin may be passed explicitly (saves changing the global env var); by default it is read from the environment.
 */
export function findZcode({ zcodeBin = process.env.ZCODE_BIN } = {}) {
  if (zcodeBin) {
    const resolved = path.resolve(zcodeBin);
    if (!existsSync(resolved)) {
      throw new ExecutorError(
        `ZCODE_BIN points at a file that does not exist: ${resolved}. Point it at zcode.cjs's absolute path, or delete the env var to use the default locations`,
      );
    }
    return resolved;
  }
  for (const candidate of zcodeCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  // Linux's extracted-directory location is not fixed, so when nothing is found the locating command is given too
  throw new ExecutorError(
    'cannot find zcode.cjs: the ZCode App is at none of these locations. Set the ZCODE_BIN env var to zcode.cjs\'s absolute path; '
      + "if you do not know where it is installed, search for it: find / -name zcode.cjs -path '*resources/glm*' 2>/dev/null",
  );
}

// Since ZCode 4.0.0 the model table no longer lives only in the static file inside the App bundle: at CLI startup
// a copy delivered at runtime is cached at
// <dataBaseDir>/.zcode/v2/runtime/provider/<platform>/<appVersion>/endpoint-<hash>/zcode-builtin.json.
// The three path segments and the hash algorithm copy upstream: platform is resolveZCodeBuiltinClientPlatform
// (darwin-aarch64 and the like), endpoint-<hash> is the first 32 hex digits of sha256(normalized endpoint origin)
// (provider-node/zcode-builtin-cache-paths.ts), and origin is resolved from env per
// resolveRuntimeZCodeEndpointOrigin (shared/zcodeEndpoint.ts); when env has ZCODE_ENV=test the TEST BASE_URL is
// read, otherwise the PRODUCTION one, defaulting to https://zcode.z.ai.
const RUNTIME_PROVIDER_ROOT_SEGMENTS = ['.zcode', 'v2', 'runtime', 'provider'];
const DEFAULT_ZCODE_ENDPOINT_ORIGIN = 'https://zcode.z.ai';

/** Copied from upstream zcode-builtin-cache-paths.ts: darwin-aarch64 / linux-x86_64 / windows-x86_64. */
export function runtimeProviderPlatform() {
  const target = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch;
  return `${target}-${arch}`;
}

/**
 * Copied from upstream resolveRuntimeZCodeEndpointOrigin: the effective env set (the one this call uses; at spawn
 * it is the subprocess env)
 * → origin string; an empty value or non-HTTP(S) returns null (treated as no runtime copy, falling back to the
 * App's static file without throwing —
 * a failed endpoint resolution must not block locating the built-in file, the same as upstream's "without an
 * activeFilePath use bundled").
 */
function runtimeEndpointOrigin(env) {
  const read = (k) => {
    const v = env?.[k];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const zcodeEnv = read('ZCODE_ENV')?.toLowerCase() === 'test' ? 'test' : 'production';
  const scoped = zcodeEnv === 'production'
    ? read('ZCODE_PRODUCTION_BASE_URL')
    : read('ZCODE_TEST_BASE_URL');
  const raw = read('ZCODE_BASE_URL') ?? read('ZCODE_ENDPOINT_ORIGIN') ?? scoped ?? DEFAULT_ZCODE_ENDPOINT_ORIGIN;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Under the runtime/provider tree, finds the newest zcode-builtin.json for "this machine's platform + current
 * endpoint": first the exact directory <root>/<platform>/<appVersion>/endpoint-<hash>/ (the hash is computed from
 * the origin); across several appVersion directories the newest wins by "version-number digit strings descending,
 * ties broken by file mtime" — the version directory name is the App version, and mtime only breaks in when the
 * same version was downloaded repeatedly. Any scan error (missing directory, insufficient permissions) counts as
 * nothing there and does not throw.
 * env is the environment set in effect for this call (spawn's subprocess env, the env passed by
 * providers/offpeak); both the endpoint and dataBaseDir come from it, keeping the subprocess and the host's data
 * directory from drifting apart.
 */
function newestRuntimeBuiltinFile(env, { platform = runtimeProviderPlatform(), appVersion } = {}) {
  // The home directory is resolved from the effective env rather than os.homedir(): on POSIX, when the subprocess
  // only had HOME changed, the data root follows that HOME
  // ZCODE_DATA_BASE_DIR > env.HOME/USERPROFILE > the system home directory
  const readEnv = (k) => (typeof env?.[k] === 'string' && env[k].trim()) ? env[k].trim() : undefined;
  const dataBaseDir = readEnv('ZCODE_DATA_BASE_DIR') ?? readEnv('HOME') ?? readEnv('USERPROFILE') ?? os.homedir();
  const origin = runtimeEndpointOrigin(env);
  if (!origin) return null;
  const endpointKey = `endpoint-${createHash('sha256').update(origin).digest('hex').slice(0, 32)}`;
  const root = path.join(dataBaseDir, ...RUNTIME_PROVIDER_ROOT_SEGMENTS, platform);
  let versionDirs;
  try {
    versionDirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const versionRank = (v) => {
    // '4.0.0' → [4,0,0]; a non-numeric tail such as '0.0.0-dev' counts as 0 (dev builds rank lowest, a real release always beats them)
    const nums = String(v).split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : 0));
    while (nums.length < 3) nums.push(0);
    return nums;
  };
  const candidates = [];
  for (const ver of versionDirs) {
    if (!ver.isDirectory()) continue;
    if (appVersion && ver.name !== appVersion) continue; // with the caller pinning a target App version, only that one counts
    const file = path.join(root, ver.name, endpointKey, 'zcode-builtin.json');
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      continue; // this version directory has no cache for the current endpoint, or it cannot be read
    }
    candidates.push({ file, versionDir: ver.name, mtime });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const va = versionRank(a.versionDir);
    const vb = versionRank(b.versionDir);
    for (let i = 0; i < 3; i += 1) {
      if (va[i] !== vb[i]) return vb[i] - va[i];
    }
    return b.mtime - a.mtime;
  });
  return candidates[0].file;
}

/**
 * Derives the App's own built-in provider config from the zcode.cjs path: on both platforms the App directory
 * layout has Resources/glm/zcode.cjs beside Resources/config/provider/zcode-builtin.json
 * (docs/reference/zcode-app-server-protocol.md, "3.12.2 changes").
 * A missing file throws ExecutorError — Apps older than 3.12 do not have it, so it doubles as the version gate
 * (`--version` prints 0.16.5 on both 3.11 and 3.12 and cannot tell them apart). The return value is always an
 * absolute path (a relative path from the env var is resolved against cwd too).
 * The env parameter = the environment set in effect for this call (at spawn, the assembled subprocess env; without
 * it, process.env): the runtime copy's dataBaseDir (ZCODE_DATA_BASE_DIR > env's HOME/USERPROFILE > the system home
 * directory) and the endpoint origin are both resolved from it, so the file handed to the subprocess matches the
 * data directory the subprocess itself sees.
 */
export function builtinProviderConfigPath(zcodePath, { builtinFile, env = process.env } = {}) {
  // The builtinFile parameter wins over env, making sure an explicitly injected standalone env is not overridden by the host's process.env
  const explicitFile = builtinFile || env?.[BUILTIN_FILE_ENV];
  // When the env var points somewhere, only that counts (the App installed elsewhere, or trying the CDN-refreshed
  // live copy); a wrong pointer is said outright, never silently falling back to the default location
  if (explicitFile) {
    if (!existsSync(explicitFile)) {
      throw new ExecutorError(
        `the ${BUILTIN_FILE_ENV} env var points at a file that does not exist: ${explicitFile}. Point it at zcode-builtin.json's absolute path, or delete the env var to use the default location`,
        { zcode: zcodePath, file: explicitFile },
      );
    }
    // An absolute path is returned: it goes into the subprocess env, and the off-peak authorization's version
    // hash is computed over exactly this path as the CLI sees it (verified.md, "off-peak task probe", 2026-09-27)
    return path.resolve(explicitFile);
  }
  // Since 4.0.0 the model table arrives at runtime: first look for the newest copy for platform + current
  // endpoint, and only then the App's static file
  const runtime = newestRuntimeBuiltinFile(env);
  if (runtime) return path.resolve(runtime);
  const file = path.resolve(path.dirname(zcodePath), '../config/provider/zcode-builtin.json');
  if (!existsSync(file)) {
    throw new ExecutorError(
      `cannot find the ZCode built-in provider config: ${file}. The ZCode App is older than 3.12 (this plugin supports 3.12+) or the directory layout differs; `
        + `upgrade the ZCode App, or set the ${BUILTIN_FILE_ENV} env var to zcode-builtin.json's absolute path`,
      { zcode: zcodePath, file },
    );
  }
  return file;
}

/**
 * Runs `node zcode.cjs --version` and returns the version string. The environment matches spawn's (NO_COLOR,
 * ELECTRON_RUN_AS_NODE, no ZCODE_MODEL, verified.md 2026-09-07); with a timeout (RULES §3).
 * Failing to start, timeout, non-zero exit and empty output all throw ExecutorError.
 */
export function zcodeVersion(zcodePath = findZcode(), { timeoutMs = 15_000 } = {}) {
  const env = { ...process.env, NO_COLOR: '1', ELECTRON_RUN_AS_NODE: '1' };
  delete env.ZCODE_MODEL;
  try {
    const out = execFileSync(process.execPath, [zcodePath, '--version'], {
      env,
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    const version = String(out).trim();
    if (!version) throw new Error('--version produced no output');
    return version;
  } catch (err) {
    // The subprocess stderr is trimmed to 500 chars into details to help debugging
    const stderr = String(err?.stderr ?? '').slice(0, 500);
    throw new ExecutorError(
      `running zcode --version failed (${zcodePath}): ${err.message}. Confirm the file is zcode.cjs and can be executed by node directly`,
      { zcode: zcodePath, stderr: stderr || null },
    );
  }
}

/**
 * The zero-token handshake probe for doctor / models: spawn → session/create → session/close → wrap up,
 * returning create's settings (model.available should carry the personal-file provider's models; current /
 * thoughtLevel echo the choice). No send, no generateText.
 * persistence is 'deferred' (real-device 3.12.2 probe, 2026-09-18: a session created deferred creates fine, close
 * answers {closed:true}, and session/list before and after does not list it — each doctor run leaves nothing in
 * the App's task list).
 * cwd is only the subprocess's and the workspace's path; the temp directory is a fine default; secrets and env go
 * to spawn verbatim.
 * model has the shape {providerId, modelId, options:{reasoningLevel}} (buildModelSelection); without it the
 * app-server uses the table's first model.
 */
export async function probeHandshake({
  personalProviderFile,
  providerAuth,
  model,
  thoughtLevel,
  cwd = os.tmpdir(),
  timeoutMs = 20_000,
  zcodePath,
  env,
  secrets,
} = {}) {
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  const client = await AppServerClient.spawn({ cwd, zcodePath, env, secrets, personalProviderFile, providerAuth });
  try {
    const params = { workspace, mode: 'build', persistence: 'deferred', titleGenerationEnabled: false };
    if (thoughtLevel !== undefined) params.thoughtLevel = thoughtLevel;
    if (model !== undefined) params.model = model;
    const created = await client.request('session/create', params, { timeoutMs });
    await client.request('session/close', { sessionId: created.session.sessionId }, { timeoutMs });
    return created.settings;
  } finally {
    await client.close({ timeoutMs: 5000 });
  }
}

/**
 * Classifies a message by whether the envelope has id / method (pure function, never touches the process):
 * id+method a reverse request; id without method a response; method without id a notification; neither, invalid.
 */
export function classify(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return 'invalid';
  const hasId = msg.id !== undefined;
  const hasMethod = msg.method !== undefined;
  if (hasId && hasMethod) return 'request';
  if (hasId) return 'response';
  if (hasMethod) return 'notification';
  return 'invalid';
}

/**
 * The dedup key of a reverse request. With a requestId, it is recognized by that (resends carry the same
 * requestId, the "reverse requests" row of verified.md).
 * Without one (on a real device only session/requestRuntimePreferences has been seen), it is recognized by
 * "method + full params": a resend's params are byte-for-byte identical, land in the same key, and the handler
 * runs once; different params are two requests, each going through its own handler.
 * Changed (audit D9-③): the earlier fallback key was "method|session", so a second approval request without a
 * requestId in the same session would merge into the first and inherit its allow. Hashing keeps large params
 * (Write's body) from sitting in the map as whole keys.
 */
function dedupKeyOf(method, params) {
  const { requestId } = params;
  if (typeof requestId === 'string' && requestId !== '') return requestId;
  return `${method}|${createHash('sha256').update(JSON.stringify(params)).digest('hex')}`;
}

/**
 * One client manages one app-server subprocess.
 * - The Promise returned by request() is paired by id; a peer error, a timeout, or the subprocess exiting all
 *   reject with ExecutorError, whose details carry error.data (the JSON-RPC error's useful part is in data.details).
 * - Reverse requests go to onServerRequest: the same params.requestId invokes the callback once (verified.md's
 *   "app-server protocol" table, "reverse requests" row: an unanswered reverse request is re-sent every second
 *   with the same requestId and a different envelope id each time);
 *   once a result exists, every recorded envelope id is answered, and later resends get the cached answer; a
 *   throwing callback responds respondError to all ids.
 *   The cache lives only until the turn boundary (forgetSettledServerRequests); requests without a requestId are
 *   recognized by "method + full params" (dedupKeyOf).
 * - session/requestRuntimePreferences falling through the handler answers with the built-in defaults;
 *   interaction/requestProviderRuntimeHeaders falling through answers {headersApplied:true, requestAuth:{apiKey}}
 *   with the key providerAuth gives, or {headersApplied:false, errorMessage} without one.
 */
export class AppServerClient {
  #proc;
  #opts;
  #pending = new Map();
  // dedup key → {ids: envelope id list, settled, result, error}; when a resend changes the envelope id, each is answered in turn
  #serverRequests = new Map();
  // Changed: request ids start at one million, above the app-server reverse requests' low range, so the two
  // sides' colliding ids cannot be misread as a response.
  #nextId = 1_000_000;
  #requestTimeoutMs;
  #exitInfo = null;
  #exitedPromise;
  #exitedResolve;
  #closeStarted = false;

  /**
   * @param {object} opts
   * @param {string} [opts.zcodePath] zcode.cjs absolute path; findZcode() by default
   * @param {string} opts.cwd the subprocess's and the workspace's cwd
   * @param {number} [opts.requestTimeoutMs] request()'s default timeout, 30000
   * @param {object} [opts.env] appended into the subprocess environment (merged with process.env, same names override);
   *   NO_COLOR=1 and ELECTRON_RUN_AS_NODE=1 are always added, ZCODE_MODEL always removed,
   *   and the host agent's credentials stripped (isHostCredentialEnv: the fixed list + *_TOKEN/*_KEY/*_SECRET), whether they came from process.env or here
   * @param {string} [opts.personalProviderFile] the personal provider file's absolute path (written by lib/providers.mjs's
   *   writePersonalProviderFile). Goes into ZCODE_PERSONAL_PROVIDER_CONFIG_FILE; precedence: here > opts.env >
   *   process.env > throw ExecutorError (without a personal file create always fails, so it is reported early)
   * @param {(providerId: string) => (string|undefined)} [opts.providerAuth] when answering requestProviderRuntimeHeaders,
   *   fetches the apiKey by providerId; missing or empty → headersApplied:false
   * @param {string[]} [opts.secrets] secret values to scrub from this process's stderr forwarding (say the registry's apiKey);
   *   a key answered by providerAuth is added here automatically
   * @param {(req: {id, method, params}) => (object|Promise<object>|undefined)} [opts.onServerRequest]
   * @param {(n: {method, params}) => void} [opts.onNotification] called for every notification, unfiltered
   * @param {(line: string) => void} [opts.onStderr] the subprocess's stderr and odd stdout lines; this process's stderr by default
   */
  static async spawn(opts = {}) {
    const {
      zcodePath,
      cwd,
      requestTimeoutMs = 30_000,
      env: extraEnv,
      personalProviderFile,
      providerAuth,
      secrets = [],
      onServerRequest,
      onNotification,
      onStderr,
    } = opts;
    const zcode = zcodePath ?? findZcode();
    // verified.md 2026-09-07: NO_COLOR=1, ELECTRON_RUN_AS_NODE=1, and ZCODE_MODEL removed
    const env = { ...process.env, ...extraEnv, NO_COLOR: '1', ELECTRON_RUN_AS_NODE: '1' };
    delete env.ZCODE_MODEL;
    const withheld = Object.keys(env).filter((name) => env[name] !== undefined && isHostCredentialEnv(name));
    for (const name of withheld) delete env[name];
    // docs/reference/zcode-app-server-protocol.md, "3.12.2 changes": the two provider-file env vars. Explicit
    // parameter > opts.env > process.env;
    // the built-in file can still be derived from zcode.cjs's location, the personal file cannot — without it
    // create is sure to fail, so it is reported here
    if (personalProviderFile) env[PERSONAL_FILE_ENV] = personalProviderFile;
    if (!env[PERSONAL_FILE_ENV]) {
      throw new ExecutorError(
        `starting the zcode app-server needs the personal provider file: spawn got no personalProviderFile and the environment has no ${PERSONAL_FILE_ENV}. `
          + 'Write one with lib/providers.mjs\'s writePersonalProviderFile before spawning',
        { zcode },
      );
    }
    env[BUILTIN_FILE_ENV] = builtinProviderConfigPath(zcode, { builtinFile: env[BUILTIN_FILE_ENV], env });
    const proc = spawn(process.execPath, [zcode, 'app-server', '--stdio'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // its own process group, so a wrap-up timeout can SIGKILL the whole group and leave none of zcode's orphan subprocesses (ported from client.js)
    });
    const client = new AppServerClient(proc, {
      requestTimeoutMs,
      secrets: [...secrets],
      providerAuth,
      onServerRequest,
      onNotification,
      onStderr,
    });
    // A spawn failure (execPath would not start) goes through the async 'error' event; it does not throw synchronously
    const spawned = once(proc, 'spawn');
    const failed = once(proc, 'error').then(([err]) => {
      throw err;
    });
    failed.catch(() => {}); // the losing branch's rejection must not become unhandled
    try {
      await Promise.race([spawned, failed]);
    } catch (err) {
      throw new ExecutorError(
        `failed to start the zcode app-server: ${err.message}. Confirm the ZCode App is installed, or set ZCODE_BIN to point at zcode.cjs`,
        { zcode },
      );
    }
    // Only the names are reported: should the executor's task one day fail over a missing variable, runner.log
    // shows it was dropped here
    if (withheld.length > 0) client.#note(`appserver: the host agent's credential env vars were not passed to zcode: ${withheld.join(', ')}`);
    // For the readiness criterion's boundary see decisions D26
    return client;
  }

  constructor(proc, opts) {
    this.#proc = proc;
    this.#opts = opts;
    this.#requestTimeoutMs = opts.requestTimeoutMs;
    this.#exitedPromise = new Promise((resolve) => {
      this.#exitedResolve = resolve;
    });
    createInterface({ input: proc.stdout }).on('line', (line) => this.#onLine(line));
    createInterface({ input: proc.stderr }).on('line', (line) => this.#note(`zcode: ${line}`));
    // A stdin write failure (EPIPE) is an async 'error' event; uncaught it would crash this process (ported from client.js)
    proc.stdin?.on('error', (err) => this.#note(`appserver: stdin write failed: ${err.message}`));
    proc.on('error', (err) => this.#settleExit(null, null, err));
    proc.on('exit', (code, signal) => this.#settleExit(code, signal, null));
  }

  /** Promise<{code, signal}>: fulfills when the subprocess exits. */
  get exited() {
    return this.#exitedPromise;
  }

  get pid() {
    return this.#proc.pid;
  }

  /**
   * wholesale-replaces the reverse-request / notification handlers given at spawn (for attachSession taking over
   * the routing); fields not passed become undefined. Dedup, cached answers and the like are untouched; only the
   * callbacks change.
   */
  setHandlers(handlers = {}) {
    this.#opts.onServerRequest = handlers.onServerRequest;
    this.#opts.onNotification = handlers.onNotification;
  }

  /**
   * Called at the turn boundary (the start of Session.send): forget the reverse requests that already have a
   * result. A cached answer should only ever serve a late resend of the same request; keeping it across a turn
   * becomes a hazard — if the peer ever reuses a requestId, the previous turn's allow would be answered verbatim
   * to the new request and the handler (the gate) would never run (audit D9-③). Requests without a result yet are
   * kept: those are pending suspensions, and resends still need them to aggregate.
   */
  forgetSettledServerRequests() {
    for (const [key, entry] of this.#serverRequests) {
      if (entry.settled) this.#serverRequests.delete(key);
    }
  }

  /**
   * Sends a request and waits for the result. Without timeoutMs, the spawn-time requestTimeoutMs is used.
   * @returns {Promise<object>}
   */
  request(method, params, { timeoutMs } = {}) {
    if (this.#exitInfo) return Promise.reject(this.#deadError(method));
    const limit = timeoutMs ?? this.#requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      // Send first, register second: the response can only arrive in a later event loop turn, so no pairing is missed
      if (!this.#send({ id, method, params: params ?? {} })) {
        reject(new ExecutorError(`the connection is closed, request ${method} was not sent. The subprocess may be wrapping up; start it again and retry`, { method }));
        return;
      }
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new ExecutorError(
            `timed out waiting for the ${method} result (${limit}ms). zcode may be hung: retry, or check the logs under ~/.zcode/cli/log/`,
            { method, timeoutMs: limit },
          ),
        );
      }, limit);
      this.#pending.set(id, { resolve, reject, timer, method });
    });
  }

  /**
   * Sends one v4 command and waits for the ACK (checked against the ZCode source on 2026-09-21 + a local probe on
   * App 3.12.2). v4 and the old session/* share one NDJSON stream; params is the command envelope
   * (commandId/clientId/sessionId/type/issuedAt/payload) — no v4 topic subscription or handshake needed first; the
   * gateway only checks the session exists, and sessions made by the old session/create work the same.
   * An ACK status of accepted | noop | duplicate counts as success; anything else (rejected | stale | failed)
   * throws ExecutorError with details { type, status, reasonCode, message, commandId }.
   * @returns {Promise<object>} the ACK ({commandId, status, revisionAtDecision, reasonCode?, message?, result?})
   */
  async command(sessionId, type, payload, { timeoutMs } = {}) {
    const envelope = {
      commandId: randomUUID(),
      clientId: 'zcode-executor',
      sessionId,
      type,
      issuedAt: Date.now(),
      payload: payload ?? {},
    };
    const ack = await this.request('v4/command', envelope, { timeoutMs });
    const status = ack?.status;
    if (status !== 'accepted' && status !== 'noop' && status !== 'duplicate') {
      const { reasonCode, message } = ack ?? {};
      throw new ExecutorError(
        `v4 command ${type} not accepted: ${status ?? 'no status'} (${reasonCode ?? 'no reason'})${message ? ': ' + message : ''}`,
        { type, status, reasonCode, message, commandId: envelope.commandId },
      );
    }
    return ack;
  }

  /** Sends a notification (no id, no response). */
  notify(method, params) {
    this.#send({ method, params: params ?? {} });
  }

  /** Answers a reverse request. */
  respond(id, result) {
    this.#send({ id, result });
  }

  /** Answers a reverse request with an error. */
  respondError(id, { code, message }) {
    this.#send({ id, error: { code, message } });
  }

  /**
   * Wraps up: stdin EOF lets the app-server exit by itself (verified.md 2026-09-07: exit code 0 after EOF);
   * on timeout the process group gets SIGKILL. Returns {code, signal}.
   */
  async close({ timeoutMs = 5000 } = {}) {
    if (this.#exitInfo) return this.#exitInfo;
    if (!this.#closeStarted) {
      this.#closeStarted = true;
      try {
        this.#proc.stdin.end();
      } catch {
        // stdin is already gone; the wrap-up goal is unchanged
      }
    }
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const info = await Promise.race([this.#exitedPromise, timeout]);
    clearTimeout(timer);
    if (info) return info;
    this.#note('appserver: wrap-up timed out, SIGKILL to the process group');
    try {
      process.kill(-this.#proc.pid, 'SIGKILL');
    } catch {
      try {
        this.#proc.kill('SIGKILL');
      } catch {
        // the process already exited
      }
      // Without POSIX process groups this falls back to a single-process kill (decisions D26)
    }
    return this.#exitedPromise;
  }

  // ---------- internals ----------

  #onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return; // an empty line carries nothing, skipped
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.#note(`zcode: a non-JSON line appeared on stdout, ignored: ${trimmed.slice(0, 200)}`);
      return;
    }
    const kind = classify(msg);
    if (kind === 'response') this.#resolvePending(msg);
    else if (kind === 'request') this.#onServerRequest(msg);
    else if (kind === 'notification') this.#opts.onNotification?.({ method: msg.method, params: msg.params });
    else this.#note(`zcode: an unclassifiable message appeared, ignored: ${trimmed.slice(0, 200)}`);
  }

  #onServerRequest(msg) {
    const params = msg.params ?? {};
    // verified.md's "app-server protocol" table, "reverse requests" row: an unanswered reverse request is re-sent
    // every second, same requestId, a different envelope id each time
    const dedupKey = dedupKeyOf(msg.method, params);
    let entry = this.#serverRequests.get(dedupKey);
    if (entry) {
      if (entry.settled) {
        this.#replyEntry(msg.id, entry); // the handler runs once; resends are answered from the cache
      } else {
        entry.ids.push(msg.id); // no result yet: note this envelope id so it is answered together when the result lands
        // RULES §7 exception: a suspension may go unanswered for a long time, so only the last 5 envelope ids are
        // kept; earlier resends are no longer answered, keeping ids from growing without bound during a long suspension
        if (entry.ids.length > 5) entry.ids.shift();
      }
      return;
    }
    entry = { ids: [msg.id], settled: false, result: undefined, error: undefined };
    this.#serverRequests.set(dedupKey, entry);
    void this.#dispatchServerRequest(msg, entry);
  }

  async #dispatchServerRequest(msg, entry) {
    const params = msg.params ?? {};
    let answer;
    let thrown = null;
    try {
      // When the handler does not take it (returns undefined) the built-in answer is used; a throw on either side
      // is answered as -32603, never leaving zcode waiting
      answer = await this.#opts.onServerRequest?.({ id: msg.id, method: msg.method, params });
      if (answer === undefined) answer = this.#builtinAnswer(msg.method, params);
    } catch (err) {
      thrown = err;
    }
    if (thrown !== null) {
      entry.error = { code: -32603, message: `handling the reverse request ${msg.method} failed: ${thrown.message}` };
    } else if (answer !== undefined) {
      entry.result = answer;
    } else {
      // Changed: a reverse request no handler took gets an error rather than being ignored — without an answer
      // zcode re-sends every second (verified.md 2026-09-07)
      this.#note(`appserver: reverse request with no handler: ${msg.method}`);
      entry.error = { code: -32601, message: `no handler for ${msg.method}` };
    }
    entry.settled = true;
    for (const id of entry.ids) this.#replyEntry(id, entry);
  }

  // Built-in answers: the two reverse requests a handler may not take. Other methods return undefined (the caller answers -32601)
  #builtinAnswer(method, params) {
    if (method === RUNTIME_PREFERENCES_METHOD) return DEFAULT_RUNTIME_PREFERENCES;
    if (method === RUNTIME_HEADERS_METHOD) {
      const apiKey = this.#opts.providerAuth?.(params.providerId);
      if (typeof apiKey !== 'string' || !apiKey) { // the callback is synchronous: a returned Promise would serialize to {}, treated as having no key
        this.#note(`appserver: no API key for provider ${params.providerId ?? '(missing providerId)'}, this model request will fail`);
        return {
          headersApplied: false,
          errorMessage: `zcode-executor has no API key for provider ${params.providerId ?? ''}, the model request cannot be sent`,
        };
      }
      // Once the key is answered out, the stderr forwarding may carry it (zcode's log lines): added to the scrub list
      if (!this.#opts.secrets.includes(apiKey)) this.#opts.secrets = [...this.#opts.secrets, apiKey];
      return { headersApplied: true, requestAuth: { apiKey } };
    }
    return undefined;
  }

  #replyEntry(id, entry) {
    if (entry.error !== undefined) this.respondError(id, entry.error);
    else this.respond(id, entry.result);
  }

  #resolvePending(msg) {
    const entry = this.#pending.get(msg.id);
    if (!entry) return; // a response arriving after its timeout has nobody waiting; dropped
    clearTimeout(entry.timer);
    this.#pending.delete(msg.id);
    if (msg.error !== undefined) {
      const e = msg.error;
      entry.reject(
        new ExecutorError(`${entry.method} was rejected: ${e.message ?? 'unknown error'}`, {
          method: entry.method,
          code: e.code,
          data: e.data,
        }),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  #settleExit(code, signal, spawnErr) {
    if (this.#exitInfo) return;
    this.#exitInfo = { code, signal };
    const reason = spawnErr
      ? `the zcode app-server failed to start: ${spawnErr.message}`
      : `the zcode app-server exited (code=${code}, signal=${signal ?? 'null'})`;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new ExecutorError(`${reason}; request ${entry.method} got no result`, { method: entry.method }));
    }
    this.#pending.clear();
    this.#exitedResolve(this.#exitInfo);
  }

  #deadError(method) {
    const { code, signal } = this.#exitInfo;
    return new ExecutorError(`the zcode app-server is no longer running (code=${code}, signal=${signal ?? 'null'}), request ${method} was not delivered`, {
      method,
      code,
      signal,
    });
  }

  #send(obj) {
    const stdin = this.#proc.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      this.#note('appserver: stdin is closed, the message cannot be sent');
      return false;
    }
    stdin.write(JSON.stringify(obj) + '\n'); // a write failure's EPIPE is caught by stdin's error listener
    return true;
  }

  #note(line) {
    // The stderr forwarding may carry secret values; scrub them by the caller's secrets first
    const clean = scrubValues(line, this.#opts.secrets ?? []);
    if (this.#opts.onStderr) this.#opts.onStderr(clean);
    else process.stderr.write(`${clean}\n`);
  }
}
