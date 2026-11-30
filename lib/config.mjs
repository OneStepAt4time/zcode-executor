// This file is responsible for: zcode-executor's own data directory and configuration —
// resolveHome / loadConfig / writeJsonAtomic (and the writeFileAtomic and on-disk permission
// constants underneath them).
// Not responsible for: zcode's ~/.zcode/v2/config.json (that's lib/providers.mjs's job,
// read-only); the on-disk shapes of the registry and runs/; how the config is used by commands.
// Depended on by: bin/zcode-executor and the later workflow layer. Depends only on lib/errors.mjs.
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';

const DEFAULT_WAIT_TIMEOUT_SEC = 3600;

// Audit D5: files this tool writes and directories under runs/ are for the current user only —
// they contain raw commands, task briefs, and session events. The barrier is against other users
// on the same machine; the executor and the runner run as the same user, so this layer cannot stop
// them (that belongs to the gate's self-protection red lines, decisions D23).
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;

/** Paths starting with '~' expand to the user's home directory; everything else passes through. */
function expandTilde(p) {
  if (p === '~') return os.homedir();
  if (typeof p === 'string' && p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Data directory: ZCODE_EXECUTOR_HOME or ~/.zcode-executor; returns an absolute path (~ expanded, relative resolved against cwd). */
export function resolveHome() {
  const raw = process.env.ZCODE_EXECUTOR_HOME || '~/.zcode-executor';
  return path.resolve(expandTilde(raw));
}

function toStringArray(value, field, configPath) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
    throw new ExecutorError(`config ${field} must be an array of strings: ${configPath}`, 1);
  }
  return [...value];
}

function readSecretConfig(configPath) {
  let fd;
  try {
    fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ExecutorError(`the config holding the Jev API key must be a regular file: ${configPath}`, 1);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new ExecutorError(`the config holding the Jev API key must be owned by the current user: ${configPath}`, 1);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new ExecutorError(`the config holding the Jev API key has overly broad permissions: ${configPath}. Run chmod 600 ${configPath}`, 1);
    }
    return readFileSync(fd, 'utf8');
  } catch (err) {
    if (err instanceof ExecutorError) throw err;
    if (err?.code === 'ELOOP') {
      throw new ExecutorError(`the config holding the Jev API key must not be a symbolic link; it must be a regular file: ${configPath}`, 1);
    }
    throw new ExecutorError(`cannot safely read the config holding the Jev API key ${configPath}: ${err.message}`, 1);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseConfig(raw, configPath) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ExecutorError(`the config must be a JSON object: ${configPath}`, 1);
    }
    return parsed;
  } catch (err) {
    if (err instanceof ExecutorError) throw err;
    throw new ExecutorError(`the config is not valid JSON: ${configPath}. Fix the file, or delete it to fall back to all defaults`, 1);
  }
}

function jevKeyOf(given, configPath) {
  const jev = given.review?.jev;
  if (jev === undefined) return undefined;
  if (jev === null || typeof jev !== 'object' || Array.isArray(jev)) {
    throw new ExecutorError(`config review.jev must be an object ({apiKey, proxy}): ${configPath}`, 1);
  }
  if (jev.apiKey === undefined) return undefined;
  if (typeof jev.apiKey !== 'string') {
    throw new ExecutorError(`config review.jev.apiKey must be a string: ${configPath}`, 1);
  }
  return jev.apiKey.trim() === '' ? undefined : jev.apiKey;
}

// D24: the optional Jev proxy address. Shape is validated, not reachability (a proxy is transport
// configuration, not an enablement contract).
// The raw value may carry user:pass, so errors report the protocol only, never the raw value.
function jevProxyOf(value, configPath) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ExecutorError(`config review.jev.proxy must be a non-empty string (http:// or https://): ${configPath}`, 1);
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ExecutorError(`config review.jev.proxy is not a valid URL: ${configPath}`, 1);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ExecutorError(`config review.jev.proxy supports only http:// or https:// proxies: ${configPath}, got ${parsed.protocol}`, 1);
  }
  return parsed.toString();
}

