// This file owns: the workflow primitives of the Proof Manifest and resuming from a checkpoint —
// collecting the executor side's structured evidence (.executor-proof.json first, the final reply's
// ```executor-proof block as the fallback) into runs/<id>/proof.json;
// archiving .executor-checkpoint.md into runs/<id>/checkpoint.md; detecting workspace changes (git status --porcelain);
// generating resume commands for timed-out/cancelled turns, the proofSummary digest and the investigate damage-control hint.
// Not responsible: verifying whether the evidence itself is true (that is the review side's job) — this only moves it faithfully and scrubs it.
// Used by: lib/run.mjs (turn settlement), lib/cli/status.mjs and lib/cli/common.mjs (digest output).
// Depends only on lib/scrub.mjs (scrubbing by value) and Node built-ins: a workflow-layer internal module, it does not depend back on the shell.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { scrubValues } from './scrub.mjs';
import { writeFileAtomic, writeJsonAtomic } from './config.mjs';

// The conventional file names the executor side writes evidence and checkpoints into (workspace root, not committed
// to git — the task template requires cleaning them up before committing)
export const PROOF_FILE_NAME = '.executor-proof.json';
export const CHECKPOINT_FILE_NAME = '.executor-checkpoint.md';

// The timeout damage-control threshold for investigate-type tasks: still unsettled after running this long, the
// upstream is hinted to steer back to reporting with --steer.
// Tests can shorten it through the environment variable; normally 900 seconds
export const INVESTIGATE_STOP_LOSS_SEC = Number(process.env.ZCODE_EXECUTOR_INVESTIGATE_STOP_LOSS_SEC) || 900;

const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

/** Uppercase keys as such carry environment-injection semantics; GIT_DIR and friends set by git hooks would override -C, so they are always stripped (same defense line as cli/common). */
function gitEnv() {
  const env = { ...process.env };
  for (const key of GIT_LOCATION_ENV) delete env[key];
  return env;
}

/**
 * Whether the workspace has uncommitted changes: any non-empty git status --porcelain counts (untracked files too).
 * Not a git repo, git unavailable, or a deleted directory all count as false — the resume hint would rather be
 * absent than wrong, it never invents changes.
 */
export function worktreeHasChanges(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], {
      env: gitEnv(),
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() !== '';
  } catch {
    return false;
  }
}

/** Wraps in shell single quotes (the rare single quote inside a path is folded as '\''), so the resume command can be copied whole into a terminal. */
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Deep scrubbing by value: copies the structure and only scrubs secrets out of string values. Key names keep their shape (the evidence must stay reconcilable). */
function scrubDeep(value, secrets) {
  if (typeof value === 'string') return scrubValues(value, secrets);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, secrets));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeep(v, secrets);
    return out;
  }
  return value;
}

/** Shape check: commands must be an array, each item carrying a string cmd and an integer exitCode. Unqualified items are dropped one by one — better missing than wrong. */
function normalizeProof(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.commands)) return null;
  const commands = [];
  for (const item of raw.commands) {
    if (item === null || typeof item !== 'object') continue;
    if (typeof item.cmd !== 'string' || item.cmd.trim() === '') continue;
    if (!Number.isInteger(item.exitCode)) continue;
    commands.push({
      cmd: item.cmd.slice(0, 500),
      exitCode: item.exitCode,
      summary: typeof item.summary === 'string' ? item.summary.slice(0, 500) : '',
    });
  }
  return {
    commands,
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.filter((a) => typeof a === 'string').slice(0, 50) : [],
    unverified: Array.isArray(raw.unverified) ? raw.unverified.filter((u) => typeof u === 'string').slice(0, 50) : [],
    prematureStop: raw.prematureStop === true,
  };
}

/** Parses .executor-proof.json content: bad JSON or a mismatching shape both return null (nothing goes into proof.json, it does not count as evidence). */
export function parseProofText(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return normalizeProof(raw);
}

