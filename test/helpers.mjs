// test/helpers.mjs — common functions for starting the mock, waiting on conditions, and killing processes at the end (T0.3).
// Serves tests only; owns no protocol behavior (that is mock-appserver.mjs's job).
// T0.3c item 5: startMock no longer writes process.env; env is handed to the child by the caller via the env option of
// AppServerClient.spawn — this is the precondition for concurrent cases (queues, locks).
// 3.12 (docs/reference/zcode-app-server-protocol.md "3.12.2 changes"): like the real app, the mock refuses to start
// without two env vars; startMock prepares a fake builtin file and a default personal provider file inside a temp dir
// and puts them into the returned env.
// T6-C: the builtin-file fixture carries account-type providerRules and GLM-5.3 modelRules (shape copied from the
// real zcode-builtin.json, 2026-09-21 checked against ZCode source 3.14.0); optionally writes an encrypted
// credentials.json. ZCODE_DATA_BASE_DIR always points into the fixture temp dir and ZCODE_CREDENTIAL_SECRET is a
// fixed test value — the tests never read the real ~/.zcode, and key derivation does not depend on the machine.
import { chmod, copyFile, mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPersonalProviderConfig } from '../lib/providers.mjs';
import { deriveCredentialKey } from '../lib/credentials.mjs';

const MOCK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mock-appserver.mjs');

// Fixed test key (task sheet T6-C): used for both encrypting and decrypting credentials.json, independent of the machine
export const CREDENTIAL_TEST_SECRET = 'zcode-executor-test-credential-secret';

/** Encrypts plaintext into enc:v1:<iv>.<tag>.<ciphertext> (three base64url segments, same on-disk format as the App). */
export function encryptForTest(plain, key = deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET } })) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const b64u = (buf) => buf.toString('base64url');
  return `enc:v1:${b64u(iv)}.${b64u(cipher.getAuthTag())}.${b64u(data)}`;
}

// Builtin provider file fixture: account-type coding plan entries + GLM-5.3-family model rules (shape copied from real facts per task sheet T6-C)
export const BUILTIN_PROVIDER_FIXTURE = {
  schemaVersion: 1,
  revision: 'mock-builtin-revision-1',
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'account:bigmodel-individual-coding-plan',
          providerName: 'BigModel Individual Coding Plan',
          config: {
            group: 'bigmodel-family',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'individual-coding-plan', accountType: 'bigmodel' },
            api: { type: 'anthropic-messages', baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
          },
        },
        {
          providerId: 'account:bigmodel-team-coding-plan',
          providerName: 'BigModel Team Coding Plan',
          config: {
            group: 'bigmodel-family',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'team-coding-plan', accountType: 'bigmodel' },
            api: { type: 'anthropic-messages', baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
          },
        },
        {
          providerId: 'account:zai-individual-coding-plan',
          providerName: 'ZAI Individual Coding Plan',
          config: {
            group: 'zai-family',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'individual-coding-plan', accountType: 'zai' },
            api: { type: 'anthropic-messages', baseUrl: 'https://api.z.ai/api/anthropic' },
          },
        },
        // Hidden off-peak entries (shape copied from the real zcode-builtin.json, verified.md off-peak task probes
        // (2026-09-27), App 3.14.1): always present in the CLI, entitled:false by default, usable only after pushing
        // provider/updateAccountConfig
        {
          providerId: 'account:bigmodel-offpeak-idle-plan',
          providerName: 'BigModel Off-Peak Idle Plan',
          config: {
            group: 'bigmodel-family',
            visibility: 'hidden',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'off-peak', accountType: 'bigmodel' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/off-peak/anthropic' },
          },
        },
        {
          providerId: 'account:zai-offpeak-idle-plan',
          providerName: 'ZAI Off-Peak Idle Plan',
          config: {
            group: 'zai-family',
            visibility: 'hidden',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'off-peak', accountType: 'zai' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/off-peak/anthropic' },
          },
        },
        {
          providerId: 'account:zai-team-coding-plan',
          providerName: 'ZAI Team Coding Plan',
          config: {
            group: 'zai-family',
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'team-coding-plan', accountType: 'zai' },
            api: { type: 'anthropic-messages', baseUrl: 'https://api.z.ai/api/anthropic' },
          },
        },
        // Start-plan entries (shape copied from the real zcode-builtin.json, decisions D21, local App 3.14.1 on 2026-09-29):
        // the model table differs from off-peak — no GLM-5.3, plus GLM-5.2 and GLM-5-Turbo
        {
          providerId: 'account:bigmodel-start-plan',
          providerName: 'Start Plan',
          config: {
            group: 'bigmodel-family',
            builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'],
            access: { type: 'zhipu-account', mode: 'start-plan', accountType: 'bigmodel' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic' },
          },
        },
        {
          providerId: 'account:zai-start-plan',
          providerName: 'Start Plan',
          config: {
            group: 'zai-family',
            builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'],
            access: { type: 'zhipu-account', mode: 'start-plan', accountType: 'zai' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic' },
          },
        },
      ],
    },
    modelConfigRules: {
      // 2026-09-21 checked against ZCode source 3.14.0: modelMatch matches modelId case-insensitively; later matches override earlier ones
      modelRules: [
        {
          modelMatch: '.*glm-5\\.3(?:-flash)?(?:[.\\-:/\\[].*)?',
          config: {
            properties: { contextWindow: 1000000 },
            optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] }, maxOutputTokens: { max: 128000 } },
          },
        },
      ],
    },
  },
};

