// Behavior tests for send --start-plan and the runner's start plan part (decisions D21, task T8):
// everything runs against test/mock-appserver.mjs; fixtures and env vars are in test/offpeak-fixture.mjs (shared, and
// still required by setup's fixed shape even without the off-peak server); no real network, no real ~/.zcode reads.
// start plan has no tickets: there is no taking, waiting, or settling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readRecord, waitFor } from './helpers.mjs';
import {
  assertNoSecrets, cleanupAll, isAlive, lay, readEvents, readJson, runBin, setup, startRunner, TEST_JWT, trackPids, waitRunnerGone,
} from './offpeak-fixture.mjs';

test.after(cleanupAll);

// ---------- usage errors ----------

test('send --start-plan --steer: a usage error, exit code 1, nothing enqueued', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan', '--steer']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /--start-plan.*--steer|--steer.*--start-plan/);
});

test('send --offpeak --start-plan: a usage error, exit code 1 — one delivery takes exactly one channel', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--offpeak', '--start-plan']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /--offpeak.*--start-plan|--start-plan.*--offpeak/);
});

// ---------- preconditions (exit code 2) ----------

test('send --start-plan: the session model is not in the start plan model table → exit code 2, naming the model and the table', async (t) => {
  const s = await setup(t, { tier: 'strong' }); // GLM-5.3 is not in the start plan table
  assert.equal(s.entry.modelId, 'GLM-5.3');
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /GLM-5\.3 .*not in the start plan model table/);
  assert.match(r.stderr, /GLM-5\.3-Flash, GLM-5\.2, GLM-5-Turbo/);
});

test('send --start-plan: no JWT in the credentials → exit code 2 with the reason given verbatim', async (t) => {
  const s = await setup(t, { tier: 'fast', credentials: {} });
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /start plan dispatch is unavailable/);
  assert.match(r.stderr, /zcodejwttoken/);
});

test('send --start-plan: the builtin file has no start plan entry → exit code 2, reporting the interface may have changed', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  // swap in a builtin file with the start plan entries removed (mimicking an older App); the file goes into the mock's
  // temp dir and is cleaned up by cleanupAll
  const stripped = path.join(s.mock.dir, 'zcode-builtin-no-startplan.json');
  const builtin = JSON.parse(readFileSync(s.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, 'utf8'));
  builtin.config.providerConfigRules.providerRules = builtin.config.providerConfigRules.providerRules
    .filter((r) => !String(r.providerId).endsWith('-start-plan'));
  writeFileSync(stripped, JSON.stringify(builtin));
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan'], {
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: stripped,
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /has no model table for the start plan entry/);
});

test('send --start-plan: the builtin-file env var points at a missing file → the CLI reports the environment problem at startup (exit code 1), before any precondition check', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan'], {
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(os.tmpdir(), `zcode-startplan-missing-${Date.now()}.json`),
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE/);
});

// ---------- the happy path ----------

test('send --start-plan: enqueueing starts the runner, pushes the authorization, answers the reverse request with the JWT, the turn runs on the start-plan-redirected model, done', async (t) => {
  const s = await setup(t, { tier: 'fast' }); // GLM-5.3-Flash is in the start plan table
  const r = await runBin(s.env, ['send', s.entry.id, 'a start plan job', '--start-plan', '--wait']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /send: done/);

  const last = readJson(path.join(s.runsDir, 'last.json'));
  assert.equal(last.outcome, 'done', JSON.stringify(last));
  assert.equal(last.text, 'a start plan job');

  const record = readRecord(s.recordPath);
  const methods = record.map((m) => m.method ?? m.recorded).filter(Boolean);
  // the authorization push comes before the send
  const pushAt = methods.indexOf('provider/updateAccountConfig');
  const sendAt = methods.indexOf('session/send');
  assert.ok(pushAt >= 0 && sendAt > pushAt, methods.join(','));
  const push = record.find((m) => m.method === 'provider/updateAccountConfig').params;
  assert.equal(push.revision.startsWith('zcode-executor-start-plan:'), true);
  assert.equal(push.providers['account:bigmodel-start-plan'].access.entitled, true);
  assert.equal(push.providers['account:bigmodel-start-plan'].access.type, 'zhipu-account');
  assert.deepEqual(push.states['account:bigmodel-start-plan'], { availability: 'available', entitled: true, current: true });

  const sent = record.find((m) => m.method === 'session/send').params;
  assert.equal(sent.content, 'a start plan job');
  assert.equal(sent.modelSelection.providerId, 'account:bigmodel-start-plan');
  assert.equal(sent.modelSelection.modelId, 'GLM-5.3-Flash');
  assert.match(sent.modelSelection.options.reasoningLevel, /^(low|high|max)$/);
  // execution scope: a per-turn redirect must not become the session's current model; memoryExtraction skipped; no requestAuth (auth goes through the reverse request)
  assert.deepEqual(sent.modelExecution, { selectionScope: 'execution', memoryExtraction: 'skip' });
  assert.equal(sent.offPeakTaskId, undefined);
  assert.equal(sent.offPeakRunType, undefined);

  // the mock asks for runtime headers with the start plan model, and the host answers with the JWT by providerId (the record carries only the length, never the value)
  const headers = record.find((m) => m.recorded === 'runtimeHeaders');
  assert.ok(headers, 'the record must contain a runtimeHeaders entry');
  assert.equal(headers.providerId, 'account:bigmodel-start-plan');
  assert.equal(headers.hasAccountAccess, true);
  assert.equal(headers.headersApplied, true);
  assert.equal(headers.apiKeyLength, TEST_JWT.length);

  // events: startplan.started (inside prepareSend, same order as off-peak) → send → result
  const types = readEvents(s.runsDir).map((e) => e.type);
  const at = ['executor.startplan.started', 'executor.send', 'executor.result'].map((type) => types.indexOf(type));
  assert.ok(at.every((i) => i >= 0), types.join(','));
  assert.deepEqual([...at].sort((a, b) => a - b), at, types.join(','));
  const started = readEvents(s.runsDir).find((e) => e.type === 'executor.startplan.started');
  assert.deepEqual(started.providerId, 'account:bigmodel-start-plan');

  // leak check: the JWT and keys cannot be found in any runs-dir file, any output, or the mock record
  await assertNoSecrets(s, [r.stdout, r.stderr]);
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
});

