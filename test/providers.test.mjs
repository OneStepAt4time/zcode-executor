// Behavior tests for lib/providers.mjs: pure functions fed synthetic configs; the real machine's ~/.zcode is never read,
// and readProviderRegistry's file behavior is tested with temp files only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutorError } from '../lib/errors.mjs';
import {
  EXECUTOR_PROVIDER_ID,
  buildAccountProviders,
  buildRegistry,
  readProviderRegistry,
  pickProvider,
  buildPersonalProviderConfig,
  writePersonalProviderFile,
  buildModelSelection,
} from '../lib/providers.mjs';
import { BUILTIN_PROVIDER_FIXTURE, CREDENTIAL_TEST_SECRET, encryptForTest } from './helpers.mjs';

// after() as the safety net: even if a case blows up before its try, the temp dirs are cleaned up here (T2.9 item 10)
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// Synthetic config: covers filtering (empty models, enabled:false), reasoning, apiKey, and multiple kind shapes
const CONFIG = {
  provider: {
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      source: 'custom',
      name: 'BigModel Coding Plan',
      options: { baseURL: 'https://api.example.test', apiKey: 'sk-test-123', apiKeyRequired: false },
      models: {
        'GLM-5.3': {
          name: 'GLM 5.3',
          limit: { context: 200000, output: 32000 },
          reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' },
        },
        'GLM-5.3-Flash': {},
      },
    },
    'builtin:zai-start-plan': { kind: 'anthropic', options: {}, models: {} },
    'disabled-plan': { kind: 'anthropic', enabled: false, options: {}, models: { M1: {} } },
    'openai-ish': { kind: 'openai-compatible', options: { baseURL: 'https://o.example.test' }, models: { 'o-model': {} } },
    kindless: { options: {}, models: { 'k-model': {} } },
  },
};

test('buildRegistry: providers with empty models are filtered out', () => {
  const { providers } = buildRegistry(CONFIG);
  assert.equal(providers.some((p) => p.providerId === 'builtin:zai-start-plan'), false);
});

test('buildRegistry: providers with enabled:false are filtered out', () => {
  const { providers } = buildRegistry(CONFIG);
  assert.equal(providers.some((p) => p.providerId === 'disabled-plan'), false);
  // a missing enabled counts as enabled: the other three are all there
  assert.deepEqual(providers.map((p) => p.providerId).sort(), [
    'builtin:bigmodel-coding-plan',
    'kindless',
    'openai-ish',
  ]);
});

test('buildRegistry: the models object becomes an array, with the keys becoming modelId', () => {
  const { providers } = buildRegistry(CONFIG);
  const big = providers.find((p) => p.providerId === 'builtin:bigmodel-coding-plan');
  assert.ok(Array.isArray(big.models));
  assert.deepEqual(big.models.map((m) => m.modelId), ['GLM-5.3', 'GLM-5.3-Flash']);
});

test('buildRegistry: name→label, limit→contextWindow/maxOutputTokens, reasoning→levels/defaultLevel', () => {
  const { providers } = buildRegistry(CONFIG);
  const big = providers.find((p) => p.providerId === 'builtin:bigmodel-coding-plan');
  const glm = big.models[0];
  assert.equal(glm.label, 'GLM 5.3');
  assert.equal(glm.contextWindow, 200000);
  assert.equal(glm.maxOutputTokens, 32000);
  assert.deepEqual(glm.reasoning, {
    enabled: true,
    levels: [
      { value: 'low', label: 'low' },
      { value: 'high', label: 'high' },
      { value: 'max', label: 'max' },
    ],
    defaultLevel: 'max',
  });
  // a model with no name/limit/reasoning carries only modelId, with no undefined keys
  const flash = big.models[1];
  assert.deepEqual(flash, { modelId: 'GLM-5.3-Flash' });
});

test('buildRegistry: the inline apiKey shape, baseURL and label', () => {
  const { providers } = buildRegistry(CONFIG);
  const big = providers.find((p) => p.providerId === 'builtin:bigmodel-coding-plan');
  assert.deepEqual(big.apiKey, { source: 'inline', value: 'sk-test-123' });
  assert.equal(big.baseURL, 'https://api.example.test');
  assert.equal(big.label, 'BigModel Coding Plan');
  assert.equal(big.kind, 'anthropic');
  assert.equal(big.apiFormat, 'anthropic-messages');
});