/**
 * Writes the scenario into a temp dir and returns a zcodePath and env ready to hand to AppServerClient.spawn.
 * The personal file goes through buildPersonalProviderConfig from lib/providers.mjs (the real construction path, whose
 * shape the mock reads as a bonus); providerId is fixed to zcode-executor with models GLM-5.3-Flash and GLM-5.3, and a
 * random apiKey per call; cases that spawn directly pass `providerAuth: () => apiKey` so the turn's model request can
 * be authorized.
 * T6-C: env always carries ZCODE_DATA_BASE_DIR (pointing into the fixture so the default credentials path resolves
 * inside it, never reading the real ~/.zcode) and ZCODE_CREDENTIAL_SECRET (fixed test value). The encrypted
 * credentials.json is written only when credentials is given.
 *
 * @param {object} [opts.credentials] account-type login fixture: { family='bigmodel', accountId='10086',
 *   individual=true, team=true, jwt? }; the two api-keys are randomly generated and returned in accountKeys (for
 *   asserting "output contains no key"); zcodejwttoken is written only when jwt (a string) is given (off-peak delivery
 *   auth, D20)
 * @param {string} [opts.appVersion] when given, puts the mock into a fake App directory layout
 *   (<dir>/ZCode.app/Contents/Resources/glm/zcode.mjs, a symlink to the mock), with the neighboring Contents/Info.plist
 *   carrying this CFBundleShortVersionString; the returned zcodePath points at that link (at a copy of the mock
 *   where this process cannot create symlinks). Without it, zcodePath is the
 *   mock itself (no App version can be derived)
 * @returns {Promise<{zcodePath: string, env: object, recordPath: string, dir: string,
 *   personalProviderFile: string, apiKey: string, credentialsPath: string,
 *   accountKeys: {individual?: string, team?: string}, cleanup: () => Promise<void>}>}
 */
