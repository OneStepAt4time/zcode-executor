// Behavior tests for lib/credentials.mjs (T6-C): encryption/decryption of credential values, key
// derivation, and the read rules for the four coding plan keys.
// Everything uses temp dirs and test-made keys (ZCODE_CREDENTIAL_SECRET pinned to a test value);
// the real ~/.zcode is never touched (RULES §9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultCredentialsPath,
  decryptCredentialValue,
  deriveCredentialKey,
  readCodingPlanKeys,
  readOffPeakAuth,
  readStartPlanAuth,
} from '../lib/credentials.mjs';

const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// Test-fixed key: derivation does not depend on the running machine (task sheet: the tests' ZCODE_CREDENTIAL_SECRET is pinned to a test value)
const SECRET = 'zcode-executor-test-credential-secret';
const KEY = deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: SECRET } });

/** Encrypt with a self-made key into the enc:v1:<iv>.<tag>.<ciphertext> shape (matching the App's on-disk format, three base64url parts). */
function encrypt(plain, key = KEY) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const b64u = (buf) => buf.toString('base64url');
  return `enc:v1:${b64u(iv)}.${b64u(cipher.getAuthTag())}.${b64u(data)}`;
}

const ACCOUNT_ID = '10086';
const individualKey = () => `account-key-individual-${randomBytes(4).toString('hex')}`;
const teamKey = () => `account-key-team-${randomBytes(4).toString('hex')}`;

/** The encryption side of the enc:v2 fixture: the App 3.18 shape enc:v2:<source>:<first-24-hex-of-sha256(key)>:<iv>.<tag>.<ciphertext>. */
function encryptV2(plain, { source, key }) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const b64u = (buf) => buf.toString('base64url');
  const fp = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `enc:v2:${source}:${fp}:${b64u(iv)}.${b64u(cipher.getAuthTag())}.${b64u(data)}`;
}

/** Write a credentials.json fixture; the values of entries are plaintext and the keys in needEnc get encrypted. */
async function writeCredentials(entries, { encryptKeys = Object.keys(entries) } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  const out = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = encryptKeys.includes(k) ? encrypt(v) : v;
  }
  await writeFile(file, JSON.stringify(out));
  return file;
}

/** The standard fixture with all four keys (family/accountId swappable); extra keys verify "only the four keys are read". */
function fullEntries({ family = 'bigmodel', accountId = ACCOUNT_ID } = {}) {
  const encoded = encodeURIComponent(accountId);
  return {
    'oauth:active_provider': family,
    [`oauth:${family}:user_info`]: JSON.stringify({ id: accountId, username: 'u', displayName: 'd', rawProfile: {} }),
    [`account-provider:coding-plan:account:${family}-individual-coding-plan:account:${encoded}:api-key`]: individualKey(),
    [`account-provider:coding-plan:account:${family}-team-coding-plan:account:${encoded}:api-key`]: teamKey(),
    // other keys carrying bad ciphertext must not be touched either: an implementation that decrypts the whole table would blow up here
    [`oauth:${family}:access_token`]: 'enc:v1:garbage',
    'zcodejwttoken': 'enc:v1:garbage',
  };
}

// ---------- decryptCredentialValue ----------

test('credentials: encrypt→decrypt roundtrip (enc:v1: three base64url parts, AES-256-GCM)', () => {
  const plain = 'sk-account-roundtrip-1234567890';
  assert.equal(decryptCredentialValue(encrypt(plain), KEY), plain);
});

test('credentials: a value without the enc:v1: prefix is returned verbatim as plaintext', () => {
  assert.equal(decryptCredentialValue('plain-value', KEY), 'plain-value');
  assert.equal(decryptCredentialValue('', KEY), '');
});

test('credentials: key mismatch → throws Error, and the message contains neither ciphertext nor plaintext', () => {
  const plain = 'sk-mismatch-secret-value';
  const sealed = encrypt(plain, deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: 'another-secret' } }));
  assert.throws(() => decryptCredentialValue(sealed, KEY), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes(sealed), false);
    assert.equal(err.message.includes(plain), false);
    return true;
  });
});