test('buildRegistry: kind decides apiFormat, and a missing kind means no apiFormat', () => {
  const { providers } = buildRegistry(CONFIG);
  const openai = providers.find((p) => p.providerId === 'openai-ish');
  assert.equal(openai.apiFormat, 'openai-chat-completions');
  const kindless = providers.find((p) => p.providerId === 'kindless');
  assert.equal('apiFormat' in kindless, false);
});

test('buildRegistry: a missing provider section yields an empty registry', () => {
  const { providers } = buildRegistry({});
  assert.deepEqual(providers, []);
});




test('readProviderRegistry: with only a legacy source it reads the temp file and builds the registry, recording the account source as missing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-providers-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'config.json');
  await writeFile(file, JSON.stringify(CONFIG));
  // neither credentials.json nor the builtin file is pointed at: the account source is handled as missing (the real ~/.zcode is never read)
  const registry = readProviderRegistry(file, {
    credentialsPath: path.join(dir, 'no-credentials.json'),
    builtinConfigPath: path.join(dir, 'no-builtin.json'),
    env: { ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET },
  });
  try {
    assert.equal(registry.providers.length, 3);
    assert.equal(registry.sources.legacy.ok, true);
    assert.equal(registry.sources.account.missing, true);
    assert.ok(registry.warnings.some((w) => /credentials\.json does not exist/.test(w)), registry.warnings.join('; '));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readProviderRegistry: a config.json with broken JSON no longer throws outright — it is recorded in warnings and the registry still builds from the account source', async () => {
  const fx = await writeAccountFixture();
  await writeFile(fx.legacyPath, '{not json');
  const registry = readProviderRegistry(fx.legacyPath, fx.options);
  assert.equal(registry.providers.length, 2); // both account keys are there
  assert.equal(registry.sources.legacy.ok, false);
  assert.match(registry.sources.legacy.error, /not valid JSON/);
  assert.ok(registry.warnings.some((w) => /not valid JSON/.test(w)), registry.warnings.join('; '));
});

test('readProviderRegistry: neither source has any provider → ExecutorError(1), with both reasons carried in the message', async () => {
  const fx = await writeAccountFixture();
  const missingLegacy = path.join(fx.dir, 'no-such-config.json');
  const missingCred = path.join(fx.dir, 'no-such-credentials.json');
  assert.throws(
    () => readProviderRegistry(missingLegacy, { ...fx.options, credentialsPath: missingCred }),
    (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 1);
      assert.match(err.message, /credentials\.json does not exist/);
      assert.match(err.message, /zcode config not found/);
      // sources hangs off details, for doctor's ② layout
      assert.equal(err.details.sources.account.missing, true);
      assert.equal(err.details.sources.legacy.ok, false);
      return true;
    },
  );
});



test('buildRegistry: when models is an array its entries are skipped for lacking config', () => {
  const config = {
    provider: {
      'weird-plan': { kind: 'anthropic', models: ['GLM-5.3'] },
      'good-plan': { kind: 'anthropic', options: {}, models: { 'GLM-5.3': {} } },
    },
  };
  const { providers } = buildRegistry(config);
  assert.deepEqual(providers.map((p) => p.providerId), ['good-plan']);
});

// ---------- pickProvider / buildModelSelection (T1.3 → T5.2, decisions D6/D14) ----------

// Mimics a real machine's registry shape: same-named models coexist under several providers, mixing coding-plan / start-plan / others
const PRIORITY = buildRegistry({
  provider: {
    'builtin:bigmodel': { kind: 'anthropic', options: { apiKey: 'sk-plain' }, models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} } },
    'builtin:bigmodel-coding-plan': { kind: 'anthropic', options: { apiKey: 'sk-coding' }, models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} } },
    'builtin:zai-start-plan': { kind: 'anthropic', options: { apiKey: 'sk-start' }, models: { 'GLM-5.3': {} } },
    'plain-plan': { kind: 'anthropic', options: {}, models: { M1: {} } },
  },
});
const byId = (registry, id) => registry.providers.find((p) => p.providerId === id);

