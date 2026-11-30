// scripts/control/orphan-check.mjs -- orphan-check subcommand implementation (ZCE-4, R1-1 rewrite).
// Scans two kinds of leftovers and reports/cleans them:
//  1. zcode-family processes (node ... zcode.cjs app-server / zcode-executor _runner);
//  2. zcode-executor-provider-* / zcode-probe-* temp key directories under os.tmpdir().
//
// R1-1 safety model (censor ruling, executed verbatim):
//  - Detached runner/service processes naturally have PPID 1, so **PPID is not evidence of
//    orphanhood** (it once landed normally running turns on the SIGTERM list - a guardrail
//    turned into a blade that kills live work).
//  - Ownership is triaged three ways: owned (registry/lock file/directory owner proves it is
//    owned) / orphan (provably ownerless) / unknown (cannot be proven either way).
//    **Only orphan items go on the cleanup list; unknown and owned are report-only**.
//  - Each item is re-verified right before cleanup (second check at operation time): process
//    identity is revalidated by pid+command line (guards against PID reuse killing the wrong
//    target), and directories are rechecked to still be in tmpdir, prefix-matching, and
//    referenced by no live process.
//  - Report-only by default; --cleanup to act; --dry-run always overrides --cleanup.
import { readdirSync, lstatSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Matches only processes that could actually hold a temp provider key directory (excludes self and repo-path literals)
const ACTIVE_KEY_PROC_RE = /zcode\.cjs|\b_runner\b|probe-core|real-send|real-review|probe\.mjs/;

function hasActiveKeyProcess(procs) {
  return procs.some((p) => p.pid !== process.pid && ACTIVE_KEY_PROC_RE.test(p.command));
}

function listProcesses() {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return out.split('\n').map((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] } : null;
  }).filter(Boolean);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Lock-file pids of all sessions in the registry: { pid → sessionId }. The lock is the formal proof of runner ownership. */
function registeredLockPids(home) {
  const owned = new Map();
  try {
    const runsDir = path.join(home, 'runs');
    for (const entry of readdirSync(runsDir)) {
      try {
        const lock = JSON.parse(readFileSync(path.join(runsDir, entry, 'lock'), 'utf8'));
        if (Number.isInteger(lock?.pid)) owned.set(lock.pid, entry);
      } catch { /* missing or corrupt lock: not ownership evidence */ }
    }
  } catch { /* runs directory does not exist */ }
  return owned;
}

function executorHome() {
  const raw = process.env.ZCODE_EXECUTOR_HOME || '~/.zcode-executor';
  return path.resolve(raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw);
}

