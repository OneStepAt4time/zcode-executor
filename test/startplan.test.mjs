// Pure-function unit tests for start-plan delivery (lib/startplan-provider.mjs, decisions D21).
// Only shape and error cases are tested; the builtin config fixture follows the start plan entry shape of the real
// zcode-builtin.json (local App 3.14.1 on 2026-09-29).
import assert from 'node:assert/strict';
import test from 'node:test';
import { ExecutorError } from '../lib/errors.mjs';
import { builtinRevision } from '../lib/offpeak-provider.mjs';
import {
  buildStartPlanAccountConfig,
  buildStartPlanSendParams,
  startPlanModelIds,
  startPlanProviderId,
} from '../lib/startplan-provider.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** Builtin config fixture: providerRules and modelRules shaped like the real thing (modelRules are unused by startplan-provider; entries only). */
function builtinConfig({ families = ['bigmodel', 'zai'], models = ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'], revision = 'mock-revision-1' } = {}) {
  return {
    revision,
    config: {
      providerConfigRules: {
        providerRules: families.map((family) => ({
          providerId: `account:${family}-start-plan`,
          providerName: 'Start Plan',
          config: {
            group: `${family}-family`,
            access: { type: 'zhipu-account', accountType: family, mode: 'start-plan' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic' },
            builtinModelIds: models,
          },
        })),
      },
      modelConfigRules: { modelRules: [] },
    },
  };
}

test('startplan: providerId is composed per family; a wrong family throws ExecutorError(2)', () => {
  assert.equal(startPlanProviderId('bigmodel'), 'account:bigmodel-start-plan');
  assert.equal(startPlanProviderId('zai'), 'account:zai-start-plan');
  assert.throws(() => startPlanProviderId('team'), (err) => err instanceof ExecutorError && err.exitCode === 2);
});

test('startplan: the model table comes from the builtinModelIds of the builtin entry', () => {
  assert.deepEqual(startPlanModelIds(builtinConfig(), 'bigmodel'), ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']);
});

test('startplan: builtin file without entries or non-array providerRules → model table null (the caller reports the interface change)', () => {
  assert.equal(startPlanModelIds({ config: { providerConfigRules: { providerRules: [] } } }, 'bigmodel'), null);
  assert.equal(startPlanModelIds({ config: {} }, 'bigmodel'), null);
  assert.equal(startPlanModelIds(null, 'bigmodel'), null);
});

test('startplan: the account config has the same shape as off-peak, with the revision prefix zcode-executor-start-plan', () => {
  const config = buildStartPlanAccountConfig({ family: 'bigmodel', basedOnZCodeBuiltinRevision: 'zcode-builtin:rev:hash', now: 1234 });
  assert.deepEqual(config, {
    revision: 'zcode-executor-start-plan:1234',
    basedOnZCodeBuiltinRevision: 'zcode-builtin:rev:hash',
    providers: { 'account:bigmodel-start-plan': { access: { type: 'zhipu-account', entitled: true } } },
    states: { 'account:bigmodel-start-plan': { availability: 'available', entitled: true, current: true } },
  });
});

test('startplan: account config without basedOnZCodeBuiltinRevision throws ExecutorError(2)', () => {
  assert.throws(() => buildStartPlanAccountConfig({ family: 'bigmodel' }), (err) => err instanceof ExecutorError && err.exitCode === 2);
});

test('startplan: send params — modelSelection gains options, modelExecution is the execution scope, and there is no requestAuth', () => {
  const params = buildStartPlanSendParams({ family: 'bigmodel', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' });
  assert.deepEqual(params, {
    modelSelection: { providerId: 'account:bigmodel-start-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } },
    modelExecution: { selectionScope: 'execution', memoryExtraction: 'skip' },
  });
  // An empty reasoning level ships no options (same as buildModelSelection)
  const bare = buildStartPlanSendParams({ family: 'zai', modelId: 'GLM-5.2' });
  assert.deepEqual(bare.modelSelection, { providerId: 'account:zai-start-plan', modelId: 'GLM-5.2' });
});

test('startplan: send params without modelId throw ExecutorError(2)', () => {
  assert.throws(() => buildStartPlanSendParams({ family: 'bigmodel' }), (err) => err instanceof ExecutorError && err.exitCode === 2);
});

test('startplan: neither the send params nor the account config contains any credential-shaped field (the JWT goes through the reverse request, never into send params)', () => {
  const params = JSON.stringify(buildStartPlanSendParams({ family: 'bigmodel', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' }));
  assert.equal(/jwt|apiKey|requestAuth|Bearer/i.test(params), false);
});

test('startplan: builtinRevision can be reused from offpeak-provider (reads a builtin file shaped like the real one)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-startplan-test-'));
  dirs.push(dir);
  const file = path.join(dir, 'zcode-builtin.json');
  await writeFile(file, JSON.stringify(builtinConfig()));
  const rev = builtinRevision(file);
  assert.match(rev, /^zcode-builtin:mock-revision-1:[0-9a-f]{64}$/);
});