test('pickProvider: coding-plan beats start-plan beats everything else', () => {
  assert.equal(pickProvider(PRIORITY).providerId, 'builtin:bigmodel-coding-plan');
  const partial = buildRegistry({
    provider: {
      'plain-a': { kind: 'anthropic', options: {}, models: { M: {} } },
      'zai-start-plan': { kind: 'anthropic', options: {}, models: { M: {} } },
    },
  });
  assert.equal(pickProvider(partial).providerId, 'zai-start-plan');
});

test('pickProvider: among same-priority providers the earlier one in the registry wins', () => {
  const two = buildRegistry({
    provider: {
      'a-coding-plan': { kind: 'anthropic', options: {}, models: { M: {} } },
      'b-coding-plan': { kind: 'anthropic', options: {}, models: { M: {} } },
    },
  });
  assert.equal(pickProvider(two).providerId, 'a-coding-plan');
});

test('pickProvider: a preferredProvider hit takes priority; a miss falls back to the priority rules', () => {
  assert.equal(pickProvider(PRIORITY, { preferredProvider: 'builtin:bigmodel' }).providerId, 'builtin:bigmodel');
  assert.equal(pickProvider(PRIORITY, { preferredProvider: 'no-such' }).providerId, 'builtin:bigmodel-coding-plan');
});

test('pickProvider: a preferredProvider absent from the registry → silent fallback, reminders belong to resolveModels\' warnings (review T2.2b item 6)', () => {
  const writes = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    writes.push(String(chunk));
    return true;
  };
  try {
    assert.equal(pickProvider(PRIORITY, { preferredProvider: 'no-such' }).providerId, 'builtin:bigmodel-coding-plan');
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(writes, []); // this function no longer writes stderr: warnings are collected centrally in resolveModels
});

test('pickProvider: an empty registry throws ExecutorError(1)', () => {
  assert.throws(() => pickProvider({ providers: [] }), (err) => err instanceof ExecutorError && err.exitCode === 1);
  assert.throws(() => pickProvider({}), (err) => err instanceof ExecutorError);
});

test('buildModelSelection: providerId is fixed to zcode-executor, the thinking level lands in options.reasoningLevel', () => {
  const provider = byId(PRIORITY, 'builtin:bigmodel-coding-plan');
  assert.equal(EXECUTOR_PROVIDER_ID, 'zcode-executor');
  assert.deepEqual(buildModelSelection(provider, 'GLM-5.3-Flash', 'high'), {
    providerId: 'zcode-executor',
    modelId: 'GLM-5.3-Flash',
    options: { reasoningLevel: 'high' },
  });
  // an empty level means no options (the caller must guarantee the GLM 5.3 family gets a level, or create is rejected)
  assert.deepEqual(buildModelSelection(provider, 'GLM-5.3'), { providerId: 'zcode-executor', modelId: 'GLM-5.3' });
  assert.deepEqual(buildModelSelection(provider, 'GLM-5.3', null), { providerId: 'zcode-executor', modelId: 'GLM-5.3' });
});

test('buildModelSelection: a modelId not in provider.models throws ExecutorError(2), listing the options', () => {
  const provider = byId(PRIORITY, 'builtin:bigmodel-coding-plan');
  assert.throws(() => buildModelSelection(provider, 'GLM-9', 'high'), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.equal(err.exitCode, 2);
    assert.match(err.message, /GLM-5\.3/);
    return true;
  });
});

// ---------- the personal provider file (T5.2, docs/reference/zcode-app-server-protocol.md "3.12.2 changes", decisions D14) ----------

test('buildPersonalProviderConfig: a registry provider → the personal-file JSON (shape copied from the CLI\'s legacy import function)', () => {
  const big = byId(buildRegistry(CONFIG), 'builtin:bigmodel-coding-plan');
  assert.deepEqual(buildPersonalProviderConfig(big), {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: 'zcode-executor',
            providerName: 'zcode-executor',
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey: 'sk-test-123' },
              api: { type: 'anthropic-messages', baseUrl: 'https://api.example.test' },
              personalModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
              modelOrder: ['GLM-5.3', 'GLM-5.3-Flash'],
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [
          {
            providerId: 'zcode-executor',
            modelId: 'GLM-5.3',
            config: {
              properties: { contextWindow: 200000 },
              optionSpecs: {
                maxOutputTokens: { max: 32000 },
                reasoningLevel: { values: ['low', 'high', 'max'] },
              },
            },
          },
        ],
        manualProviderModelRules: [],
      },
    },
  });
});

