// scripts/control/lib.mjs — shared building blocks for the control-executor subcommands (ZCE-4).
// Responsible for: argument parsing (value flags/boolean flags/unknown-flag rejection), the --json output shape,
// wayfinding errors (fail()'s message must carry "what to do next" — the first principle of an agent-friendly CLI),
// and a subprocess runner (uniform capture for node --test / script invocations). Contains no subcommand business logic.
import { spawn } from 'node:child_process';
import process from 'node:process';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.usageError = true;
  }
}

/**
 * Parses argv: flags listed in values collect values, flags in booleans only record presence.
 * Unknown --xxx raises UsageError directly and lists the available flags (the error is the fix).
 */
export function parseArgs(argv, { values = [], booleans = [] } = {}) {
  const out = { flags: {}, positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out.positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (values.includes(name)) {
      if (eq >= 0) {
        out.flags[name] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        out.flags[name] = argv[i + 1];
        i += 1;
      } else {
        throw new UsageError(`--${name} requires a value. Usage: --${name} <value>`);
      }
    } else if (booleans.includes(name)) {
      if (eq >= 0) throw new UsageError(`--${name} is a switch flag and takes no value. Just write --${name}`);
      out.flags[name] = true;
    } else {
      throw new UsageError(`Unknown flag --${name}. Available for this subcommand: ${[...values, ...booleans].map((f) => `--${f}`).join(' ') || '(none)'}`);
    }
  }
  return out;
}

/**
 * Uniform exit wrapper for subcommands: on ok, outputs in either --json or human-readable form; on failure the
 * message must carry its own next-step guidance (wayfinding error — guaranteed by callers; this only adds a fallback
 * pointer when it is missing).
 */
export function emitResult({ json, result }) {
  if (json) {
    console.log(JSON.stringify(result, null, 1));
  } else {
    console.log(result.human ?? JSON.stringify(result, null, 1));
  }
  return result.ok === false ? 1 : 0;
}

export function fail(step, err, next) {
  const message = err?.message ?? String(err);
  return {
    step,
    ok: false,
    error: message,
    next: next ?? `Run node scripts/control-executor.mjs doctor --json first to diagnose the environment, then retry ${step}`,
  };
}

/** Runs a subprocess and captures stdout/stderr/exit code (no shell; the args array is passed through as-is). */
export function runProcess(cmd, args, { cwd, env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, signal: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
  });
}

/** Runs node --test on the given files (optionally with --test-name-pattern), returning parsed counters. */
export async function runNodeTest(files, { namePattern, timeoutMs = 300_000, concurrency = 1 } = {}) {
  const args = ['--test', `--test-concurrency=${concurrency}`];
  if (namePattern) args.push(`--test-name-pattern=${namePattern}`);
  args.push(...files);
  const r = await runProcess(process.execPath, args, { timeoutMs });
  // The spec reporter's summary lines look like "ℹ pass 12" (Node >=20 default); TAP-compatible is "# pass 12"
  const count = (label) => {
    const m = r.stdout.match(new RegExp(`^(?:ℹ|#) ${label} (\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  // Named-test-case evidence (R1-7): a file-level pass does not prove named cases ran — Node counts a test file
  // with zero matching cases itself as 1 pass, so counters alone can look falsely green. On a non-TTY stdout Node
  // reports TAP ("ok N - <name>"), on a TTY it reports spec ("✔ <name>"); accept both
  const namedPasses = [];
  for (const l of r.stdout.split('\n')) {
    let name = null;
    const spec = /^✔\s+(.+?)\s*\(\d/.exec(l);
    if (spec) name = spec[1];
    const tap = /^ok \d+ - (.+)$/.exec(l);
    if (tap) name = tap[1].trim();
    if (name && !name.endsWith('.test.mjs') && !name.endsWith('.mjs')) namedPasses.push(name);
  }
  return {
    ...r,
    pass: count('pass'),
    fail: count('fail'),
    tests: count('tests'),
    namedPasses,
  };
}