test('credentials: malformed format (segment count, iv/tag length) → throws Error, and the message contains no ciphertext', () => {
  const sealed = encrypt('some-plaintext-value');
  const [, body] = sealed.split('enc:v1:');
  const [iv, tag, data] = body.split('.');
  const bad = {
    'wrong segment count': `enc:v1:${iv}.${tag}`,
    'iv too short': `enc:v1:${iv.slice(0, 8)}.${tag}.${data}`,
    'tag too short': `enc:v1:${iv}.${tag.slice(0, 12)}.${data}`,
    'not base64url': 'enc:v1:!!!.!!!.!!!',
  };
  for (const [name, value] of Object.entries(bad)) {
    assert.throws(() => decryptCredentialValue(value, KEY), (err) => {
      assert.ok(err instanceof Error, name);
      assert.equal(err.message.includes(value), false, name);
      return true;
    }, name);
  }
});

test('credentials: enc:v1 decrypts even with an untrimmed env key (the App 3.18 candidate list tries the raw env first)', () => {
  // Since App 3.18 enc:v1 tries [raw env, trimmed env, platform-derived] in order; before, only the trimmed key was accepted
  const untrimmedKey = createHash('sha256').update('  secret-with-spaces  ', 'utf8').digest();
  const sealed = encrypt('plain-for-untrimmed', untrimmedKey);
  assert.equal(decryptCredentialValue(sealed, deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: '  secret-with-spaces  ' } })), 'plain-for-untrimmed');
});

test('credentials: other enc:<version> prefixes are not treated as plaintext → throws "Unrecognized" (the root cause of the issue #6 false positive)', () => {
  for (const v of ['enc:v3:whatever', 'enc:garbage', 'enc:v2malformed']) {
    assert.throws(() => decryptCredentialValue(v, KEY), /Unrecognized/);
  }
  // a structurally valid v2 without credentials context from the caller: also an explicit error, no longer silently treated as plaintext
  assert.throws(() => decryptCredentialValue('enc:v2:os:0123456789abcdef01234567:AAAA.BBBB.CCCC', KEY), /credentials file context/);
});

// ---------- enc:v2 (since App 3.18; issue #6) ----------

test('credentials: enc:v2:os roundtrip — the os source key is a fingerprint-matched 32-byte random value', () => {
  const osKey = randomBytes(32);
  const plain = 'sk-os-source-value-12345';
  const sealed = encryptV2(plain, { source: 'os', key: osKey });
  const ctx = { credentialsFile: '/nonexistent/credentials.json', osSecret: osKey.toString('base64url'), env: {} };
  assert.equal(decryptCredentialValue(sealed, ctx), plain);
});

test('credentials: enc:v2:env roundtrip — the env source key = sha256(managed secret)', () => {
  const secret = 'managed-secret-for-env-source-12345678';
  const plain = 'sk-env-source-value';
  const sealed = encryptV2(plain, { source: 'env', key: createHash('sha256').update(secret, 'utf8').digest() });
  const ctx = { credentialsFile: '/nonexistent/credentials.json', env: { ZCODE_CREDENTIAL_SECRET: secret } };
  assert.equal(decryptCredentialValue(sealed, ctx), plain);
});

test('credentials: enc:v2 key fingerprint mismatch → storage unavailable (classified unavailable like the App, no source switch)', () => {
  const sealed = encryptV2('x', { source: 'os', key: randomBytes(32) });
  const ctx = { credentialsFile: '/nonexistent/credentials.json', osSecret: randomBytes(32).toString('base64url'), env: {} };
  assert.throws(
    () => decryptCredentialValue(sealed, ctx),
    (e) => /fingerprint/.test(e.message) && e.code === 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE',
  );
});