test('buildPersonalProviderConfig: a model with contextWindow / maxOutputTokens / reasoning levels → exactly one rule in the app\'s strict element shape; a bare model gets none', () => {
  const provider = {
    providerId: 'builtin:vllm-plan',
    apiFormat: 'anthropic-messages',
    baseURL: 'https://vllm.example.test',
    apiKey: { source: 'inline', value: 'sk-vllm' },
    models: [
      {
        modelId: 'vllm-qwen',
        contextWindow: 262144,
        maxOutputTokens: 32768,
        reasoning: {
          enabled: true,
          levels: [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }],
          defaultLevel: 'high',
        },
      },
      { modelId: 'vllm-bare' },
    ],
  };
  assert.deepEqual(
    buildPersonalProviderConfig(provider).config.modelConfigRules.providerModelRules,
    [
      {
        providerId: 'zcode-executor',
        modelId: 'vllm-qwen',
        config: {
          properties: { contextWindow: 262144 },
          optionSpecs: {
            maxOutputTokens: { max: 32768 },
            reasoningLevel: { values: ['low', 'high'] },
          },
        },
      },
    ],
  );
});

test('buildPersonalProviderConfig: a model with only contextWindow → properties only, no optionSpecs', () => {
  const provider = {
    providerId: 'builtin:ctx-plan',
    apiFormat: 'anthropic-messages',
    apiKey: { source: 'inline', value: 'sk-ctx' },
    models: [{ modelId: 'ctx-only', contextWindow: 128000 }],
  };
  assert.deepEqual(
    buildPersonalProviderConfig(provider).config.modelConfigRules.providerModelRules,
    [{
      providerId: 'zcode-executor',
      modelId: 'ctx-only',
      config: { properties: { contextWindow: 128000 } },
    }],
  );
});

test('buildPersonalProviderConfig: models without any of the three fields → empty providerModelRules, the rest of the file unchanged', () => {
  const provider = {
    providerId: 'builtin:plain-plan',
    apiFormat: 'anthropic-messages',
    baseURL: 'https://plain.example.test',
    apiKey: { source: 'inline', value: 'sk-plain' },
    models: [{ modelId: 'plain-1' }, { modelId: 'plain-2' }],
  };
  assert.deepEqual(buildPersonalProviderConfig(provider), {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: 'zcode-executor',
            providerName: 'zcode-executor',
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey: 'sk-plain' },
              api: { type: 'anthropic-messages', baseUrl: 'https://plain.example.test' },
              personalModelIds: ['plain-1', 'plain-2'],
              modelOrder: ['plain-1', 'plain-2'],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  });
});

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('buildPersonalProviderConfig: a deep-frozen provider is not mutated', () => {
  const provider = deepFreeze({
    providerId: 'builtin:frozen-plan',
    apiFormat: 'anthropic-messages',
    apiKey: { source: 'inline', value: 'sk-frozen' },
    models: [
      {
        modelId: 'frozen-1',
        contextWindow: 262144,
        maxOutputTokens: 32768,
        reasoning: { enabled: true, levels: [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }] },
      },
      { modelId: 'frozen-2' },
    ],
  });
  assert.doesNotThrow(() => buildPersonalProviderConfig(provider));
  assert.deepEqual(provider.models[0], {
    modelId: 'frozen-1',
    contextWindow: 262144,
    maxOutputTokens: 32768,
    reasoning: { enabled: true, levels: [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }] },
  });
});

test('buildPersonalProviderConfig: a provider without a plaintext apiKey throws ExecutorError(1)', () => {
  const plain = byId(PRIORITY, 'plain-plan'); // no apiKey in options
  assert.throws(() => buildPersonalProviderConfig(plain), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /plain-plan/);
    assert.match(err.message, /apiKey/);
    return true;
  });
});

