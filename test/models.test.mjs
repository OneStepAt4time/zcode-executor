// Behavior tests for lib/models.mjs: the workflow layer's model orchestration (resolveModels /
// zcodeInfo / resolveReviewSelection). Everything runs against test/mock-appserver.mjs, no
// session/send is issued and no quota is spent.
// Since 3.12 the model list is derived locally from the registry; the handshake (probeHandshake:
// create + close) only runs when handshake:true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startMock, readRecord } from './helpers.mjs';
import { resolveModels, resolveReviewSelection, zcodeInfo } from '../lib/models.mjs';
import { readProviderRegistry } from '../lib/providers.mjs';

// Two enabled providers (same-named models coexisting), mimicking the local machine's shape
const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plain', baseURL: 'https://plain.invalid/api/anthropic' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': {},
      },
    },
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plan', baseURL: 'https://plan.invalid/api/anthropic' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' }, limit: { context: 200000, output: 32000 } },
        'GLM-5.3-Flash': {},
      },
    },
  },
};

const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function writeZcodeConfig(config = ZCODE_CONFIG) {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-models-config-'));
  dirs.push(configDir);
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  return configPath;
}

// The personal provider file lands in os.tmpdir(): point TMPDIR at an empty dir while fn runs and
// return { result, tmp }; whether tmp is empty afterwards tells us dispose ran (cases in the same
// file run in order, so changing process.env.TMPDIR cannot cross-contaminate)
async function withTmpdir(fn) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'zcode-models-tmp-'));
  dirs.push(tmp);
  const savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    return { result: await fn(), tmp };
  } finally {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
  }
}

// Start the mock + write the zcode config file, then run resolveModels once; mock.env goes through the
// env passthrough (the concurrency precondition, no process.env writes).
// credentials is passed to startMock to write the account-style credentials fixture; when configPath is
// given explicitly, the legacy config.json is not written (T6-C: the cases with only credentials.json
// and no config.json).
async function runResolve({ config, providerId, handshake, script, zcodeConfig, credentials, configPath } = {}) {
  const mock = await startMock({ script, credentials });
  dirs.push(mock.dir);
  const p = configPath ?? (await writeZcodeConfig(zcodeConfig));
  const { result: resolved, tmp } = await withTmpdir(() =>
    resolveModels({ config, configPath: p, providerId, handshake, zcodePath: mock.zcodePath, env: mock.env }),
  );
  return { resolved, recordPath: mock.env.MOCK_APPSERVER_RECORD, tmp, mock };
}

test('resolveModels: the full shape, providerId beats config.preferredProvider, and the model list is derived locally from the registry', async () => {
  const { resolved, recordPath } = await runResolve({
    config: { preferredProvider: 'builtin:bigmodel', tiers: {} },
    providerId: 'builtin:bigmodel-coding-plan',
  });
  assert.equal(resolved.provider.providerId, 'builtin:bigmodel-coding-plan'); // the explicit providerId wins
  assert.equal(resolved.providerCount, 2);
  assert.match(resolved.configPath, /config\.json$/);
  assert.deepEqual(resolved.available.map((m) => m.ref.modelId).sort(), ['GLM-5.3', 'GLM-5.3-Flash']);
  assert.equal(resolved.all.length, 4); // all holds the entries of every provider (for per-provider model grouping)
  // the entry shape follows the real device's settings.model.available: ref.providerId is the config.json id, not zcode-executor
  const strong = resolved.available.find((m) => m.ref.modelId === 'GLM-5.3');
  assert.deepEqual(strong.ref, { providerId: 'builtin:bigmodel-coding-plan', modelId: 'GLM-5.3' });
  assert.equal(strong.label, 'GLM 5.3');
  assert.equal(strong.contextWindow, 200000);
  assert.equal(strong.maxOutputTokens, 32000);
  assert.deepEqual(strong.reasoning.levels.map((l) => l.value), ['low', 'high', 'max']);
  assert.equal(strong.reasoning.defaultLevel, 'max');
  assert.equal(strong.tier, 'strong');
  assert.equal(resolved.fast.ref.modelId, 'GLM-5.3-Flash');
  assert.equal(resolved.strong.ref.modelId, 'GLM-5.3');
  assert.equal('current' in resolved, false); // 3.12 has no readState anymore, so there is no current
  // T6-C: with no credentials.json fixture written, the account-style source adds one "does not exist" reminder (not being logged in is not an error)
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /credentials\.json does not exist/);
  assert.equal(resolved.registry.providers.length, 2);
  assert.deepEqual(readRecord(recordPath), []); // no handshake: the mock was never started at all
});

test('resolveModels: without a providerId, pick by config.preferredProvider', async () => {
  const { resolved } = await runResolve({ config: { preferredProvider: 'builtin:bigmodel', tiers: {} } });
  assert.equal(resolved.provider.providerId, 'builtin:bigmodel');
});