test('send --start-plan --json: without --wait the output carries startPlan.providerId', async (t) => {
  const s = await setup(t, { tier: 'fast', script: { hangMethods: ['session/send'] } }); // hang the turn; the test wraps up itself
  const r = await runBin(s.env, ['send', s.entry.id, 'a start plan job', '--start-plan', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  for (const k of ['id', 'sessionId', 'queued', 'spawned', 'pid']) assert.ok(k in out, k);
  assert.deepEqual(out.startPlan, { providerId: 'account:bigmodel-start-plan' });
  // the runner was just detached by send: wait for the lock to appear before grabbing the pids
  await waitFor(() => existsSync(path.join(s.runsDir, 'lock')));
  const { runnerPid, mockPids } = trackPids(s.runsDir);
  assert.ok(runnerPid);
  // once the runner takes the queue item, the send really carries the start plan's modelSelection
  await waitFor(() => readRecord(s.recordPath).some((m) => m.method === 'session/send'));
  const sent = readRecord(s.recordPath).find((m) => m.method === 'session/send');
  assert.equal(sent.params.modelSelection.providerId, 'account:bigmodel-start-plan');
  // wrap-up: stop the runner and the mock
  for (const pid of [runnerPid, ...mockPids]) {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('send --start-plan: the authorization receipt does not match → the delivery ends failed, exit code 4', async (t) => {
  const s = await setup(t, { tier: 'fast', script: { accountConfigReply: { receivedRevision: 'another revision' } } });
  const r = await runBin(s.env, ['send', s.entry.id, 'a job', '--start-plan', '--wait']);
  assert.equal(r.status, 4, r.stderr);
  const last = readJson(path.join(s.runsDir, 'last.json'));
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /start plan authorization push failed/);
  assert.ok(readEvents(s.runsDir).some((e) => e.type === 'executor.result' && e.outcome === 'failed'));
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
});

test('the credentials are gone when the runner takes over a start plan item → the delivery ends failed with the credentials problem (only reachable after send\'s precondition check passed)', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  // enqueue a start plan item manually, delete the credentials file, then start the runner: the runner's peek cannot read the JWT
  await lay(s, { queue: [{ text: 'a job whose credentials are gone', startPlan: { providerId: 'account:bigmodel-start-plan' } }] });
  await rm(path.join(s.env.ZCODE_DATA_BASE_DIR, '.zcode', 'v2', 'credentials.json'));
  await startRunner(s);
  await waitFor(() => existsSync(path.join(s.runsDir, 'last.json')));
  const last = readJson(path.join(s.runsDir, 'last.json'));
  assert.equal(last.outcome, 'failed');
  assert.match(last.reason, /cannot read the start plan credentials/);
  assert.match(last.reason, /logged in/);
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
  await assertNoSecrets(s, []);
});

test('send: --start-plan right after an ordinary delivery (both channels mixed in one session; the ordinary delivery carries no modelSelection)', async (t) => {
  const s = await setup(t, { tier: 'fast' });
  const first = await runBin(s.env, ['send', s.entry.id, 'an ordinary delivery', '--wait']);
  assert.equal(first.status, 0, first.stderr);
  const second = await runBin(s.env, ['send', s.entry.id, 'a start plan delivery', '--start-plan', '--wait']);
  assert.equal(second.status, 0, second.stderr);
  const record = readRecord(s.recordPath);
  const sends = record.filter((m) => m.method === 'session/send');
  assert.equal(sends.length, 2);
  // the first send has no modelSelection (an ordinary delivery uses the session's current model), the second redirects to start plan
  assert.equal(sends[0].params.modelSelection, undefined);
  assert.equal(sends[1].params.modelSelection.providerId, 'account:bigmodel-start-plan');
  await assertNoSecrets(s, [first.stdout, first.stderr, second.stdout, second.stderr]);
  trackPids(s.runsDir);
  await waitRunnerGone(s.runsDir);
});