test('writePersonalProviderFile: provider.json in a temp dir has mode 0600 and holds the personal-file JSON; after dispose the dir is gone and the call is repeatable', { skip: process.platform === 'win32' && 'this verifies POSIX permission bits' }, () => {
  const big = byId(buildRegistry(CONFIG), 'builtin:bigmodel-coding-plan');
  const { path: file, dispose } = writePersonalProviderFile(big);
  try {
    assert.ok(path.isAbsolute(file));
    assert.equal(path.basename(file), 'provider.json');
    assert.ok(path.basename(path.dirname(file)).startsWith('zcode-executor-provider-'));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), buildPersonalProviderConfig(big));
  } finally {
    dispose();
  }
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(path.dirname(file)), false);
  assert.doesNotThrow(dispose); // the wrap-up path can be entered from several places
});

// ---------- T6-C: the account-type coding plan source (credentials.json + builtin provider file, 2026-09-21) ----------

/** Writes a set of account-source fixtures: a builtin file + an encrypted credentials.json + a not-yet-existing legacy config.json path. */
async function writeAccountFixture({
  builtin = BUILTIN_PROVIDER_FIXTURE,
  family = 'bigmodel',
  accountId = '10086',
  plans = { individual: 'sk-acct-individual', team: 'sk-acct-team' },
  omitBuiltin = false,
} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-providers-acct-'));
  dirs.push(dir);
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  if (!omitBuiltin) await writeFile(builtinPath, JSON.stringify(builtin));
  const encoded = encodeURIComponent(accountId);
  const entries = {
    'oauth:active_provider': family,
    [`oauth:${family}:user_info`]: JSON.stringify({ id: accountId, username: 'fixture' }),
    [`account-provider:coding-plan:account:${family}-individual-coding-plan:account:${encoded}:api-key`]: plans.individual,
    [`account-provider:coding-plan:account:${family}-team-coding-plan:account:${encoded}:api-key`]: plans.team,
  };
  const credentialsPath = path.join(dir, 'credentials.json');
  await writeFile(credentialsPath, JSON.stringify(Object.fromEntries(
    Object.entries(entries).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encryptForTest(v)]),
  )));
  const legacyPath = path.join(dir, 'config.json');
  return {
    dir,
    builtinPath,
    credentialsPath,
    legacyPath,
    env: { ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET },
    options: { credentialsPath, builtinConfigPath: builtinPath, env: { ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET } },
  };
}

const ACCOUNT_KEYS = {
  family: 'bigmodel',
  accountId: '10086',
  plans: { individual: 'sk-acct-individual-x', team: 'sk-acct-team-x' },
};

test('buildAccountProviders: the account entries\' shape — levels low/high/max, defaultLevel high, contextWindow, baseURL, label, inline apiKey', () => {
  const { providers, warnings } = buildAccountProviders(BUILTIN_PROVIDER_FIXTURE, ACCOUNT_KEYS);
  assert.deepEqual(warnings, []);
  // individual first, team second; providerId reuses the id from the builtin file
  assert.deepEqual(
    providers.map((p) => p.providerId),
    ['account:bigmodel-individual-coding-plan', 'account:bigmodel-team-coding-plan'],
  );
  const ind = providers[0];
  assert.equal(ind.apiFormat, 'anthropic-messages');
  assert.equal(ind.baseURL, 'https://open.bigmodel.cn/api/anthropic');
  assert.equal(ind.label, 'BigModel Individual Coding Plan');
  assert.equal('kind' in ind, false); // account entries have no config.json kind
  assert.deepEqual(ind.apiKey, { source: 'inline', value: 'sk-acct-individual-x' });
  assert.deepEqual(ind.models.map((m) => m.modelId), ['GLM-5.3', 'GLM-5.3-Flash']);
  // modelRules ignore case: the rule says glm-5\.3 while the modelId is GLM-5.3 (-Flash hits the same rule)
  for (const m of ind.models) {
    assert.equal(m.contextWindow, 1000000);
    assert.equal(m.maxOutputTokens, 128000);
    assert.deepEqual(m.reasoning, {
      enabled: true,
      levels: [
        { value: 'low', label: 'low' },
        { value: 'high', label: 'high' },
        { value: 'max', label: 'max' },
      ],
      defaultLevel: 'high', // high wins as soon as it is among the values (real machines default the GLM 5.3 family to max, but the tier table says high)
    });
  }
});

