// This file is responsible for: the provider and parameter shapes that start plan dispatch
// (decisions D21) needs from the protocol layer — the start plan provider id and model table
// (startPlanProviderId / startPlanModelIds), the authorization config for provider/updateAccountConfig
// (buildStartPlanAccountConfig; the basedOnZCodeBuiltinRevision algorithm reuses the off-peak one in
// lib/offpeak-provider.mjs), and the extra parameters of a start plan turn's session/send
// (buildStartPlanSendParams).
// All pure functions. Not responsible: credential decryption (lib/credentials.mjs), answering the
// reverse request requestProviderRuntimeHeaders (the providerAuth hook in lib/appserver.mjs; the
// runner side is wired in lib/startplan-run.mjs), or sending requests.
// Depended on by: the workflow layer's lib/startplan-send.mjs and lib/startplan-run.mjs. Depends
// only on lib/errors.mjs and lib/offpeak-provider.mjs.
//
// Division of labor with off-peak (D21, checked against App 3.14.1's zcode.cjs and app.asar on
// 2026-09-29): an off-peak turn's auth is inlined in the send parameters (the CLI only recognizes it
// for mode "off-peak"); start plan's auth is provided by the host answering the reverse request
// interaction/requestProviderRuntimeHeaders ({apiKey: <JWT>}, no extra headers), so the send
// parameters here carry no requestAuth. modelExecution.selectionScope must be "execution" (a
// required literal of the send-parameter schema): without it, a turn's modelSelection can fall back
// to the session's current model, and later normal dispatches would follow start plan without a JWT.
import { ExecutorError } from './errors.mjs';

const START_PLAN_FAMILIES = new Set(['zai', 'bigmodel']);

/** Pure function: account family → the start plan entry id in the builtin file. Throws ExecutorError(2) when the family is not zai / bigmodel. */
export function startPlanProviderId(family) {
  if (!START_PLAN_FAMILIES.has(family)) {
    throw new ExecutorError(`unknown account family ${family}; start plan dispatch supports only zai and bigmodel. Make sure the ZCode App is logged in with a Zhipu account`, 2);
  }
  return `account:${family}-start-plan`;
}

/**
 * Pure function: the builtinModelIds of this family's start plan entry in the builtin config (the
 * start plan model table). Returns null — letting the caller report "the API changed" — when there
 * is no entry, no model table, or providerRules is not an array (the App changed the file format).
 */
export function startPlanModelIds(builtinConfig, family) {
  const providerId = startPlanProviderId(family);
  const rules = builtinConfig?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return null;
  return rules.find((r) => r?.providerId === providerId)?.config?.builtinModelIds ?? null;
}

/**
 * Pure function: the parameters of provider/updateAccountConfig — marking the builtin file's
 * entitled-by-default start plan entry as available (shape identical to the off-peak authorization;
 * same mechanism as verified.md "off-peak task probe" 2026-09-27; the revision prefix switches to
 * start plan's own, which the CLI echoes verbatim). Throws ExecutorError(2) when
 * basedOnZCodeBuiltinRevision is missing — when computed wrongly the CLI silently ignores the whole
 * account config, the receipt still says received, and the real symptom is turns reporting provider
 * not found.
 */
export function buildStartPlanAccountConfig({ family, basedOnZCodeBuiltinRevision, now = Date.now() }) {
  const providerId = startPlanProviderId(family);
  if (!basedOnZCodeBuiltinRevision) {
    throw new ExecutorError('missing the builtin file revision (basedOnZCodeBuiltinRevision); the CLI would silently ignore the whole account config. Compute it with offpeak-provider.mjs\'s builtinRevision() first', 2);
  }
  return {
    revision: `zcode-executor-start-plan:${now}`,
    basedOnZCodeBuiltinRevision,
    providers: { [providerId]: { access: { type: 'zhipu-account', entitled: true } } },
    states: { [providerId]: { availability: 'available', entitled: true, current: true } },
  };
}

/**
 * Pure function: the parameters a start plan turn's session/send must carry beyond {sessionId,
 * content}.
 * No requestAuth (D21: start plan's auth goes through the reverse request; requestAuth in send
 * parameters is only recognized for off-peak mode); toolDenylist is passed through as-is, without
 * the off-peak denied tools. modelId is required; an empty reasoningLevel omits options (same as
 * buildModelSelection in providers.mjs).
 */
export function buildStartPlanSendParams({ family, modelId, reasoningLevel }) {
  const providerId = startPlanProviderId(family);
  if (!modelId) throw new ExecutorError('the start plan turn is missing modelId and cannot be sent. It should be in the session registry entry', 2);
  const modelSelection = { providerId, modelId };
  if (reasoningLevel) modelSelection.options = { reasoningLevel };
  return {
    modelSelection,
    modelExecution: { selectionScope: 'execution', memoryExtraction: 'skip' },
  };
}
