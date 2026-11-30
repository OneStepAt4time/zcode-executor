// scripts/control/live-smoke.mjs — the live-smoke subcommand implementation (ZCE-4, rewritten in R1-2).
// Live smoke test against the real app (spends real tokens): automatically exercises steer and cancel with the
// "create 3 files in a row to create tool boundaries" playbook.
// It drives the public bin/zcode-executor CLI (black-box verification of the product itself, no internal entry points).
//
// Hard red line (verbatim from the task order): automatically triggering session/send that spends real tokens is
// forbidden by default — it may run only with an explicit --confirm-spend; without that flag it exits with code 2
// before spawning anything. The proof/acceptance flow never actually runs this subcommand (it only verifies the gate
// and the dry-run shape).
//
// R1-2 fixes (verbatim from the reviewer's ruling):
//  ① new must be given --cwd explicitly (exits 1 without it; the first step previously could not even start) — the
//    temp working directory is created under the whitelist root (~/.zcode-executor/worktrees/), otherwise new itself
//    would be rejected;
//  ② event shape follows production: a tool.updated event counts as a tool boundary only when payload.kind is
//    started/scheduled and payload.toolName is Write (the old code looked for a type:'tool' event that never exists);
//  ③ pass condition pinned down: pass is reported only when executor.steer_accepted is seen and
//    last.outcome=cancelled — a turn that finishes on its own after steer_failed does not count as success
//    (done previously counted too);
//  ④ the runs directory resolves via the configured data directory (same logic as resolveHome: ZCODE_EXECUTOR_HOME
//    takes priority), no longer hardcoded to ~/.zcode-executor.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { runProcess, UsageError } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'zcode-executor');

const PLAYBOOK = 'Create three files in a row — 1.txt, 2.txt, 3.txt — each containing a single line with its own file name. After each file is created report progress in one sentence, and summarize once all three are done.';
const STEER_TEXT = 'Plan change: skip 2.txt; create 3.txt directly and then wrap up.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Same logic as lib/config.mjs resolveHome (scripts/control does not import the root lib/ — it is a verification-side shell). */
function executorHome() {
  const raw = process.env.ZCODE_EXECUTOR_HOME || '~/.zcode-executor';
  return path.resolve(raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw);
}

/**
 * Picks the smoke-test work root (R2-3): reads the effective config (the same config.json reading semantics as bin —
 * a missing/corrupt file counts as an empty config); when allowedRoots is absent or empty, defaults to home/worktrees;
 * picks the first root that exists and is writable, in order. Returns null when none works (the caller reports a
 * wayfinding error).
 */
async function pickWorkRoot(home) {
  let roots = [];
  try {
    const cfg = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
    if (Array.isArray(cfg.allowedRoots)) roots = cfg.allowedRoots.filter((r) => typeof r === 'string');
  } catch { /* no config or corrupt config: empty roots falls back to the default */ }
  const usingDefault = roots.length === 0;
  if (usingDefault) roots = [path.join(home, 'worktrees')];
  const { access } = await import('node:fs/promises');
  const { constants } = await import('node:fs');
  for (const root of roots) {
    const expanded = root.startsWith('~/') ? path.join(os.homedir(), root.slice(2)) : root;
    try {
      // The default root may be created (it is the executor's own directory); user-configured roots are not created
      // proactively — new's resolveWhitelist also skips nonexistent roots, keeping both sides semantically consistent
      if (usingDefault) await mkdir(expanded, { recursive: true });
      await access(expanded, constants.W_OK);
      return expanded;
    } catch { /* nonexistent or unwritable: try the next one */ }
  }
  return null;
}

