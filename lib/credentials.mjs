// This file is responsible for: reading the platform API key of account-based coding plans
// (decisions D19) and the JWT required for off-peak dispatch (decisions D20) from
// ~/.zcode/v2/credentials.json — decryption of credential values (decryptCredentialKey derivation
// (deriveCredentialKey), the default path (defaultCredentialsPath), the "read only four keys"
// rule (readCodingPlanKeys), off-peak auth (readOffPeakAuth: the four keys plus zcodejwttoken),
// and start plan auth (readStartPlanAuth, decisions D21: only active_provider and zcodejwttoken).
// Not responsible for: building/merging the provider table (lib/providers.mjs calls into here),
// off-peak server requests (lib/offpeak.mjs), writing personal provider files, or any disk writes —
// credentials.json is read-only, and so are the keychain and the credential-secret file.
// Depends only on node built-ins (on macOS the os source additionally shells out to the system
// security command to read the keychain; that is not a package dependency).
//
// 2026-09-21, checked against ZCode source (3.14.0; file format verified on a local 3.12.2 install):
// - credentials.json is flat JSON { "<key>": "<value>" }; values look like enc:v1:<iv>.<tag>.<ciphertext>
//   (three base64url parts), AES-256-GCM, iv 12 bytes, authTag 16 bytes; key = sha256(secret);
//   secret = ZCODE_CREDENTIAL_SECRET (counts only when non-empty after trim) or
//   zcode-credential-fallback:<platform>:<homedir>:<username>.
//   Values without the enc: prefix are used verbatim as plaintext (live probe: verified.md
//   "credentials file probe", 2026-09-21).
// - The read scope is D19's four keys plus D20's one key (other keys are the App's private
//   implementation; never read or decrypted):
//   oauth:active_provider (decrypts to "zai" or "bigmodel"), oauth:<family>:user_info (JSON, take id;
//   since App 3.17.2 the zai family stores rawProfile with the id in the user_id field, see the
//   fallback below), and for both individual and team plans the two keys
//   account-provider:coding-plan:account:<family>-<plan>-coding-plan:account:<encodeURIComponent(id)>:api-key;
//   off-peak dispatch additionally decrypts zcodejwttoken (same AES-GCM scheme, verified.md
//   "off-peak task probe", 2026-09-27).
//
// 2026-11-19, checked against the 3.18.2 app.asar (issue #6; the App reworked credential encryption in 3.18):
// - New format enc:v2:<source>:<key fingerprint>:<iv>.<tag>.<ciphertext>: AES-256-GCM and the three
//   base64url parts are unchanged; fingerprint = first 24 characters of hex sha256(key);
//   source is os or env.
// - os source: the key is a 32-byte random value stored base64url in the system keychain
//   (service "ZCode Credential Encryption", account = hex sha256 of the resolved absolute
//   credentials file path). On macOS it is read via the security command; on Windows/Linux the App
//   uses @napi-rs/keyring (DPAPI / Secret Service), which this plugin has no equivalent for —
//   report as "unsupported".
// - env source: key = sha256(managed secret); the managed secret comes from
//   ZCODE_CREDENTIAL_SECRET (existence judged on the raw value: even a whitespace-only string
//   counts as set, and the key is derived from it un-trimmed, matching the App), or from the file
//   ZCODE_CREDENTIAL_SECRET_FILE points at (no permission-bit checks, matching the App), or from
//   credential-secret next to the credentials file (32–4096 bytes).
// - v1 fallback: the App's first candidate key for enc:v1 is the resolved managed secret (same
//   order as the previous line), followed by platform derivation; try them in order, copy that.
// - Fingerprint mismatch (the key in the system store is not the one that encrypted this
//   credential) is classified as "credential store unavailable" like the App, pointing the user to
//   log in again in the App rather than upgrade the plugin.
// - credential-source pins the source file: only the content "os\n" counts as pinned to os; when
//   pinned to anything else the App refuses to decrypt at all — copy that (os source).
// - Other enc:<unknown version> prefixes are no longer treated as plaintext; report "unrecognized
//   format" directly — before v0.6.2 enc:v2 ciphertext was compared as plaintext and misreported
//   as "oauth:active_provider is not zai or bigmodel" (that is exactly how the issue #6
//   false positive arose).
//
// Security boundary (RULES §6, §8): decrypted keys get the same treatment as a config.json apiKey —
// they only go into the temporary personal provider file (D14) and the secrets scrub list, never
// into logs, events, exception messages, or any human-facing output; the JWT only goes into memory,
// the secrets scrub list, and JSON-RPC / HTTP requests (D20). Error text only says which key failed
// and why, never the ciphertext or the decrypted value; the managed secret and the keychain key
// likewise never appear in any message.
import { createDecipheriv, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENC_V1_PREFIX = 'enc:v1:';
const ENC_V2_PREFIX = 'enc:v2:';
const ENC_PREFIX = 'enc:';

/** Only these four keys are decrypted; the key names are the App's private implementation — if they change, reads fail with a clear error (D19). */
const ACTIVE_PROVIDER_KEY = 'oauth:active_provider';
const userInfoKey = (family) => `oauth:${family}:user_info`;
const planApiKey = (family, plan, accountId) =>
  `account-provider:coding-plan:account:${family}-${plan}-coding-plan:account:${encodeURIComponent(accountId)}:api-key`;
/** The only extra key D20 opened up: the off-peak server accepts just this JWT. */
const JWT_KEY = 'zcodejwttoken';

/** The enc:v2 os-source keychain entry since App 3.18 (service / account computation mirrors createSystemCredentialCipher). */
const OS_KEYCHAIN_SERVICE = 'ZCode Credential Encryption';
/** Legal content of a credential-source file pinned to os (including the newline); the App refuses to decrypt for any other value — copy that. */
const CREDENTIAL_SOURCE_OS = 'os\n';
/** Legal lengths of the managed secret (bounds of the App's resolveManagedSecret). */
const MANAGED_SECRET_MIN = 32;
const MANAGED_SECRET_MAX = 4096;
/** Longest wait when reading the keychain: when security pops a system authorization dialog a human will click it; on timeout treat as unreadable. */
const KEYCHAIN_TIMEOUT_MS = 120_000;

/** System credential store unavailable (keychain unreadable, malformed managed secret file, etc.) → kind is unavailable. */
function unavailableError(message) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message));
  err.code = 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE';
  return err;
}

