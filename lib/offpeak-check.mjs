// This file is responsible for: the off-peak internal API health check (workflow layer, SPEC-offpeak
// F, decisions D20) — runOffPeakCheck, shared by doctor item ⑤ and `doctor --offpeak`. It checks four
// layers in order: credentials → builtin entry → server contract → full chain, stopping at the first
// mismatching layer, with the verdict in four states: ok / changed (the App's internal API changed) /
// unavailable (temporarily unavailable) / not-applicable.
// Zero quota throughout: the server layer only checks eligibility and queries the queue with a fake
// ticket, never taking one; the full-chain layer sends one turn with a fake ticket that the server
// rejects on its side (3104).
// Not responsible: layout and exit codes (lib/cli/doctor.mjs), taking tickets and the runner's
// off-peak part, credential decryption details (lib/credentials.mjs).
// Counterparts: lib/credentials.mjs, lib/offpeak.mjs (the server client), lib/models.mjs (picking the
// normal provider the same way doctor ③ does), protocol layer lib/appserver.mjs, lib/session.mjs,
// lib/providers.mjs, lib/offpeak-provider.mjs. It starts an app-server, so it does not live in the shell.
//
// Live-system facts (verified.md off-peak task probe (2026-09-27), App 3.14.1): querying the queue
// with the fake ticket 1000000000000000000 returns not_found; after pushing the authorization, an
// off-peak turn with it ends as turn.failed with code '3104' (off-peak ticket is invalid) and the
// CLI stderr prints a ProviderBusinessError block; without the authorization pushed or with a wrong
// revision the code is provider_not_found; a deferred session persists into the CLI's session store
// as soon as it sends a turn.
//
// Security boundary (RULES §8): the JWT and key go only into server request headers, JSON-RPC
// parameters, and the secrets scrub list; the text in return values and the forwarded zcode stderr
// are scrubbed by value. The temp directories (events and session cwd) and the personal provider
// file are deleted in finally.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { AppServerClient, builtinProviderConfigPath, findZcode } from './appserver.mjs';
import { attachSession } from './session.mjs';
import { buildAccountModelElement, buildModelSelection, EXECUTOR_PROVIDER_ID, writePersonalProviderFile } from './providers.mjs';
import { buildOffPeakAccountConfig, buildOffPeakSendParams, formatBuiltinRevision, offPeakProviderId } from './offpeak-provider.mjs';
import { readOffPeakAuth } from './credentials.mjs';
import { createOffPeakClient } from './offpeak.mjs';
import { resolveModels } from './models.mjs';
import { scrubValues } from './scrub.mjs';
import { reasoningLevelFor, thoughtLevelFor } from './tiers.mjs';
import { ExecutorError } from './errors.mjs';

/** The App version on which the off-peak path was verified live; doctor prints an extra notice line on other versions. */
export const OFFPEAK_VERIFIED_APP = '3.14.1';

const FAKE_TICKET = '1000000000000000000';
// Expected values follow SPEC-offpeak F's table; the API prefix /api/v1/off-peak is from verified.md
// off-peak task probe (2026-09-27), the "server and auth" row
const OFFPEAK_BASE_URL = 'https://zcode.z.ai/api/v1/off-peak/anthropic';
const CHECK_OFFPEAK_ID = 'offpeak-doctor-check';
const CHECK_TITLE = 'zcode-executor doctor off-peak self-check';
const CHECK_TEXT = 'Reply with exactly: ok';
const TURN_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const STDERR_TAIL = 50;
const EXPECT_CHAIN = `the off-peak turn on the fake ticket ${FAKE_TICKET} ends as turn.failed with error code 3104`;
// The CLI's toolDenylist compares exact tool names, so enumerating zcode.cjs 3.14.1's builtin tool
// names here is a second line of defense (decisions D27)
const SELF_CHECK_DENIED_TOOLS = [
  'Agent', 'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoRead', 'TodoWrite', 'Skill',
  'CronCreate', 'CronDelete', 'CronList', 'CronUpdate', 'OffPeakCreate', 'OffPeakList', 'SendMessage', 'Workflow',
];
// The criterion for transient failures (decisions D27; values from zcode.cjs 3.14.1 source's
// turn.failed error.attribution.reason and error.code tables)
const TRANSIENT_REASONS = new Set([
  'rate_limited', 'provider_overloaded', 'server_error', 'network_error', 'timeout', 'stream_idle_timeout', 'stale_connection', 'offpeak_queued',
]);
const TRANSIENT_CODES = new Set(['model_rate_limited', 'model_request_timeout']);

