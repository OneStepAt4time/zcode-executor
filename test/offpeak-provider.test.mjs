// Behavior tests for lib/offpeak-provider.mjs: pure functions for the provider and protocol shapes of off-peak
// delivery (decisions D20).
// Only synthetic configs and temp files are fed in; the real ~/.zcode and /Applications are never read (real-machine
// paths only get hashed as strings).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  offPeakProviderId,
  offPeakModelIds,
  formatBuiltinRevision,
  builtinRevision,
  buildOffPeakAccountConfig,
  buildOffPeakSendParams,
} from '../lib/offpeak-provider.mjs';
import { BUILTIN_PROVIDER_FIXTURE } from './helpers.mjs';

const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// Wrong arguments always mean exit code 2 (PRD: usage is right but a precondition is unmet)
const EXEC_ERR_2 = { name: 'ExecutorError', exitCode: 2 };

// The hidden off-peak entry of the builtin file (shape copied from the real zcode-builtin.json, verified.md
// "off-peak task probes" 2026-09-27 App 3.14.1);
// a minimal one is built right here (the helpers fixture also has one, but it carries a pile of other entries)
const OFFPEAK_BUILTIN = {
  revision: 30,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'account:bigmodel-offpeak-idle-plan',
          config: {
            builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'],
            access: { type: 'zhipu-account', mode: 'off-peak', accountType: 'bigmodel' },
            api: { type: 'anthropic-messages', baseUrl: 'https://zcode.z.ai/api/v1/off-peak/anthropic' },
          },
        },
      ],
    },
  },
};

const SEND_BASE = {
  family: 'zai',
  modelId: 'GLM-5.3',
  reasoningLevel: 'max',
  jwt: 'jwt-aaaa.bbbb.cccc',
  planKey: 'plan-key-123456',
  ticketId: '1000000000000000001',
  offPeakId: 'offpeak-uuid-1',
};

test('offPeakProviderId: the two account families each get their own off-peak provider id', () => {
  assert.equal(offPeakProviderId('zai'), 'account:zai-offpeak-idle-plan');
  assert.equal(offPeakProviderId('bigmodel'), 'account:bigmodel-offpeak-idle-plan');
});

test('offPeakProviderId: an unknown account family throws ExecutorError (exit code 2)', () => {
  assert.throws(() => offPeakProviderId('openai'), EXEC_ERR_2);
  assert.throws(() => offPeakProviderId(undefined), EXEC_ERR_2);
});

test('offPeakModelIds: returns the builtinModelIds of the builtin entry', () => {
  assert.deepEqual(offPeakModelIds(OFFPEAK_BUILTIN, 'bigmodel'), ['GLM-5.3', 'GLM-5.3-Flash']);
});

test('offPeakModelIds: returns null when the builtin file has no off-peak entry for the family', () => {
  assert.equal(offPeakModelIds(OFFPEAK_BUILTIN, 'zai'), null);
  // Remove the off-peak entries from the helpers fixture, leaving only the coding plan entries
  const rules = BUILTIN_PROVIDER_FIXTURE.config.providerConfigRules.providerRules.filter((r) => !r.providerId.includes('offpeak'));
  const withoutOffPeak = { ...BUILTIN_PROVIDER_FIXTURE, config: { ...BUILTIN_PROVIDER_FIXTURE.config, providerConfigRules: { providerRules: rules } } };
  assert.equal(offPeakModelIds(withoutOffPeak, 'bigmodel'), null);
  assert.deepEqual(offPeakModelIds(BUILTIN_PROVIDER_FIXTURE, 'bigmodel'), ['GLM-5.3', 'GLM-5.3-Flash']);
});

test('offPeakModelIds: returns null when providerRules is not an array, without throwing TypeError', () => {
  const broken = { config: { providerConfigRules: { providerRules: { 'account:zai-offpeak-idle-plan': {} } } } };
  assert.equal(offPeakModelIds(broken, 'zai'), null);
  assert.equal(offPeakModelIds(null, 'zai'), null);
});

// The measured value is the hash of the macOS App's absolute path string as is. Only where path.resolve() hands that
// string back unchanged can it be reproduced; on Windows the same input becomes a drive-letter path, another string.
const MEASURED_PATH = '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json';
const measuredPathSkipped = path.resolve(MEASURED_PATH) === MEASURED_PATH
  ? false
  : 'the measured hash is of the macOS App\'s path string as is, and path.resolve() spells that input differently here (Windows adds a drive letter), so the measured value cannot be reproduced';

test('formatBuiltinRevision: the hash covers the absolute path string of the builtin file (measured on a real 3.14.1 machine)', { skip: measuredPathSkipped }, () => {
  const realPath = MEASURED_PATH;
  assert.equal(
    formatBuiltinRevision(30, realPath),
    'zcode-builtin:30:8f54ff88821cb0f70c213894cd6e3434966f570e74b53e061aa19778f79fab1c',
  );
});