test('buildAccountProviders: when several modelRules hit, later ones override earlier ones (shallow merge of properties / optionSpecs)', () => {
  const builtin = structuredClone(BUILTIN_PROVIDER_FIXTURE);
  builtin.config.modelConfigRules.modelRules.push({
    modelMatch: 'glm-5\\.3-flash', // overrides only Flash; reasoningLevel is not in the second rule, so the first rule's is kept
    config: { properties: { contextWindow: 42 }, optionSpecs: { maxOutputTokens: { max: 999 } } },
  });
  const { providers } = buildAccountProviders(builtin, ACCOUNT_KEYS);
  const flash = providers[0].models.find((m) => m.modelId === 'GLM-5.3-Flash');
  assert.equal(flash.contextWindow, 42);
  assert.equal(flash.maxOutputTokens, 999);
  assert.deepEqual(flash.reasoning.levels.map((l) => l.value), ['low', 'high', 'max']);
  const glm = providers[0].models.find((m) => m.modelId === 'GLM-5.3');
  assert.equal(glm.contextWindow, 1000000); // models not hitting the second rule are unaffected
});

test('buildAccountProviders: the builtin file lacks the provider → skip with a warning, the other tier is still generated', () => {
  const builtin = structuredClone(BUILTIN_PROVIDER_FIXTURE);
  builtin.config.providerConfigRules.providerRules = builtin.config.providerConfigRules.providerRules
    .filter((r) => r.providerId !== 'account:bigmodel-team-coding-plan');
  const { providers, warnings } = buildAccountProviders(builtin, ACCOUNT_KEYS);
  assert.deepEqual(providers.map((p) => p.providerId), ['account:bigmodel-individual-coding-plan']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /account:bigmodel-team-coding-plan/);
});

test('buildAccountProviders: empty builtinModelIds → skip with a warning (the backend schema requires at least one model per provider)', () => {
  const builtin = structuredClone(BUILTIN_PROVIDER_FIXTURE);
  builtin.config.providerConfigRules.providerRules[0].config.builtinModelIds = [];
  const { providers, warnings } = buildAccountProviders(builtin, ACCOUNT_KEYS);
  assert.deepEqual(providers.map((p) => p.providerId), ['account:bigmodel-team-coding-plan']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /builtinModelIds/);
});

test('readProviderRegistry: both sources present → account entries first, legacy after, with sources reporting each source\'s state separately', async () => {
  const fx = await writeAccountFixture();
  await writeFile(fx.legacyPath, JSON.stringify(CONFIG));
  const registry = readProviderRegistry(fx.legacyPath, fx.options);
  assert.equal(registry.providers.length, 5); // 2 account + 3 legacy
  assert.equal(registry.providers[0].providerId, 'account:bigmodel-individual-coding-plan');
  assert.equal(registry.providers[1].providerId, 'account:bigmodel-team-coding-plan');
  assert.deepEqual(registry.sources.account, {
    ok: true, providerCount: 2, error: null, missing: false, family: 'bigmodel', plans: ['individual', 'team'],
  });
  assert.deepEqual(registry.sources.legacy, { ok: true, providerCount: 3, error: null });
  assert.deepEqual(registry.warnings, []);
});

test('readProviderRegistry: an account-only source (config.json missing) still builds a registry', async () => {
  const fx = await writeAccountFixture();
  const registry = readProviderRegistry(fx.legacyPath, fx.options); // legacyPath was never written and does not exist
  assert.deepEqual(registry.providers.map((p) => p.providerId), [
    'account:bigmodel-individual-coding-plan',
    'account:bigmodel-team-coding-plan',
  ]);
  assert.equal(registry.sources.legacy.ok, false);
  assert.match(registry.sources.legacy.error, /zcode config not found/);
  assert.ok(registry.warnings.some((w) => /config\.json/.test(w) || /zcode config/.test(w)), registry.warnings.join('; '));
});