test('credentials: bad enc:v2 structure / unknown source → malformed', () => {
  const ctx = { credentialsFile: '/nonexistent/credentials.json', osSecret: randomBytes(32).toString('base64url'), env: {} };
  for (const v of [
    'enc:v2:os:nothex0123456789abcdef:AAAA.BBBB.CCCC', // fingerprint is not hex
    'enc:v2:bogus:0123456789abcdef01234567:AAAA.BBBB.CCCC', // unknown source
    'enc:v2:os:0123456789abcdef01234567', // missing segments
    'enc:v2::0123456789abcdef01234567:AAAA.BBBB.CCCC', // empty source
  ]) {
    assert.throws(() => decryptCredentialValue(v, ctx), /Malformed/);
  }
});

test('credentials: a wrong-shape enc:v2:os key → storage unavailable', () => {
  const sealed = encryptV2('x', { source: 'os', key: randomBytes(32) });
  const ctx = { credentialsFile: '/nonexistent/credentials.json', osSecret: 'too-short', env: {} };
  assert.throws(() => decryptCredentialValue(sealed, ctx), /shape/);
});

test('credentials: a missing enc:v2:env managed secret → storage unavailable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  const sealed = encryptV2('zai', { source: 'env', key: randomBytes(32) });
  await writeFile(file, JSON.stringify({ 'oauth:active_provider': sealed }));
  const out = readCodingPlanKeys({ credentialsPath: file, env: {} });
  assert.equal(out?.kind, 'unavailable');
  assert.match(out.error, /managed secret/i);
});

test('credentials: credential-source pinned to a non-os value → the whole credential set is treated as unavailable (matching the App)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  await writeFile(file, JSON.stringify({ 'oauth:active_provider': 'zai' }));
  await writeFile(path.join(dir, 'credential-source'), 'env\n');
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out?.kind, 'unavailable');
  assert.match(out.error, /credential-source/);
});

test('credentials: the enc:v2:os chain end to end — credentials.json plus an injected keychain secret reads out the family', async () => {
  const osKey = randomBytes(32);
  const entries = fullEntries({ family: 'zai' });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  const out = {};
  for (const [k, v] of Object.entries(entries)) out[k] = encryptV2(v, { source: 'os', key: osKey });
  await writeFile(file, JSON.stringify(out));
  const res = readCodingPlanKeys({ credentialsPath: file, env: {}, osSecret: osKey.toString('base64url') });
  assert.equal(res.family, 'zai');
  assert.equal(res.accountId, ACCOUNT_ID);
  assert.ok(res.plans.individual);
});

test('credentials: the first enc:v1 candidate key is the credential-secret next to the credentials (the App legacySecret)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  // when the keychain is unavailable the App drops the managed secret into a credential-secret next to
  // the credentials (600, 32–4096 bytes); it is then also the first candidate key for enc:v1
  const secret = 'sidecar-managed-secret-0123456789';
  await writeFile(path.join(dir, 'credential-secret'), secret, { mode: 0o600 });
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const file = path.join(dir, 'credentials.json');
  const out = {};
  for (const [k, v] of Object.entries(fullEntries({ family: 'zai' }))) out[k] = encrypt(v, key);
  await writeFile(file, JSON.stringify(out));
  const res = readCodingPlanKeys({ credentialsPath: file, env: {} });
  assert.equal(res.family, 'zai');
  assert.ok(res.plans.individual);
});

test('credentials: the file ZCODE_CREDENTIAL_SECRET_FILE points at is not checked for permission bits (matching the App); mode 640 still works as a v1 candidate', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const secret = 'file-env-managed-secret-0123456789';
  const secretFile = path.join(dir, 'my-secret');
  await writeFile(secretFile, secret, { mode: 0o640 });
  chmodSync(secretFile, 0o640); // guard against umask, to be sure it is really 640
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const file = path.join(dir, 'credentials.json');
  const out = {};
  for (const [k, v] of Object.entries(fullEntries())) out[k] = encrypt(v, key);
  await writeFile(file, JSON.stringify(out));
  const res = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET_FILE: secretFile } });
  assert.equal(res.family, 'bigmodel');
  assert.ok(res.plans.team);
});