/**
 * Derive the enc:v1 decryption key candidates: sha256(secret), 32 bytes each.
 * Since App 3.18 the App tries [env raw, env trimmed, platform derivation] in order — copy that;
 * the old implementation only accepted the single trimmed key, which some environments fail to
 * decrypt (env value with spaces, or the App writing with the un-trimmed string).
 * platform/homedir/username are injectable (tests don't depend on the running machine).
 * Returns only the first key (candidates[0]), preserving the single-key semantics of old callers;
 * for the candidate list use deriveCredentialKeyCandidates.
 */
export function deriveCredentialKey({
  env = process.env,
  platform = os.platform(),
  homedir = os.homedir(),
  username = os.userInfo().username,
} = {}) {
  return deriveCredentialKeyCandidates({ env, platform, homedir, username })[0];
}

/** enc:v1 candidate key list: [sha256(env raw), sha256(env trimmed), sha256(platform fallback)] after dedupe. */
/** @param {*} [opts] */
function deriveCredentialKeyCandidates({
  env = process.env,
  platform = os.platform(),
  homedir = os.homedir(),
  username = os.userInfo().username,
} = {}) {
  const fallback = `zcode-credential-fallback:${platform}:${homedir}:${username}`;
  const raw = env.ZCODE_CREDENTIAL_SECRET;
  const secrets = [raw || fallback, raw?.trim() || fallback, fallback];
  return [...new Set(secrets)].map((s) => createHash('sha256').update(s, 'utf8').digest());
}

/**
 * The enc:v1 candidate list actually used inside openCredentials, mirroring the App's
 * createLegacyCipher (checked against 3.18.2): the first key is the resolved managed secret
 * (env raw > ZCODE_CREDENTIAL_SECRET_FILE file > credential-secret next to the credentials file),
 * and only when there is none does platform derivation come into play. If the managed secret
 * cannot be resolved (both set, malformed file), enc:v1 is refused too, matching the App, by
 * throwing unavailable.
 */
