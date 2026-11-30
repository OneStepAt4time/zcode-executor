// This file is responsible for: the workflow layer's "model-side" orchestration — resolveModels
// chains reading the zcode config, picking a provider, deriving the model table locally from the
// registry, tier assignment, and the (optional) zero-token handshake into one stable call shared by
// doctor / models / new; zcodeInfo forwards findZcode / zcodeVersion / builtinProviderConfigPath so
// the shell layer doesn't import the protocol layer directly; resolveReviewSelection picks the
// model for model review.
// Since 3.12 there is no workspace/readState (verified.md "3.12.2 direct probe measurements" table
// row 2, 2026-09-18): the model table was always something we wrote into the personal provider file
// ourselves, so compute it straight from config.json; the handshake becomes probeHandshake
// (create deferred + close).
// Not responsible for: creating sessions (session/create orchestration), the registry, the
// exit-code table.
// Depended on by: lib/cli/doctor.mjs, lib/cli/models.mjs, lib/cli/new.mjs, lib/run.mjs,
// lib/offpeak-check.mjs.
// Depends only on lib/appserver.mjs, lib/providers.mjs, lib/tiers.mjs, lib/errors.mjs;
// ZCODE_CONFIG_PATH is read exactly once, here.
import process from 'node:process';
import { builtinProviderConfigPath, findZcode, probeHandshake, zcodeVersion } from './appserver.mjs';
import {
  buildModelSelection,
  DEFAULT_CONFIG_PATH,
  EXECUTOR_PROVIDER_ID,
  pickProvider,
  readProviderRegistry,
  writePersonalProviderFile,
} from './providers.mjs';
import { assignTiers, reasoningLevelFor, thoughtLevelFor } from './tiers.mjs';
import { ExecutorError } from './errors.mjs';

// doctor step ② needs to report whether the picked provider has a plaintext apiKey, and the
// provider-picking rules exist only here (D6); the shell layer doesn't import the protocol layer
// directly, so re-export from here
export { pickProvider };

/**
 * A registry provider.models element {modelId, label?, contextWindow?, maxOutputTokens?, reasoning?} →
 * the shape of a live settings.model.available entry {ref:{providerId, modelId}, label?, reasoning?,
 * contextWindow?, maxOutputTokens?} (assignTiers / slimModel / the models command all consume this
 * shape). ref.providerId uses config.json's id, not zcode-executor: the registry, grouping, and
 * display all use config.json's id (D14).
 */
function availableEntries(provider) {
  return (provider.models ?? [])
    .filter((m) => m?.modelId)
    .map((m) => {
      const entry = { ref: { providerId: provider.providerId, modelId: m.modelId } };
      for (const k of ['label', 'reasoning', 'contextWindow', 'maxOutputTokens']) {
        if (m[k] !== undefined) entry[k] = m[k];
      }
      return entry;
    });
}

/**
 * Fork addition. The ZCode app can serve models (for example GLM-5.4 on an OAuth coding plan) that the
 * local provider file does not list. `extraModels` in the config names them; each one is added to the picked
 * provider as a copy of its first non-flash model, so reasoning levels and limits stay valid. The app-server
 * still decides at session creation whether it accepts the model.
 */
export function withExtraModels(provider, extraModels) {
  const wanted = (extraModels ?? []).filter((id) => !(provider.models ?? []).some((m) => m.modelId === id));
  if (wanted.length === 0) return provider;
  const template = (provider.models ?? []).find((m) => !/flash/i.test(m.modelId)) ?? provider.models?.[0] ?? {};
  const added = wanted.map((modelId) => ({ ...template, modelId, label: modelId }));
  return { ...provider, models: [...added, ...(provider.models ?? [])] };
}

/** The personal provider file contains only our one provider, so the apiKey is served only for that id (used by the protocol layer answering requestProviderRuntimeHeaders). */
function providerAuthFor(provider) {
  return (providerId) => (providerId === EXECUTOR_PROVIDER_ID ? provider.apiKey?.value : undefined);
}

