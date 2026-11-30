// scripts/control/mock-matrix.mjs — the mock-matrix subcommand implementation (ZCE-4).
// Runs the full mock playbook matrix: normal round / approval release / approval hold / steer injection / cancel
// fast-stop / credential decryption.
// Implementation strategy: the source of truth for the playbooks lives in test/ (mock-appserver.mjs plus the test
// files); this drives node --test --test-name-pattern with a fixed "scenario → files + test-name regex" mapping and
// collects pass/fail per scenario. The mapping is hard-coded and validated with "every scenario must run at least
// 1 test" — an empty match caused by name drift counts as a failure instead of passing silently.
import { runNodeTest } from './lib.mjs';

// Scenario mapping: the regexes anchor on concrete test-name keywords (kept in English — they match the test/
// suite's names) to avoid accidentally hitting too many unrelated cases (but not so precise that a small rewording breaks them)
export const MATRIX = [
  {
    scenario: 'normal-round',
    label: 'normal round',
    files: ['test/run.test.mjs'],
    pattern: 'completed path end to end',
  },
  {
    scenario: 'approve-release',
    label: 'approval release',
    files: ['test/run.test.mjs'],
    pattern: 'pending approval.*answer.*continues to done',
  },
  {
    scenario: 'approve-blocked',
    label: 'approval hold',
    files: ['test/run.test.mjs'],
    pattern: 'already-pending session',
  },
  {
    scenario: 'steer-injection',
    label: 'steer injection',
    files: ['test/run.test.mjs'],
    pattern: 'mid-turn steer succeeds',
  },
  {
    scenario: 'cancel-fast',
    label: 'cancel fast-stop',
    files: ['test/run.test.mjs'],
    pattern: 'cancel teardown',
  },
  {
    scenario: 'credential-decrypt',
    label: 'credential decryption',
    files: ['test/credentials.test.mjs'],
    pattern: 'roundtrip',
  },
];

export async function mockMatrix({ json }) {
  const results = [];
  for (const item of MATRIX) {
    const r = await runNodeTest(item.files, { namePattern: item.pattern, timeoutMs: 300_000 });
    // R1-7: named cases must really have run — a file-level ✔ (Node still counts a pass on zero matches) does not count
    const ran = (r.namedPasses ?? []).length > 0;
    const ok = ran && r.code === 0 && (r.fail ?? 1) === 0;
    results.push({
      scenario: item.scenario,
      label: item.label,
      ok,
      tests: r.tests,
      pass: r.pass,
      fail: r.fail,
      namedPasses: r.namedPasses,
      durationMs: undefined,
      ...(ok ? {} : {
        next: ran
          ? `Scenario "${item.label}" has failing cases — reproduce alone with: node --test --test-name-pattern="${item.pattern}" ${item.files.join(' ')}`
          : `Scenario "${item.label}" matched no test at all — the test names may have drifted; update the MATRIX mapping in scripts/control/mock-matrix.mjs first (pattern: "${item.pattern}")`,
      }),
    });
  }
  const ok = results.every((r) => r.ok);
  const human = [
    `mock-matrix ${ok ? 'passed' : 'failed'} (${results.filter((r) => r.ok).length}/${results.length} scenarios)`,
    ...results.map((r) => `  ${r.ok ? '✓' : '✗'} ${r.scenario} (${r.label}) pass=${r.pass ?? '?'} fail=${r.fail ?? '?'}`),
  ].join('\n');
  return {
    ok,
    human,
    results,
    next: ok ? 'All six mock playbooks green — no regression at the behavior layer' : 'Reproduce individually per the failing scenario\'s next guidance; do not dispatch live-device tasks before the whole matrix is green',
  };
}
