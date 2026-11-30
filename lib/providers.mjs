// This file is responsible for: building and merging the two sources of the provider table
// (readProviderRegistry: the account-based credentials.json source first, the legacy
// ~/.zcode/v2/config.json source second, decisions D19), assembling account-based entries
// (buildAccountProviders), picking a provider (pickProvider, decisions D6), and — since 3.12 — the
// two things the app-server wants: the personal provider file (buildPersonalProviderConfig /
// writePersonalProviderFile, decisions D14) and the model selection shared by session/create and
// workspace/generateText (buildModelSelection).
// Not responsible for: sending requests (the protocol layer's job), writing configuration
// (config.json and credentials.json are always read-only here), credential decryption
// (lib/credentials.mjs), or output scrubbing (in lib/scrub.mjs, so the protocol layer need not
// depend on this module).
//
// Security boundary (RULES §6, §8, decisions D14/D19): the config and credential content this file
// reads — including both sources' apiKeys — has only two destinations: the temporary file written
// by writePersonalProviderFile (an mkdtemp dir under os.tmpdir(), 0600, disposed and deleted when
// the child process winds down), and the reverse requests where the protocol layer answers the
// child process on demand; never into runs/, logs, or any human-facing output.
// credentials.json is read-only and only its four keys are decrypted (lib/credentials.mjs); the
// decrypted keys go only into the temporary personal file and the secrets scrub list.
// 3.12.2 has no path that avoids touching disk (verified.md "3.12.2 direct probe measurements",
// 2026-09-18: provider/updateAccountConfig only accepts account-based entries, and the reverse
// request only arrives when a model request is made — the provider must already be in the registry
// when the session is created).
// Any data about to be printed or written to disk goes through lib/scrub.mjs's redactSecrets() first.
//
// Source: the provider table construction and revision hash are ported from zcode-acp-server 0.17.1
// (Apache-2.0, William Wang, https://github.com/william0wang/zcode-acp)
// dist/config/provider-registry.js, see NOTICE. Changes are marked inline with "Changed:".
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { builtinProviderConfigPath, findZcode } from './appserver.mjs';
import { defaultCredentialsPath, readCodingPlanKeys } from './credentials.mjs';

// Default path exported for the shell layer to report paths (doctor step ② only reports existence
// and the provider count, never content)
export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.zcode', 'v2', 'config.json');

// Fixed id of our provider entry inside the personal provider file (decisions D14): since 3.12 the
// `builtin:` / `account:` prefixes are reserved (the CLI's legacy import function explicitly skips
// those two kinds), so a name of our own is least likely to collide.
// The registry's entry.provider still stores the config.json id, used to pick the key and model table.
export const EXECUTOR_PROVIDER_ID = 'zcode-executor';

/** config.json kind → protocol apiFormat (ported from provider-registry.js). */
function apiFormatForKind(kind) {
  if (!kind) return undefined;
  if (kind.includes('anthropic')) return 'anthropic-messages';
  if (kind.includes('openai')) return 'openai-chat-completions';
  return undefined;
}

/**
 * A single config.json model entry → a protocol model element (ported from buildModelElement).
 * Without reasoning the backend falls back to apiFormat's two default thinking levels, losing the
 * real variants.
 */
function buildModelElement(modelId, m) {
  const el = { modelId };
  if (m.name) el.label = m.name;
  if (m.limit?.context) el.contextWindow = m.limit.context;
  if (m.limit?.output) el.maxOutputTokens = m.limit.output;
  const variants = m.reasoning?.variants ?? [];
  if (m.reasoning?.enabled && variants.length > 0) {
    const reasoning = { enabled: true, levels: variants.map((v) => ({ value: v, label: v })) };
    if (m.reasoning.defaultVariant) reasoning.defaultLevel = m.reasoning.defaultVariant;
    el.reasoning = reasoning;
  }
  return el;
}

/** A single config.json provider entry → a protocol provider element (ported from buildProviderElement). */
function buildProviderElement(providerId, p) {
  // models must be an array: the backend's strict schema rejects the object shape from config.json
  const models = Object.entries(p.models ?? {}).map(([modelId, m]) => buildModelElement(modelId, m ?? {}));
  const el = {
    providerId,
    kind: p.kind,
    apiFormat: apiFormatForKind(p.kind),
    baseURL: p.options?.baseURL,
    label: p.name ?? providerId,
    models,
  };
  // apiKey must be the inline union shape; a bare string is rejected by the backend's strict schema
  if (p.options?.apiKey) {
    el.apiKey = { source: 'inline', value: p.options.apiKey };
  }
  for (const k of Object.keys(el)) {
    if (el[k] === undefined) delete el[k];
  }
  return el;
}