/** @param {*} [opts] */
function deriveLegacyKeyCandidates({
  env = process.env,
  credentialsFile,
  platform = os.platform(),
  homedir = os.homedir(),
  username = os.userInfo().username,
} = {}) {
  const managed = resolveManagedSecret({ env, credentialsFile, platform });
  const fallback = `zcode-credential-fallback:${platform}:${homedir}:${username}`;
  const secrets = [managed ?? fallback, managed?.trim() || fallback, fallback];
  return [...new Set(secrets)].map((s) => createHash('sha256').update(s, 'utf8').digest());
}

/** Evaluate lazily once: the v1 candidate list stats/reads side files, so only compute it when an enc:v1 value is actually decrypted. */
function lazyKeys(fn) {
  let cache;
  return () => (cache ??= fn());
}

/** First 24 hex characters of sha256(key) — exactly the key fingerprint written into enc:v2. */
function keyFingerprint(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

/** AES-256-GCM decryption of a three-part base64url payload (shared by v1 after stripping the prefix and v2's third part). Failures fall into two classes: format / undecryptable. */
function gcmOpen(payload, key) {
  const parts = payload.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) {
    throw new Error('Malformed encrypted credential: expected three base64url parts <iv>.<tag>.<payload>');
  }
  const [iv, tag, data] = parts.map((p) => Buffer.from(p, 'base64url'));
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed encrypted credential: iv must be 12 bytes and authTag 16 bytes');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    // GCM auth failed: key mismatch or tampered ciphertext; the details (ciphertext) stay out of the message
    throw new Error('Credential decryption failed (GCM auth failed): the decryption key does not match or the data was modified');
  }
}

/** Default credentials file path: <effective data dir>/.zcode/v2/credentials.json.
 * The effective data dir shares one resolution with the runtime model cache (review r3 Medium):
 * ZCODE_DATA_BASE_DIR > env.HOME/USERPROFILE > system home directory — with an injected env
 * (e.g. a subprocess with only HOME=B changed), both the credentials and the model table come
 * from the same data root, so they can't end up half in B and half in the host home. */
export function defaultCredentialsPath(env = process.env) {
  const read = (k) => (typeof env?.[k] === 'string' && env[k].trim()) ? env[k].trim() : undefined;
  const base = read('ZCODE_DATA_BASE_DIR') ?? read('HOME') ?? read('USERPROFILE') ?? os.homedir();
  return path.join(base, '.zcode', 'v2', 'credentials.json');
}