test('credentials: purely v2:os credentials are unaffected by a non-compliant credential-secret next to them (the v1 candidate is computed lazily)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  // a sidecar file that is too short and has wrong permission bits: it is only parsed when an enc:v1
  // value is really decrypted; pure v2:os must not be dragged down by it
  await writeFile(path.join(dir, 'credential-secret'), 'short', { mode: 0o644 });
  const osKey = randomBytes(32);
  const file = path.join(dir, 'credentials.json');
  const out = {};
  for (const [k, v] of Object.entries(fullEntries({ family: 'zai' }))) out[k] = encryptV2(v, { source: 'os', key: osKey });
  await writeFile(file, JSON.stringify(out));
  const res = readCodingPlanKeys({ credentialsPath: file, env: {}, osSecret: osKey.toString('base64url') });
  assert.equal(res.family, 'zai');
});

// ---------- deriveCredentialKey / defaultCredentialsPath ----------

test('credentials: ZCODE_CREDENTIAL_SECRET wins over platform derivation (sha256 of the raw env, 32 bytes)', () => {
  // since App 3.18 the first candidate is the raw (untrimmed) env: that is exactly what deriveCredentialKey returns
  const key = deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: `  ${SECRET}  ` } });
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 32);
  assert.deepEqual(key, createHash('sha256').update(`  ${SECRET}  `, 'utf8').digest());
  // a whitespace-only string is also truthy by the App's rules: the first candidate is sha256('   '),
  // with platform derivation still in the candidate list as the fallback
  const blank = deriveCredentialKey({
    env: { ZCODE_CREDENTIAL_SECRET: '   ' },
    platform: 'darwin',
    homedir: '/Users/t',
    username: 't',
  });
  assert.deepEqual(blank, createHash('sha256').update('   ', 'utf8').digest());
});

test('credentials: without the env variable, derive from zcode-credential-fallback:<platform>:<homedir>:<username>', () => {
  const key = deriveCredentialKey({ env: {}, platform: 'linux', homedir: '/home/t', username: 't' });
  const expected = createHash('sha256').update('zcode-credential-fallback:linux:/home/t:t', 'utf8').digest();
  assert.deepEqual(key, expected);
});

test('credentials: defaultCredentialsPath lands in .zcode/v2 under ZCODE_DATA_BASE_DIR or home', () => {
  assert.equal(
    defaultCredentialsPath({ ZCODE_DATA_BASE_DIR: '/tmp/fixture-data' }),
    path.join('/tmp/fixture-data', '.zcode', 'v2', 'credentials.json'),
  );
  const noBase = defaultCredentialsPath({ ZCODE_DATA_BASE_DIR: '' });
  assert.ok(noBase.startsWith(os.homedir()));
  assert.equal(path.relative(os.homedir(), noBase), path.join('.zcode', 'v2', 'credentials.json'));
  // inject only HOME=B into the env (no ZCODE_DATA_BASE_DIR): the credentials path resolves under B,
  // the same data root as the runtime model cache (review r3)
  assert.equal(
    defaultCredentialsPath({ HOME: '/tmp/fixture-homeB' }),
    path.join('/tmp/fixture-homeB', '.zcode', 'v2', 'credentials.json'),
  );
  // ZCODE_DATA_BASE_DIR still beats HOME
  assert.equal(
    defaultCredentialsPath({ ZCODE_DATA_BASE_DIR: '/tmp/fixture-data', HOME: '/tmp/fixture-homeB' }),
    path.join('/tmp/fixture-data', '.zcode', 'v2', 'credentials.json'),
  );
});

// ---------- readCodingPlanKeys ----------

test('credentials: a missing file returns null', async () => {
  const file = path.join(os.tmpdir(), `zcode-cred-none-${Date.now()}.json`);
  assert.equal(readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } }), null);
});

test('credentials: bad JSON returns {error} without throwing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  await writeFile(file, '{not json');
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out && typeof out.error === 'string' && out.error.length > 0);
  assert.equal('family' in out, false);
});