test('readProviderRegistry: credentials present but the builtin file missing → the account source is recorded unavailable without throwing (legacy as the fallback)', async () => {
  const fx = await writeAccountFixture({ omitBuiltin: true });
  await writeFile(fx.legacyPath, JSON.stringify(CONFIG));
  const registry = readProviderRegistry(fx.legacyPath, fx.options);
  assert.equal(registry.providers.length, 3);
  assert.equal(registry.sources.account.ok, false);
  assert.match(registry.sources.account.error, /builtin provider file/);
});

test('pickProvider: account individual > account team > legacy coding-plan > start-plan > others (new T6-C priority)', () => {
  const make = (ids) => ({ providers: ids.map((providerId) => ({ providerId })) });
  const all = make([
    'plain-provider',
    'builtin:zai-start-plan',
    'builtin:bigmodel-coding-plan',
    'account:bigmodel-team-coding-plan',
    'account:bigmodel-individual-coding-plan',
  ]);
  assert.equal(pickProvider(all).providerId, 'account:bigmodel-individual-coding-plan');
  // drop individual → team wins
  assert.equal(pickProvider(make(all.providers.filter((p) => !p.providerId.includes('individual')).map((p) => p.providerId))).providerId, 'account:bigmodel-team-coding-plan');
  // drop all account entries → legacy coding-plan wins
  assert.equal(pickProvider(make(all.providers.filter((p) => !p.providerId.startsWith('account:')).map((p) => p.providerId))).providerId, 'builtin:bigmodel-coding-plan');
});

test('pickProvider: preferredProvider still outranks the account individual entry', () => {
  const registry = { providers: [
    { providerId: 'account:bigmodel-individual-coding-plan' },
    { providerId: 'plain-provider' },
  ] };
  assert.equal(pickProvider(registry, { preferredProvider: 'plain-provider' }).providerId, 'plain-provider');
});

// ---------- T6-C-fix items 1 and 2: builtin-file lookup trusts only the injected env and never backfills from process.env ----------

test('readProviderRegistry: env supplies only ZCODE_BUILTIN_PROVIDER_CONFIG_FILE and ZCODE_BIN points at a missing path (a CI with no App) → the account source is still ok', async () => {
  const fx = await writeAccountFixture();
  await writeFile(fx.legacyPath, JSON.stringify(CONFIG));
  const registry = readProviderRegistry(fx.legacyPath, {
    credentialsPath: fx.credentialsPath,
    env: {
      ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: fx.builtinPath,
      ZCODE_BIN: '/nonexistent/zcode.cjs', // findZcode must not jump the gun: the builtin file's env var is already pointed correctly
    },
  });
  assert.equal(registry.sources.account.ok, true);
  assert.equal(registry.sources.account.providerCount, 2);
  assert.deepEqual(registry.warnings, []);
});

test('readProviderRegistry: variables absent from the injected env are never backfilled from process.env (the host\'s ZCODE_BIN / builtin-file vars must not meddle)', async () => {
  const fx = await writeAccountFixture();
  await writeFile(fx.legacyPath, JSON.stringify(CONFIG));
  // the host environment gets a "seemingly usable" ZCODE_BIN; the injected env carries only a broken ZCODE_BIN and no builtin-file var.
  // If the implementation backfilled the builtin-file var via a process.env destructuring default, it would read the host file here and turn ok
  const savedBin = process.env.ZCODE_BIN;
  const savedBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  process.env.ZCODE_BIN = fx.builtinPath;
  process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = fx.builtinPath;
  try {
    const registry = readProviderRegistry(fx.legacyPath, {
      credentialsPath: fx.credentialsPath,
      env: {
        ZCODE_CREDENTIAL_SECRET: CREDENTIAL_TEST_SECRET,
        ZCODE_BIN: '/nonexistent/from-injected-env.cjs',
      },
    });
    assert.equal(registry.sources.account.ok, false);
    assert.match(registry.sources.account.error, /from-injected-env/); // the reported value is the injected broken one
    assert.ok(registry.warnings.some((w) => /from-injected-env/.test(w)), registry.warnings.join('; '));
  } finally {
    if (savedBin === undefined) delete process.env.ZCODE_BIN;
    else process.env.ZCODE_BIN = savedBin;
    if (savedBuiltin === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = savedBuiltin;
  }
});