/**
 * Get "the models and tiers under the selected provider". Steps: read the registry → pickProvider
 * (explicit providerId wins, else config.preferredProvider) → derive that provider's entries
 * locally → assignTiers(config.tiers) → when handshake:true, one more zero-token handshake (write
 * the personal file → probeHandshake → delete the file); create uses the fast tier (strong when
 * there is no fast), comparing the models under zcode-executor in the returned
 * settings.model.available against the local table; models written to the personal file but not
 * accepted by the app-server land in warnings.
 * Returns { configPath, providerCount, provider, registry, available (that provider's entries, each
 * with .tier), all (entries of all providers, for models to group by provider), fast, strong,
 * warnings }.
 * warnings is a human-readable string array: missing-source notices (first), config tiers naming a
 * nonexistent model, preferredProvider not in the table, an empty tier, handshake mismatch.
 * Whether to print is up to the caller. zcodePath / env are passed through to the child process
 * as-is (test injection); credentialsPath is passed to readProviderRegistry (injected credentials
 * path for the off-peak self-check, resolved from env by default).
 */
export async function resolveModels({ config, configPath, providerId, zcodePath, env, credentialsPath, handshake = false } = {}) {
  const path = configPath ?? process.env.ZCODE_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
  // env is passed to readProviderRegistry (the account source resolves ZCODE_BIN / builtin file /
  // ZCODE_DATA_BASE_DIR from env), and handed to the child process unchanged during the handshake
  const registry = readProviderRegistry(path, { env, credentialsPath });
  const wanted = providerId ?? config?.preferredProvider;
  const picked = pickProvider(registry, { preferredProvider: wanted });
  const provider = withExtraModels(picked, config?.extraModels);
  const all = registry.providers.map((p) => (p === picked ? provider : p)).flatMap(availableEntries);
  const { fast, strong, all: available } = assignTiers(availableEntries(provider), { tiers: config?.tiers });
  // registry.warnings are source-layer notices (credentials.json missing, config.json missing, and the like); they come first
  const warnings = [...(registry.warnings ?? [])];
  if (wanted !== undefined && !registry.providers.some((p) => p.providerId === wanted)) {
    warnings.push(`provider ${wanted} is not in the provider table; fell back to ${provider.providerId} by priority`);
  }
  for (const tier of ['fast', 'strong']) {
    const id = config?.tiers?.[tier];
    if (id !== undefined && !available.some((m) => m.ref.modelId === id && !m.disabledReason)) {
      warnings.push(`config tiers.${tier} names model ${id}, which is missing or disabled among ${provider.providerId}'s available models; that tier follows the automatic rule`);
    }
  }
  if (!fast) warnings.push('no available model in the fast tier');
  if (!strong) warnings.push('no available model in the strong tier');
  if (handshake) {
    // The registry already filters out providers without models, so fast and strong are never both empty
    const probe = fast ?? strong;
    const providerModel = provider.models.find((m) => m.modelId === probe.ref.modelId);
    // The level follows the same path as new + the runner: high when the model has high, else defaultLevel, else high
    const reasoningLevel = reasoningLevelFor(thoughtLevelFor(probe, 'high'), providerModel);
    const file = writePersonalProviderFile(provider);
    let settings;
    try {
      settings = await probeHandshake({
        personalProviderFile: file.path,
        providerAuth: providerAuthFor(provider),
        model: buildModelSelection(provider, probe.ref.modelId, reasoningLevel),
        thoughtLevel: reasoningLevel,
        zcodePath,
        env,
        secrets: registry.providers.map((p) => p.apiKey?.value).filter(Boolean),
      });
    } finally {
      file.dispose(); // the key lands only in this one file (D14); deleted whether the handshake succeeds or fails
    }
    const seen = new Set(
      (settings?.model?.available ?? [])
        .filter((m) => m?.ref?.providerId === EXECUTOR_PROVIDER_ID)
        .map((m) => m.ref.modelId),
    );
    for (const m of provider.models) {
      if (!seen.has(m.modelId)) {
        warnings.push(`model ${m.modelId} from the personal provider file was not accepted by the app-server (absent from settings.model.available); config.json's model table may disagree with the App`);
      }
    }
  }
  return {
    configPath: path,
    providerCount: registry.providers.length,
    provider,
    registry,
    available,
    all,
    fast,
    strong,
    warnings,
  };
}