test('credentials: undecryptable (wrong key) returns {error}, with no ciphertext in the error', async () => {
  const file = await writeCredentials(fullEntries(), {
    encryptKeys: ['oauth:active_provider'], // only active_provider is encrypted, using the default KEY
  });
  // the encryption above used KEY itself; read with a different key: active_provider should fail to decrypt
  const out = readCodingPlanKeys({
    credentialsPath: file,
    env: { ZCODE_CREDENTIAL_SECRET: 'wrong-secret-entirely' },
  });
  assert.ok(out?.error, 'an error should be returned');
  assert.match(out.error, /decryption/);
});

test('credentials: missing oauth:active_provider returns {error}', async () => {
  const entries = fullEntries();
  delete entries['oauth:active_provider'];
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out?.error);
  assert.match(out.error, /active_provider/);
});

test('credentials: user_info without id returns {error}', async () => {
  const entries = fullEntries();
  entries['oauth:bigmodel:user_info'] = JSON.stringify({ username: 'no-id-here' });
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out?.error);
  assert.match(out.error, /id/);
});

test('credentials: the zai user_info is a rawProfile (the id lives in user_id) → fall back to user_id to assemble the key (issue #6, App 3.17.2)', async () => {
  const accountId = 'zai-user-77';
  const entries = fullEntries({ family: 'zai', accountId });
  entries['oauth:zai:user_info'] = JSON.stringify({ user_id: accountId, name: 'someone', email: 'a@b.c', avatar: 'https://x/y.png' });
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.family, 'zai');
  assert.equal(out.accountId, accountId);
  assert.ok(out.plans.individual);
});

test('credentials: the zai user_info missing both id and user_id → still reports no account id', async () => {
  const entries = fullEntries({ family: 'zai' });
  entries['oauth:zai:user_info'] = JSON.stringify({ name: 'no-id-at-all' });
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out?.error);
  assert.match(out.error, /account id/);
});

test('credentials: when the bigmodel user_info lacks id, user_id is not consulted (the fallback is zai-only)', async () => {
  const entries = fullEntries();
  entries['oauth:bigmodel:user_info'] = JSON.stringify({ user_id: 'should-not-count' });
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out?.error);
  assert.match(out.error, /account id/);
});

test('credentials: all four keys present → family/accountId and both plan keys are there, other keys untouched', async () => {
  const entries = fullEntries();
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.deepEqual(Object.keys(out).sort(), ['accountId', 'family', 'plans']);
  assert.equal(out.family, 'bigmodel');
  assert.equal(out.accountId, ACCOUNT_ID);
  assert.equal(out.plans.individual, entries['account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:10086:api-key']);
  assert.equal(out.plans.team, entries['account-provider:coding-plan:account:bigmodel-team-coding-plan:account:10086:api-key']);
});

test('credentials: only the individual key → no team (plans has no team)', async () => {
  const entries = fullEntries();
  delete entries['account-provider:coding-plan:account:bigmodel-team-coding-plan:account:10086:api-key'];
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.family, 'bigmodel');
  assert.equal('team' in out.plans, false);
  assert.ok(out.plans.individual);
});

test('credentials: neither key present → plans is an empty object but family/accountId remain', async () => {
  const entries = {
    'oauth:active_provider': 'zai',
    'oauth:zai:user_info': JSON.stringify({ id: '42' }),
  };
  const file = await writeCredentials(entries);
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.deepEqual(out, { family: 'zai', accountId: '42', plans: {} });
});

test('credentials: unprefixed plaintext values are accepted too (the App might write plaintext someday)', async () => {
  const entries = fullEntries({ family: 'bigmodel' });
  // write everything as plaintext
  const file = await writeCredentials(entries, { encryptKeys: [] });
  const out = readCodingPlanKeys({ credentialsPath: file, env: {} });
  assert.equal(out.family, 'bigmodel');
  assert.ok(out.plans.individual);
  assert.ok(out.plans.team);
});

