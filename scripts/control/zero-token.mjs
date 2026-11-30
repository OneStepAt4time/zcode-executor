// scripts/control/zero-token.mjs — the zero-token subcommand implementation (ZCE-4, hardened in R1-7).
// Zero-credit protocol path: handshake + create(deferred + immediate) + list contract + close.
// Reuses probe-core's line-by-line JSON protocol — runs it as a subprocess, parses line by line, and aggregates a verdict.
// probe-core itself never sends session/send (RULES: probes are zero-token), so this is zero-credit too.
//
// R1-7 hardening (reviewer's ruling): ① a non-zero subprocess exit code means failure (previously ignored, so a probe
// dying midway still reported green); ② the spec-required deferred success chain must all be there:
// create-deferred ok + not present in the list + close succeeded;
// ③ the immediate chain's list contract is asserted separately: list-contains-created must be ok — a mere successful
// list does not count.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Which probe steps must be ok:true for the zero-credit path to count as working; dispose must be ok (zero key residue red-line)
const REQUIRED_OK = [
  'pickProvider', 'writePersonalProviderFile', 'spawn',
  'create-deferred', 'list-excludes-deferred', 'close-deferred', // the deferred spec chain (R1-7②)
  'create', 'list', 'list-contains-created', 'close', 'dispose', // the immediate chain + list contract (R1-7③)
];
const EXPECTED_GONE = ['updateProviderRegistry-gone', 'create-runtimeModel-gone'];

export async function zeroToken() {
  const r = await runProcess(process.execPath, [path.join(root, 'scripts', 'control', 'probe-core.mjs')], { timeoutMs: 240_000 });
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      steps.push({ step: 'unparsed', raw: line.slice(0, 200), ok: false });
    }
  }
  // R1-7①: a non-zero exit code of the subprocess itself = the probe did not finish (crash/early exit); always a failure
  if (r.code !== 0) {
    return {
      ok: false,
      human: `zero-token failed: the probe subprocess exited with code ${r.code}${r.timedOut ? ' (killed after timeout)' : ''}`,
      steps,
      error: r.stderr.slice(-400),
      exitCode: r.code,
      next: 'Run doctor --json first to fix the environment (most likely a zcode.cjs location or provider table problem), then retry zero-token',
    };
  }
  if (steps.length === 0) {
    return {
      ok: false,
      human: 'zero-token failed: the probe did not output a single line',
      steps: [],
      error: r.stderr.slice(-400),
      next: 'Run doctor --json first to fix the environment (most likely a zcode.cjs location or provider table problem), then retry zero-token',
    };
  }
  const byStep = Object.fromEntries(steps.filter((s) => s.step).map((s) => [s.step, s]));
  const failures = [];
  for (const name of REQUIRED_OK) {
    const s = byStep[name];
    if (!s || s.ok !== true) {
      // The immediate create gets one legitimate retry (when toolDenylist is not accepted): create failing but the retry succeeding also passes
      if (name === 'create' && byStep['create-retry-without-denylist']?.ok === true) continue;
      failures.push({ step: name, detail: s ?? 'never executed' });
    }
  }
  for (const name of EXPECTED_GONE) {
    const s = byStep[name];
    if (s && s.ok !== true) {
      failures.push({ step: name, detail: s, note: 'a method/field removed in 3.12 is still there — the protocol may have rolled back or the environment version is wrong' });
    }
  }
  const ok = failures.length === 0;
  const human = [
    `zero-token ${ok ? 'passed' : 'failed'} (${steps.length} probe steps, including the deferred spec chain)`,
    ...steps.map((s) => `  ${s.ok === true ? '✓' : s.ok === false ? '✗' : '·'} ${s.step}`),
    ...(ok ? [] : ['', 'Failure details:', ...failures.map((f) => `  ${f.step}: ${JSON.stringify(f.detail).slice(0, 200)}`)]),
  ].join('\n');
  return {
    ok,
    human,
    steps,
    failures,
    next: ok
      ? 'The zero-credit protocol chain is healthy (both deferred and immediate chains) — you can run mock-matrix --json to verify behavior playbooks, or orphan-check --json to scan for leftovers'
      : 'The zero-credit chain is broken — run doctor --json first to fix the environment; if pickProvider/spawn fail it is usually a credentials or app version problem (the real error code is in err.details.code, see references/features/05)',
  };
}
