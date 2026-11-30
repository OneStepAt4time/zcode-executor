// scripts/control/flake-swarm.mjs — the flake-swarm subcommand implementation (ZCE-4).
// Concurrently repeats a stress subset to verify that the queue lock, stdio buffering, and temp directory cleanup
// have no races under high pressure.
// The stress subset (the test files owning locks/queues/cancellation/turn orchestration) is fixed to:
//   run / cli / offpeak-cancel / pending / proof — running the full 876-assertion suite N times would be too
//   costly, and this subset already covers every concurrency-sensitive surface. --runs N --concurrency C, default 30/4.
// Verdict: every round must have pass>0, fail=0, and exit 0; a repeatable failure within a concurrent group is a
// confirmed flake, and the stderr/stdout tails of failed rounds are carried back in the report (wayfinding: how to
// reproduce each failure individually).
import { runNodeTest, UsageError } from './lib.mjs';

const STRESS_FILES = [
  'test/run.test.mjs',
  'test/cli.test.mjs',
  'test/offpeak-cancel.test.mjs',
  'test/pending.test.mjs',
  'test/proof.test.mjs',
];

export async function flakeSwarm({ runs = 30, concurrency = 4 }) {
  // R1-7: both parameters must be positive integers — non-numeric/zero/negative is rejected outright (previously a NaN run could idle through and still report green)
  if (!Number.isInteger(runs) || runs < 1) {
    throw new UsageError(`--runs must be a positive integer, got: ${runs}. Example usage: --runs 20`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new UsageError(`--concurrency must be an integer in 1..32, got: ${concurrency}. Example usage: --concurrency 4`);
  }
  const results = [];
  const lanes = Array.from({ length: concurrency }, () => []);
  for (let i = 0; i < runs; i += 1) lanes[i % concurrency].push(i);
  const startedAt = Date.now();
  await Promise.all(lanes.map(async (lane) => {
    for (const iter of lane) {
      const r = await runNodeTest(STRESS_FILES, { timeoutMs: 600_000 });
      results[iter] = {
        iter,
        code: r.code,
        pass: r.pass,
        fail: r.fail,
        tests: r.tests,
        timedOut: r.timedOut,
        stderrTail: r.stderr.slice(-300),
        stdoutTail: r.stdout.slice(-300),
      };
    }
  }));
  const durationMs = Date.now() - startedAt;
  const failures = results.filter((r) => r && (r.code !== 0 || (r.fail ?? 1) !== 0 || r.timedOut));
  // R1-7: a round with zero cases does not count as success (ran empty is not green); completed rounds must equal requested rounds
  const emptyRuns = results.filter((r) => r && !failures.includes(r) && (r.pass ?? 0) === 0);
  const ok = results.every(Boolean) && results.length === runs && failures.length === 0 && emptyRuns.length === 0;
  const totalPass = results.reduce((a, r) => a + (r?.pass ?? 0), 0);
  const human = [
    `flake-swarm ${ok ? 'passed' : 'instability found'}: ${runs} rounds × concurrency ${concurrency}, ${totalPass} assertions passed in total, ${failures.length} rounds failed${emptyRuns.length > 0 ? `, ${emptyRuns.length} rounds ran empty` : ''}, took ${Math.round(durationMs / 1000)}s`,
    ...failures.slice(0, 5).map((f) => `  ✗ round ${f.iter}: code=${f.code} fail=${f.fail}${f.timedOut ? ' (killed after timeout)' : ''}`),
    ...emptyRuns.slice(0, 5).map((e) => `  ✗ round ${e.iter}: 0 cases passed (ran empty)`),
  ].join('\n');
  return {
    ok,
    human,
    runs,
    concurrency,
    durationMs,
    totalPass,
    failedRuns: failures.map((f) => ({ iter: f.iter, code: f.code, fail: f.fail, timedOut: f.timedOut, stderrTail: f.stderrTail, stdoutTail: f.stdoutTail })),
    emptyRuns: emptyRuns.map((e) => ({ iter: e.iter, code: e.code, pass: e.pass, tests: e.tests })),
    next: ok
      ? 'No races under high pressure — queue lock/buffer/cleanup behavior is stable'
      : `Reproduce the failed rounds individually: node --test ${STRESS_FILES.join(' ')}; the same spot failing two rounds in a row is most likely a real bug rather than a flake — follow the pstack loss-cutting guideline and write a minimal repro first`,
  };
}