/**
 * Fallback extraction of the evidence block from the final reply verbatim: finds the last ```executor-proof ...
 * ``` fence and takes only the JSON inside it. No such block, or bad JSON inside it, both return null.
 * Why the fallback exists: when the executor side forgot to write the workspace file, the block in the reply body
 * still leaves evidence behind.
 */
export function parseProofFromMessage(messageText) {
  if (typeof messageText !== 'string' || messageText === '') return null;
  const fence = /```executor-proof\s*\n([\s\S]*?)```/g;
  let found = null;
  for (const match of messageText.matchAll(fence)) found = match[1];
  if (found === null) return null;
  return parseProofText(found);
}

/**
 * Collects evidence at turn settlement and persists runs/<id>/proof.json:
 * the workspace .executor-proof.json wins (the executor side's main channel); without it, extraction falls back to
 * the final reply's ```executor-proof block. Neither present, or content that fails the format: the leftover
 * proof.json is deleted and null returns —
 * the previous turn's evidence must never pass as this turn's (reusing old evidence is worse than having none).
 * Scrubbed by value before persisting (secret values go into no runs file, the same red line as pending.json).
 * No file/parse error is ever rethrown: evidence collection failing must not wreck the turn settlement itself.
 */
/**
 * Baseline snapshot of the evidence file at turn start: records whether the workspace .executor-proof.json exists,
 * its content and its stat fingerprint. At settlement, a fingerprint identical to the baseline = not written this
 * turn, so it is not claimed —
 * the executor side may simply have failed to clean up the previous turn's file, and old evidence must never pass as this turn's.
 */
export function snapshotProofFile(cwd) {
  try {
    const file = path.join(cwd, PROOF_FILE_NAME);
    const st = statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, content: readFileSync(file, 'utf8') };
  } catch {
    return { exists: false };
  }
}

/** Whether the file changed relative to the baseline: absent↔present, or any difference in inode/size/mtime or content counts as touched this turn. */
function proofFileChanged(cwd, baseline) {
  const file = path.join(cwd, PROOF_FILE_NAME);
  let st = null;
  try {
    st = statSync(file);
  } catch {
    return baseline?.exists === true ? 'removed' : null; // absent before and now: no change
  }
  if (!baseline?.exists) return 'created';
  if (st.ino !== baseline.ino || st.size !== baseline.size || st.mtimeMs !== baseline.mtimeMs) return 'modified';
  let content = null;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return 'unreadable';
  }
  return content !== baseline.content ? 'modified' : null;
}

export function collectProof({ cwd, dir, messageText, secrets, baseline }) {
  try {
    const proofPath = path.join(dir, 'proof.json');
    let proof = null;
    let source = null;
    // The workspace file is claimed only when it changed relative to the turn-start baseline — a stale file with an
    // identical fingerprint is skipped.
    // Without a baseline (unit tests / direct calls) the loose semantics apply: the file being there counts as
    // claimed; the runner always passes the snapshot explicitly
    const changed = baseline === undefined ? (existsSync(path.join(cwd, PROOF_FILE_NAME)) ? 'unknown-baseline' : null) : proofFileChanged(cwd, baseline);
    if (changed && changed !== 'removed') {
      const file = path.join(cwd, PROOF_FILE_NAME);
      try {
        proof = parseProofText(readFileSync(file, 'utf8'));
        source = proof ? 'workspace-file' : null;
      } catch {
        proof = null; // unreadable: fall back to the message
      }
    }
    if (!proof) {
      proof = parseProofFromMessage(messageText);
      source = proof ? 'message-fence' : null;
    }
    if (!proof) {
      try {
        unlinkSync(proofPath); // the previous turn's leftover must be cleared: old evidence passing as new is worse than no evidence
      } catch { /* absent or the directory is gone: a failed cleanup does not affect settlement (readers treat bad JSON/empty files as null) */ }
      return null;
    }
    const scrubbed = scrubDeep(proof, secrets);
    writeJsonAtomic(proofPath, { ...scrubbed, source, collectedAt: new Date().toISOString() });
    return scrubbed;
  } catch {
    return null;
  }
}