export async function liveSmoke({ confirmSpend = false, dryRun = false, timeoutSec = 600 }) {
  if (!confirmSpend) {
    throw new UsageError(
      'live-smoke spends real tokens and requires explicit confirmation. Next step: add --confirm-spend to run it; ' +
      'run the zero-credit zero-token --json to verify the protocol path, or mock-matrix --json to verify behavior'
    );
  }
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1) {
    throw new UsageError(`--timeout must be an integer number of seconds >= 1, got: ${timeoutSec}. Example usage: --timeout 600`);
  }
  const plan = [
    '① Create a temp working directory under the whitelist root → register it explicitly with zcode-executor new --cwd',
    '② send body (create 3 files in a row), background turn',
    '③ Poll events.jsonl: on tool.updated (payload.kind=started/scheduled, toolName=Write) → send --steer',
    '④ executor.steer_accepted must be seen → cancel; pass only when last.outcome=cancelled',
  ];
  if (dryRun) {
    return {
      ok: true,
      human: `live-smoke dry-run (nothing actually runs):\n${plan.map((p) => `  ${p}`).join('\n')}`,
      dryRun: true,
      plan,
      next: 'When confirmed, drop --dry-run to run for real (keep --confirm-spend)',
    };
  }

  const steps = [];
  let workdir = null;
  const home = executorHome();
  const finish = (ok, next) => {
    const human = [
      `live-smoke ${ok ? 'passed' : 'failed'}`,
      ...steps.map((s) => `  ${s.ok === true ? '✓' : s.ok === false ? '✗' : '·'} ${s.step}${s.note ? ` -- ${s.note}` : ''}`),
    ].join('\n');
    return { ok, human, steps, next };
  };
  try {
    // ① The working directory must be under a whitelist root (new enforces this). R2-3: pick the root from the
    // actually effective config — with user-defined allowedRoots, home/worktrees is not whitelisted, so new would
    // always be rejected. Take the first existing writable root in order; fall back to the default root
    // (home/worktrees, created if missing) when the config is missing or empty
    const wtRoot = await pickWorkRoot(home);
    if (wtRoot === null) {
      return finish(false, 'None of the configured allowedRoots exists and is writable — configure a writable directory in config.json, or drop allowedRoots to use the default (~/.zcode-executor/worktrees)');
    }
    workdir = await mkdtemp(path.join(wtRoot, 'live-smoke-'));
    const nw = await runProcess(process.execPath, [bin, 'new', '--cwd', workdir, '--title', 'live-smoke', '--json'], { cwd: workdir, timeoutMs: 30_000 });
    let id = null;
    for (const line of nw.stdout.trim().split('\n').reverse()) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.id) { id = parsed.id; break; }
      } catch { /* skip non-JSON lines */ }
    }
    steps.push({ step: 'new', ok: nw.code === 0 && id !== null, note: id ? `id=${id}` : (nw.stderr.slice(-150) || nw.stdout.slice(-150)) });
    if (id === null) return finish(false, 'new produced no task id — run doctor --json and zero-token --json to fix the environment, then retry');

    // ② Background send
    const send = await runProcess(process.execPath, [bin, 'send', id, PLAYBOOK, '--json'], { cwd: workdir, timeoutMs: 30_000 });
    steps.push({ step: 'send', ok: send.code === 0, note: send.code === 0 ? '' : send.stderr.slice(-150) });
    if (send.code !== 0) return finish(false, 'send failed — check status --json and stderr');

    // ③ Poll events.jsonl (production event shape): only tool.updated with payload.kind started/scheduled and
    //    toolName Write is a tool boundary; steer as soon as one is seen
    const runDir = path.join(home, 'runs', id);
    const eventsPath = path.join(runDir, 'events.jsonl');
    const lastPath = path.join(runDir, 'last.json');
    const deadline = Date.now() + timeoutSec * 1000;
    let steered = false;
    let steerAccepted = false;
    let cancelled = false;
    let lastOutcome = null;
    const readEvents = () => {
      if (!existsSync(eventsPath)) return [];
      return readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    };
    const readOutcome = () => {
      if (!existsSync(lastPath)) return null;
      try { return JSON.parse(readFileSync(lastPath, 'utf8')).outcome ?? null; } catch { return null; }
    };
    while (Date.now() < deadline) {
      const events = readEvents();
      const writeBoundary = events.find((e) =>
        e.type === 'tool.updated' &&
        ['started', 'scheduled'].includes(e.payload?.kind) &&
        e.payload?.toolName === 'Write');
      if (writeBoundary && !steered) {
        steered = true;
        const st = await runProcess(process.execPath, [bin, 'send', id, STEER_TEXT, '--steer', '--json'], { cwd: workdir, timeoutMs: 30_000 });
        steps.push({ step: 'steer-inject', ok: st.code === 0, note: st.code === 0 ? 'injected after the first Write boundary' : st.stderr.slice(-150) });
      }
      if (!steerAccepted && events.some((e) => e.type === 'executor.steer_accepted')) {
        steerAccepted = true;
      }
      // cancel only after the steer lands — what is being verified is the full "interrupt takes effect, then stop" chain
      if (steerAccepted && !cancelled) {
        cancelled = true;
        const cc = await runProcess(process.execPath, [bin, 'cancel', id], { cwd: workdir, timeoutMs: 30_000 });
        steps.push({ step: 'cancel', ok: cc.code === 0, note: cc.code === 0 ? '' : cc.stderr.slice(-150) });
      }
      lastOutcome = readOutcome();
      if (lastOutcome) break;
      await sleep(1500);
    }
    steps.push({ step: 'steer-observed', ok: steered && steerAccepted, note: steered ? (steerAccepted ? 'executor.steer_accepted was seen' : 'steer was rejected or never took effect — pass condition not met') : 'no Write tool boundary arrived within the timeout' });
    if (!cancelled) {
      // Safety net: leave nothing alive (whether or not the steer worked, the turn must not keep burning credit)
      await runProcess(process.execPath, [bin, 'cancel', id], { cwd: workdir, timeoutMs: 30_000 });
    }
    // Wait for settlement (up to 90 more seconds)
    const settleDeadline = Date.now() + 90_000;
    while (!lastOutcome && Date.now() < settleDeadline) {
      lastOutcome = readOutcome();
      if (!lastOutcome) await sleep(1500);
    }
    // R1-2③: pass condition pinned down — the cancel scenario must settle as cancelled; done means cancel did not take effect or was sent too late
    steps.push({ step: 'settled', ok: lastOutcome === 'cancelled', note: `outcome=${lastOutcome ?? 'timed out without settling'}${lastOutcome === 'done' ? ' (cancel did not take effect; does not count as a pass)' : ''}` });
    // Wait for the detached runner to finish session.close() + providerFile.dispose() + deleting the lock before checking for key-directory leftovers
    const lockPath = path.join(runDir, 'lock');
    const lockDeadline = Date.now() + 15_000;
    while (existsSync(lockPath) && Date.now() < lockDeadline) {
      await sleep(200);
    }
    // Temp key directories must be at zero (RULES §6)
    const leftovers = readdirSync(os.tmpdir()).filter((n) => n.startsWith('zcode-executor-provider-'));
    steps.push({ step: 'no-key-residue', ok: leftovers.length === 0, note: leftovers.length ? `leftovers: ${leftovers.join(',')}` : '' });
    const ok = steps.every((s) => s.ok !== false);
    return finish(ok, ok ? 'Live smoke passed (steer took effect and the cancel settlement chain behaved as expected)' : 'Investigate from the failed step; finish with orphan-check --cleanup (note that uncertain entries need manual confirmation)');
  } finally {
    if (workdir) await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