/**
 * Pure function: the parsed config.json object → {providers, generatedAt, revision}.
 * Changed: filters out providers with enabled === false or empty models (the backend schema
 * requires at least one model per provider; an empty table would be rejected wholesale); a missing
 * enabled counts as enabled. An array-shaped models (wrong shape) is likewise treated as empty and
 * skipped, with one stderr note.
 */
export function buildRegistry(config) {
  const providers = [];
  for (const [providerId, p] of Object.entries(config.provider ?? {})) {
    if (p?.enabled === false) continue;
    if (Array.isArray(p?.models)) {
      process.stderr.write(`providers: provider ${providerId}'s models is an array; skipped as if unconfigured\n`);
      continue;
    }
    if (Object.keys(p?.models ?? {}).length === 0) continue;
    providers.push(buildProviderElement(providerId, p ?? {}));
  }
  return { providers };
}

/**
 * Pure function: from registry.providers (already filtered by buildRegistry / buildAccountProviders),
 * pick one provider by D6's priority. A preferredProvider hit wins; otherwise
 * account:*-individual-coding-plan > account:*-team-coding-plan (the account source's keys are the
 * most stable, and individual pay-as-you-go carries less risk) > ids ending in -coding-plan >
 * ending in -start-plan > everything else; ties within a rank go to whichever comes first in the
 * registry (when the same model exists under several providers, the source file's order decides).
 * Throws ExecutorError(1) when the table has no usable provider.
 */
export function pickProvider(registry, { preferredProvider } = {}) {
  const providers = registry?.providers ?? [];
  if (providers.length === 0) {
    throw new ExecutorError(
      'The provider table is empty: no usable provider in ~/.zcode/v2/config.json (entries with empty models or enabled:false are filtered out). Make sure the ZCode App is logged in and has models configured',
      1,
    );
  }
  // The fallback notice when preferredProvider is not in the table is collected uniformly by resolveModels' warnings
  const rank = (p) => {
    if (preferredProvider !== undefined && p.providerId === preferredProvider) return 0;
    if (p.providerId.startsWith('account:') && p.providerId.endsWith('-individual-coding-plan')) return 1;
    if (p.providerId.startsWith('account:') && p.providerId.endsWith('-team-coding-plan')) return 2;
    if (p.providerId.endsWith('-coding-plan')) return 3;
    if (p.providerId.endsWith('-start-plan')) return 4;
    return 5;
  };
  let best = providers[0];
  for (const p of providers) {
    if (rank(p) < rank(best)) best = p;
  }
  return best;
}

/**
 * Pure function: provider model elements → modelConfigRules.providerModelRules for the personal
 * provider file. One rule per model carrying at least one of contextWindow / maxOutputTokens /
 * reasoning.levels; models with none of the three produce no rule. Each rule is the app's strict
 * element shape: properties.contextWindow, optionSpecs.maxOutputTokens.max,
 * optionSpecs.reasoningLevel.values (the value of each reasoning level); empty objects are
 * omitted, and no other keys are written.
 */
function buildProviderModelRules(models) {
  const rules = [];
  for (const model of models ?? []) {
    const config = {};
    if (model.contextWindow) config.properties = { contextWindow: model.contextWindow };
    const optionSpecs = {};
    if (model.maxOutputTokens) optionSpecs.maxOutputTokens = { max: model.maxOutputTokens };
    const levels = model.reasoning?.levels ?? [];
    if (levels.length > 0) optionSpecs.reasoningLevel = { values: levels.map((l) => l.value) };
    if (Object.keys(optionSpecs).length > 0) config.optionSpecs = optionSpecs;
    if (Object.keys(config).length === 0) continue;
    rules.push({ providerId: EXECUTOR_PROVIDER_ID, modelId: model.modelId, config });
  }
  return rules;
}

