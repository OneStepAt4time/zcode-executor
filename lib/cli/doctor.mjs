// lib/cli/doctor.mjs — the doctor subcommand (shell layer): a three-step zero-token self-check that
// only orchestrates lib calls and their layout.
// ① zcode.cjs findable and the builtin provider file next to it findable (the 3.12+ criterion:
//   `--version` prints 0.16.5 on both 3.11 and 3.12 and cannot tell them apart, verified.md
//   "3.12.2 direct probe measurements", 2026-09-18); ② each provider source's own state
//   (one line for account-based credentials.json and one for legacy config.json, plus a line for the
//   picked provider; only whether the key is present is reported, never its content — which doubles
//   as the "the App stopped writing config.json one day" early warning);
//   ③ one real handshake (create deferred + close) and the tier assignment; ④ looks only at the
//   plugin config and reports the newly started runner's model-review/fast-screen choice, without
//   calling Jev; ⑤ the off-peak internal API self-check (SPEC-offpeak F, lib/offpeak-check.mjs):
//   exit code 1 on changed, and the other three states do not alter the ①–③ verdict. `doctor
//   --offpeak` runs only ⑤.
// Does not import the protocol layer; zcode interactions go through lib/models's zcodeInfo /
// resolveModels / loadZcodeConfig / pickProvider, the off-peak self-check through lib/offpeak-check's
// runOffPeakCheck.
import { loadConfig } from '../config.mjs';
import { loadZcodeConfig, pickProvider, resolveModels, zcodeInfo } from '../models.mjs';
import { OFFPEAK_VERIFIED_APP, runOffPeakCheck } from '../offpeak-check.mjs';
import { parseFlags, sayConfigWarnings, slimModel } from './common.mjs';

const LAYER_NAMES = { credentials: 'credentials', builtin: 'builtin entry', server: 'server contract', chain: 'full chain' };

// ⑤' human-readable line: one wording per state
function offPeakLine(r) {
  if (r.state === 'ok') return 'doctor ⑤ off-peak: ok';
  if (r.state === 'changed') {
    return `doctor ⑤ off-peak: API changed (${LAYER_NAMES[r.layer]}: expected ${r.expected}, actual ${r.actual}${r.logid ? `, logid ${r.logid}` : ''})`;
  }
  if (r.state === 'unavailable') return `doctor ⑤ off-peak: temporarily unavailable (${r.reason})`;
  return `doctor ⑤ off-peak: not applicable (${r.reason})`;
}

// ⑤ the off-peak self-check: run it, print the version notice and warnings (stderr), print the verdict
// line (say), and return runOffPeakCheck's result.
// throwOnBadOrigin: with --offpeak a misconfigured off-peak service address errors out directly;
// without arguments it counts as "temporarily unavailable" and does not interrupt the whole output
async function offPeakStep(say, config, { throwOnBadOrigin }) {
  const r = await runOffPeakCheck({ config, throwOnBadOrigin });
  // When not applicable the off-peak path is unusable anyway, so the version notice would be noise
  if (r.state !== 'not-applicable' && r.appVersion !== OFFPEAK_VERIFIED_APP) {
    console.error(`doctor: the off-peak path was verified live only on App ${OFFPEAK_VERIFIED_APP} (current ${r.appVersion ?? 'unknown'})`);
  }
  if (r.state === 'unavailable') console.error('doctor: warning: the off-peak service or the self-check is temporarily unavailable; run zcode-executor doctor --offpeak again later');
  say(offPeakLine(r));
  return r;
}

// --json only adds fields, never removes (RULES §5): minVersion is kept with an explanatory value —
// the real gate is whether the builtin file exists
const MIN_VERSION_NOTE = 'App ≥ 3.12.2';

