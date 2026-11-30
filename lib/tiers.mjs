// This file is responsible for: pure-function assignment of model tiers (fast / strong), thinking
// level validation, and the reasoningLevel fallback that create has required since 3.12
// (SPEC "workflow layer", PRD section 5, D6).
// Not responsible for: fetching the model list (since 3.12 lib/models.mjs derives it locally from
// the registry), picking a provider (pickProvider in lib/providers.mjs), or reading config files.
// Depended on by: lib/models.mjs, lib/run.mjs, lib/cli/new.mjs. Depends only on lib/errors.mjs.
//
// Input shape: an entry of settings.model.available (lib/models.mjs derives it from the registry
// into this same shape)
// { ref:{providerId, modelId}, label?, reasoning?:{levels:[{value,label}], defaultLevel?}, disabledReason? }.
// The same modelId has one entry per provider: the caller picks the provider first and then passes
// that provider's entries in; this file does no cross-provider selection.

import { ExecutorError } from './errors.mjs';

// SPEC "workflow layer": models whose names contain any of these keywords (case-insensitive) are
// fast; everything else is strong
const FAST_WORDS = ['flash', 'lite', 'mini', 'air'];

/** Parses the x.y version number (first numeric segment) out of an id; unparsable counts as 0 (SPEC: within a tier, ties go to the highest version number). */
function versionOf(modelId) {
  const m = String(modelId ?? '').match(/(\d+)(?:\.(\d+))?/);
  if (!m) return [0, 0];
  return [Number(m[1]), m[2] === undefined ? 0 : Number(m[2])];
}

function isNewer(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] > b[1];
}

function isFast(model) {
  const hay = `${model?.ref?.modelId ?? ''} ${model?.label ?? ''}`.toLowerCase();
  return FAST_WORDS.some((w) => hay.includes(w));
}

function bestOf(candidates) {
  let best = null;
  for (const m of candidates) {
    if (best === null || isNewer(versionOf(m.ref.modelId), versionOf(best.ref.modelId))) best = m;
  }
  return best;
}

/**
 * Pure function: splits models into the fast / strong tiers.
 * Entries with a disabledReason are skipped (they belong to no tier, and their tier is null in all).
 * The configured tiers.{fast,strong} values are modelIds: if one matches (searched among
 * non-disabled entries) it overrides the automatic result and does not yield — both tiers pointing
 * at the same model is allowed (each provider has only a handful of models locally, and yielding
 * would leave the other tier empty).
 * Returns { fast: model|null, strong: model|null, all: [{...model, tier}] },
 * where tier is each model's effective tier (after config overrides); null is given only to
 * disabled entries (they belong to no tier).
 */
export function assignTiers(models, { tiers = {} } = {}) {
  const list = (models ?? []).filter((m) => m?.ref?.modelId);
  const kept = list.filter((m) => !m.disabledReason);
  const byId = (id) => kept.find((m) => m.ref.modelId === id) ?? null;
  const fast = byId(tiers.fast) ?? bestOf(kept.filter((m) => isFast(m)));
  const strong = byId(tiers.strong) ?? bestOf(kept.filter((m) => !isFast(m)));
  const tierOf = (m) => {
    if (m.disabledReason) return null;
    if (fast && m.ref.modelId === fast.ref.modelId) return 'fast';
    if (strong && m.ref.modelId === strong.ref.modelId) return 'strong';
    return isFast(m) ? 'fast' : 'strong';
  };
  return { fast, strong, all: list.map((m) => ({ ...m, tier: tierOf(m) })) };
}

/**
 * Pure function: if wanted (default high) is in the model's reasoning.levels, returns it; if absent
 * and not explicit, returns undefined (meaning "don't send it", deferring to the model default —
 * SPEC "workflow layer": create silently ignores invalid values, so validation must happen on the
 * client); if the user gave it explicitly (explicit) and it is not among the levels, throws
 * ExecutorError(2) listing the legal levels.
 */
export function thoughtLevelFor(model, wanted = 'high', { explicit = false } = {}) {
  const levels = model?.reasoning?.levels ?? [];
  if (levels.some((l) => (l?.value ?? l) === wanted)) return wanted;
  if (explicit) {
    const legal = levels.map((l) => l?.value ?? l).join(', ') || '(this model has no thinking levels)';
    throw new ExecutorError(`Thinking level ${wanted} is not among this model's legal levels. Available: ${legal}`, 2);
  }
  return undefined;
}

/**
 * Pure function: the reasoningLevel the runner uses when creating a session. Since 3.12.2, GLM 5.3
 * series create requests missing options.reasoningLevel are rejected outright with "Reasoning level
 * is required" (verified.md "3.12.2 direct probe measurements" table, row 3, 2026-09-18), while the
 * registry's thoughtLevel can be null (new stores null when the model has no high level), so we
 * need a fallback: registry value → model reasoning.defaultLevel → 'high'.
 * model is a provider.models element from the registry ({modelId, reasoning?:{defaultLevel?}});
 * passing undefined doesn't throw either — create gets to reject on its own; this only fills in a
 * level.
 */
export function reasoningLevelFor(thoughtLevel, model) {
  // Fall back to high when variants are missing (decisions D26)
  return thoughtLevel ?? model?.reasoning?.defaultLevel ?? 'high';
}