/** credential-source pin file sitting next to credentials.json; missing → null; read failure throws unavailable. */
function readCredentialSourcePin(credentialsFile) {
  try {
    return readFileSync(path.join(path.dirname(credentialsFile), 'credential-source'), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw unavailableError(`credential-source cannot be read (${err.code || err.message})`);
  }
}

/**
 * The managed secret for the enc:v2 env source (the App's resolveManagedSecret):
 * ZCODE_CREDENTIAL_SECRET (existence judged on the raw value: even a whitespace-only string counts
 * as set, and the key is derived from it un-trimmed, matching the App) > the file
 * ZCODE_CREDENTIAL_SECRET_FILE points at (no permission-bit checks, matching the App) >
 * credential-secret next to the credentials file (on non-Windows, group/others must have no
 * permission bits). Both sources set, a non-regular file, malformed side-file permissions, or
 * content outside 32–4096 bytes all count as "store unavailable". None → null.
 */
/** @param {*} opts */
function resolveManagedSecret({ env, credentialsFile, platform = os.platform() }) {
  // The App's resolveManagedSecret judges existence on the raw value (no trim): even a
  // whitespace-only string counts as set and is used to derive the key directly
  if (env.ZCODE_CREDENTIAL_SECRET && env.ZCODE_CREDENTIAL_SECRET_FILE) {
    throw unavailableError('Both ZCODE_CREDENTIAL_SECRET and ZCODE_CREDENTIAL_SECRET_FILE are set: the App does not allow two managed secret sources at once, remove one');
  }
  if (env.ZCODE_CREDENTIAL_SECRET) return env.ZCODE_CREDENTIAL_SECRET;
  const fileEnv = env.ZCODE_CREDENTIAL_SECRET_FILE?.trim();
  const file = fileEnv || path.join(path.dirname(credentialsFile), 'credential-secret');
  let st;
  try {
    st = statSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT' && !fileEnv) return null;
    throw unavailableError(`Cannot read the managed secret file: ${fileEnv || 'credential-secret'} (${err.code || err.message})`);
  }
  // Permission bits are only checked for the sidecar credential-secret (matching the App: a file named explicitly via ZCODE_CREDENTIAL_SECRET_FILE is not checked)
  if (!st.isFile() || (!fileEnv && platform !== 'win32' && (st.mode & 0o077) !== 0)) {
    throw unavailableError('Invalid managed secret file: must be a regular file with no permission bits for anyone but the owner (chmod 600)');
  }
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (err) {
    throw unavailableError(`Cannot read the managed secret file (${err.code || err.message})`);
  }
  const len = Buffer.byteLength(content, 'utf8');
  if (len < MANAGED_SECRET_MIN || len > MANAGED_SECRET_MAX) {
    throw unavailableError(`Invalid managed secret file length: expected ${MANAGED_SECRET_MIN}–${MANAGED_SECRET_MAX} bytes`);
  }
  return content;
}

/**
 * The key for the enc:v2 os source: the App stores a 32-byte random value (base64url) in the
 * system keychain via @napi-rs/keyring, service "ZCode Credential Encryption",
 * account = hex sha256 of the resolved credentials file path. On macOS read it with the built-in
 * security command; other platforms have no equivalent — report as "unsupported" clearly.
 * The return value is the raw 32-byte key (no extra sha256). Unreadable, denied, and timeout all
 * count as "store unavailable".
 */
/** @param {*} opts */
function readOsKeySync({ credentialsFile, osSecret, platform = os.platform() }) {
  if (typeof osSecret === 'function' || typeof osSecret === 'string') {
    const v = typeof osSecret === 'function' ? osSecret({ credentialsFile }) : osSecret;
    return decodeOsSecret(v);
  }
  if (platform !== 'darwin') {
    throw unavailableError('The enc:v2 os-source key lives in the system credential store: this plugin can currently only read it with the security command on macOS; Windows/Linux have no equivalent implementation yet');
  }
  const account = createHash('sha256').update(path.resolve(credentialsFile), 'utf8').digest('hex');
  let out;
  try {
    out = execFileSync('security', ['find-generic-password', '-s', OS_KEYCHAIN_SERVICE, '-a', account, '-w'], {
      encoding: 'utf8',
      timeout: KEYCHAIN_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (err?.killed || err?.signal === 'SIGTERM' || /timed out/i.test(String(err?.message))) {
      throw unavailableError('Timed out reading the system keychain: possibly waiting on a keychain authorization prompt; retry or unlock the keychain first');
    }
    throw unavailableError('Cannot read the credential key from the system keychain: the first read pops an "allow access?" prompt — choose "Always Allow"; if it was denied before, re-allow it in Keychain Access');
  }
  return decodeOsSecret(out);
}

/** os-source key string → 32-byte key; a wrong shape (not 43 base64url chars / not 32 bytes) counts as "store unavailable". */
function decodeOsSecret(secret) {
  const trimmed = typeof secret === 'string' ? secret.trim() : '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    throw unavailableError('The key in the system credential store has the wrong shape: expected 43 base64url characters (32 bytes)');
  }
  const key = Buffer.from(trimmed, 'base64url');
  if (key.length !== 32) {
    throw unavailableError('The key in the system credential store has the wrong length: expected to decode to 32 bytes');
  }
  return key;
}

/**
 * Decrypt one enc:v2 value. Format: <source>:<fingerprint>:<payload>; only os and env are accepted
 * as sources. Decryption follows the value's own source: env → sha256(managed secret),
 * os → the raw keychain key; a fingerprint mismatch = wrong key, counts as undecryptable.
 * ctx is injected by openCredentials (credentialsFile/env/osSecret/platform).
 */
function decryptV2(body, ctx) {
  const parts = body.split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed encrypted credential: enc:v2 must have three parts enc:v2:<source>:<fingerprint>:<payload>');
  }
  const [source, fingerprint, payload] = parts;
  if (source !== 'os' && source !== 'env') {
    throw new Error('Malformed encrypted credential: the enc:v2 key source must be os or env');
  }
  if (!/^[a-f0-9]{24}$/.test(fingerprint)) {
    throw new Error('Malformed encrypted credential: the enc:v2 key fingerprint must be 24 hex characters');
  }
  const key = source === 'os'
    ? readOsKeySync(ctx)
    : (() => {
        const secret = resolveManagedSecret(ctx);
        if (secret === null) {
          throw unavailableError('The enc:v2:env managed secret cannot be found: set ZCODE_CREDENTIAL_SECRET, or provide ZCODE_CREDENTIAL_SECRET_FILE / a credential-secret next to the credentials file');
        }
        return createHash('sha256').update(secret, 'utf8').digest();
      })();
  if (keyFingerprint(key) !== fingerprint) {
    // Matching the App: a fingerprint mismatch counts as "system credential store unavailable" —
    // logging in again in the App restores the right key; upgrading the plugin cannot fix it
    throw unavailableError('Key fingerprint mismatch: the key in the system store is not the one that encrypted this credential (the key was rotated or the App was reinstalled); try logging in again in the ZCode App');
  }
  return gcmOpen(payload, key);
}

/**
 * Decrypt one credential value. keyOrCtx accepts two call shapes: a key directly (Buffer or a
 * candidate list, only decrypts enc:v1), or the { keys (array or lazy fn, used by v1),
 * credentialsFile, env, osSecret, platform } context injected by openCredentials (v1/v2 both come
 * through here). Plaintext (no enc: prefix) is returned as-is; enc:v1 → try candidates in order;
 * enc:v2 → get the key by source; any other enc:<version> is reported as "unrecognized" (no longer
 * treated as plaintext — the root cause of the issue #6 false positive).
 */
export function decryptCredentialValue(value, keyOrCtx) {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value;
  const ctx = Buffer.isBuffer(keyOrCtx) || Array.isArray(keyOrCtx)
    ? { keys: Array.isArray(keyOrCtx) ? keyOrCtx : [keyOrCtx] }
    : keyOrCtx;
  if (value.startsWith(ENC_V1_PREFIX)) {
    const payload = value.slice(ENC_V1_PREFIX.length);
    const keysRaw = ctx?.keys;
    const keys = typeof keysRaw === 'function' ? keysRaw() : keysRaw ?? [];
    // Format errors are reported immediately; keys are tried one by one and only when all fail is "undecryptable" reported (semantics of the App's createLegacyCipher)
    let lastErr;
    for (const key of keys) {
      try {
        return gcmOpen(payload, key);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Credential decryption failed')) {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error('Credential decryption failed: no usable decryption key');
  }
  if (value.startsWith(ENC_V2_PREFIX)) {
    if (!ctx?.credentialsFile) {
      throw new Error('enc:v2 needs the credentials file context to obtain the key: callers should go through readCodingPlanKeys / readOffPeakAuth / readStartPlanAuth');
    }
    return decryptV2(value.slice(ENC_V2_PREFIX.length), ctx);
  }
  throw new Error('Unrecognized encrypted credential format: the value has an enc: prefix that is neither v1 nor v2; the credential format may be newer than this plugin — upgrade zcode-executor first');
}

/**
 * Open the credentials file, returning a lazily decrypting read(key). Same three states as
 * readCodingPlanKeys: file missing → null; problems → { error, kind }; success → { read }.
 * read throws an Error when a value cannot be decrypted (message carries the key name, not the
 * ciphertext). Injectable: key (single v1 key), osSecret (v2 os-source key string or () => string,
 * for tests), platform.
 */
/** @param {*} [opts] */
function openCredentials({ credentialsPath, env = process.env, key, osSecret, platform } = {}) {
  const file = credentialsPath ?? defaultCredentialsPath(env);
  let raw;
  // When credential-source pins a non-os value the App refuses every decryption (the pin check sits on the shared key-fetch path) — copy that
  let pin;
  try {
    pin = readCredentialSourcePin(file);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), kind: 'unavailable' };
  }
  if (pin !== null && pin !== CREDENTIAL_SOURCE_OS) {
    return { error: 'credential-source pins a key source other than os: the App would refuse to decrypt all credentials in this state; report unavailable, matching its behavior', kind: 'unavailable' };
  }
  const ctx = {
    credentialsFile: file,
    env,
    osSecret,
    platform,
    // The v1 candidate list is computed lazily: the managed secret (stat/read file) is only
    // resolved when an enc:v1 value is actually decrypted; pure v2:os credentials should not be
    // dragged down by a malformed credential-secret sitting nearby (the App also only enters the
    // legacy branch per value)
    keys: key !== undefined
      ? [key]
      : lazyKeys(() => deriveLegacyKeyCandidates({ env, credentialsFile: file, platform: platform ?? os.platform() })),
  };
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    // A permission-style read failure is not the App changing its format; classify as "temporarily unavailable"
    return { error: `credentials.json cannot be read: ${err.message}`, kind: 'unavailable' };
  }
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    return { error: `credentials.json is not valid JSON: ${file}. The ZCode App may be rewriting it right now; retry later`, kind: 'changed' };
  }
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    return { error: 'credentials.json has the wrong shape: expected a flat object { "<key>": "<value>" }', kind: 'changed' };
  }
  const read = (k) => {
    if (!(k in values)) return undefined; // A missing key is not an error (that tier simply has no key)
    let v;
    try {
      v = decryptCredentialValue(values[k], ctx);
    } catch (err) {
      // Attach the key name before rethrowing: say clearly which key failed; key names are not
      // secret, the ciphertext stays in place and out of the message
      const e = /** @type {Error & { code?: string }} */ (new Error(`Key ${k}: ${err instanceof Error ? err.message : String(err)}`));
      if (err?.code === 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE') e.code = err.code;
      throw e;
    }
    // A non-string result counts as absent: a non-string key in the secrets scrub list would make
    // scrubValues' value-based replacement silently stop working, so reject it at the source
    return typeof v === 'string' ? v : undefined;
  };
  return { read };
}