// D25: the optional Jev model name (ID or alias). Unlike apiKey, leading/trailing whitespace in a
// model name is always meaningless, so trim it.
function jevModelOf(value, configPath) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ExecutorError(`config review.jev.model must be a non-empty string (a model ID or alias, e.g. jev-latest): ${configPath}`, 1);
  }
  return value.trim();
}

/**
 * Read <home>/config.json, or use all defaults when absent. Returns:
 * { home, allowedRoots:[<home>/worktrees], waitTimeoutSec:3600, preferredProvider:undefined,
 *   tiers:{}, environment:[], sensitive:[], warnings:[] }.
 * allowedRoots entries get ~ expansion and resolution to absolute paths; bad JSON / wrong types
 * throw ExecutorError(1) naming the file path; unrecognized top-level keys are collected into
 * warnings (the caller prints them), no throw.
 * Fields are per SPEC "workflow layer" and all optional.
 */
export function loadConfig(home = resolveHome()) {
  const absHome = path.resolve(expandTilde(home));
  const configPath = path.join(absHome, 'config.json');
  const config = {
    home: absHome,
    allowedRoots: [path.join(absHome, 'worktrees')],
    waitTimeoutSec: DEFAULT_WAIT_TIMEOUT_SEC,
    preferredProvider: undefined,
    tiers: {},
    extraModels: [],
    environment: [],
    sensitive: [],
    // Model review. With enabled:false red lines are still judged and everything else is suspended;
    // model overrides the fast tier's modelId; thought goes into selection.options.reasoningLevel;
    // timeoutMs caps one generateText call;
    // fastMaxTokens defaults to 300 (too small squeezes the body beyond the thinking into an empty
    // string); slowMaxTokens defaults to 2000 (600 once got the conclusion line cut off by
    // per-item reasoning).
    review: {
      enabled: true,
      model: undefined,
      thought: 'low',
      fastMaxTokens: undefined,
      slowMaxTokens: undefined,
      timeoutMs: undefined,
      jev: { apiKey: undefined, proxy: undefined, model: undefined },
    },
    warnings: [], // unrecognized top-level keys land here — remind rather than silently ignore
  };
  let raw;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return config; // no config file means all defaults; not an error
    throw new ExecutorError(`cannot read the config ${configPath}: ${err.message}`, 1);
  }
  let given = parseConfig(raw, configPath);
  const jevKey = jevKeyOf(given, configPath);
  if (jevKey !== undefined) {
    // D15: with a long-lived key present, the config must be re-read through the same fd that was
    // validated, avoiding the lstat/read race.
    raw = readSecretConfig(configPath);
    given = parseConfig(raw, configPath);
  }
  if (given.allowedRoots !== undefined) {
    config.allowedRoots = toStringArray(given.allowedRoots, 'allowedRoots', configPath).map((p) =>
      path.resolve(expandTilde(p)),
    );
  }
  if (given.waitTimeoutSec !== undefined) {
    const n = Number(given.waitTimeoutSec);
    if (!Number.isFinite(n) || n <= 0) {
      throw new ExecutorError(`config waitTimeoutSec must be a positive number: ${configPath}, got ${JSON.stringify(given.waitTimeoutSec)}`, 1);
    }
    config.waitTimeoutSec = n;
  }
  if (given.preferredProvider !== undefined) {
    if (typeof given.preferredProvider !== 'string') {
      throw new ExecutorError(`config preferredProvider must be a string: ${configPath}`, 1);
    }
    config.preferredProvider = given.preferredProvider;
  }
  if (given.tiers !== undefined) {
    if (given.tiers === null || typeof given.tiers !== 'object' || Array.isArray(given.tiers)) {
      throw new ExecutorError(`config tiers must be an object ({fast, strong}): ${configPath}`, 1);
    }
    // tiers values are modelIds and must be strings
    for (const tier of ['fast', 'strong']) {
      const id = given.tiers[tier];
      if (id !== undefined && (typeof id !== 'string' || id === '')) {
        throw new ExecutorError(`config tiers.${tier} must be a non-empty string (a modelId): ${configPath}, got ${JSON.stringify(id)}`, 1);
      }
    }
    config.tiers = { ...given.tiers };
  }
  // Fork addition: model ids the ZCode app serves for this account but the local provider file does not list.
  config.extraModels = toStringArray(given.extraModels, 'extraModels', configPath);
  // environment / sensitive are free-form text for the model review prompt; no ~ expansion
  config.environment = toStringArray(given.environment, 'environment', configPath);
  config.sensitive = toStringArray(given.sensitive, 'sensitive', configPath);
  if (given.review !== undefined) {
    if (given.review === null || typeof given.review !== 'object' || Array.isArray(given.review)) {
      throw new ExecutorError(`config review must be an object ({enabled, model, thought, fastMaxTokens, slowMaxTokens, timeoutMs}): ${configPath}`, 1);
    }
    const review = given.review;
    if (review.enabled !== undefined) {
      if (typeof review.enabled !== 'boolean') {
        throw new ExecutorError(`config review.enabled must be a boolean: ${configPath}, got ${JSON.stringify(review.enabled)}`, 1);
      }
      config.review.enabled = review.enabled;
    }
    if (review.model !== undefined) {
      if (typeof review.model !== 'string' || review.model === '') {
        throw new ExecutorError(`config review.model must be a non-empty string (a modelId): ${configPath}, got ${JSON.stringify(review.model)}`, 1);
      }
      config.review.model = review.model;
    }
    if (review.thought !== undefined) {
      if (typeof review.thought !== 'string' || review.thought === '') {
        throw new ExecutorError(`config review.thought must be a non-empty string: ${configPath}, got ${JSON.stringify(review.thought)}`, 1);
      }
      config.review.thought = review.thought;
    }
    if (review.fastMaxTokens !== undefined) {
      const n = Number(review.fastMaxTokens);
      if (!Number.isFinite(n) || n <= 0) {
        throw new ExecutorError(`config review.fastMaxTokens must be a positive number: ${configPath}, got ${JSON.stringify(review.fastMaxTokens)}`, 1);
      }
      config.review.fastMaxTokens = n;
    }
    if (review.slowMaxTokens !== undefined) {
      const n = Number(review.slowMaxTokens);
      if (!Number.isFinite(n) || n <= 0) {
        throw new ExecutorError(`config review.slowMaxTokens must be a positive number: ${configPath}, got ${JSON.stringify(review.slowMaxTokens)}`, 1);
      }
      config.review.slowMaxTokens = n;
    }
    if (review.timeoutMs !== undefined) {
      const n = Number(review.timeoutMs);
      if (!Number.isFinite(n) || n <= 0) {
        throw new ExecutorError(`config review.timeoutMs must be a positive number: ${configPath}, got ${JSON.stringify(review.timeoutMs)}`, 1);
      }
      config.review.timeoutMs = n;
    }
    const validatedJevKey = jevKeyOf(given, configPath);
    if (validatedJevKey !== undefined) config.review.jev.apiKey = validatedJevKey;
    if (review.jev?.proxy !== undefined) config.review.jev.proxy = jevProxyOf(review.jev.proxy, configPath);
    if (review.jev?.model !== undefined) config.review.jev.model = jevModelOf(review.jev.model, configPath);
    const jevExtras = ['proxy', 'model'].filter((name) => config.review.jev[name] !== undefined);
    if (jevExtras.length > 0 && config.review.jev.apiKey === undefined) {
      config.warnings.push(`review.jev.${jevExtras.join('/')} is configured without an apiKey; Jev is not enabled and these settings will not be used: ${configPath}`);
    }
    if (review.jev !== undefined) {
      for (const key of Object.keys(review.jev)) {
        if (!['apiKey', 'proxy', 'model'].includes(key)) {
          config.warnings.push(`config review.jev has an unrecognized key ${key} (ignored); check for a typo: ${configPath}`);
        }
      }
    }
    for (const key of Object.keys(review)) {
      if (!['enabled', 'model', 'thought', 'fastMaxTokens', 'slowMaxTokens', 'timeoutMs', 'jev'].includes(key)) {
        config.warnings.push(`config review has an unrecognized key ${key} (ignored); check for a typo: ${configPath}`);
      }
    }
  }
  // Unrecognized top-level keys are not silently ignored; remind the caller (it may be a typo)
  const KNOWN_KEYS = new Set(['allowedRoots', 'waitTimeoutSec', 'preferredProvider', 'tiers', 'extraModels', 'environment', 'sensitive', 'review']);
  for (const key of Object.keys(given)) {
    if (!KNOWN_KEYS.has(key)) config.warnings.push(`the config has an unrecognized key ${key} (ignored); check for a typo: ${configPath}`);
  }
  return config;
}