export async function orphanCheck({ cleanup = false, dryRun = false }) {
  const effectiveCleanup = cleanup && !dryRun;
  const home = executorHome();
  const findings = { processes: [], tempDirs: [] };

  // -- (1) Process scan + ownership triage --
  const procs = listProcesses();
  const lockPids = registeredLockPids(home);
  const selfPid = process.pid;
  for (const p of procs) {
    if (p.pid === selfPid) continue;
    const isZcodeServer = /zcode\.cjs/.test(p.command) && /app-server|serve/.test(p.command);
    const isRunner = /zcode-executor/.test(p.command) && /_runner/.test(p.command);
    if (!isZcodeServer && !isRunner) continue;
    let ownership;
    let ownerDetail = null;
    if (isRunner) {
      // R2-1 / R3-1 (censor ruling): the process scan is system-wide; until there is a
      // non-inheritable run-instance identifier, a process cannot be safely bound to this
      // instance. Rules:
      //  owned   -- this instance's lock registers this pid;
      //  unknown -- everything else is report-only: ownership cannot be established and
      //             same-named directories can be duplicated by backups, so skip auto-kill.
      if (lockPids.get(p.pid) !== undefined) {
        ownership = 'owned';
        ownerDetail = `lock of this instance's registry session ${lockPids.get(p.pid)}`;
      } else {
        const sidMatch = /_runner\s+([A-Za-z0-9_-]+)/.exec(p.command);
        const sid = sidMatch?.[1];
        const belongsHere = sid !== undefined && existsSync(path.join(home, 'runs', sid));
        if (!belongsHere) {
          ownership = 'unknown';
          ownerDetail = sid === undefined
            ? 'session id unreadable from the command line; cannot prove it belongs to this instance'
            : `session ${sid} is not under this instance's runs/ - possibly a task of another data directory; report only`;
        } else {
          // R3-1 (censor ruling): a same-named session directory is not enough to prove
          // ownership - back up one completed session and two data directories have identical
          // session registries and runs directories; this state needs no one to forge it.
          // Lock files get duplicated by backups too, so they cannot bind a process to this
          // home either. Until there is a non-inheritable run-instance identifier (e.g. home
          // absolute path + creation-time nonce), everything is unknown and report-only,
          // skipping automatic termination. "Better to under-clean than kill by mistake" -
          // the narrowed coverage boundary is recorded in Proof §4.
          ownership = 'unknown';
          ownerDetail = `session ${sid}: a backup copy can duplicate the same-named directory, so the process cannot be bound to this instance; report only`;
        }
      }
    } else {
      // zcode app-server: parent alive → owned. With the parent gone, ownership by this
      // instance cannot be proven independently - always unknown, report only (R2-1: better
      // to miss a cleanup than kill by mistake; the key risk lives in temp dirs, not processes)
      const parentAlive = p.ppid > 1 && pidAlive(p.ppid);
      if (parentAlive) {
        ownership = 'owned';
        ownerDetail = `parent process ${p.ppid} alive`;
      } else {
        ownership = 'unknown';
        ownerDetail = 'parent process gone and ownership by this instance cannot be proven independently; report only';
      }
    }
    findings.processes.push({
      pid: p.pid, ppid: p.ppid, kind: isRunner ? 'executor-runner' : 'zcode-app-server',
      command: p.command.slice(0, 160), ownership, ownerDetail,
    });
  }

  // -- (2) Temp key directory scan + ownership triage --
  const tmp = os.tmpdir();
  let entries = [];
  try {
    entries = readdirSync(tmp);
  } catch { /* unreadable tmpdir treated as no leftovers */ }
  const anyExecutorProcess = hasActiveKeyProcess(procs);
  for (const name of entries) {
    if (!name.startsWith('zcode-executor-provider-') && !name.startsWith('zcode-probe-')) continue;
    const full = path.join(tmp, name);
    let st = null;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const ageMinutes = Math.floor((Date.now() - st.mtimeMs) / 60_000);
    const hasKey = existsSync(path.join(full, 'provider.json'));
    // Ownership triage: touched within 10 minutes → possibly in use (owned-by-recency, report only);
    // older ones cannot be proven tied to a live session, but the conservative side of
    // "cannot prove ownerless" is: as long as any live runner exists, an old directory might be
    // in use by it (personal file lifetime = child process lifetime) - with a live runner, always unknown.
    // R2-1: a personal key directory's lifetime follows its child process, which may belong to
    // another data-directory instance. "No live runner in this instance" does not prove it
    // ownerless - a stale directory is provably abandoned only when the system has no
    // key-capable zcode-related process at all.
    let ownership;
    let ownerDetail = null;
    if (ageMinutes < 10) {
      ownership = 'owned';
      ownerDetail = 'activity within the last 10 minutes; possibly still in use';
    } else if (anyExecutorProcess) {
      ownership = 'unknown';
      ownerDetail = 'zcode-family processes are running on the system (may belong to another instance); cannot prove this directory ownerless';
    } else {
      ownership = 'orphan';
      ownerDetail = 'no zcode-family processes on the system; stale key directory is provably ownerless';
    }
    findings.tempDirs.push({ path: full, ageMinutes, containsProviderKey: hasKey, ownership, ownerDetail });
  }

  // -- Cleanup: only orphans go on the list; every item is re-verified right before the operation --
  // R3-1 invariant: processes are always report-only, zero terminations; --cleanup removes only provably ownerless temp key directories.
  const actions = [];
  if (effectiveCleanup) {
    const realTmp = realpathSync(tmp);
    for (const d of findings.tempDirs.filter((x) => x.ownership === 'orphan')) {
      // Second check: reject symlinks, require a direct child of realTmp, prefix still matching, and no new live key process
      let lst = null;
      try {
        lst = lstatSync(d.path);
      } catch {
        actions.push({ target: d.path, action: 'rm -rf', ok: true, skipped: 'directory already gone, skipping' });
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        actions.push({ target: d.path, action: 'rm -rf', ok: false, error: 'recheck at operation time: target is a symlink or not a directory, refusing to delete' });
        continue;
      }
      let real = null;
      try {
        real = realpathSync(d.path);
      } catch {
        actions.push({ target: d.path, action: 'rm -rf', ok: true, skipped: 'directory already gone, skipping' });
        continue;
      }
      if (path.dirname(real) !== realTmp || !path.basename(real).match(/^zcode-(executor-provider|probe)-/)) {
        actions.push({ target: d.path, action: 'rm -rf', ok: false, error: 'recheck at operation time: path escapes tmpdir or prefix mismatch, refusing to delete' });
        continue;
      }
      if (hasActiveKeyProcess(listProcesses())) {
        actions.push({ target: d.path, action: 'rm -rf', ok: true, skipped: 'recheck at operation time: zcode-family processes appeared on the system; cannot prove ownerless, skipping' });
        continue;
      }
      try {
        await rm(real, { recursive: true, force: true });
        actions.push({ target: d.path, action: 'rm -rf', ok: true });
      } catch (err) {
        actions.push({ target: d.path, action: 'rm -rf', ok: false, error: err.message });
      }
    }
  }

  const orphans = findings.processes.filter((p) => p.ownership === 'orphan');
  const unknownProcs = findings.processes.filter((p) => p.ownership === 'unknown');
  const orphanDirs = findings.tempDirs.filter((d) => d.ownership === 'orphan');
  const unknownDirs = findings.tempDirs.filter((d) => d.ownership === 'unknown');
  const found = orphans.length + orphanDirs.length + unknownProcs.length + unknownDirs.length > 0;
  const ok = effectiveCleanup ? actions.every((a) => a.ok) : true;
  const fmtP = (p) => `  pid ${p.pid} [${p.kind}/${p.ownership}] ${p.command.slice(0, 90)} (${p.ownerDetail})`;
  const fmtD = (d) => `  ${d.path} (${d.ageMinutes} min old${d.containsProviderKey ? ', contains key file!' : ''}, ${d.ownership}: ${d.ownerDetail})`;
  const human = [
    `orphan-check ${effectiveCleanup ? '(cleanup executed)' : '(report only)'}`,
    `  provably ownerless processes ${orphans.length}, unprovable-ownership processes ${unknownProcs.length} (report only, no action), key directories ownerless ${orphanDirs.length}/uncertain ${unknownDirs.length}`,
    ...[...orphans, ...unknownProcs].map(fmtP),
    ...[...orphanDirs, ...unknownDirs].map(fmtD),
    ...(effectiveCleanup ? actions.map((a) => `  ${a.ok ? '✓' : '✗'} ${a.action} ${a.target}${a.skipped ? ` -- ${a.skipped}` : ''}${a.error ? ` -- ${a.error}` : ''}`) : []),
  ].join('\n');
  return {
    ok,
    human,
    found,
    findings,
    actions,
    cleaned: effectiveCleanup,
    next: found && !effectiveCleanup
      ? 'Leftovers or uncertain entries found -- after confirming no sessions are running, run orphan-check --cleanup (re-verify the list with --dry-run first; uncertain entries are never cleaned automatically and need manual confirmation of ownership)'
      : effectiveCleanup
        ? 'Cleanup finished -- rerun orphan-check --json to confirm zero leftovers'
        : 'No leftovers',
  };
}