/**
 * Derive the App version from zcode.cjs's location: <App>.app/Contents/Resources/glm/zcode.cjs →
 * <App>.app/Contents/Info.plist. Returns null when it cannot be derived (decisions D27).
 */
function appVersionOf(zcodePath) {
  try {
    const plist = readFileSync(path.resolve(path.dirname(zcodePath), '../../Info.plist'), 'utf8');
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null; // not the macOS App layout (Linux, ZCODE_BIN pointing elsewhere): version unknown; it only affects the notice line
  }
}

const changed = (layer, expected, actual, logid = null) => ({ state: 'changed', layer, expected, actual, logid });

// The peer rejected explicitly: a JSON-RPC error's details carry a data key (response pairing in
// lib/appserver.mjs); timeouts and process exits have no data in details
const isRpcRejection = (err) => err instanceof ExecutorError && err.details !== null && typeof err.details === 'object' && 'data' in err.details;

/**
 * Run the off-peak self-check. All opts are injectable (for tests): env (default process.env;
// locating zcode, the builtin file, credentials, and the off-peak service address all follow it),
 * zcodePath, fetchImpl, origin, credentialsPath, config (the plugin config; picking the normal
 * provider the same way doctor ③ does), turnTimeoutMs,
 * writeStderr (for forwarding the zcode child's stderr when the full-chain verdict is not ok;
 * defaults to writing this process's stderr),
 * throwOnBadOrigin (default true: an invalid off-peak service address throws ExecutorError directly;
 * false classifies it as unavailable — used by bare doctor).
 * Returns { state, layer, expected, actual, reason, logid, appVersion, verifiedAppVersion }; when
 * state is ok, layer is null; when changed, expected / actual name the expectation and reality; when
 * unavailable / not-applicable, reason carries the cause.
 */
export async function runOffPeakCheck(opts = {}) {
  const { env = process.env, zcodePath, writeStderr = (line) => process.stderr.write(`${line}\n`) } = opts;
  let zcode = zcodePath ?? null;
  let zcodeError = null;
  if (!zcode) {
    try {
      zcode = findZcode({ zcodeBin: env.ZCODE_BIN || '' }); // '' does not fall back to process.env: env is the only source
    } catch (err) {
      if (!(err instanceof ExecutorError)) throw err;
      zcodeError = err.message;
    }
  }
  const result = await check({ ...opts, env, zcode, zcodeError, writeStderr });
  return {
    layer: null,
    expected: null,
    actual: null,
    reason: null,
    logid: null,
    ...result,
    appVersion: zcode ? appVersionOf(zcode) : null,
    verifiedAppVersion: OFFPEAK_VERIFIED_APP,
  };
}