/**
 * Read zcode's provider configuration (read-only), returning { configPath, registry, warnings }.
 * ZCODE_CONFIG_PATH is read once here: bin never touches this variable; doctor step ② and new's
 * --provider precheck both take it from here. warnings is a pass-through of registry.warnings
 * (missing-source-style notices; since 3.12 readProviderRegistry no longer throws on a single
 * missing source).
 */
export function loadZcodeConfig(configPath) {
  const path = configPath ?? process.env.ZCODE_CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
  const registry = readProviderRegistry(path);
  return { configPath: path, registry, warnings: registry.warnings ?? [] };
}

/**
 * One-stop forward of findZcode + zcodeVersion + builtin provider file location: returns
 * { path, version, builtinConfigPath, builtinConfigError }. A missing zcode or a failing --version
 * still throws; a missing builtin file does not throw — the error goes into builtinConfigError and
 * doctor lays it out itself. This is the "App ≥ 3.12" criterion (`--version` prints 0.16.5 on both
 * 3.11 and 3.12, verified.md "3.12.2 direct probe measurements", 2026-09-18).
 * Resolution order: the builtinFile argument > explicit ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in env >
 * the 4.0.0 runtime copy located by env (the effective environment set, default process.env) > the
 * App's static file next to zcode.cjs.
 * spawn hands this file to the child process unchanged, so we check its existence here along the
 * way. Tests pass arguments instead of touching global env.
 */
export function zcodeInfo({ zcodePath, builtinFile, env = process.env } = {}) {
  const path = zcodePath ?? findZcode();
  const version = zcodeVersion(path);
  let builtinConfigPath = null;
  let builtinConfigError = null;
  try {
    builtinConfigPath = builtinProviderConfigPath(path, { builtinFile, env });
  } catch (err) {
    if (!(err instanceof ExecutorError)) throw err;
    builtinConfigError = err.message;
  }
  return { path, version, builtinConfigPath, builtinConfigError };
}

/**
 * The model review selection (reusing the same assignTiers rules as dispatch): take the fast-tier
 * model under the registry's provider; config review.model can override the modelId; the thinking
 * level is thoughtLevelFor(model, review.thought ?? 'low'), and when the model lacks that level no
 * options are sent (since 3.12.2 generateText's thinking level goes through
 * selection.options.reasoningLevel, verified.md "3.12.2 direct probe measurements" table row 4).
 * Pure computation, no network; the registry comes from readProviderRegistry.
 * Returns { selection, model }: selection is buildModelSelection's shape (providerId fixed to
 * zcode-executor), model is an entry in the available shape (ref.providerId is still config.json's id).
 * Throws ExecutorError when no model can be picked (callers decide the degradation: the runner logs
 * stderr and skips model review entirely).
 */
export function resolveReviewSelection({ registry, providerId, config } = {}) {
  const provider = (registry?.providers ?? []).find((p) => p.providerId === providerId);
  if (!provider) {
    throw new ExecutorError(`provider ${providerId ?? '(empty)'} is not in the provider table; model review cannot pick a model. Check the registry or rerun zcode-executor models`);
  }
  const entries = availableEntries(provider);
  const { fast } = assignTiers(entries, { tiers: config?.tiers });
  let model = fast;
  const wanted = config?.review?.model;
  if (wanted !== undefined) {
    // The registry's models come from config.json and carry no disabledReason field, so look up by modelId directly
    model = entries.find((m) => m.ref.modelId === wanted) ?? null;
    if (!model) {
      throw new ExecutorError(`the model ${wanted} named by config review.model is not among ${providerId}'s available models. Use another modelId or remove this config entry`);
    }
  }
  if (!model) {
    throw new ExecutorError(`${providerId} has no available fast-tier model; model review cannot pick a model. Name one via config review.model, or turn automatic review off with review.enabled:false`);
  }
  const reasoningLevel = thoughtLevelFor(model, config?.review?.thought ?? 'low');
  return { selection: buildModelSelection(provider, model.ref.modelId, reasoningLevel), model };
}
