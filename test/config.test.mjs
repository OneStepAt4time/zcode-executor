// Behavior tests for lib/config.mjs: home dir resolution, config merging and validation, atomic writes.
// Everything uses temp dirs; the real machine's ~/.zcode-executor is never read and zcode's config is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, stat, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutorError } from '../lib/errors.mjs';
import { resolveHome, loadConfig, writeJsonAtomic } from '../lib/config.mjs';
import { canCreateSymlinks, skipWithoutPosixModes, skipWithoutSymlinks } from './helpers.mjs';

const tmp = async (prefix) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

// The after() safety net: even if some case blows up before its try, the temp dirs are cleaned here (T2.9 item 10)
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

test('resolveHome: the default is ~/.zcode-executor; ZCODE_EXECUTOR_HOME overrides it, expands ~, and turns relative paths absolute', () => {
  const saved = process.env.ZCODE_EXECUTOR_HOME;
  try {
    delete process.env.ZCODE_EXECUTOR_HOME;
    assert.equal(resolveHome(), path.join(os.homedir(), '.zcode-executor'));
    process.env.ZCODE_EXECUTOR_HOME = '~/xyz-executor-home';
    assert.equal(resolveHome(), path.join(os.homedir(), 'xyz-executor-home'));
    process.env.ZCODE_EXECUTOR_HOME = 'relative/dir';
    assert.equal(resolveHome(), path.resolve('relative/dir'));
  } finally {
    if (saved === undefined) delete process.env.ZCODE_EXECUTOR_HOME;
    else process.env.ZCODE_EXECUTOR_HOME = saved;
  }
});