test('resolveModels: a configured tier pointing at a nonexistent model → a warning and the automatic rule picks instead', async () => {
  const { resolved } = await runResolve({ config: { tiers: { fast: 'no-such-model' } } });
  assert.equal(resolved.provider.providerId, 'builtin:bigmodel-coding-plan'); // without preferred, pick by D6
  assert.equal(resolved.fast.ref.modelId, 'GLM-5.3-Flash'); // the automatic rule as the fallback
  assert.ok(resolved.warnings.some((w) => /tiers\.fast/.test(w) && /no-such-model/.test(w)), resolved.warnings.join('; '));
});

test('resolveModels: preferredProvider missing from the table → a fallback warning', async () => {
  const { resolved } = await runResolve({ config: { preferredProvider: 'no-such-plan', tiers: {} } });
  assert.equal(resolved.provider.providerId, 'builtin:bigmodel-coding-plan'); // falls back to the D6 priority
  assert.ok(resolved.warnings.some((w) => /no-such-plan/.test(w) && /fell back/.test(w)), resolved.warnings.join('; '));
});

test('resolveModels: handshake:true costs zero tokens — only the deferred create and close; create uses the fast tier with the default variant, and the personal file is deleted at teardown', async () => {
  const { resolved, recordPath, tmp } = await runResolve({ config: {}, handshake: true });
  const record = readRecord(recordPath);
  const methods = [...new Set(record.map((m) => m.method).filter(Boolean))].sort();
  assert.deepEqual(methods, ['session/close', 'session/create']);
  const create = record.find((m) => m.method === 'session/create').params;
  assert.equal(create.persistence, 'deferred'); // the probe session stays out of the App's task list (verified.md "3.12.2 direct-probe results" / "basis for the mock reproduction")
  assert.deepEqual(create.model, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } });
  assert.equal(create.thoughtLevel, 'high'); // carried at the top level too (on the real device, thoughtLevel.current is empty when only options is given)
  // the app-server accepted both models from the personal file; the remaining warning is the not-logged-in account-style source
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /credentials\.json does not exist/);
  assert.deepEqual(await readdir(tmp), []); // the personal provider file (with apiKey) was deleted along with the directory
});