// ② the account-based line's layout: not logged in (credentials.json does not exist) / unavailable
// (reason) / logged in (family + which tiers' keys are present)
function accountLine(account) {
  if (account.missing) return 'doctor ② account coding plan: not logged in (credentials.json does not exist)';
  if (!account.ok) return `doctor ② account coding plan: unavailable (${account.error})`;
  const planState = (name, present) => `${name} key ${present ? 'present' : 'absent'}`;
  return `doctor ② account coding plan: logged in (${account.family}, `
    + `${planState('individual', account.plans.includes('individual'))}, ${planState('team', account.plans.includes('team'))})`;
}

// ② the legacy line reports the source itself only; apiKey is the picked provider's state and
// belongs to the "picked" line
function legacyLine(legacy) {
  if (!legacy.ok) return `doctor ② config.json: cannot be read (${legacy.error})`;
  return `doctor ② config.json: ${legacy.providerCount} usable providers (fallback source)`;
}

// ② the "picked" line: includes whether the picked provider has an apiKey (same convention as
// --json's apiKeyPresent)
function pickedLine(picked, apiKeyPresent) {
  if (!picked) return 'doctor ② picked (none)';
  return `doctor ② picked ${picked.providerId} (apiKey ${apiKeyPresent ? 'present' : 'absent'})`;
}