/**
 * Windows refuses to replace a file by rename for as long as the target is open elsewhere (EPERM): send --wait,
 * status and watch poll state.json and pending.json, and each of their reads holds the file for about a millisecond.
 * The refusal clears by itself, so there the rename is retried with a short linear backoff; POSIX rename is not
 * refused that way and runs on as before. lib/pending.mjs carries the same retry for pending.json (the gate layer
 * does not import this file).
 */
const RENAME_RETRIES = 10;
const RENAME_RETRY_MS = 10;
const RENAME_RETRY_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function renameReplacing(tmp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return renameSync(tmp, target);
    } catch (err) {
      if (process.platform !== 'win32' || !RENAME_RETRY_ERRORS.has(err?.code) || attempt >= RENAME_RETRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS * (attempt + 1)); // a synchronous pause
    }
  }
}

/**
 * Write via a temporary file + rename (RULES §6); create the directory when missing; file mode 0600
 * (after rename the target is too).
 * The temp name carries a random segment and is created exclusively (audit D9-②): the old name
 * <target>.<pid>.tmp is guessable — someone could pre-place a symlink there and the write would
 * land elsewhere. The suffix stays .tmp — the queue picks files by the .json suffix, so a partial
 * file must not be mistaken for a queue item.
 * On failure, clean up our own half-written temp file before rethrowing.
 */