test('loadConfig: all defaults when there is no config file', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    const config = loadConfig(home);
    assert.equal(config.home, home);
    assert.deepEqual(config.allowedRoots, [path.join(home, 'worktrees')]);
    assert.equal(config.waitTimeoutSec, 3600);
    assert.equal(config.preferredProvider, undefined);
    assert.deepEqual(config.tiers, {});
    assert.deepEqual(config.environment, []);
    assert.deepEqual(config.sensitive, []);
    assert.deepEqual(config.warnings, []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('loadConfig: a non-string tiers.fast/strong throws ExecutorError(1) (review T2.1b item 6)', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ tiers: { fast: 123 } }));
    assert.throws(() => loadConfig(home), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 1);
      assert.match(err.message, /tiers\.fast/);
      return true;
    });
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ tiers: { strong: '' } }));
    assert.throws(() => loadConfig(home), (err) => err instanceof ExecutorError && err.exitCode === 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('loadConfig: unrecognized top-level keys land in warnings instead of throwing (review T2.1b item 6)', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ tierss: { fast: 'X' }, waitTimeoutSec: 30 }));
    const config = loadConfig(home);
    assert.equal(config.waitTimeoutSec, 30); // recognized keys still take effect
    assert.equal(config.tierss, undefined);
    assert.deepEqual(config.warnings, [`the config has an unrecognized key tierss (ignored); check for a typo: ${path.join(home, 'config.json')}`]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('loadConfig: merges when the file exists; allowedRoots expands ~ into absolute paths', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    await writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({
        allowedRoots: ['~/wt', '/abs/root'],
        waitTimeoutSec: 60,
        preferredProvider: 'my-plan',
        tiers: { fast: 'GLM-5.3' },
        environment: ['env note'], // free-form text, no ~ expansion
        sensitive: ['~/secrets'],
      }),
    );
    const config = loadConfig(home);
    // compared after path.resolve: on Windows '/abs/root' gets the current drive letter prepended (D:\abs\root); on POSIX it stays as is
    assert.deepEqual(config.allowedRoots, [path.join(os.homedir(), 'wt'), path.resolve('/abs/root')]);
    assert.equal(config.waitTimeoutSec, 60);
    assert.equal(config.preferredProvider, 'my-plan');
    assert.deepEqual(config.tiers, { fast: 'GLM-5.3' });
    assert.deepEqual(config.environment, ['env note']);
    assert.deepEqual(config.sensitive, ['~/secrets']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('loadConfig: bad JSON throws ExecutorError(1) and names the file', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    await writeFile(path.join(home, 'config.json'), '{not json');
    assert.throws(() => loadConfig(home), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 1);
      assert.ok(err.message.includes(path.join(home, 'config.json')));
      return true;
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('writeJsonAtomic: the written file reads back; missing directories are created; no temp files left behind', async () => {
  const dir = await tmp('zcode-config-test-');
  try {
    const nested = path.join(dir, 'a', 'b', 'sessions.json');
    writeJsonAtomic(nested, { hello: 'world', n: 1 });
    assert.deepEqual(JSON.parse(await readFile(nested, 'utf8')), { hello: 'world', n: 1 });
    const leftovers = (await readdir(path.dirname(nested))).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const noPosixModes = process.platform === 'win32' && 'Windows has no POSIX permission bits and cannot freely create symbolic links';

test('writeJsonAtomic: files on disk are for the current user only (0600), the same after overwriting an old file (audit D5)', { skip: noPosixModes }, async () => {
  const dir = await tmp('zcode-config-test-');
  const file = path.join(dir, 'state.json');
  await writeFile(file, '{}', { mode: 0o644 });
  await chmod(file, 0o644);
  writeJsonAtomic(file, { phase: 'running' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('writeJsonAtomic: the temp file name is unguessable — a symlink someone pre-placed under the old name is not written through (audit D9-②)', { skip: noPosixModes }, async () => {
  const dir = await tmp('zcode-config-test-');
  const file = path.join(dir, 'answer.json');
  const victim = path.join(dir, 'victim.txt');
  await writeFile(victim, "someone else's file");
  // the old implementation's temp name was <target>.<pid>.tmp: the pid is visible, so grabbing that
  // name in advance could redirect the write somewhere else
  const predictable = `${file}.${process.pid}.tmp`;
  await symlink(victim, predictable);
  writeJsonAtomic(file, { decision: 'deny' });
  assert.equal(await readFile(victim, 'utf8'), "someone else's file");
  assert.equal((await lstat(file)).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { decision: 'deny' });
  assert.equal((await lstat(predictable)).isSymbolicLink(), true, 'a file we did not create is left untouched');
});

test('loadConfig: review.slowMaxTokens validation — a positive number is accepted, invalid values throw ExecutorError(1)', async () => {
  const home = await tmp('zcode-config-test-');
  try {
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ review: { slowMaxTokens: 1500 } }));
    const config = loadConfig(home);
    assert.equal(config.review.slowMaxTokens, 1500); // T3.3: the slow-review budget is configurable

    await writeFile(path.join(home, 'config.json'), JSON.stringify({ review: { slowMaxTokens: 0 } }));
    assert.throws(() => loadConfig(home), ExecutorError);
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ review: { slowMaxTokens: 'abc' } }));
    assert.throws(() => loadConfig(home), ExecutorError);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

// Every fixture below holds a Jev API key, so loadConfig re-reads the config through readSecretConfig, whose
// permission check no file can satisfy where there are no POSIX modes (see skipWithoutPosixModes)
const jevKeyConfig = { skip: skipWithoutPosixModes() };

// The refusal comes from opening the config with O_NOFOLLOW (ELOOP). Windows ignores that flag for links — an
// O_NOFOLLOW open of a junction succeeds (measured on Node 24.22, 2026-11-30) — so even where the link can be
// created the read goes on to the permission check and stops there, with another message
const configSymlinkSkip = () => {
  if (!canCreateSymlinks()) return skipWithoutSymlinks();
  if (process.platform === 'win32') return 'Windows ignores O_NOFOLLOW (the open follows the link), so the read stops at the permission check with another message instead of refusing the link';
  return false;
};

test('loadConfig: review.jev.apiKey in a 0600 config enables Jev, and the key value is not trimmed', jevKeyConfig, async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: '  jev_test_secret  ' } } }), { mode: 0o600 });

  const config = loadConfig(home);
  assert.equal(config.review.jev.apiKey, '  jev_test_secret  ');
  assert.equal(config.warnings.some((warning) => warning.includes('jev')), false);
});

test('loadConfig: a missing or all-whitespace review.jev.apiKey falls back, with no new permission gate on old configs', async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ review: { thought: 'low' } }), { mode: 0o644 });
  assert.equal(loadConfig(home).review.jev.apiKey, undefined);

  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: '   ' } } }), { mode: 0o644 });
  assert.equal(loadConfig(home).review.jev.apiKey, undefined);
});

test('loadConfig: a config holding a Jev key with permissions wider than 0600 is rejected without leaking the key', async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  const secret = 'jev_never_print_this';
  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: secret } } }), { mode: 0o600 });
  await chmod(configPath, 0o644);

  assert.throws(() => loadConfig(home), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /chmod 600/);
    assert.ok(err.message.includes(configPath));
    assert.equal(err.message.includes(secret), false);
    return true;
  });
});

