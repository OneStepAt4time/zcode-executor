// This file is responsible for: the CLI-side precheck of start plan dispatch (decisions D21)
// (startPlanSendPrecheck): credentials decrypt (readStartPlanAuth in lib/credentials.mjs), the
// builtin provider file has an account:<family>-start-plan entry, and the session's model is in that
// entry's model table.
// Not responsible: command-line parsing and printing (lib/cli/send.mjs), the runner-side
// authorization push and auth answer (lib/startplan-run.mjs), the shapes of the authorization config
// and send parameters (protocol layer, lib/startplan-provider.mjs).
// Counterparts: lib/cli/send.mjs (caller), lib/credentials.mjs, lib/startplan-provider.mjs,
// lib/offpeak-send.mjs (reuses builtinPathFor to locate the builtin file).
//
// Security boundary (RULES §8, D21): the JWT stays in memory only; this module's error text and
// return values never carry credential values.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { readStartPlanAuth } from './credentials.mjs';
import { startPlanModelIds, startPlanProviderId } from './startplan-provider.mjs';
import { builtinPathFor } from './offpeak-send.mjs';

/**
 * The precheck of send --start-plan (D21): credentials, builtin entry, and session model — any
 * failure throws ExecutorError(2).
 * On success returns { family, providerId } (used by the queue item and the human-readable output).
 * env is injectable (tests); defaults to process.env.
 */
export function startPlanSendPrecheck({ entry, env = process.env }) {
  const auth = readStartPlanAuth({ env });
  if (auth.error) throw new ExecutorError(`start plan dispatch is unavailable: ${auth.error}`, 2);

  const builtinPath = builtinPathFor(env);
  let builtin;
  try {
    builtin = JSON.parse(readFileSync(builtinPath, 'utf8'));
  } catch (err) {
    throw new ExecutorError(`the builtin provider file cannot be read or is not valid JSON: ${builtinPath}: ${err.message}. Make sure the ZCode App installation is complete`, 2);
  }
  const modelIds = startPlanModelIds(builtin, auth.family);
  if (!Array.isArray(modelIds)) {
    throw new ExecutorError(
      `the builtin provider file has no model table for the start plan entry (${builtinPath}). The start plan API may have changed; upgrade the ZCode App and try again`,
      2,
    );
  }
  if (!modelIds.includes(entry.modelId)) {
    throw new ExecutorError(
      `the session's model ${entry.modelId} is not in the start plan model table (${modelIds.join(', ')}). Use new --tier to start a session that uses those models`,
      2,
    );
  }
  return { family: auth.family, providerId: startPlanProviderId(auth.family) };
}
