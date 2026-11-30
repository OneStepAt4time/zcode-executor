// This file is responsible for: the provider and parameter shapes that off-peak dispatch
// (decisions D20) needs from the protocol layer — the off-peak provider id and model table
// (offPeakProviderId / offPeakModelIds), the builtin revision and authorization config for
// provider/updateAccountConfig (formatBuiltinRevision / builtinRevision / buildOffPeakAccountConfig),
// and the extra parameters of an off-peak turn's session/send (buildOffPeakSendParams).
// Everything except builtinRevision (which reads the builtin file) is a pure function.
// Not responsible for: sending requests (session send in lib/session.mjs accepts extraParams),
// taking and settling tickets (the workflow layer's off-peak server client), credential decryption
// (lib/credentials.mjs), or the normal provider table (lib/providers.mjs).
// Depended on by: the runner's off-peak part in the workflow layer, and doctor. Depends only on
// lib/errors.mjs and lib/scrub.mjs.
//
// Security boundary (RULES §8, AGENTS.md hard constraint): buildOffPeakSendParams' result contains
// the JWT and plan key (requestAuth); they may go only into JSON-RPC parameters. Callers must put
// both values into Session's and AppServerClient.spawn's secrets so they are scrubbed by value
// when written to disk or forwarded.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ExecutorError } from './errors.mjs';
import { MIN_SECRET_LENGTH } from './scrub.mjs';

const OFFPEAK_FAMILIES = new Set(['zai', 'bigmodel']);
// During an off-peak turn the model must not create scheduled or off-peak tasks of its own
// (the App adds these same two when it sends an off-peak turn, verified.md "off-peak task probe", 2026-09-27)
const OFFPEAK_DENIED_TOOLS = ['CronCreate', 'OffPeakCreate'];

/** Pure function: account family → the off-peak hidden entry id in the builtin file. Throws ExecutorError(2) when the family is not zai / bigmodel. */
export function offPeakProviderId(family) {
  if (!OFFPEAK_FAMILIES.has(family)) {
    throw new ExecutorError(`unknown account family ${family}; off-peak dispatch supports only zai and bigmodel. Make sure the ZCode App is logged in with a Zhipu account`, 2);
  }
  return `account:${family}-offpeak-idle-plan`;
}

/**
 * Pure function: the builtinModelIds of this family's off-peak entry in the builtin config (the
 * off-peak model table). Returns null — letting the caller report "the API changed" — when there is
 * no entry, no model table, or providerRules is not an array (the App changed the file format).
 */
export function offPeakModelIds(builtinConfig, family) {
  const providerId = offPeakProviderId(family);
  const rules = builtinConfig?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return null;
  return rules.find((r) => r?.providerId === providerId)?.config?.builtinModelIds ?? null;
}

/**
 * Pure function: builtin file revision + path → updateAccountConfig's basedOnZCodeBuiltinRevision.
 * verified.md "off-peak task probe" 2026-09-27: the CLI computes sha256(path.resolve(builtin file
 * path)) — hashing the path string, not the file content; on mismatch the whole account config is
 * silently ignored. The path must match the one the app-server child reads (builtinProviderConfigPath
 * in lib/appserver.mjs returns the absolute path, and the child's env var carries the same one).
 */
export function formatBuiltinRevision(revision, builtinPath) {
  const hash = createHash('sha256').update(path.resolve(builtinPath)).digest('hex');
  return `zcode-builtin:${revision}:${hash}`;
}

/** Read the builtin file's top-level revision and assemble basedOnZCodeBuiltinRevision. Throws ExecutorError(2) when unreadable, not JSON, or missing revision. */
export function builtinRevision(builtinPath) {
  let revision;
  try {
    revision = JSON.parse(readFileSync(builtinPath, 'utf8'))?.revision;
  } catch (err) {
    throw new ExecutorError(`the builtin provider file cannot be read or is not valid JSON: ${builtinPath}: ${err.message}. Make sure the ZCode App installation is complete`, 2);
  }
  if (revision == null) {
    throw new ExecutorError(`the builtin provider file has no top-level revision: ${builtinPath}. The App's file format may have changed; run zcode-executor doctor --offpeak to check`, 2);
  }
  return formatBuiltinRevision(revision, builtinPath);
}