export function writeFileAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let written = false;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: PRIVATE_FILE_MODE });
    written = true;
    renameReplacing(tmp, filePath);
  } catch (err) {
    // Exclusive creation hit an existing name (EEXIST): that file was not created by us and must not be deleted
    if (written || err?.code !== 'EEXIST') {
      try {
        unlinkSync(tmp);
      } catch {
        // The temp file never got written; the cleanup goal is already achieved
      }
    }
    throw err;
  }
}

/** Atomic JSON write, see writeFileAtomic. */
export function writeJsonAtomic(filePath, obj) {
  writeFileAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

/**
 * Which allowedRoots root cwd sits under (prefix compare with a separator appended); returns that
 * root on a hit, otherwise null.
 * The prefix compare runs on already-resolved paths only; resolution belongs to resolveWhitelist.
 */
export function allowedRootFor(allowedRoots, cwd) {
  return (
    (allowedRoots ?? []).find((root) => cwd === root || cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) ??
    null
  );
}

/**
 * Resolution before the whitelist compare: realpathSync on cwd and every allowedRoot —
 * on macOS /tmp is a symlink to /private/tmp, so both spellings must pass; a nonexistent allowedRoot
 * is skipped.
 * cwd must already exist (the caller checks the directory first and reports with its own exit code
 * when it does not).
 * Returns { cwd: the resolved cwd, roots: [resolved existing roots] }.
 */
export function resolveWhitelist(allowedRoots, cwd) {
  const roots = [];
  for (const root of allowedRoots ?? []) {
    try {
      roots.push(realpathSync(root));
    } catch {
      // Skip nonexistent roots: a configured but not-yet-created directory is not in the whitelist
    }
  }
  return { cwd: realpathSync(cwd), roots };
}

/** Check that cwd exists and is a directory; returns { ok: true } or { ok: false, reason } (bin reports with its own exit code). */
export function checkDirExists(cwd) {
  try {
    return statSync(cwd).isDirectory() ? { ok: true } : { ok: false, reason: `cwd is not a directory: ${cwd}` };
  } catch {
    return { ok: false, reason: `cwd does not exist: ${cwd}` };
  }
}