test('loadConfig: a config holding a Jev key that is a symbolic link is rejected without leaking the key', { skip: configSymlinkSkip() }, async () => {
  const home = await tmp('zcode-config-jev-');
  const target = path.join(home, 'real-config.json');
  const configPath = path.join(home, 'config.json');
  const secret = 'jev_symlink_secret';
  await writeFile(target, JSON.stringify({ review: { jev: { apiKey: secret } } }), { mode: 0o600 });
  await symlink(target, configPath);

  assert.throws(() => loadConfig(home), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /symbolic link|regular file/);
    assert.equal(err.message.includes(secret), false);
    return true;
  });
});

test('loadConfig: an unknown review.jev field gives a warning without leaking the key', jevKeyConfig, async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  const secret = 'jev_warning_secret';
  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: secret, timeoutMs: 3 } } }), { mode: 0o600 });

  const config = loadConfig(home);
  assert.equal(config.review.jev.apiKey, secret);
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /review\.jev.*timeoutMs/);
  assert.equal(config.warnings[0].includes(secret), false);
});

test('loadConfig: a wrong type for review.jev or apiKey is rejected and the error does not serialize the whole config', async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ review: { jev: 'bad' } }), { mode: 0o600 });
  assert.throws(() => loadConfig(home), (err) => err instanceof ExecutorError && /review\.jev/.test(err.message));

  const secret = { nested: 'jev_object_secret' };
  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: secret } } }), { mode: 0o600 });
  assert.throws(() => loadConfig(home), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.match(err.message, /review\.jev\.apiKey/);
    assert.equal(err.message.includes(secret.nested), false);
    return true;
  });
});

test('loadConfig: review.jev.proxy accepts http(s) addresses and normalizes them; a proxy without a key warns that it will not take effect', jevKeyConfig, async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({
    review: { jev: { apiKey: 'jev_proxy_secret', proxy: ' http://user:pass@127.0.0.1:8080 ' } },
  }), { mode: 0o600 });

  const config = loadConfig(home);
  assert.equal(config.review.jev.proxy, 'http://user:pass@127.0.0.1:8080/');
  assert.equal(config.warnings.some((warning) => warning.includes('review.jev')), false); // proxy is a recognized new key

  // a proxy without a key: Jev is not enabled, warning that the proxy will go unused (the D24 enablement contract unchanged)
  await writeFile(configPath, JSON.stringify({ review: { jev: { proxy: 'http://127.0.0.1:8080' } } }), { mode: 0o600 });
  const proxyOnly = loadConfig(home);
  assert.equal(proxyOnly.review.jev.apiKey, undefined);
  assert.equal(proxyOnly.review.jev.proxy, 'http://127.0.0.1:8080/');
  assert.ok(proxyOnly.warnings.some((warning) =>
    warning.includes('review.jev.proxy') && warning.includes('apiKey')));
});

test('loadConfig: an invalid review.jev.proxy is rejected and the original value, which may carry credentials, is not echoed', jevKeyConfig, async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  for (const bad of [123, '   ', 'socks5://user:secret@127.0.0.1:1080']) {
    await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: 'k', proxy: bad } } }), { mode: 0o600 });
    assert.throws(() => loadConfig(home), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 1);
      assert.match(err.message, /review\.jev\.proxy/);
      assert.equal(err.message.includes('secret'), false);
      return true;
    });
  }
});

test('loadConfig: review.jev.model accepts a non-empty string and trims it; whitespace and objects are rejected (D25)', jevKeyConfig, async () => {
  const home = await tmp('zcode-config-jev-');
  const configPath = path.join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: 'k', model: ' jev-1.14.0 ' } } }), { mode: 0o600 });
  assert.equal(loadConfig(home).review.jev.model, 'jev-1.14.0');

  for (const bad of ['', '   ', 123]) {
    await writeFile(configPath, JSON.stringify({ review: { jev: { apiKey: 'k', model: bad } } }), { mode: 0o600 });
    assert.throws(() => loadConfig(home), (err) => err instanceof ExecutorError && /review\.jev\.model/.test(err.message));
  }

  // a model without a key: the same warning as for the proxy
  await writeFile(configPath, JSON.stringify({ review: { jev: { model: 'jev-latest' } } }), { mode: 0o600 });
  const modelOnly = loadConfig(home);
  assert.equal(modelOnly.review.jev.apiKey, undefined);
  assert.ok(modelOnly.warnings.some((warning) => warning.includes('review.jev.model') && warning.includes('apiKey')));
});