test('formatBuiltinRevision: a relative path is resolved against cwd before hashing', () => {
  const rel = path.join('some', 'zcode-builtin.json');
  assert.equal(formatBuiltinRevision(7, rel), formatBuiltinRevision(7, path.resolve(rel)));
});

test('builtinRevision: reads the revision of the builtin file and combines it with the path hash into a version string', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-offpeak-rev-'));
  dirs.push(dir);
  const file = path.join(dir, 'zcode-builtin.json');
  await writeFile(file, JSON.stringify(OFFPEAK_BUILTIN));
  assert.equal(builtinRevision(file), formatBuiltinRevision(30, file));
  assert.match(builtinRevision(file), /^zcode-builtin:30:[0-9a-f]{64}$/);
});

test('builtinRevision: a missing file, non-JSON, or a missing revision each throw ExecutorError (exit code 2)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-offpeak-rev-'));
  dirs.push(dir);
  const bad = path.join(dir, 'bad.json');
  await writeFile(bad, '{not json');
  const norev = path.join(dir, 'norev.json');
  await writeFile(norev, JSON.stringify({ config: {} }));
  assert.throws(() => builtinRevision(path.join(dir, 'missing.json')), EXEC_ERR_2);
  assert.throws(() => builtinRevision(bad), EXEC_ERR_2);
  assert.throws(() => builtinRevision(norev), EXEC_ERR_2);
});

test('buildOffPeakAccountConfig: the updateAccountConfig params authorizing the off-peak provider', () => {
  const params = buildOffPeakAccountConfig({ family: 'zai', basedOnZCodeBuiltinRevision: 'zcode-builtin:30:abc', now: 1700000000000 });
  assert.deepEqual(params, {
    revision: 'zcode-executor-offpeak:1700000000000',
    basedOnZCodeBuiltinRevision: 'zcode-builtin:30:abc',
    providers: { 'account:zai-offpeak-idle-plan': { access: { type: 'zhipu-account', entitled: true } } },
    states: { 'account:zai-offpeak-idle-plan': { availability: 'available', entitled: true, current: true } },
  });
});

test('buildOffPeakAccountConfig: a missing builtin revision throws ExecutorError (exit code 2; the CLI silently ignores the whole config)', () => {
  assert.throws(() => buildOffPeakAccountConfig({ family: 'zai' }), EXEC_ERR_2);
});

test('buildOffPeakSendParams: the model selection, request auth, and off-peak identifiers an off-peak turn must carry', () => {
  const params = buildOffPeakSendParams({ ...SEND_BASE, family: 'bigmodel', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' });
  assert.deepEqual(params, {
    modelSelection: { providerId: 'account:bigmodel-offpeak-idle-plan', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'high' } },
    modelExecution: {
      selectionScope: 'execution',
      memoryExtraction: 'skip',
      requestAuth: {
        apiKey: 'jwt-aaaa.bbbb.cccc',
        headers: {
          Authorization: 'Bearer jwt-aaaa.bbbb.cccc',
          'X-Coding-Plan-Api-Key': 'plan-key-123456',
          'X-Off-Peak-Ticket-ID': '1000000000000000001',
        },
      },
      subagents: { foregroundModel: 'submission', background: 'deny' },
    },
    offPeakTaskId: 'offpeak-uuid-1',
    offPeakRunType: 'init',
    toolDenylist: ['CronCreate', 'OffPeakCreate'],
  });
});

test('buildOffPeakSendParams: a resume run is marked resume; toolDenylist is appended to the caller list and deduplicated', () => {
  const params = buildOffPeakSendParams({ ...SEND_BASE, runType: 'resume', toolDenylist: ['WebFetch', 'CronCreate'] });
  assert.equal(params.offPeakRunType, 'resume');
  assert.deepEqual(params.toolDenylist, ['WebFetch', 'CronCreate', 'OffPeakCreate']);
});

test('buildOffPeakSendParams: a runType other than init/resume, a missing ticket, or missing credentials each throw ExecutorError (exit code 2)', () => {
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, runType: 'restart' }), EXEC_ERR_2);
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, ticketId: undefined }), EXEC_ERR_2);
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, jwt: '' }), EXEC_ERR_2);
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, planKey: undefined }), EXEC_ERR_2);
});

test('buildOffPeakSendParams: a JWT or plan key shorter than 8 characters throws ExecutorError (values that short cannot be scrubbed on disk)', () => {
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, jwt: 'a.b.c' }), EXEC_ERR_2);
  assert.throws(() => buildOffPeakSendParams({ ...SEND_BASE, planKey: 'k1234' }), EXEC_ERR_2);
  // Exactly 8 characters passes
  assert.doesNotThrow(() => buildOffPeakSendParams({ ...SEND_BASE, jwt: '12345678', planKey: 'abcdefgh' }));
});
