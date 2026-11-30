// scripts/control/probe-credentials-core.mjs — the read-only credentials key probe core (ZCE-4).
// Reuses lib/credentials.mjs (supports enc:v2:os / enc:v2:env / enc:v1 / zai user_id),
// only doing readFileSync-based key listing and encryption-shape classification (enc:v2 / enc:v1 / plaintext).
// Never prints or returns any plaintext credential values or decrypted API keys.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { defaultCredentialsPath, readCodingPlanKeys } from '../../lib/credentials.mjs';

function classifyEncryptionTag(value) {
  if (typeof value !== 'string') return 'non-string';
  if (value.startsWith('enc:v2:')) return 'enc:v2';
  if (value.startsWith('enc:v1:')) return 'enc:v1';
  if (value.startsWith('enc:')) return 'enc:unknown';
  return 'plaintext';
}

/**
 * Read-only probe of credentials.json and the coding-plan 4 keys' readability.
 * Returns { path, keys, family, plans, checks, ok, error?, kind? }, never containing any key plaintext.
 */
export function probeCredentials({ credentialsPath, env = process.env, osSecret, key, platform } = {}) {
  const credPath = credentialsPath ?? defaultCredentialsPath(env);
  let raw;
  try {
    raw = readFileSync(credPath, 'utf8');
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    return {
      path: credPath,
      keys: [],
      family: null,
      plans: [],
      checks: [],
      ok: false,
      error: missing ? `credentials.json does not exist: ${credPath}` : `Cannot read the credentials file: ${err.message}`,
      kind: missing ? 'not-applicable' : 'unavailable',
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return {
      path: credPath,
      keys: [],
      family: null,
      plans: [],
      checks: [],
      ok: false,
      error: `credentials.json is not valid JSON: ${credPath}`,
      kind: 'changed',
    };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return {
      path: credPath,
      keys: [],
      family: null,
      plans: [],
      checks: [],
      ok: false,
      error: 'credentials.json has the wrong shape: expected a flat object of { "<key>": "<value>" }',
      kind: 'changed',
    };
  }

  const keys = Object.keys(data).map((k) => {
    const tag = classifyEncryptionTag(data[k]);
    return { key: k, tag, encrypted: tag.startsWith('enc:') };
  });

  const res = readCodingPlanKeys({ credentialsPath: credPath, env, osSecret, key, platform });
  if (res === null) {
    return {
      path: credPath,
      keys,
      family: null,
      plans: [],
      checks: [],
      ok: false,
      error: `credentials.json does not exist: ${credPath}`,
      kind: 'not-applicable',
    };
  }
  if (res.error) {
    return {
      path: credPath,
      keys,
      family: null,
      plans: [],
      checks: [],
      ok: false,
      error: res.error,
      kind: res.kind ?? 'changed',
    };
  }

  // plans keeps only plan names ('individual' / 'team'), never key values or anything sensitive beyond existence
  const plans = Object.keys(res.plans ?? {});
  const checks = [
    { label: 'active_provider', key: 'oauth:active_provider', present: true, ok: true, value: res.family },
    { label: 'user_info', key: `oauth:${res.family}:user_info`, present: true, ok: true, hasId: true },
    ...(['individual', 'team'].map((plan) => {
      const k = `account-provider:coding-plan:account:${res.family}-${plan}-coding-plan:account:${encodeURIComponent(res.accountId)}:api-key`;
      const present = Object.prototype.hasOwnProperty.call(res.plans ?? {}, plan);
      return { label: `${plan}-coding-plan api-key`, key: k, present, ok: present };
    })),
  ];

  const ok = plans.length > 0;
  return {
    path: credPath,
    keys,
    family: res.family,
    plans,
    checks,
    ok,
    ...(ok ? {} : { error: 'No usable coding-plan api-key found in credentials.json', kind: 'not-applicable' }),
  };
}

export function formatProbeCredentialsHuman(result) {
  const lines = [`Credentials file: ${result.path}`];
  if (result.keys.length > 0) {
    lines.push(`Key names (${result.keys.length} keys; listing names and encryption tags only):`);
    for (const k of result.keys) {
      lines.push(`  ${k.key}  [${k.tag}]`);
    }
  }
  if (result.family) lines.push(`active_provider: ${result.family}`);
  if (result.plans.length > 0) lines.push(`coding-plan tiers: ${result.plans.join(', ')}`);
  lines.push(result.ok ? 'Verdict: local credentials decrypt fine; the account-type coding plan is usable.' : `Verdict: ${result.error ?? 'credentials unusable'}`);
  return lines.join('\n');
}