test('resolveModels: the available models from the handshake are missing one from the personal file → the warning names it', async () => {
  const { resolved } = await runResolve({
    config: {},
    handshake: true,
    script: { models: [{ ref: { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash' }, reasoning: { levels: [{ value: 'high' }] } }] },
  });
  assert.ok(resolved.warnings.some((w) => /GLM-5\.3 .*was not accepted by the app-server/.test(w)), resolved.warnings.join('; '));
});

test('resolveModels: the handshake fails (create rejected) → it throws and the personal file is deleted all the same', async () => {
  const configPath = await writeZcodeConfig();
  // CJK data (B): the app's own error text, fed back by the mock script
  const mock = await startMock({ script: { errors: { 'session/create': { code: -32603, message: 'Provider Registry 中不存在 Model' } } } });
  dirs.push(mock.dir);
  const { tmp } = await withTmpdir(() =>
    assert.rejects(
      resolveModels({ config: {}, configPath, handshake: true, zcodePath: mock.zcodePath, env: mock.env }),
      /Provider Registry/,
    ),
  );
  assert.deepEqual(await readdir(tmp), []);
});

test('resolveModels: the picked provider has no plaintext apiKey → models are listed as usual without a handshake; the handshake throws with a clear error', async () => {
  const noKey = { provider: { 'builtin:bigmodel-coding-plan': { kind: 'anthropic', options: {}, models: { 'GLM-5.3': {} } } } };
  const local = await runResolve({ config: {}, zcodeConfig: noKey });
  assert.equal(local.resolved.strong.ref.modelId, 'GLM-5.3');
  const configPath = await writeZcodeConfig(noKey);
  const mock = await startMock({});
  dirs.push(mock.dir);
  await withTmpdir(() =>
    assert.rejects(
      resolveModels({ config: {}, configPath, handshake: true, zcodePath: mock.zcodePath, env: mock.env }),
      /no plaintext apiKey/,
    ),
  );
  assert.deepEqual(readRecord(mock.env.MOCK_APPSERVER_RECORD), []); // without a key not even the spawn should happen
});

test('zcodeInfo: returns the path, version, and built-in provider file; the env-pointed file wins, and when it cannot be found the error lands in the return value instead of throwing', async () => {
  const mock = await startMock({});
  dirs.push(mock.dir);
  const viaEnv = zcodeInfo({ zcodePath: mock.zcodePath, builtinFile: mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE });
  assert.match(viaEnv.path, /mock-appserver\.mjs$/);
  assert.equal(viaEnv.version, '0.16.5');
  assert.equal(viaEnv.builtinConfigPath, mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
  assert.equal(viaEnv.builtinConfigError, null);
  // there is no ../config/provider/zcode-builtin.json next to the mock: this is what "the App is older
  // than 3.12" looks like. builtinFile is passed null rather than undefined: undefined would fall back
  // to reading process.env, and in a shell derived from the ZCode App runtime (this plugin's own dev
  // scenario) the env var carries the real built-in file path, which would break the case's isolation
  const missing = zcodeInfo({ zcodePath: mock.zcodePath, builtinFile: null, env: { ZCODE_DATA_BASE_DIR: mock.dir } });
  assert.equal(missing.version, '0.16.5'); // the version is still readable; the version number cannot tell new from old
  assert.equal(missing.builtinConfigPath, null);
  assert.match(missing.builtinConfigError, /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE/);
  // the env var points somewhere but the file does not exist: reported the same way as missing (the
  // spawn would hand it verbatim to the subprocess, which would exit instantly)
  const stale = zcodeInfo({ zcodePath: mock.zcodePath, builtinFile: path.join(mock.dir, 'nope.json') });
  assert.equal(stale.builtinConfigPath, null);
  assert.match(stale.builtinConfigError, /nope\.json/);
});

test('resolveReviewSelection: the fast tier + review.thought (default low) → a selection with the same shape as the create model', async () => {
  // explicitly point both source files at nonexistent paths: this case only cares about legacy; do not
  // read the real machine (since T6-C, readProviderRegistry resolves account-style sources)
  const noSuch = (name) => path.join(os.tmpdir(), `zcode-models-no-${name}-${Date.now()}.json`);
  const registry = readProviderRegistry(await writeZcodeConfig({
    provider: {
      'builtin:bigmodel-coding-plan': {
        kind: 'anthropic',
        options: { apiKey: 'sk-test-plan' },
        models: {
          'GLM-5.3': { reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
          'GLM-5.3-Flash': { reasoning: { enabled: true, variants: ['low', 'high'], defaultVariant: 'high' } },
        },
      },
    },
  }), { credentialsPath: noSuch('credentials'), builtinConfigPath: noSuch('builtin') });
  const providerId = 'builtin:bigmodel-coding-plan';
  const byDefault = resolveReviewSelection({ registry, providerId, config: {} });
  assert.deepEqual(byDefault.selection, { providerId: 'zcode-executor', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } });
  assert.equal(byDefault.model.ref.providerId, providerId); // the model entry still uses the config.json id
  const overridden = resolveReviewSelection({ registry, providerId, config: { review: { model: 'GLM-5.3', thought: 'max' } } });
  assert.deepEqual(overridden.selection, { providerId: 'zcode-executor', modelId: 'GLM-5.3', options: { reasoningLevel: 'max' } });
  assert.throws(() => resolveReviewSelection({ registry, providerId: 'no-such', config: {} }), /not in the provider table/);
  assert.throws(() => resolveReviewSelection({ registry, providerId, config: { review: { model: 'nope' } } }), /nope/);
});

// ---------- T6-C: account-style sources (credentials.json + built-in provider file, 2026-09-21) ----------

test('resolveModels: only credentials.json and no config.json → account:bigmodel-individual-coding-plan is picked, with contextWindow in the model table', async () => {
  const mock = await startMock({ credentials: {} }); // default bigmodel + both the individual and team keys
  dirs.push(mock.dir);
  const missingConfig = path.join(mock.dir, 'no-config.json');
  const { result: resolved } = await withTmpdir(() =>
    resolveModels({ config: {}, configPath: missingConfig, zcodePath: mock.zcodePath, env: mock.env }),
  );
  assert.equal(resolved.provider.providerId, 'account:bigmodel-individual-coding-plan'); // the T6-C priority
  assert.equal(resolved.providerCount, 2); // individual + team
  assert.equal(resolved.configPath, missingConfig);
  const strong = resolved.available.find((m) => m.ref.modelId === 'GLM-5.3');
  assert.deepEqual(strong.ref, { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3' });
  assert.equal(strong.contextWindow, 1000000); // from the built-in file's modelRules
  assert.equal(strong.maxOutputTokens, 128000);
  assert.deepEqual(strong.reasoning.levels.map((l) => l.value), ['low', 'high', 'max']);
  assert.equal(strong.reasoning.defaultLevel, 'high');
  assert.equal(resolved.fast.ref.modelId, 'GLM-5.3-Flash');
  assert.equal(resolved.strong.ref.modelId, 'GLM-5.3');
  // a missing legacy config.json only reminds, it no longer blocks (the account-style sources are usable)
  assert.equal(resolved.warnings.length, 1);
  assert.match(resolved.warnings[0], /zcode config not found/);
  // both account-style keys are in the registry's secrets redaction list (collected inside resolveModels;
  // here we verify the table has the values)
  assert.equal(resolved.registry.providers.filter((p) => p.apiKey?.value).length, 2);
});

test('resolveModels: account-style and legacy coexisting → the account-style individual plan beats the legacy coding-plan (the pickProvider priority)', async () => {
  const mock = await startMock({ credentials: { team: false } }); // individual only
  dirs.push(mock.dir);
  const configPath = await writeZcodeConfig();
  const { result: resolved } = await withTmpdir(() =>
    resolveModels({ config: {}, configPath, zcodePath: mock.zcodePath, env: mock.env }),
  );
  assert.equal(resolved.provider.providerId, 'account:bigmodel-individual-coding-plan');
  assert.deepEqual(resolved.registry.sources.account.plans, ['individual']);
  assert.equal(resolved.all.length, 6); // account-style: 1 provider with 2 models + legacy: 2 providers with 2 models each
});