/** Read the four keys from read; decryption failures still throw (callers catch them uniformly and classify as changed / unavailable). */
function planKeysFrom(read) {
  const active = read(ACTIVE_PROVIDER_KEY);
  if (active === undefined) {
    return { error: `credentials.json has no ${ACTIVE_PROVIDER_KEY}: no account is logged in in the ZCode App yet`, kind: 'not-applicable' };
  }
  if (active !== 'zai' && active !== 'bigmodel') {
    // Decrypted values never go into human-facing text
    return { error: 'oauth:active_provider is not zai or bigmodel; account-based coding plans cannot be attached', kind: 'changed' };
  }
  const family = active;
  const userInfoRaw = read(userInfoKey(family));
  if (userInfoRaw === undefined) {
    return { error: `credentials.json has no oauth:${family}:user_info; the account info is incomplete. Try logging in to the ZCode App again`, kind: 'not-applicable' };
  }
  let userInfo;
  try {
    userInfo = JSON.parse(userInfoRaw);
  } catch {
    return { error: `oauth:${family}:user_info does not decode to valid JSON`, kind: 'changed' };
  }
  // Since App 3.17.2 the zai family's user_info is rawProfile (the account id field is user_id),
  // no longer the normalized shape; when reading back, the App only maps user_id → id as a
  // fallback for the zai family (app.asar toOAuthUserProfileFromRawZaiUser, checked 2026-11-16,
  // issue #6). The bigmodel family still stores the normalized shape with the top-level id.
  const accountId = userInfo?.id
    ?? (family === 'zai' && typeof userInfo?.user_id === 'string' ? userInfo.user_id : undefined);
  if (accountId === undefined || accountId === null || accountId === '') {
    return { error: `oauth:${family}:user_info has no account id; the key name for account-based coding plans cannot be assembled`, kind: 'not-applicable' };
  }
  const plans = {};
  for (const plan of ['individual', 'team']) {
    const v = read(planApiKey(family, plan, String(accountId)));
    if (v) plans[plan] = v;
  }
  return { family, accountId: String(accountId), plans };
}