/**
 * Pure function: a registry provider element → the personal provider file's JSON
 * (docs/reference/zcode-app-server-protocol.md "3.12.2 changes"; shape copied from the CLI's own
 * legacy import function importLegacyCliPersonalProviderConfig; verified live with a zero-token
 * round trip on 2026-09-18).
 * Writes exactly one provider with id EXECUTOR_PROVIDER_ID; the model table follows provider.models'
 * modelId order (both personalModelIds and modelOrder are needed: the CLI builds the table from the
 * former and sorts by the latter). modelConfigRules.providerModelRules carries per-model
 * contextWindow / maxOutputTokens / reasoning levels (buildProviderModelRules) so the app does not
 * invent limits for custom models; manualProviderModelRules stays empty.
 * No builtin template is borrowed (the templateId approach): template ids and model tables are
 * CDN-refreshable, so writing everything ourselves is the most stable.
 * Throws ExecutorError(1) when the provider has no plaintext apiKey: a provider without a key can
 * create a session but cannot run turns.
 */
export function buildPersonalProviderConfig(provider) {
  const apiKey = provider?.apiKey?.value;
  if (!apiKey) {
    throw new ExecutorError(
      `config.json provider ${provider?.providerId ?? '(missing providerId)'} has no plaintext apiKey; cannot build the personal provider file for zcode.`
        + ' Make sure the ZCode App is logged in with an API-key coding plan, or pick another provider',
      1,
    );
  }
  const modelIds = (provider.models ?? []).map((m) => m.modelId);
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: EXECUTOR_PROVIDER_ID,
            providerName: EXECUTOR_PROVIDER_ID,
            config: {
              group: 'standard-personal',
              access: { type: 'api-key', apiKey },
              api: { type: provider.apiFormat, baseUrl: provider.baseURL },
              personalModelIds: modelIds,
              modelOrder: modelIds,
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: buildProviderModelRules(provider.models),
        manualProviderModelRules: [],
      },
    },
  };
}

/**
 * Write buildPersonalProviderConfig's result to a temporary file, returning { path, dispose }.
 * Directory os.tmpdir()/zcode-executor-provider-XXXX (mkdtemp, 0700), file provider.json 0600;
 * dispose synchronously removes the whole directory and is safe to call repeatedly (wind-down may
 * arrive from several paths).
 * The key lands in this one file only (D14); callers must dispose in the child process's finally.
 */
