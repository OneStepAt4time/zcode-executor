import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseTapSummary, formatLine, totals } from '../scripts/run-tests.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run-tests.mjs');
const pexecFile = promisify(execFile);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Runs the runner as a subprocess and returns { code, stdout, stderr } regardless of exit code.
async function runRunner(args, env) {
  try {
    const { stdout, stderr } = await pexecFile(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 30000, env: env ? { ...process.env, ...env } : undefined,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

// True while the OS still reports a live (non-defunct) process with this pid.
function pidAlive(pid) {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8', timeout: 5000 });
      return new RegExp(`\\b${pid}\\b`).test(out);
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ── parseTapSummary ──
test('parseTapSummary: reads a normal TAP summary', () => {
  const text = [
    'TAP version 13',
    'ok 1 - passes',
    'ok 2 - passes too',
    '',
    '1..2',
    '# tests 2',
    '# pass 2',
    '# fail 0',
    '# skipped 0',
  ].join('\n');
  assert.deepEqual(parseTapSummary(text), { tests: 2, pass: 2, fail: 0, skipped: 0, hasSummary: true });
});

test('parseTapSummary: the last occurrence of a summary line wins', () => {
  const text = ['# tests 3', '# pass 1', '# fail 2', '# skipped 0', '# tests 5', '# pass 4', '# fail 1'].join('\n');
  assert.deepEqual(parseTapSummary(text), { tests: 5, pass: 4, fail: 1, skipped: 0, hasSummary: true });
});

test('parseTapSummary: no summary lines means hasSummary is false', () => {
  assert.deepEqual(parseTapSummary('TAP version 13\nok 1 - passes\n'), { tests: 0, pass: 0, fail: 0, skipped: 0, hasSummary: false });
  assert.equal(parseTapSummary('').hasSummary, false);
});

test('parseTapSummary: tolerates Windows CRLF line endings', () => {
  const text = '# tests 2\r\n# pass 1\r\n# fail 1\r\n# skipped 0\r\n';
  assert.deepEqual(parseTapSummary(text), { tests: 2, pass: 1, fail: 1, skipped: 0, hasSummary: true });
});

// ── formatLine / totals ──
test('formatLine: renders a normal line and a TIMEOUT line', () => {
  assert.equal(
    formatLine({ file: 'test/a.test.mjs', tests: 10, pass: 10, fail: 0, skipped: 0, timedOut: false }),
    'test/a.test.mjs | 10 | 10 | 0 | 0 | ',
  );
  assert.equal(
    formatLine({ file: 'test/b.test.mjs', tests: 0, pass: 0, fail: 0, skipped: 0, timedOut: true }),
    'test/b.test.mjs | 0 | 0 | 0 | 0 | TIMEOUT',
  );
});

test('totals: sums files and counts timeouts', () => {
  const results = [
    { tests: 2, pass: 2, fail: 0, skipped: 0, timedOut: false },
    { tests: 3, pass: 1, fail: 2, skipped: 0, timedOut: false },
    { tests: 0, pass: 0, fail: 0, skipped: 0, timedOut: true },
  ];
  assert.deepEqual(totals(results), { files: 3, tests: 5, pass: 3, fail: 2, skipped: 0, timedOut: 1 });
});

// ── end to end: pass + fail fixtures ──
test('end to end: a passing and a failing file produce the right lines, totals and exit code', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-runtests-'));
  const passFile = path.join(tmp, 'pass.test.mjs');
  const failFile = path.join(tmp, 'fail.test.mjs');
  writeFileSync(passFile, "import test from 'node:test';\ntest('ok', () => {});\n");
  writeFileSync(failFile, "import test from 'node:test';\ntest('bad', () => { throw new Error('boom'); });\n");

  const res = await runRunner([passFile, failFile]);
  assert.equal(res.code, 1, `expected exit 1, got ${res.code}\n${res.stdout}`);
  const lines = res.stdout.split('\n').filter((l) => l.length > 0);
  assert.deepEqual(lines, [
    `${passFile} | 1 | 1 | 0 | 0 | `,
    `${failFile} | 1 | 0 | 1 | 0 | `,
    'TOTAL | 2 | 1 | 1 | 0 | files timed out: 0',
    'DONE',
  ]);
  rmSync(tmp, { recursive: true, force: true });
});

test('end to end: --json emits the documented object shape with correct totals', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-runtests-'));
  const passFile = path.join(tmp, 'pass.test.mjs');
  writeFileSync(passFile, "import test from 'node:test';\ntest('ok', () => {});\n");

  const res = await runRunner(['--json', passFile]);
  assert.equal(res.code, 0, `expected exit 0, got ${res.code}\n${res.stdout}`);
  const data = JSON.parse(res.stdout);
  assert.equal(data.files.length, 1);
  assert.deepEqual(
    Object.keys(data.files[0]).sort(),
    ['durationMs', 'fail', 'file', 'pass', 'skipped', 'tests', 'timedOut'],
  );
  assert.equal(data.files[0].file, passFile);
  assert.equal(data.files[0].tests, 1);
  assert.equal(data.files[0].pass, 1);
  assert.equal(data.files[0].fail, 0);
  assert.equal(data.files[0].timedOut, false);
  assert.deepEqual(data.total, { files: 1, tests: 1, pass: 1, fail: 0, skipped: 0, timedOut: 0 });
  rmSync(tmp, { recursive: true, force: true });
});

// ── end to end: timeout kills the whole process tree ──
test('end to end: a hanging file times out, reports TIMEOUT, and leaves no child alive', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-runtests-hang-'));
  const hangFile = path.join(tmp, 'hang.test.mjs');
  const marker = path.join(tmp, 'pid.txt');
  // The fixture spawns a descendant and records its pid; a correct tree-kill must take it down too.
  writeFileSync(hangFile, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "import test from 'node:test';",
    'if (process.env.ZCE_MARKER_PID_FILE) {',
    "  const child = spawn(process.execPath, ['-e', 'setInterval(function(){},1000)'], { stdio: 'ignore' });",
    '  writeFileSync(process.env.ZCE_MARKER_PID_FILE, String(child.pid));',
    '}',
    'test("hangs", async () => { await new Promise(() => {}); });',
  ].join('\n'));

  const res = await runRunner(['--timeout-sec', '2', hangFile], { ZCE_MARKER_PID_FILE: marker });
  assert.equal(res.code, 1, `expected exit 1, got ${res.code}\n${res.stdout}`);
  assert.match(res.stdout, new RegExp(`${path.basename(hangFile)}[^\\n]*TIMEOUT`));
  assert.match(res.stdout, /files timed out: 1/);

  const childPid = Number(readFileSync(marker, 'utf8'));
  assert.ok(Number.isFinite(childPid) && childPid > 0, 'marker child pid was recorded');
  let alive = true;
  for (let i = 0; i < 10 && alive; i += 1) {
    await sleep(300);
    alive = pidAlive(childPid);
  }
  assert.equal(alive, false, `child pid ${childPid} is still alive after the tree kill`);
  rmSync(tmp, { recursive: true, force: true });
});