/** Classify errors thrown by read by code: system store unavailable → unavailable, everything else (undecryptable, malformed) → changed. */
function decryptFailure(err) {
  const kind = err?.code === 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE' ? 'unavailable' : 'changed';
  return { error: err instanceof Error ? err.message : String(err), kind };
}

/**
 * Read the four keys of account-based coding plans. Three possible returns:
 * - file missing → null (never logged in in the App; a normal state);
 * - problems → { error: '<reason>', kind } (no throw; callers log a warning / doctor reports
 *   "unavailable"; kind is not-applicable / changed / unavailable, and the off-peak self-check
 *   classifies on it);
 * - success → { family, accountId, plans: { individual?: string, team?: string } };
 *   plans is an empty object when neither key exists; key values only appear in plans.
 * credentialsPath / env / key / osSecret / platform are all injectable (for tests); env defaults
 * to process.env.
 */
export function readCodingPlanKeys(options = {}) {
  const creds = openCredentials(options);
  if (!creds || creds.error) return creds;
  try {
    return planKeysFrom(creds.read);
  } catch (err) {
    return decryptFailure(err);
  }
}

/**
 * Read start plan dispatch auth (D21): only oauth:active_provider (family) and zcodejwttoken
 * (credentials). Start plan does not use coding plan keys — the requestAuth the host gives the
 * start-plan provider is only the JWT (App host createAccountProviderRequestAuthService.
 * resolveCurrent, checked 2026-09-29), so absent user_info and plan keys still read fine; none of
 * readCodingPlanKeys' requirements apply here.
 * Success → { family, jwt }; failure → { error, kind } with kind like readOffPeakAuth; file
 * missing → null. The JWT value never appears in any message. Parameters as readCodingPlanKeys.
 */
