#!/usr/bin/env node
// Controllable stub for `zcode-executor watch --json` (used by watch-process.test.mjs): argv
// accepts `watch --json` per the real protocol (ignored as-is); behavior is driven by env vars —
//   STUB_PLAN  Path to a JSON plan file. Plans come in two shapes:
//              a steps array (every run performs it) or { runs: [steps array, …] } (run n uses
//              the nth; runs beyond that reuse the last one). Steps: { line: object or JSON string }
//              (emit one NDJSON line), { raw: text } (emit one line verbatim, not guaranteed
//              to be JSON), { halfLine: object or text, splitAt?: bytes }
//              (split one line into two UTF-8 byte halves written in two writes, testing decode
//              boundaries across chunks), { delayMs: n } (wait), { stderr: text }
//              (write stderr), { exitCode: n } (exit);
//              after the steps run out it hangs without exiting (like the real long-lived
//              watch), until SIGTERM/SIGINT.
//   STUB_RUN_FILE   Appends a "1" line at the start of each run — tests use it to count
//              how many times the process was started.
//   STUB_EXIT_FILE  On SIGTERM/SIGINT writes a "bye" line — tests use it to confirm the
//              process really died.
// Without STUB_PLAN it performs the minimal real-machine first run: hello → session → synced,
// then stays resident.
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';

// The run number is counted by the run marker file itself: the number of lines already present before appending is this run's index (0-based), nothing passed in from outside
const runIndex = (() => {
  const file = process.env.STUB_RUN_FILE;
  if (!file) return 0;
  let before = 0;
  try { before = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length; } catch {}
  try { appendFileSync(file, '1\n'); } catch {}
  return before;
})();

const plan = (() => {
  try {
    const raw = JSON.parse(readFileSync(process.env.STUB_PLAN, 'utf8'));
    return Array.isArray(raw) ? { runs: [raw] } : raw;
  } catch {
    return { runs: [[{ line: { type: 'hello', repo: null } }, { line: { type: 'session', session: { id: 'stub_00000001', phase: 'idle' } } }, { line: { type: 'synced' } }]] };
  }
})();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function perform(steps) {
  for (const step of steps) {
    if (step.line !== undefined) {
      process.stdout.write(`${typeof step.line === 'string' ? step.line : JSON.stringify(step.line)}\n`);
    } else if (step.halfLine !== undefined) {
      const text = `${typeof step.halfLine === 'string' ? step.halfLine : JSON.stringify(step.halfLine)}\n`;
      const buf = Buffer.from(text, 'utf8');
      const at = Math.min(step.splitAt ?? Math.floor(buf.length / 2), buf.length - 1);
      process.stdout.write(buf.subarray(0, at));
      await sleep(10); // separate the two writes so the parent gets two distinct data events
      process.stdout.write(buf.subarray(at));
    } else if (step.raw !== undefined) {
      process.stdout.write(`${step.raw}\n`);
    } else if (step.stderr !== undefined) {
      process.stderr.write(`${step.stderr}\n`);
    } else if (step.delayMs !== undefined) {
      await sleep(step.delayMs);
    } else if (step.exitCode !== undefined) {
      process.exit(step.exitCode);
    }
  }
}

void perform(plan.runs[Math.min(runIndex, plan.runs.length - 1)] ?? []);

const die = () => {
  if (process.env.STUB_EXIT_FILE) {
    try { appendFileSync(process.env.STUB_EXIT_FILE, 'bye\n'); } catch {}
  }
  process.exit(0);
};
process.on('SIGTERM', die);
process.on('SIGINT', die);
process.stdout.on('error', (err) => { if (err?.code === 'EPIPE') process.exit(0); else throw err; });