async function check(opts) {
  const { env, zcode, zcodeError, fetchImpl, origin, credentialsPath, throwOnBadOrigin = true } = opts;
  // 1. Credentials: readOffPeakAuth's kind is the verdict
  const auth = readOffPeakAuth({ credentialsPath, env });
  if (auth.error) {
    if (auth.kind === 'changed') return changed('credentials', 'the credentials file decrypts to a JWT and an individual Coding Plan key', auth.error);
    return { state: auth.kind, layer: 'credentials', reason: auth.error };
  }
  // The App is not installed: off-peak cannot work anyway
  if (!zcode) return { state: 'not-applicable', layer: 'builtin', reason: `the ZCode App is not installed: ${zcodeError}` };

  // 2. Builtin entry. zcode present but the builtin file missing means the App changed its directory layout
  let builtinPath;
  try {
    builtinPath = builtinProviderConfigPath(zcode, { builtinFile: env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || '', env });
  } catch (err) {
    if (!(err instanceof ExecutorError)) throw err;
    return changed('builtin', '../config/provider/zcode-builtin.json exists next to zcode.cjs', err.message);
  }
  let builtin;
  try {
    builtin = JSON.parse(readFileSync(builtinPath, 'utf8'));
  } catch (err) {
    return changed('builtin', `the builtin provider file is valid JSON (${builtinPath})`, err.message);
  }
  const providerId = offPeakProviderId(auth.family);
  const expectEntry = `${providerId} exists, access.mode is off-peak, api.baseUrl is ${OFFPEAK_BASE_URL}, builtinModelIds is non-empty`;
  const rules = builtin?.config?.providerConfigRules?.providerRules;
  const rule = Array.isArray(rules) ? rules.find((r) => r?.providerId === providerId) : undefined;
  if (!rule) return changed('builtin', expectEntry, `the builtin file has no ${providerId} (${builtinPath})`);
  const modelIds = rule.config?.builtinModelIds;
  if (rule.config?.access?.mode !== 'off-peak' || rule.config?.api?.baseUrl !== OFFPEAK_BASE_URL || !Array.isArray(modelIds) || modelIds.length === 0) {
    const actual = `access.mode=${JSON.stringify(rule.config?.access?.mode)}, api.baseUrl=${JSON.stringify(rule.config?.api?.baseUrl)}, builtinModelIds=${JSON.stringify(modelIds)}`;
    return changed('builtin', expectEntry, actual);
  }
  if (builtin.revision == null) return changed('builtin', 'the builtin file has a top-level revision (the off-peak authorization version depends on it)', `no revision (${builtinPath})`);

  // 3. Server contract: eligibility check + queue query with a fake ticket. quota means the contract
  // is unchanged, just the quota is used up — treated as conforming
  let server;
  try {
    server = createOffPeakClient({ origin, auth, fetchImpl, env });
  } catch (err) {
    // A bad address is a user configuration error, not API state; bare doctor must not let it interrupt the ①–④ output
    if (throwOnBadOrigin || !(err instanceof ExecutorError)) throw err;
    return { state: 'unavailable', layer: 'server', reason: `the off-peak service address is misconfigured: ${err.message}` };
  }
  const fromClientError = (err, expected) => {
    const kind = err?.details?.kind;
    if (kind === undefined) throw err;
    if (kind === 'quota') return null;
    const logid = err.details.logid ?? null;
    if (kind === 'changed') return changed('server', expected, err.message, logid);
    return { state: kind, layer: 'server', reason: err.message, logid };
  };
  try {
    await server.availability();
  } catch (err) {
    const r = fromClientError(err, 'GET /ticket/availability returns {code:0, data.can_take_number as a boolean}');
    if (r) return r;
  }
  const expectStatus = `POST /ticket/status on the fake ticket ${FAKE_TICKET}, state is not_found`;
  try {
    const status = await server.status([FAKE_TICKET]);
    const ticket = status.tickets.find((t) => t.ticketId === FAKE_TICKET);
    if (ticket?.state !== 'not_found') {
      return changed('server', expectStatus, ticket ? `state is ${ticket.state}` : 'the response has no such ticket', status.logid ?? null);
    }
  } catch (err) {
    const r = fromClientError(err, expectStatus);
    if (r) return r;
  }

  // 4. Full chain. An unseen failure is retried once; only a second mismatch counts as a changed API (SPEC-offpeak F "supplementary classification")
  const offPeakModel = buildAccountModelElement(modelIds[0], builtin.config?.modelConfigRules?.modelRules ?? []);
  let sendParams;
  try {
    sendParams = buildOffPeakSendParams({
      family: auth.family,
      modelId: offPeakModel.modelId,
      reasoningLevel: offPeakModel.reasoning?.defaultLevel,
      jwt: auth.jwt,
      planKey: auth.planKey,
      ticketId: FAKE_TICKET,
      offPeakId: CHECK_OFFPEAK_ID,
      toolDenylist: SELF_CHECK_DENIED_TOOLS,
    });
  } catch (err) {
    if (!(err instanceof ExecutorError)) throw err;
    return changed('credentials', 'the JWT and key decrypted from the credentials file have a sane shape', err.message); // too short and the like; the App's credential format may have changed
  }
  const chainOpts = { ...opts, auth, builtin, builtinPath, sendParams };
  let attempt = await runChain(chainOpts);
  if (attempt.retry) attempt = await runChain(chainOpts);
  const { result, stderrLines } = attempt;
  const final = attempt.retry ? changed('chain', EXPECT_CHAIN, `${result.actual} (still the same on a rerun)`) : result;
  // When zcode's stderr verdict is ok, drop it: the fake-ticket turn's ProviderBusinessError runs tens
  // of lines and would spam email every day under cron
  if (final.state !== 'ok') for (const line of stderrLines.slice(-STDERR_TAIL)) opts.writeStderr(line);
  return final;
}

