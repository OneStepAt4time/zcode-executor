// scripts/control/doctor.mjs — the doctor subcommand implementation (ZCE-4).
// Environment and version threshold self-check: performs a real handshake and built-in provider self-check via
// bin/zcode-executor doctor (zero token, no session/send), then reuses probe-credentials-core to check that the
// 4 credentials keys are readable.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './lib.mjs';
import { probeCredentials } from './probe-credentials-core.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'zcode-executor');

export async function doctor() {
  const steps = [];
  // ① Environment self-check: bin doctor (internally covers locating zcode.cjs + the built-in provider + provider origin + a real deferred handshake)
  const r = await runProcess(process.execPath, [bin, 'doctor'], { timeoutMs: 120_000 });
  const envOk = r.code === 0;
  steps.push({
    step: 'env-doctor',
    ok: envOk,
    detail: r.stdout.trim().split('\n').slice(0, 20),
    stderrTail: r.stderr.trim().split('\n').slice(-5),
    ...(envOk ? {} : { next: 'Fix the environment against the failing lines above (install/upgrade the ZCode App if zcode.cjs is missing; check ~/.zcode/v2 config if the provider table is empty), then rerun doctor' }),
  });
  // ② Credentials: readability of the 4 keys (reuses the read-only probe-credentials-core directly; supports enc:v2:os / enc:v2:env / enc:v1)
  const credDetail = probeCredentials();
  const credOk = credDetail.ok === true;
  steps.push({
    step: 'credentials-keys',
    ok: credOk,
    severity: 'warning', // missing keys only warn, never fail: an account-type environment without coding-plan is legitimate
    detail: credDetail,
    ...(credOk ? {} : { next: 'The credentials coding-plan keys are missing or undecryptable — to use the account-type source, log in to / restore the local ZCode App first; ignore this warning if you do not use the account-type source' }),
  });
  const ok = steps.every((s) => s.ok || s.severity === 'warning');
  const human = [
    `doctor ${ok ? 'passed' : 'failed'} (${steps.filter((s) => s.ok).length}/${steps.length} steps)`,
    ...steps.map((s) => `  ${s.ok ? '✓' : '✗'} ${s.step}${s.ok ? '' : ` -- ${s.next ?? ''}`}`),
  ].join('\n');
  return { ok, human, steps, next: ok ? 'Environment usable: you can run zero-token --json to verify the zero-credit protocol path' : 'Fix per the guidance on the failing lines first, then rerun doctor --json' };
}
