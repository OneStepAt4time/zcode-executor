// This file is responsible for: redacting secrets in text and structures (key-name replacement in
// redactSecrets, value-based replacement in scrubValues).
// Not responsible for: provider table construction and config reading (that's lib/providers.mjs's
// job). The two are separate because the protocol layer's stderr forwarding also needs scrubValues,
// and the protocol layer must not depend on the config layer (RULES §1).
// Depended on by: lib/appserver.mjs (stderr/non-JSON line forwarding), lib/providers.mjs (probe
// output), and the shell layer.
// Security boundary (RULES §6, §8): anything about to be printed, written to disk, or logged goes
// through here first — every secret gets replaced, none slip through.

// Redact on key-name hit (case-insensitive). Exact name match only; no substring matching.
const SECRET_KEY_NAMES = new Set(['apikey', 'token', 'secret']);

// Minimum length for value-based replacement. Very short strings ('x', 'abc') would shred normal
// output, so they are not treated as secrets.
// Exported as an entry check for callers that require secrets to be "scrubbed for sure"
// (lib/offpeak-provider.mjs)
export const MIN_SECRET_LENGTH = 8;

/**
 * Pure function: deep-copies and replaces the values of keys named apiKey / token / secret
 * (case-insensitive) with '<redacted>'. Anything that goes into stdout, logs, or JSON on disk
 * passes through here first.
 */
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_NAMES.has(k.toLowerCase()) ? '<redacted>' : redactSecrets(v);
    }
    return out;
  }
  return value;
}

/**
 * Pure function: value-based replacement — replaces every occurrence of each secret string in text
 * with '<redacted>' (redactSecrets only matches key names, so it cannot catch secret values in
 * error message bodies or stderr lines).
 * Secrets shorter than MIN_SECRET_LENGTH are ignored; uses split/join instead of a regex so regex
 * metacharacters inside a secret need no escaping.
 */
export function scrubValues(text, secrets) {
  let out = text;
  for (const secret of secrets ?? []) {
    if (secret && secret.length >= MIN_SECRET_LENGTH) out = out.split(secret).join('<redacted>');
  }
  return out;
}