export async function run(argv) {
  const { json, offpeak } = parseFlags(argv, { boolean: ['--json', '--offpeak'] });
  if (offpeak) {
    await runOffPeakOnly(json);
    return;
  }
  const out = {
    ok: true,
    zcode: { ok: false, path: null, version: null, minVersion: MIN_VERSION_NOTE, builtinConfigPath: null, error: null },
    config: { ok: false, path: null, providerCount: null, apiKeyPresent: false, sources: null, error: null },
    handshake: { ok: false, skipped: false, providerId: null, tiers: { fast: null, strong: null }, warnings: [], error: null },
    review: { enabled: null, fastScreen: null, jevConfigured: null, pipeline: null },
  };
  const say = (line) => {
    if (!json) console.log(line);
  };
  // A broken plugin config must not keep ①② from reporting: the error is recorded against ③ (the
  // handshake depends on it) and the first two steps proceed as usual
  let config = null;
  let configError = null;
  try {
    config = loadConfig();
    sayConfigWarnings('doctor', config);
  } catch (err) {
    configError = err;
  }
  if (config !== null) {
    const enabled = config.review?.enabled !== false;
    const jevConfigured = config.review?.jev?.apiKey !== undefined;
    out.review = {
      enabled,
      fastScreen: enabled ? (jevConfigured ? 'jev' : 'zcode') : null,
      jevConfigured,
      pipeline: enabled ? [...(jevConfigured ? ['jev'] : []), 'zcode-fast', 'zcode-slow'] : [],
    };
  }

  // ① the zcode binary, its version, and the builtin provider file
  try {
    const info = zcodeInfo();
    const ok = info.builtinConfigPath !== null;
    out.zcode = { ok, path: info.path, version: info.version, minVersion: MIN_VERSION_NOTE, builtinConfigPath: info.builtinConfigPath, error: info.builtinConfigError };
    say(`doctor ① zcode: version ${info.version}, builtin provider file ${info.builtinConfigPath ?? 'not found'} (${info.path})`);
    if (!ok) console.error(`doctor: ${info.builtinConfigError}`);
  } catch (err) {
    out.zcode.error = err.message;
    say('doctor ① zcode: unavailable');
    console.error(`doctor: ${err.message}`);
  }

  // ② both provider sources (read-only); path resolution lives in lib/models's loadZcodeConfig.
  //    One account line + one legacy line + one picked line; the picked provider is chosen by the
  //    same rules as ③ (D6),
  //    and only key presence is reported, never content (RULES §8)
  let configPath = null;
  try {
    const { configPath: resolved, registry } = loadZcodeConfig();
    configPath = resolved;
    // pickProvider throws on an empty table; here an empty table still just reports the count and lets ③ report "the table is empty"
    const picked = registry.providers.length > 0 ? pickProvider(registry, { preferredProvider: config?.preferredProvider }) : null;
    out.config.ok = true;
    out.config.path = configPath;
    out.config.providerCount = registry.providers.length;
    out.config.apiKeyPresent = Boolean(picked?.apiKey?.value);
    out.config.sources = registry.sources;
    say(accountLine(registry.sources.account));
    say(legacyLine(registry.sources.legacy));
    say(pickedLine(picked, out.config.apiKeyPresent));
    if (picked && !out.config.apiKeyPresent) {
      console.error(`doctor: the picked provider ${picked.providerId} has no plaintext apiKey; the handshake and dispatches would both fail. Make sure the ZCode App is logged in with an account-based or API-key coding plan, or switch with preferredProvider`);
    }
  } catch (err) {
    out.config.error = err.message;
    // With both sources empty, readProviderRegistry attaches sources to details; the layout still splits into two lines
    const sources = err?.details?.sources;
    out.config.sources = sources ?? null;
    if (sources) {
      say(accountLine(sources.account));
      say(legacyLine(sources.legacy));
      say(pickedLine(null, false));
    } else {
      say('doctor ② account coding plan: unavailable');
      say('doctor ② config.json: cannot be read');
      say(pickedLine(null, false));
    }
    console.error(`doctor: ${err.message}`); // what to do appears only once, on stderr
  }

  // ③ a real handshake and the tier assignment; skipped when an earlier step failed (spawn is moot)
  if (out.zcode.ok && out.config.ok) {
    try {
      if (configError) throw configError;
      const resolved = await resolveModels({ config, configPath, handshake: true });
      for (const w of resolved.warnings) console.error(`doctor: warning: ${w}`);
      out.handshake.ok = true;
      out.handshake.providerId = resolved.provider.providerId;
      out.handshake.tiers = { fast: slimModel(resolved.fast), strong: slimModel(resolved.strong) };
      out.handshake.warnings = resolved.warnings;
      say(`doctor ③ handshake: picked ${resolved.provider.providerId}; fast=${resolved.fast?.ref.modelId ?? '(empty)'}, strong=${resolved.strong?.ref.modelId ?? '(empty)'}`);
    } catch (err) {
      out.handshake.error = err.message;
      say('doctor ③ handshake: failed');
      console.error(`doctor: ${err.message}`);
    }
  } else {
    out.handshake.skipped = true;
    say('doctor ③ handshake: skipped (an earlier step failed)');
  }

  if (configError === null) {
    if (!out.review.enabled) {
      say(`doctor ④ model review: disabled; Jev key ${out.review.jevConfigured ? 'configured but will not be used' : 'not configured'}`);
    } else {
      say(`doctor ④ model review: enabled, newly started runners will use ${out.review.jevConfigured ? 'Jev pre-screen → ' : ''}ZCode fast review → slow review`);
    }
  } else {
    say('doctor ④ model review: config unavailable');
  }

  out.offpeak = await offPeakStep(say, config, { throwOnBadOrigin: false });

  // ⑤ only "API changed" fails doctor; not-applicable and temporarily unavailable do not change the ①–③ verdict
  out.ok = Boolean(out.zcode.ok && out.config.ok && out.handshake.ok) && out.offpeak.state !== 'changed';
  if (json) console.log(JSON.stringify(out));
  if (!out.ok) process.exitCode = 1;
}

// doctor --offpeak: run only ⑤. A broken plugin config does not block (it only affects the normal
// provider preference); print the error on one line and keep going
async function runOffPeakOnly(json) {
  let config = null;
  try {
    config = loadConfig();
    sayConfigWarnings('doctor', config);
  } catch (err) {
    console.error(`doctor: ${err.message}`);
  }
  const result = await offPeakStep((line) => {
    if (!json) console.log(line);
  }, config, { throwOnBadOrigin: true });
  const ok = result.state !== 'changed';
  if (json) console.log(JSON.stringify({ ok, offpeak: result }));
  if (!ok) process.exitCode = 1;
}