/** Turn outcome → verdict; retry:true means an unseen failure and the full chain should run once more. */
function classifyTurn(turn, secrets) {
  if (turn.outcome === 'failed' && turn.errorCode === '3104') return { result: { state: 'ok' } };
  if (turn.outcome === 'timeout') return { result: { state: 'unavailable', layer: 'chain', reason: `the off-peak self-check turn timed out before finishing: ${turn.reason}` } };
  if (turn.outcome === 'exited') return { result: { state: 'unavailable', layer: 'chain', reason: turn.reason } };
  const actual = `outcome ${turn.outcome}, error code ${turn.errorCode ?? 'none'}${turn.errorReason ? `, reason ${turn.errorReason}` : ''}`
    + `${turn.reason ? `: ${scrubValues(turn.reason, secrets)}` : ''}`;
  const code = turn.errorCode ?? '';
  if (turn.outcome === 'done' || code === 'provider_not_found' || (/^31\d\d$/.test(code) && code !== '3105')) {
    return { result: changed('chain', EXPECT_CHAIN, actual) };
  }
  if (turn.outcome === 'failed' && (code === '3105' || TRANSIENT_CODES.has(code) || TRANSIENT_REASONS.has(turn.errorReason))) {
    return { result: { state: 'unavailable', layer: 'chain', reason: `the off-peak self-check turn hit a transient failure (${actual})` } };
  }
  return { result: changed('chain', EXPECT_CHAIN, actual), retry: true };
}

/**
 * One full-chain run: start an app-server with the normal provider → push the authorization →
 * deferred session → send one turn with the fake ticket → rename → close.
 * Returns { result, retry?, stderrLines }; stderrLines is this zcode child's stderr (already scrubbed
 * by secrets) and the caller decides whether to print it.
 */