/**
 * Archives the workspace .executor-checkpoint.md into runs/<id>/checkpoint.md.
 * Returns null when the workspace has none (whatever is already in runs is not deleted: the previous turn's
 * checkpoint still has value before the resume happens).
 * Failures are not rethrown.
 */
export function archiveCheckpoint({ cwd, dir, secrets }) {
  try {
    const src = path.join(cwd, CHECKPOINT_FILE_NAME);
    if (!existsSync(src)) return null;
    const dst = path.join(dir, 'checkpoint.md');
    // The same red line as proof.json — scrubbed by value before it enters the long-term record, written atomically with 0600 private permissions.
    // The source file is only read (readFileSync), never copied and then modified: copyFileSync would land the
    // original (including unscrubbed sensitive values) into runs/ wholesale, which amounts to opening a bypass in the protection
    const text = scrubValues(readFileSync(src, 'utf8'), secrets ?? []);
    writeFileAtomic(dst, text);
    return dst;
  } catch {
    return null;
  }
}

/**
 * The resume command for a timed-out/cancelled turn: it is only worth giving when the workspace really has changes
 * or a checkpoint file exists —
 * for a turn with neither, starting over is cleaner than rereading the checkpoint.
 * Returns a shell command that can be copied whole in one line; null when the conditions are not met.
 */
export function resumeHintFor({ sessionId, task, checkpointPath, hasChanges }) {
  if (!hasChanges && !checkpointPath) return null;
  const readWhat = checkpointPath ? `read ${checkpointPath} first` : 'check git status first';
  const instruction = `${readWhat}, then finish the remaining work from the checkpoint; do not repeat completed steps.`;
  const parts = ['zcode-executor', 'send', sessionId, shQuote(instruction)];
  if (typeof task === 'string' && task !== '') parts.push('--task', shQuote(task));
  return parts.join(' ');
}

/** Reads proof.json and folds it into a digest the upstream can judge at a glance; a missing file or bad JSON returns null. */
export function proofSummaryOf(dir) {
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(path.join(dir, 'proof.json'), 'utf8'));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.commands)) return null;
  return {
    commands: raw.commands.length,
    failed: raw.commands.filter((c) => Number.isInteger(c?.exitCode) && c.exitCode !== 0).length,
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.length : 0,
    unverified: Array.isArray(raw.unverified) ? raw.unverified.length : 0,
    prematureStop: raw.prematureStop === true,
  };
}

/**
 * The investigate damage-control hint: when the task type is investigate, the turn is still running and has passed
 * the threshold, give the upstream foreman a copy-ready --steer command that injects "stop patching, write a
 * minimal reproduction script and report the current state".
 * The threshold is computed from state.current.startedAt (the real wait, not a glance at the wall-clock difference).
 * Not investigate, still inside the threshold, or no state all return null.
 */
export function investigateSteerHint({ state, sessionId, nowMs = Date.now(), thresholdSec = INVESTIGATE_STOP_LOSS_SEC }) {
  const current = state?.current;
  if (!current || current.taskType !== 'investigate') return null;
  const startedMs = Date.parse(current.startedAt ?? '');
  if (!Number.isFinite(startedMs)) return null;
  const elapsedSec = Math.floor((nowMs - startedMs) / 1000);
  if (elapsedSec < thresholdSec) return null;
  const command = `zcode-executor send ${sessionId} ${shQuote('The investigation has exceeded its time limit without settling. Stop patching: write a minimal reproduction/falsification script instead, and report the current root-cause hypothesis and what has been ruled out.')} --steer`;
  return { taskType: 'investigate', elapsedSec, thresholdSec, command };
}
