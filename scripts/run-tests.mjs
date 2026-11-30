// Portable per-file test runner. Runs each test/*.test.mjs as its own `node --test` process with a
// time limit, so one hanging file cannot stall the whole run and every failure is attributable to a file.
// Usage: node scripts/run-tests.mjs [--timeout-sec N] [--json] [--out <file>] [file ...]
// Without files it runs every test/*.test.mjs (sorted). Files run one at a time: the tests start real
// subprocesses and servers, so parallel runs are flaky.
import { spawn, execFile } from 'node:child_process';
import { readdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = path.join(ROOT, 'test');
const USAGE = 'Usage: node scripts/run-tests.mjs [--timeout-sec N] [--json] [--out <file>] [file ...]';
const DEFAULT_TIMEOUT_SEC = 240;

/**
 * Parses the TAP summary lines (`# tests N`, `# pass N`, `# fail N`, `# skipped N`). The last occurrence
 * of each line wins. Returns { tests, pass, fail, skipped, hasSummary }; hasSummary is false when none of
 * the four summary lines appeared at all.
 * @param {string} text
 */
export function parseTapSummary(text) {
  const result = { tests: 0, pass: 0, fail: 0, skipped: 0, hasSummary: false };
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^#\s*(tests|pass|fail|skipped)\s+(\d+)\s*$/.exec(raw.trim());
    if (m) {
      result[m[1]] = Number(m[2]);
      result.hasSummary = true;
    }
  }
  return result;
}

/**
 * Renders one per-file line: `<file> | tests | pass | fail | skipped | TIMEOUT-or-empty`.
 * @param {{ file: string, tests: number, pass: number, fail: number, skipped: number, timedOut: boolean }} result
 */
export function formatLine(result) {
  const tail = result.timedOut ? 'TIMEOUT' : '';
  return [result.file, result.tests, result.pass, result.fail, result.skipped, tail].join(' | ');
}

/**
 * Sums the per-file results into { files, tests, pass, fail, skipped, timedOut }.
 * @param {Array<{ tests: number, pass: number, fail: number, skipped: number, timedOut: boolean }>} results
 */
export function totals(results) {
  const t = { files: results.length, tests: 0, pass: 0, fail: 0, skipped: 0, timedOut: 0 };
  for (const r of results) {
    t.tests += r.tests;
    t.pass += r.pass;
    t.fail += r.fail;
    t.skipped += r.skipped;
    if (r.timedOut) t.timedOut += 1;
  }
  return t;
}

function totalLine(total) {
  return `TOTAL | ${total.tests} | ${total.pass} | ${total.fail} | ${total.skipped} | files timed out: ${total.timedOut}`;
}

function renderText(results, total) {
  const lines = results.map(formatLine);
  lines.push(totalLine(total));
  lines.push('DONE');
  return lines.join('\n') + '\n';
}

/**
 * Kills a process and its descendants: taskkill /T on Windows, the process group (the child is spawned
 * detached) or the child itself elsewhere.
 * @param {number} pid
 */
function killTree(pid) {
  if (pid === undefined || pid === null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function defaultFiles() {
  if (!existsSync(TEST_DIR)) return [];
  return readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.mjs')).sort();
}

/**
 * Runs one test file in its own process, resolving to its result. The file's own `--test-timeout` is 60s;
 * the per-file `timeoutMs` is the outer limit that kills the whole process tree.
 * @param {string} spawnPath
 * @param {number} timeoutMs
 */
function runFile(spawnPath, timeoutMs) {
  return new Promise((resolveP) => {
    const startedAt = Date.now();
    // Drop the marker node:test sets for its own files: inherited, it makes a nested `node --test`
    // warn "run() is being called recursively" and skip running, so we would read no TAP summary.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-timeout=60000', spawnPath], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let mainTimer;
    let hardTimer;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(mainTimer);
      clearTimeout(hardTimer);
      // Release any handles a failed kill would otherwise leave holding the runner open
      try { child.stdout.destroy(); } catch { /* already closed */ }
      try { child.stderr.destroy(); } catch { /* already closed */ }
      const parsed = parseTapSummary(stdout);
      let result;
      if (timedOut) {
        result = { tests: 0, pass: 0, fail: 0, skipped: 0, timedOut: true };
      } else if (!parsed.hasSummary) {
        result = { tests: 0, pass: 0, fail: 1, skipped: 0, timedOut: false, reason: 'no TAP summary' };
      } else {
        result = { tests: parsed.tests, pass: parsed.pass, fail: parsed.fail, skipped: parsed.skipped, timedOut: false };
      }
      result.durationMs = Date.now() - startedAt;
      if (stderr) result.stderr = stderr;
      resolveP(result);
    };

    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', finish);
    child.on('error', finish);
    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree(child.pid);
      // Hard safety net so a kill that fails to reap the tree cannot hang the runner
      hardTimer = setTimeout(finish, 3000);
    }, timeoutMs);
  });
}

/**
 * Resolves the CLI arguments. Throws an Error with `usage` true for bad arguments (the caller exits 2).
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const opts = { timeoutSec: DEFAULT_TIMEOUT_SEC, json: false, out: null, files: [], help: false };
  const usage = (msg) => {
    const e = new Error(msg);
    e.usage = true;
    return e;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--timeout-sec') {
      const v = argv[i + 1];
      const n = Number(v);
      if (v === undefined || !Number.isFinite(n) || n <= 0) throw usage('--timeout-sec needs a positive number of seconds');
      opts.timeoutSec = n;
      i += 1;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--out') {
      const v = argv[i + 1];
      if (v === undefined) throw usage('--out needs a file path');
      opts.out = v;
      i += 1;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a.startsWith('--')) {
      throw usage(`unknown option ${a}`);
    } else {
      opts.files.push(a);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err && err.usage ? `${err.message}\n${USAGE}` : err);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const names = opts.files.length > 0 ? opts.files : defaultFiles().map((n) => `test/${n}`);
  const results = [];
  for (const display of names) {
    const spawnPath = path.isAbsolute(display) ? display : path.resolve(ROOT, display);
    const r = await runFile(spawnPath, opts.timeoutSec * 1000);
    r.file = display;
    results.push(r);
  }

  const total = totals(results);
  const text = renderText(results, total);
  if (opts.json) {
    const payload = {
      files: results.map((r) => ({
        file: r.file, tests: r.tests, pass: r.pass, fail: r.fail, skipped: r.skipped, timedOut: r.timedOut, durationMs: r.durationMs,
      })),
      total: { files: total.files, tests: total.tests, pass: total.pass, fail: total.fail, skipped: total.skipped, timedOut: total.timedOut },
    };
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(text);
  }
  if (opts.out) writeFileSync(opts.out, text);

  return total.fail === 0 && total.timedOut === 0 ? 0 : 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(err); process.exitCode = 1; },
  );
}