async function runChain({ env, zcode, config, credentialsPath, turnTimeoutMs = TURN_TIMEOUT_MS, auth, builtin, builtinPath, sendParams }) {
  const stderrLines = [];
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'zcode-executor-offpeak-check-'));
  let providerFile = null;
  let client = null;
  let sessionId = null;
  let secrets = [auth.jwt, auth.planKey];
  const done = (outcome) => ({ ...outcome, result: scrubResult(outcome.result, secrets), stderrLines });
  try {
    const resolved = await resolveModels({ config, configPath: env.ZCODE_CONFIG_PATH, env, zcodePath: zcode, credentialsPath });
    const { provider } = resolved;
    const fast = resolved.fast ?? resolved.strong; // the registry already filters providers without models, so the two tiers are never both empty
    const level = reasoningLevelFor(thoughtLevelFor(fast, 'high'), provider.models.find((m) => m.modelId === fast.ref.modelId));
    secrets = [...secrets, ...resolved.registry.providers.map((p) => p.apiKey?.value).filter(Boolean)];
    providerFile = writePersonalProviderFile(provider);
    client = await AppServerClient.spawn({
      cwd: tempDir,
      zcodePath: zcode,
      env,
      secrets,
      personalProviderFile: providerFile.path,
      providerAuth: (id) => (id === EXECUTOR_PROVIDER_ID ? provider.apiKey?.value : undefined),
      onStderr: (line) => stderrLines.push(line), // the client has already scrubbed by secrets before handing it over
    });

    const accountConfig = buildOffPeakAccountConfig({ family: auth.family, basedOnZCodeBuiltinRevision: formatBuiltinRevision(builtin.revision, builtinPath) });
    let reply;
    try {
      reply = await client.request('provider/updateAccountConfig', accountConfig, { timeoutMs: REQUEST_TIMEOUT_MS });
    } catch (err) {
      if (!isRpcRejection(err)) throw err;
      return done({ result: changed('chain', 'provider/updateAccountConfig accepted', `rejected: ${err.message}`) });
    }
    // The receipt's revision always echoes the request's (offpeak-provider.mjs); a mismatch means the
    // receipt contract changed; a wrongly computed revision shows up in the turn below
    if (reply?.receivedRevision !== accountConfig.revision) {
      return done({ result: changed('chain', `updateAccountConfig receipt receivedRevision is ${accountConfig.revision}`, `receipt ${JSON.stringify(reply)}`) });
    }

    const workspace = { workspacePath: tempDir, workspaceKey: tempDir };
    const created = await client.request(
      'session/create',
      { workspace, mode: 'build', persistence: 'deferred', titleGenerationEnabled: false, model: buildModelSelection(provider, fast.ref.modelId, level), thoughtLevel: level },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    if (typeof created?.session?.sessionId !== 'string') {
      return done({ result: changed('chain', 'session/create returns {session:{sessionId}}', `it returned ${JSON.stringify(created)?.slice(0, 300)}, no sessionId available`) });
    }
    sessionId = created.session.sessionId;
    const session = await attachSession({ client, sessionId, cwd: tempDir, eventsPath: path.join(tempDir, 'events.jsonl'), resume: false, secrets });
    let turn;
    try {
      turn = await session.send(CHECK_TEXT, { timeoutMs: turnTimeoutMs, extraParams: sendParams });
    } catch (err) {
      if (!isRpcRejection(err)) throw err;
      return done({ result: changed('chain', EXPECT_CHAIN, `session/send rejected: ${err.message}`) });
    }
    // A deferred session that has sent a turn persists into the CLI's session store (decisions D27);
    // give it a recognizable title; a failed rename does not affect the verdict
    try {
      await client.command(sessionId, 'renameSession', { title: CHECK_TITLE }, { timeoutMs: 5000 });
    } catch (err) {
      stderrLines.push(`doctor: renaming the self-check session failed: ${err.message}`);
    }
    return done(classifyTurn(turn, secrets));
  } catch (err) {
    if (!(err instanceof ExecutorError)) throw err;
    // No normal provider to pick, app-server failed to start, session create rejected or timed out,
    // mid-run exit: doctor ②③ reports those separately; the chain layer itself only reports unavailable
    return done({ result: { state: 'unavailable', layer: 'chain', reason: err.message } });
  } finally {
    if (client && sessionId !== null) {
      try {
        await client.request('session/close', { sessionId }, { timeoutMs: 5000 });
      } catch {
        // Best effort at wind-down: the process closes right after
      }
    }
    if (client) await client.close();
    providerFile?.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// Scrub the credentials from the verdict text by value (the peer's rejection phrasing and the turn
// reason may echo parameters)
function scrubResult(result, secrets) {
  const out = { ...result };
  for (const k of ['expected', 'actual', 'reason']) {
    if (typeof out[k] === 'string') out[k] = scrubValues(out[k], secrets);
  }
  return out;
}