export async function startMock({ script, record, version, credentials, appVersion } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-mock-'));
  const scriptPath = path.join(dir, 'script.json');
  await writeFile(scriptPath, JSON.stringify(script ?? {}));
  const recordPath = record ?? path.join(dir, 'record.jsonl');
  const builtinFile = path.join(dir, 'zcode-builtin.json');
  await writeFile(builtinFile, JSON.stringify(BUILTIN_PROVIDER_FIXTURE)); // the mock only checks existence; the content feeds readProviderRegistry's account-type source
  const apiKey = `mock-api-key-${randomUUID().slice(0, 8)}`;
  const personalProviderFile = path.join(dir, 'provider.json');
  await writeFile(
    personalProviderFile,
    JSON.stringify(
      buildPersonalProviderConfig({
        providerId: 'builtin:mock-coding-plan',
        apiFormat: 'anthropic-messages',
        baseURL: 'https://mock.invalid/api/anthropic',
        apiKey: { source: 'inline', value: apiKey },
        models: [{ modelId: 'GLM-5.3-Flash' }, { modelId: 'GLM-5.3' }],
      }),
    ),
    { mode: 0o600 },
  );
  const dataDir = path.join(dir, 'zcode-data');
  const credentialsPath = path.join(dataDir, '.zcode', 'v2', 'credentials.json');
  const accountKeys = {};
  if (credentials) {
    const { family = 'bigmodel', accountId = '10086', individual = true, team = true, jwt } = credentials;
    if (individual) accountKeys.individual = `account-key-individual-${randomBytes(4).toString('hex')}`;
    if (team) accountKeys.team = `account-key-team-${randomBytes(4).toString('hex')}`;
    const encoded = encodeURIComponent(accountId);
    const entries = {
      'oauth:active_provider': family,
      [`oauth:${family}:user_info`]: JSON.stringify({ id: accountId, username: 'fixture', displayName: 'fixture', rawProfile: {} }),
      [`account-provider:coding-plan:account:${family}-individual-coding-plan:account:${encoded}:api-key`]: accountKeys.individual,
      [`account-provider:coding-plan:account:${family}-team-coding-plan:account:${encoded}:api-key`]: accountKeys.team,
      [`oauth:${family}:access_token`]: 'enc:v1:garbage', // a broken ciphertext on an unrelated key must not break reading
      zcodejwttoken: jwt,
    };
    for (const key of Object.keys(entries)) {
      if (entries[key] !== undefined) entries[key] = encryptForTest(String(entries[key]));
    }
    await mkdir(path.dirname(credentialsPath), { recursive: true });
    await writeFile(credentialsPath, JSON.stringify(entries), { mode: 0o600 });
  }
  let zcodePath = MOCK_PATH;
  if (appVersion) {
    // Stopgap: the <App>.app/Contents/Resources/glm/zcode.cjs and <App>.app/Contents/Info.plist layout is what the
    // local App 3.14.1 showed on 2026-09-27; not recorded in verified.md, unverified; if other platforms or versions
    // use different layouts, change this and appVersionOf in lib/offpeak-check.mjs.
    // The mock is ESM, so the link name uses .mjs: .cjs would be loaded as CommonJS.
    // Without the symlink privilege (Windows without Developer Mode) the mock is copied to the same place instead:
    // nothing in these tests depends on the path being a link, only on it running the mock from inside the App layout
    const glm = path.join(dir, 'ZCode.app', 'Contents', 'Resources', 'glm');
    await mkdir(glm, { recursive: true });
    zcodePath = path.join(glm, 'zcode.mjs');
    if (canCreateSymlinks()) await symlink(MOCK_PATH, zcodePath);
    else await copyFile(MOCK_PATH, zcodePath);
    await writeFile(
      path.join(dir, 'ZCode.app', 'Contents', 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n    <key>CFBundleShortVersionString</key>\n    <string>${appVersion}</string>\n</dict>\n</plist>\n`,
    );
  }
  const env = {
    MOCK_APPSERVER_SCRIPT: scriptPath,
    MOCK_APPSERVER_RECORD: recordPath,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinFile,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderFile,
    ZCODE_DATA_BASE_DIR: dataDir,
    ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET,
    ...(version ? { MOCK_APPSERVER_VERSION: version } : {}),
  };
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(dir, { recursive: true, force: true });
  };
  return { zcodePath, env, recordPath, dir, personalProviderFile, apiKey, credentialsPath, accountKeys, cleanup };
}

/** Polls until fn returns a truthy value; returns that value, throws on timeout (with the last value for debugging). */
// Default 20 seconds: this is a ceiling, not an assertion; on two-core CI machines the runner needs several seconds to
// start the mock and reach the polling point; cases asserting "within how long" pass their own short timeoutMs
export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let value;
  for (;;) {
    value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out (${timeoutMs}ms), last value: ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Record file → message array (one JSON per line). Returns an empty array when the file does not exist (ENOENT);
 * a final line that fails to parse counts as a half-written write and is dropped; other errors are thrown normally (T0.3c item 7).
 */
export function readRecord(recordPath) {
  let raw;
  try {
    raw = readFileSync(recordPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  const out = [];
  lines.forEach((line, index) => {
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      if (index === lines.length - 1) return; // the last line may be half-written; drop it
      throw err;
    }
  });
  return out;
}

/** For after(): SIGKILLs a set of pids, ignoring the already dead. */
export function killAll(pids) {
  for (const pid of pids ?? []) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited, ignore
    }
  }
  pids.length = 0;
}

/**
 * Command line of every process on the machine, one per line — for asserting that a subprocess started with a given
 * path in its command line has exited. POSIX lists them with ps; Windows has no ps, so the same list comes from
 * PowerShell's CIM query (wmic is no longer installed on recent Windows versions).
 */
export function processCommandLines() {
  const [command, args] =
    process.platform === 'win32'
      ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }']]
      : ['ps', ['-Ao', 'command']];
  return execFileSync(command, args, { encoding: 'utf8' });
}

// ---------- platform probes ----------
// Each is computed once per process by trying the real thing in a temp dir, not by reading process.platform: whether
// a Windows process may create symlinks depends on its privilege or Developer Mode, and a test skips only when the
// behavior is really impossible where it runs. The skip values follow node:test: false to run, a string to skip with
// that reason.

let symlinkProbe;
/** True when this process can create a symbolic link (a directory link is created in a temp dir and removed again). */
export function canCreateSymlinks() {
  if (symlinkProbe === undefined) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zcode-probe-symlink-'));
    try {
      symlinkSync(dir, path.join(dir, 'link'), 'dir');
      symlinkProbe = true;
    } catch (err) {
      // EPERM / EACCES: Windows without the symlink privilege or Developer Mode; anything else is a broken probe
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
      symlinkProbe = false;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  }
  return symlinkProbe;
}

let posixModesProbe;
/**
 * True when files carry POSIX permission bits, so one can be readable by its owner alone: a temp file written with
 * mode 0600 reads back without any group/other bit. Node reports every Windows file as 0666 (0444 when read-only),
 * whatever chmod was given, so there this is false.
 */
export function hasPosixFileModes() {
  if (posixModesProbe === undefined) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'zcode-probe-mode-'));
    const file = path.join(dir, 'probe');
    try {
      writeFileSync(file, '', { mode: 0o600 });
      posixModesProbe = (statSync(file).mode & 0o077) === 0;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  }
  return posixModesProbe;
}

/** Skip value of a test that needs to create a symbolic link itself. */
export function skipWithoutSymlinks() {
  return canCreateSymlinks() ? false : 'this process cannot create symbolic links (Windows without the symlink privilege or Developer Mode)';
}

/**
 * Links a directory the way a test means by "a symlink to a directory": a real symlink where this process may create
 * one, otherwise a Windows junction. A junction needs no privilege and behaves the same for what the tests rely on —
 * realpath resolves it, lstat reports it as a symbolic link, git walks through it — and target must be absolute for it.
 * Returns the type used.
 */
export async function symlinkDir(target, link) {
  const type = canCreateSymlinks() ? 'dir' : 'junction';
  await symlink(path.resolve(target), link, type);
  return type;
}

/**
 * Makes a file unreadable by this user — the "locked" file of the tests — and returns the function that undoes it
 * (call that before the directory holding the file is cleaned up). Where files have POSIX modes every bit is taken
 * away with chmod 000; Windows has none, so the same comes from a deny-read ACE for Everyone set with icacls (part of
 * Windows; the group is named by its SID because its name is localized): the owner can still stat the file and
 * rewrite the ACL, while a read fails with EPERM, which the readers treat like any other unreadable file.
 */
export async function makeUnreadable(file) {
  if (hasPosixFileModes()) {
    await chmod(file, 0o000);
    return () => chmod(file, 0o600);
  }
  const acl = (args) => execFileSync('icacls', [file, ...args], { stdio: 'ignore' });
  acl(['/deny', '*S-1-1-0:(R)']);
  return async () => {
    acl(['/remove:d', '*S-1-1-0']);
    await chmod(file, 0o600); // a file written with mode 000 is read-only here too; clear that, as the POSIX undo does
  };
}

/**
 * Skip value of a test whose fixture is a config file holding a Jev API key. loadConfig re-reads such a file through
 * the same fd it validated (lib/config.mjs readSecretConfig) and refuses it unless it has no group/other permission
 * bit — the key permission check, which stays as it is. Where files have no POSIX modes no fixture can satisfy it.
 */
export function skipWithoutPosixModes() {
  return hasPosixFileModes()
    ? false
    : 'this platform has no POSIX permission bits (Windows: every file is 0666 or 0444), so no config can be 0600 and the Jev key permission check refuses every config holding a key';
}

/**
 * The environment variables that decide os.tmpdir() for a child process, all pointing at dir: POSIX reads TMPDIR;
 * Windows ignores TMPDIR and reads TEMP and TMP instead. Pointing only TMPDIR somewhere leaves a Windows child with
 * the system temp directory (the runner then writes its personal provider file there, and a worktree created under
 * the system temp directory sits inside the temp allowlist of the outside-worktree hard rule).
 */
export function tmpEnv(dir) {
  return { TMPDIR: dir, TEMP: dir, TMP: dir };
}

/**
 * For the Windows cases of the atomic writes: a separate process holds a file open for reading for holdMs, the way
 * send --wait, status and watch hold state.json and pending.json while they poll (Windows refuses to rename over an
 * open file). `opened` resolves once the child has the file open, `released` once it has let go; stop() makes it let
 * go early.
 */
export function holdFileOpen(file, holdMs) {
  const child = spawn(process.execPath, [
    '--input-type=commonjs',
    '-e',
    "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('held'); setTimeout(() => fs.closeSync(fd), Number(process.argv[2]));",
    file,
    String(holdMs),
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0 || signal) resolve();
      else reject(new Error(`the process holding ${file} open exited with code ${code}`));
    });
  });
  const opened = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the process holding ${file} open exited with code ${code} before it opened the file`)));
    child.stdout.once('data', () => resolve());
  });
  return { opened, released: exited, stop: () => child.kill() };
}