/**
 * Pure function: the parameters of provider/updateAccountConfig — marking the off-peak entry
 * (entitled:false by default) as available (parameter shape verified live end-to-end on App 3.14.1,
 * verified.md "off-peak task probe" 2026-09-27).
 * Receipt shape {receivedRevision, providerCount, status: 'received'|'unchanged'} (source: ZCode
 * 3.14.1 zcode.cjs source, schema DBi).
 * The receipt cannot be cross-checked against the revision: receivedRevision always echoes the
 * request's revision, so a wrongly computed basedOnZCodeBuiltinRevision still gets "received", and
 * the real symptom is later turns failing with provider not found. A repeated push within the same
 * millisecond (same revision) may return unchanged — callers must not treat that as failure.
 */
export function buildOffPeakAccountConfig({ family, basedOnZCodeBuiltinRevision, now = Date.now() }) {
  const providerId = offPeakProviderId(family);
  if (!basedOnZCodeBuiltinRevision) {
    throw new ExecutorError('missing the builtin file revision (basedOnZCodeBuiltinRevision); the CLI would silently ignore the whole account config. Compute it with builtinRevision() first', 2);
  }
  return {
    revision: `zcode-executor-offpeak:${now}`,
    basedOnZCodeBuiltinRevision,
    providers: { [providerId]: { access: { type: 'zhipu-account', entitled: true } } },
    states: { [providerId]: { availability: 'available', entitled: true, current: true } },
  };
}

/**
 * Pure function: the parameters an off-peak turn's session/send must carry beyond {sessionId,
 * content} (the shape verified end-to-end on App 3.14.1, verified.md "off-peak task probe"
 * 2026-09-27).
 * An empty reasoningLevel omits options (same as buildModelSelection in providers.mjs).
 * toolDenylist appends CronCreate and OffPeakCreate to the caller's list and dedupes.
 * Throws ExecutorError(2) on a missing ticket, missing credentials, a bad runType, or a JWT /
 * plan key shorter than MIN_SECRET_LENGTH (too short for scrubValues to scrub — it would leak to
 * disk).
 */
export function buildOffPeakSendParams({ family, modelId, reasoningLevel, jwt, planKey, ticketId, offPeakId, runType = 'init', toolDenylist = [] }) {
  const providerId = offPeakProviderId(family);
  if (runType !== 'init' && runType !== 'resume') {
    throw new ExecutorError(`the off-peak turn's runType must be init or resume, got ${runType}`, 2);
  }
  for (const [name, value] of Object.entries({ modelId, jwt, planKey, ticketId, offPeakId })) {
    if (!value) throw new ExecutorError(`the off-peak turn is missing ${name} and cannot be sent. Take a ticket first and make sure the ZCode App is logged in`, 2);
  }
  for (const [name, value] of Object.entries({ jwt, planKey })) {
    if (String(value).length < MIN_SECRET_LENGTH) {
      throw new ExecutorError(`the off-peak turn's ${name} is shorter than ${MIN_SECRET_LENGTH} characters; it does not look like a real credential and cannot be scrubbed when written to disk. Check the ZCode App login state`, 2);
    }
  }
  const modelSelection = { providerId, modelId };
  if (reasoningLevel) modelSelection.options = { reasoningLevel };
  return {
    modelSelection,
    modelExecution: {
      selectionScope: 'execution',
      memoryExtraction: 'skip',
      requestAuth: {
        apiKey: jwt,
        headers: { Authorization: `Bearer ${jwt}`, 'X-Coding-Plan-Api-Key': planKey, 'X-Off-Peak-Ticket-ID': ticketId },
      },
      subagents: { foregroundModel: 'submission', background: 'deny' },
    },
    offPeakTaskId: offPeakId,
    offPeakRunType: runType,
    toolDenylist: [...new Set([...toolDenylist, ...OFFPEAK_DENIED_TOOLS])],
  };
}