// ---------- T6-C-fix items 4 and 5 ----------

test('credentials: active_provider decrypts to some other value → the error does not carry the decrypted value (T6-C-fix item 4)', async () => {
  const odd = 'weird-family-not-zai-nor-bigmodel';
  const file = await writeCredentials({ 'oauth:active_provider': odd });
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.ok(out?.error);
  assert.match(out.error, /not zai or bigmodel/);
  assert.equal(out.error.includes(odd), false); // a decrypted value never goes into human-facing messages
});

test('credentials: an api-key that decrypts to a non-string (e.g. a plaintext number) → that plan is treated as keyless (T6-C-fix item 5)', async () => {
  const entries = fullEntries();
  // the individual key was stored as a plaintext number: it still decrypts (no prefix → returned as-is),
  // but a non-string counts as missing — otherwise putting it on the secrets redaction list would
  // silently break value-based replacement
  const numericKey = 'account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:10086:api-key';
  entries[numericKey] = 42;
  const file = await writeCredentials(entries, { encryptKeys: Object.keys(entries).filter((k) => k !== numericKey) });
  const out = readCodingPlanKeys({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.error, undefined);
  assert.equal(out.family, 'bigmodel');
  assert.equal('individual' in out.plans, false);
  assert.ok(out.plans.team); // the string key works as usual
});

// ---------- readOffPeakAuth (off-peak dispatch, decisions D20: only one extra key, zcodejwttoken) ----------

const TEST_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoxfQ.test-jwt-signature';

/** Off-peak fixture: the four keys plus a JWT; the individual / team key can be removed. */
function offPeakEntries({ family = 'bigmodel', individual = true, team = true } = {}) {
  const entries = fullEntries({ family });
  entries.zcodejwttoken = TEST_JWT;
  if (!individual) delete entries[`account-provider:coding-plan:account:${family}-individual-coding-plan:account:10086:api-key`];
  if (!team) delete entries[`account-provider:coding-plan:account:${family}-team-coding-plan:account:10086:api-key`];
  return entries;
}

test('off-peak credentials: both the JWT and the individual key present → returns family, jwt, planKey (individual)', async () => {
  const entries = offPeakEntries({ family: 'zai' });
  const file = await writeCredentials(entries);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.deepEqual(out, {
    family: 'zai',
    jwt: TEST_JWT,
    planKey: entries['account-provider:coding-plan:account:zai-individual-coding-plan:account:10086:api-key'],
  });
});

test('off-peak credentials: other keys being undecryptable garbage does not matter — exactly one more key than D19, zcodejwttoken', async () => {
  const entries = offPeakEntries();
  entries['oauth:bigmodel:access_token'] = 'enc:v1:garbage'; // written unencrypted: whoever tries to decrypt it blows up
  const file = await writeCredentials(entries, {
    encryptKeys: Object.keys(entries).filter((k) => k !== 'oauth:bigmodel:access_token'),
  });
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.error, undefined);
  assert.equal(out.jwt, TEST_JWT);
});

test('off-peak credentials: no credentials file → not-applicable, saying no account is logged in', () => {
  const file = path.join(os.tmpdir(), `zcode-cred-none-${Date.now()}.json`);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /logged in/);
});

test('off-peak credentials: no zcodejwttoken → not-applicable, saying no account is logged in', async () => {
  const entries = offPeakEntries();
  delete entries.zcodejwttoken;
  const file = await writeCredentials(entries);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /logged in/);
});

test('off-peak credentials: no account info (active_provider) → not-applicable', async () => {
  const entries = offPeakEntries();
  delete entries['oauth:active_provider'];
  const file = await writeCredentials(entries);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /logged in/);
});

test('off-peak credentials: only a team key → not-applicable, "team plans do not support off-peak dispatch yet"', async () => {
  const file = await writeCredentials(offPeakEntries({ individual: false }));
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /team plans/);
});