export function readStartPlanAuth(options = {}) {
  const creds = openCredentials(options);
  if (!creds) {
    return { error: 'No ZCode credentials file found: no account is logged in in the ZCode App. Log in to the Start Plan account in the App first', kind: 'not-applicable' };
  }
  if (creds.error) return creds;
  try {
    const family = creds.read(ACTIVE_PROVIDER_KEY);
    if (family === undefined) {
      return { error: `credentials.json has no ${ACTIVE_PROVIDER_KEY}: no account is logged in in the ZCode App yet`, kind: 'not-applicable' };
    }
    if (family !== 'zai' && family !== 'bigmodel') {
      // Decrypted values never go into human-facing text
      return { error: 'oauth:active_provider is not zai or bigmodel; start plan dispatch cannot be attached', kind: 'changed' };
    }
    const jwt = creds.read(JWT_KEY);
    if (!jwt) {
      return { error: `The credentials file has no ${JWT_KEY}: no account is logged in in the ZCode App. Try logging in to the App again`, kind: 'not-applicable' };
    }
    return { family, jwt };
  } catch (err) {
    return decryptFailure(err);
  }
}

/**
 * Read off-peak dispatch auth (D20): beyond the four keys, only zcodejwttoken is decrypted.
 * Success → { family, jwt, planKey } (planKey is the individual-plan key);
 * failure → { error: '<reason, with what to do>', kind }, where kind is not-applicable (not logged
 * in, team plan, no key) or changed (undecryptable, malformed — the App's credential format may
 * have changed) or unavailable (file unreadable, system credential store unavailable — an
 * unreadable v2 os-source keychain also lands here).
 * The JWT and key values never appear in any message. Parameters as readCodingPlanKeys.
 */
export function readOffPeakAuth(options = {}) {
  const creds = openCredentials(options);
  if (!creds) {
    return { error: 'No ZCode credentials file found: no account is logged in in the ZCode App. Log in to the Coding Plan account in the App first', kind: 'not-applicable' };
  }
  if (creds.error) return creds;
  try {
    const keys = planKeysFrom(creds.read);
    if (keys.error) return keys;
    if (!keys.plans.individual) {
      return keys.plans.team
        ? { error: 'Only a team Coding Plan key was found: off-peak dispatch does not support team plans yet', kind: 'not-applicable' }
        : { error: 'The credentials file has no Coding Plan key: off-peak dispatch requires an individual Coding Plan subscription; log in in the ZCode App with the subscribed account', kind: 'not-applicable' };
    }
    const jwt = creds.read(JWT_KEY);
    if (!jwt) {
      return { error: `The credentials file has no ${JWT_KEY}: no account is logged in in the ZCode App. Try logging in to the App again`, kind: 'not-applicable' };
    }
    return { family: keys.family, jwt, planKey: keys.plans.individual };
  } catch (err) {
    return decryptFailure(err);
  }
}