export function writePersonalProviderFile(provider) {
  const content = JSON.stringify(buildPersonalProviderConfig(provider)); // compute first: a missing key throws before leaving an empty dir
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zcode-executor-provider-'));
  const file = path.join(dir, 'provider.json');
  writeFileSync(file, content, { mode: 0o600 });
  return {
    path: file,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Pure function: provider + modelId + thinking level → the shape shared by session/create's model
 * and workspace/generateText's selection {providerId: EXECUTOR_PROVIDER_ID, modelId,
 * options?: {reasoningLevel}} (verified.md "3.12.2 direct probe measurements" table rows 3-4,
 * 2026-09-18). An empty reasoningLevel omits options — but the GLM 5.3 series gets create rejected
 * with "Reasoning level is required" when it is missing, so callers must guarantee a level.
 * Throws ExecutorError(2) when modelId is not in provider.models.
 */
export function buildModelSelection(provider, modelId, reasoningLevel) {
  const models = provider?.models ?? [];
  if (!models.some((m) => m.modelId === modelId)) {
    const known = models.map((m) => m.modelId).join(', ') || '(none)';
    throw new ExecutorError(`provider ${provider?.providerId ?? '(missing providerId)'} has no model ${modelId}. Available: ${known}`, 2);
  }
  const selection = { providerId: EXECUTOR_PROVIDER_ID, modelId };
  if (reasoningLevel) selection.options = { reasoningLevel };
  return selection;
}

/**
 * Pure function: assembling account-based provider elements (decisions D19). For each tier present
 * in keys.plans (individual/team), find in the builtin provider file's providerRules the entry with
 * providerId === `account:${family}-<tier>-coding-plan`, attach the baseUrl, model table and that
 * tier's key, and assemble an element shaped like the legacy ones:
 * apiFormat = config.api.type, baseURL = config.api.baseUrl, label = providerName,
 * models from builtinModelIds + modelConfigRules.modelRules (regex matches modelId
 * case-insensitively; later matches override earlier ones with a shallow merge of properties /
 * optionSpecs), reasoning.levels from reasoningLevel.values, defaultLevel = high when values has
 * high, otherwise the last value.
 * When the builtin file has no entry for that provider or builtinModelIds is empty → skip and
 * collect the reason into warnings (the backend schema requires at least one model per provider).
 * Returns { providers, warnings }.
 */
export function buildAccountProviders(builtinConfig, keys) {
  const providers = [];
  const warnings = [];
  const rules = builtinConfig?.config?.providerConfigRules?.providerRules ?? [];
  const modelRules = builtinConfig?.config?.modelConfigRules?.modelRules ?? [];
  for (const plan of ['individual', 'team']) {
    const apiKey = keys?.plans?.[plan];
    if (!apiKey) continue;
    const providerId = `account:${keys.family}-${plan}-coding-plan`;
    const rule = rules.find((r) => r?.providerId === providerId);
    if (!rule) {
      warnings.push(`the builtin provider file has no entry for ${providerId}; this account provider tier is skipped (stale App version or changed directory layout?)`);
      continue;
    }
    const modelIds = rule.config?.builtinModelIds ?? [];
    if (modelIds.length === 0) {
      warnings.push(`the builtin provider file has empty builtinModelIds for ${providerId}; this account provider tier is skipped`);
      continue;
    }
    const el = {
      providerId,
      apiFormat: rule.config?.api?.type,
      baseURL: rule.config?.api?.baseUrl,
      label: rule.providerName ?? providerId,
      models: modelIds.map((modelId) => buildAccountModelElement(modelId, modelRules)),
      apiKey: { source: 'inline', value: apiKey },
    };
    for (const k of Object.keys(el)) {
      if (el[k] === undefined) delete el[k];
    }
    providers.push(el);
  }
  return { providers, warnings };
}

/**
 * The builtin file's modelRules → a single account-based provider model element. 2026-09-21,
 * checked against ZCode source 3.14.0: modelMatch matches modelId case-insensitively (the rule
 * writes glm-5\.3 while the modelId is GLM-5.3); with several matches, later ones override earlier
 * ones (shallow merge of properties / optionSpecs); contextWindow lives in properties,
 * maxOutputTokens in optionSpecs.maxOutputTokens.max, thinking levels in
 * optionSpecs.reasoningLevel.values.
 * Exported for the off-peak self-check (lib/offpeak-check.mjs) to compute the legal thinking levels
 * of off-peak models — this rule set exists only here.
 */
export function buildAccountModelElement(modelId, modelRules) {
  const el = { modelId };
  let properties = {};
  let optionSpecs = {};
  for (const rule of modelRules) {
    if (typeof rule?.modelMatch !== 'string') continue;
    let re;
    try {
      re = new RegExp(rule.modelMatch, 'i');
    } catch {
      continue; // a broken regex in the builtin file is the App's data problem; skip the rule without letting the whole source collapse
    }
    if (!re.test(modelId)) continue;
    properties = { ...properties, ...rule.config?.properties };
    optionSpecs = { ...optionSpecs, ...rule.config?.optionSpecs };
  }
  if (properties.contextWindow !== undefined) el.contextWindow = properties.contextWindow;
  if (optionSpecs.maxOutputTokens?.max !== undefined) el.maxOutputTokens = optionSpecs.maxOutputTokens.max;
  const values = optionSpecs.reasoningLevel?.values;
  if (Array.isArray(values) && values.length > 0) {
    el.reasoning = {
      enabled: true,
      levels: values.map((v) => ({ value: v, label: v })),
      defaultLevel: values.includes('high') ? 'high' : values[values.length - 1],
    };
  }
  return el;
}

/**
 * Read both sources and merge the provider table (decisions D19). The account-based source
 * (credentials.json + builtin provider file) comes first, legacy (config.json) second. A missing or
 * failing source does not throw; it is recorded in warnings (e.g. "credentials.json does not
 * exist"). Only when both sources together yield zero providers does it throw ExecutorError(1),
 * with both sources' reasons in the message (sources attached to details for doctor's layout).
 * Returns { providers, warnings, sources }, where each source carries
 * { ok, providerCount, error }; the account source additionally has missing (not logged in) /
 * family / plans for doctor's status line.
 * credentialsPath / builtinConfigPath / env are injectable; with builtinConfigPath omitted the
 * builtin file is located from env (ZCODE_BUILTIN_PROVIDER_CONFIG_FILE wins when set, without
 * looking for zcode.cjs; only when unset is it derived from zcode.cjs's location — env is the only
 * source, missing variables are not backfilled from process.env); credentialsPath defaults to
 * lib/credentials.mjs's default path.
 */
export function readProviderRegistry(configPath = DEFAULT_CONFIG_PATH, { credentialsPath, builtinConfigPath, env = process.env } = {}) {
  if (!path.isAbsolute(configPath)) {
    configPath = path.resolve(process.cwd(), configPath);
  }
  const warnings = [];
  // Account-based source: first check whether credentials.json exists (absent = not logged in, no
  // need to even read the builtin file), then decrypt keys and assemble elements
  const account = { ok: false, providerCount: 0, error: null, missing: false, family: null, plans: [] };
  let accountProviders = [];
  const credPath = credentialsPath ?? defaultCredentialsPath(env);
  const keys = readCodingPlanKeys({ credentialsPath: credPath, env });
  if (keys === null) {
    account.missing = true;
    account.error = `credentials.json does not exist: ${credPath}`;
    warnings.push(`account source skipped (not logged in): ${account.error}. To use account-based coding plans, log in in the ZCode App first`);
  } else if (keys.error) {
    account.error = keys.error;
    warnings.push(`account source unavailable: ${keys.error}`);
  } else {
    let builtinError = null;
    let builtinConfig = null;
    let builtinPath = builtinConfigPath;
    if (builtinPath === undefined) {
      // The injected env is the only source, not backfilled from process.env; pass '' to bypass the
      // locator's destructuring defaults. When the env var names the builtin file we don't look for
      // zcode.cjs (CI without the App installed only has this path); only when both variables are
      // absent do we derive from zcode.cjs's location
      const builtinFile = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || '';
      try {
        builtinPath = builtinFile
          ? builtinProviderConfigPath(null, { builtinFile, env })
          : builtinProviderConfigPath(findZcode({ zcodeBin: env.ZCODE_BIN || '' }), { builtinFile: '', env });
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        builtinError = err.message;
      }
    }
    if (builtinError === null) {
      try {
        builtinConfig = JSON.parse(readFileSync(builtinPath, 'utf8'));
      } catch (err) {
        builtinError = `the builtin provider file cannot be read or is not valid JSON: ${builtinPath}: ${err.message}`;
      }
    }
    if (builtinError !== null) {
      account.error = builtinError;
      warnings.push(`account source unavailable: ${builtinError}`);
    } else {
      const built = buildAccountProviders(builtinConfig, keys);
      accountProviders = built.providers;
      warnings.push(...built.warnings);
      account.ok = true;
      account.providerCount = built.providers.length;
      account.family = keys.family;
      account.plans = Object.keys(keys.plans); // tier names only; key values never leave this module's warnings/sources
    }
  }
  // Legacy source: the original logic unchanged, but throws become warnings (when the other source
  // works, it should not be blocked by this one)
  const legacy = { ok: false, providerCount: 0, error: null };
  let legacyProviders = [];
  try {
    const raw = readFileSync(configPath, 'utf8');
    let config;
    try {
      config = JSON.parse(raw);
    } catch {
      throw new ExecutorError(`the zcode config is not valid JSON: ${configPath}. The App may be rewriting it right now; retry later`, 1);
    }
    legacyProviders = buildRegistry(config).providers;
    legacy.ok = true;
    legacy.providerCount = legacyProviders.length;
  } catch (err) {
    if (!(err instanceof ExecutorError)) {
      legacy.error = err?.code === 'ENOENT'
        ? `zcode config not found: ${configPath}. Make sure the ZCode App is installed and has been logged in`
        : `cannot read the zcode config ${configPath}: ${err.message}`;
    } else {
      legacy.error = err.message;
    }
    warnings.push(`legacy config.json source unavailable: ${legacy.error}`);
  }
  const providers = [...accountProviders, ...legacyProviders];
  if (providers.length === 0) {
    throw new ExecutorError(
      `The provider table is empty: neither source produced a provider — account source (${account.error ?? 'no matching provider entry'});`
        + ` legacy config.json (${legacy.error ?? 'no usable provider (empty models or enabled:false are filtered out)'}).`
        + ' Make sure the ZCode App is logged in to an account-based coding plan, or that config.json has a usable provider',
      1,
      { sources: { account, legacy } },
    );
  }
  return { providers, warnings, sources: { account, legacy } };
}