test('off-peak credentials: neither key present → not-applicable', async () => {
  const file = await writeCredentials(offPeakEntries({ individual: false, team: false }));
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.ok(out.error);
});

test('off-peak credentials: the JWT does not decrypt → changed, with no ciphertext in the error', async () => {
  const entries = offPeakEntries();
  const sealed = encrypt(TEST_JWT, deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: 'another-secret' } }));
  entries.zcodejwttoken = sealed;
  const file = await writeCredentials(entries, { encryptKeys: Object.keys(entries).filter((k) => k !== 'zcodejwttoken') });
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'changed');
  assert.match(out.error, /zcodejwttoken/);
  assert.equal(out.error.includes(sealed), false);
});

test('off-peak credentials: the credentials file is not valid JSON → changed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cred-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'credentials.json');
  await writeFile(file, '{not json');
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'changed');
});

test('off-peak credentials: user_info does not decrypt to JSON → changed', async () => {
  const entries = offPeakEntries();
  entries['oauth:bigmodel:user_info'] = 'not-json';
  const file = await writeCredentials(entries);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'changed');
});

test('off-peak credentials: on failure the returned value contains neither the JWT nor a key', async () => {
  const entries = offPeakEntries({ individual: false });
  const file = await writeCredentials(entries);
  const out = readOffPeakAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  const teamValue = entries['account-provider:coding-plan:account:bigmodel-team-coding-plan:account:10086:api-key'];
  assert.ok(out.error);
  assert.equal(JSON.stringify(out).includes(TEST_JWT), false);
  assert.equal(JSON.stringify(out).includes(teamValue), false);
});

// ---------- readStartPlanAuth (start plan dispatch, decisions D21: only active_provider and the JWT) ----------

test('start plan credentials: both active_provider and the JWT present → returns family and jwt; user_info and the coding plan keys may be absent', async () => {
  const file = await writeCredentials({ 'oauth:active_provider': 'bigmodel', zcodejwttoken: TEST_JWT });
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.deepEqual(out, { family: 'bigmodel', jwt: TEST_JWT });
});

test('start plan credentials: the zai family reads as usual', async () => {
  const file = await writeCredentials({ 'oauth:active_provider': 'zai', zcodejwttoken: TEST_JWT });
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.deepEqual(out, { family: 'zai', jwt: TEST_JWT });
});

test('start plan credentials: no credentials file → not-applicable, saying no account is logged in', () => {
  const file = path.join(os.tmpdir(), `zcode-cred-none-${Date.now()}.json`);
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /logged in/);
});

test('start plan credentials: no active_provider → not-applicable', async () => {
  const file = await writeCredentials({ zcodejwttoken: TEST_JWT });
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /oauth:active_provider/);
});

test('start plan credentials: active_provider is neither zai nor bigmodel → changed, and the error does not echo the value', async () => {
  const file = await writeCredentials({ 'oauth:active_provider': 'other-family', zcodejwttoken: TEST_JWT });
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'changed');
  assert.equal(JSON.stringify(out).includes('other-family'), false);
});

test('start plan credentials: no zcodejwttoken → not-applicable', async () => {
  const file = await writeCredentials({ 'oauth:active_provider': 'bigmodel' });
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'not-applicable');
  assert.match(out.error, /zcodejwttoken/);
});

test('start plan credentials: the JWT does not decrypt → changed, with no ciphertext in the error', async () => {
  const sealed = encrypt(TEST_JWT, deriveCredentialKey({ env: { ZCODE_CREDENTIAL_SECRET: 'another-secret' } }));
  const file = await writeCredentials(
    { 'oauth:active_provider': 'bigmodel', zcodejwttoken: sealed },
    { encryptKeys: ['oauth:active_provider'] }, // zcodejwttoken is written verbatim; do not wrap it in another layer of encryption
  );
  const out = readStartPlanAuth({ credentialsPath: file, env: { ZCODE_CREDENTIAL_SECRET: SECRET } });
  assert.equal(out.kind, 'changed');
  assert.equal(JSON.stringify(out).includes(sealed), false);
});
