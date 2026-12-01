// lib/cli/common.mjs — helpers shared by the shell's subcommands:
// flag parsing, the USAGE and command list, printing config warnings, worktree detection, --stream
// printing, the pending read and answer receipt shared by approve/deny/answer, and the human-readable
// off-peak dispatch lines shared by status/follow/send (offPeakLines).
// It also has the human lines for a pending plan approval (planApprovalHint / planTextLines), shared by
// status, send --wait and follow.
// There is no version gate anymore since 3.12 (`--version` prints 0.16.5 on both 3.11 and 3.12,
// verified.md "3.12.2 direct probe measurements", 2026-09-18);
// doctor instead checks whether the builtin provider file exists, and the version comparison was removed.
// Does not import the protocol layer; runs-directory and lock judgments go through lib/runs, the
// registry through lib/registry.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ExecutorError } from '../errors.mjs';
import { livePidOf, readLast, runsDirOf, tailEvents } from '../runs.mjs';
import { proofSummaryOf } from '../proof.mjs';
import { PATH_TOOLS, parseTurn, turnEvents } from '../tool-summary.mjs';
// RULES §1 exception: the shell may use the gate layer's pure functions (readPending etc.) directly,
// without going through the workflow layer
import { readPending } from '../pending.mjs';
import { ruleById } from '../review/rules.mjs';
import { getSession } from '../registry.mjs';
import { BUSY_PHASES, MAX_TICKETS, offPeakBusy, offPeakResumable, readOffPeak, resumeHint } from '../offpeak-send.mjs';
import { formatLocalTime } from '../offpeak.mjs';

export const COMMANDS = ['doctor', 'models', 'list', 'new', 'send', 'follow', 'status', 'cancel', 'approve', 'deny', 'answer', 'quota', 'watch', 'transcript'];
/** Settled outcome → exit code (PRD section 4). send/follow share one copy. */
export const EXIT_BY_OUTCOME = { done: 0, timeout: 3, failed: 4, exited: 4, cancelled: 4 };
export const USAGE = `Usage: zcode-executor <command> [arguments]
Commands: ${COMMANDS.join(', ')} (all commands support --json; _runner is an internal command)
doctor: doctor [--offpeak] [--json] (--offpeak runs only item ⑤, the off-peak API self-check)
quota: quota [--json] (how many off-peak tickets this tool took today and whether the server allows a take now; zero quota)
watch: watch [--json] (read-only and resident, for the observation panel)
transcript: transcript <id> [--tail N] [--json] (read-only chat of one session, zero tokens)
new: new --cwd <absolute path> [--title T] [--tier fast|strong] [--mode plan|build] [--thought level] [--deny "tool ..."] [--provider id] [--json]
session mode: --mode build (the default) lets zcode edit right away. --mode plan starts the zcode session in plan mode: it only reads
  the code and proposes a plan, then suspends on a plan approval (exit code 5; status prints the plan text).
  approve <id> accepts the plan and zcode goes on in build mode; answer <id> -- <feedback> sends feedback instead
  and zcode revises the plan; deny <id> rejects it without feedback.
send: send <id> <text|-> [--task file] [--wait] [--timeout sec] [--steer | --offpeak] [--task-type feature|bugfix|investigate] [--checkpoint] [--stream] [--json]; send <id> --offpeak --resume continues an unclosed off-peak dispatch
follow: follow <id> [--timeout sec] [--stream] [--json]
status: status <id> [--tools N] [--json]
cancel: cancel <id>
approve/deny: approve|deny <id> [--json]
answer: answer <id> [--] <value...> [--json] (when values start with --, separate them with -- first; one comma-separated argument for multi-select)`;

export function parseFlags(argv, { value = [], boolean = [] } = {}) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a); // positional arguments (e.g. send's id and text; '-' means stdin)
      continue;
    }
    if (boolean.includes(a)) {
      flags[a.slice(2)] = true;
      continue;
    }
    if (value.includes(a)) {
      const v = argv[++i];
      if (v === undefined) throw new ExecutorError(`the flag ${a} is missing a value`, 1);
      flags[a.slice(2)] = v;
      continue;
    }
    throw new ExecutorError(`unknown flag ${a}`, 1);
  }
  flags.positional = positional;
  return flags;
}

/** loadConfig's config warnings (unknown keys etc.) are printed here, one per line. */
export function sayConfigWarnings(cmd, config) {
  for (const w of config?.warnings ?? []) console.error(`${cmd}: warning: ${w}`);
}

/** Slim a model entry (settings.model.available shape) into {providerId, modelId, label}, for --json and the human-readable line. */
export function slimModel(model) {
  if (!model?.ref) return null;
  return { providerId: model.ref.providerId, modelId: model.ref.modelId, label: model.label ?? model.ref.modelId };
}

const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

/**
 * git -C cwd rev-parse --git-dir --git-common-dir: only when the two differ is it a worktree; a
 * non-git directory counts as a non-worktree.
 * repoRoot is the original repository's (main worktree's) root: when the common dir is named .git,
 * take its parent; null for a non-worktree or a bare repository.
 * repo is the owning repository (CONTEXT.md "owning repository", SPEC-watch-pane C): when the common
 * dir is named .git take its parent, whether or not it is a worktree — when cwd is the main
 * repository itself, repo is cwd itself while repoRoot stays null; null for a bare repository
 * (not named .git).
 */
export function worktreeStatus(dir) {
  // git hooks carry GIT_DIR and friends, which override -C: measured on 2026-10-02, when GIT_DIR
  // pointed at another repository's worktree, a plain directory was also judged to be that
  // repository's worktree, and the gate would read project docs from there
  const env = { ...process.env };
  for (const key of GIT_LOCATION_ENV) delete env[key];
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--git-dir', '--git-common-dir'], {
      env,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'], // git's native errors must not leak to our stderr
    });
    const [gitDir, commonDir] = out.trim().split('\n').map((l) => l.trim());
    const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(dir, p));
    const isWorktree = Boolean(gitDir && commonDir) && abs(gitDir) !== abs(commonDir);
    const repoRoot = isWorktree && path.basename(abs(commonDir)) === '.git' ? path.dirname(abs(commonDir)) : null;
    // repo must be the real path: when cwd is a symlink to the main repository, git reports the
    // relative .git and the joined path would be the link's path;
    // watch string-compares repo against repository paths computed elsewhere, and any one side not
    // being the real path breaks the comparison
    let repo = null;
    if (commonDir && path.basename(abs(commonDir)) === '.git') {
      try {
        repo = realpathSync(path.dirname(abs(commonDir)));
      } catch {
        repo = null; // the directory is gone etc., realpath failed: prefer missing over wrong (isWorktree/repoRoot are unaffected)
      }
    }
    return { isWorktree, repoRoot, repo };
  } catch {
    return { isWorktree: false, repoRoot: null, repo: null }; // not a git repository (or git unavailable): warn only, never reject
  }
}

// The owning repository is cached by cwd (SPEC-watch-pane C): one git query per cwd per process,
// no expiry — the resident watch uses it too, and sessions whose execution copy was deleted have
// already ended anyway
const repoByCwd = new Map();

/**
 * The session's owning repository (CONTEXT.md "owning repository"): the registry's repoRoot (the
 * original repository new recorded) wins — it was stored without realpath, so realpath it here too,
 * matching the hello/by-cwd convention; if the directory is gone, return it as-is;
 * when absent and cwd exists, compute worktreeStatus().repo on the spot (also set when cwd is the
 * main repository); null when cwd doesn't exist, isn't a git repository, or is a bare repository.
 * Difference from repoRoot: when cwd is the main repository itself, only repo has a value.
 */
export function repoOf(entry) {
  const repoRoot = entry?.repoRoot;
  if (repoRoot) {
    try {
      return realpathSync(repoRoot);
    } catch {
      return repoRoot;
    }
  }
  const cwd = entry?.cwd;
  if (!cwd || !existsSync(cwd)) return null; // check existence first: nearly forty percent of registered cwds on this machine are deleted; don't spawn git for nothing
  if (repoByCwd.has(cwd)) return repoByCwd.get(cwd);
  const repo = worktreeStatus(cwd).repo;
  // null is not cached: a transient git failure (timeout, high load) must not make the resident
  // watch remember this session as having no repository forever;
  // the cost is that directories that truly aren't git repositories spawn git again each round —
  // small volume, acceptable
  if (repo !== null) repoByCwd.set(cwd, repo);
  return repo;
}

/**
 * The --stream stderr printer (shared by send --stream and follow --stream):
 * model.streaming's text_delta is joined and flushed per line (prefix stream:), tool.updated prints
 * toolName kind.
 */
export function createStreamPrinter() {
  let buffer = '';
  return {
    feed(events) {
      for (const ev of events) {
        if (ev.type === 'model.streaming' && ev.payload?.kind === 'text_delta') {
          buffer += ev.payload?.delta ?? '';
          let idx;
          while ((idx = buffer.indexOf('\n')) !== -1) {
            console.error(`stream: ${buffer.slice(0, idx)}`);
            buffer = buffer.slice(idx + 1);
          }
        } else if (ev.type === 'tool.updated') {
          console.error(`stream: ${ev.payload?.toolName ?? '?'} ${ev.payload?.kind ?? ''}`.trimEnd());
        }
      }
    },
    flush() {
      if (buffer) {
        console.error(`stream: ${buffer}`);
        buffer = '';
      }
    },
  };
}

/**
 * The pending read shared by approve/deny/answer: the session must be in the registry (else 2),
 * there must be a pending (else 2 "there is no pending request right now"), and the runner must be
 * alive (else 2 "the runner is gone", and answer.json is not written).
 * Returns { dir, pendingPath, answerPath, pending, pendingKind, entry }, where entry is the registry
 * entry (--json takes zcode's sess_ from here).
 */
export function requirePending(config, id) {
  const entry = getSession(config.home, id); // not in the registry → 2
  const dir = runsDirOf(config.home, id);
  const pendingPath = path.join(dir, 'pending.json');
  const answerPath = path.join(dir, 'answer.json');
  // readPending: ENOENT returns null (no pending); bad JSON throws → wrapped into a clear 2
  let pending;
  try {
    pending = readPending(pendingPath);
  } catch (err) {
    throw new ExecutorError(`pending.json cannot be read; use status to check or send again: ${err?.message ?? err}`, 2);
  }
  if (!pending) {
    throw new ExecutorError('there is no pending request right now; use status to see the current state. approve/deny/answer are only available with an approval or question pending', 2);
  }
  if (!livePidOf(config.home, id)) {
    throw new ExecutorError('the runner is gone; the pending is stale. Send a new dispatch and handle it then', 2);
  }
  return { dir, pendingPath, answerPath, pending, pendingKind: pending.kind, entry };
}

/** The tolerant pending read shared by the four read-only commands status/send/follow/cancel: bad JSON gets a clear error, no raw crash. */
export function readPendingChecked(pendingPath) {
  try {
    return readPending(pendingPath);
  } catch (err) {
    throw new ExecutorError(`pending.json failed to parse (${err?.message ?? err}). Delete this file or send a new dispatch`, 1);
  }
}

/**
 * The rule's original text under the human-readable pending line: when pending.json carries a
 * ruleId, the wording is restored by id so the reader need not look up the rule table. ruleById is a
 * gate-layer pure function, accessed directly under the same RULES §1 exception.
 */
export function printPendingRuleNote(pending) {
  const rule = pending?.ruleId ? ruleById(pending.ruleId) : null;
  if (rule) console.log(`    rule ${rule.id}: ${rule.blocks ?? rule.allows ?? ''}`);
}

/** The three ways to answer a pending plan approval; the text after the "pending" label in status / send --wait / follow. */
export function planApprovalHint(id) {
  return `approve ${id} to let zcode build it; answer ${id} -- <feedback> to have the plan revised; deny ${id} to reject it`;
}

/**
 * The plan text of a pending plan approval as output lines, one per plan line, each under indent (empty plan
 * lines stay empty). zcode sent no plan text: one line saying so, so the approval is never shown as a blank.
 */
export function planTextLines(plan, indent = '') {
  const text = typeof plan === 'string' ? plan : '';
  const lines = text === '' ? ['(zcode sent no plan text)'] : text.split(/\r?\n/);
  return lines.map((line) => (line === '' ? '' : `${indent}${line}`));
}

/**
 * Wait for the answer to be consumed by the runner and collect the receipt event:
 * judged by requestId — pending.json disappearing, or the pending's requestId having been replaced
 * with a new one (a second pending took over within the same turn), both count as consumed; at the
 * same time look in events.jsonl for the executor.* receipt event with that requestId.
 * events is read once outside the loop to get the offset; each round only reads the increment —
 * never rescan the whole file.
 * Returns { applied, event }: applied=false means the wait timed out without the pending being
 * consumed (report it honestly; never claim success).
 */
export async function waitAnswerOutcome({ config, id, requestId, pendingPath, timeoutMs }) {
  // Tests can shorten the 5-second wait tail via an environment variable; normal use still waits 5 seconds
  const waitMs = (timeoutMs ?? Number(process.env.ZCODE_EXECUTOR_ANSWER_WAIT_MS)) || 5000;
  const deadline = Date.now() + waitMs;
  let offset = tailEvents(config.home, id, { fromOffset: 0 }).nextOffset;
  for (;;) {
    const pending = readPendingChecked(pendingPath);
    // tailEvents is a tolerant read: bad JSON lines are skipped; events.jsonl also contains
    // {method, params}-shaped notification lines (live process/mcpTelemetry etc.) with no type,
    // which must not be matched as receipts
    const { events, nextOffset } = tailEvents(config.home, id, { fromOffset: offset });
    offset = nextOffset;
    const event =
      [...events]
        .reverse()
        .find((e) => typeof e.type === 'string' && e.type.startsWith('executor.') && e.requestId === requestId) ?? null;
    // The receipt event is persisted in the runner before pending.json is deleted, so seeing it also
    // counts as consumed —
    // otherwise a slow machine would hit the intermediate state "event there, file not yet deleted"
    // and falsely report false
    const consumed = !pending || pending.requestId !== requestId || event !== null;
    if (consumed) return { applied: true, event };
    if (Date.now() >= deadline) return { applied: false, event: null };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * This turn's summary: executor.gate counts and tool call statistics after the most recent
 * executor.send.
 * Call parsing shares lib/tool-summary.mjs's parseTurn (SPEC-watch-pane A/B); this only computes the
 * three things send/follow print. Gate counts: allow/ask by decision, hard/fast/slow by stage
 * (review-fast / review-slow).
 * files: basenames of Write/Edit-family tools' input.file_path, deduped, at most 10; bashCount: the
 * number of Bash calls.
 */
export function summarizeTurn(home, id) {
  const { events } = tailEvents(home, id, { fromOffset: 0 });
  const turn = turnEvents(events);
  const gate = { allow: 0, ask: 0, hard: 0, fast: 0, slow: 0 };
  for (const e of turn) {
    if (e.type !== 'executor.gate') continue;
    if (e.decision === 'allow') gate.allow += 1;
    if (e.decision === 'ask') gate.ask += 1;
    if (e.stage === 'hard') gate.hard += 1;
    if (e.stage === 'review-fast') gate.fast += 1;
    if (e.stage === 'review-slow') gate.slow += 1;
  }
  const { calls } = parseTurn(turn);
  const files = [];
  const seenFiles = new Set();
  let bashCount = 0;
  for (const call of calls) {
    if (call.toolName === 'Bash') bashCount += 1;
    const filePath = PATH_TOOLS.has(call.toolName) ? call.input?.file_path : undefined;
    if (typeof filePath === 'string' && files.length < 10 && !seenFiles.has(path.basename(filePath))) {
      seenFiles.add(path.basename(filePath));
      files.push(path.basename(filePath));
    }
  }
  return { gate, files, bashCount };
}

/** The human-readable summary when send/follow ends. */
export function printTurnSummary(home, id) {
  const s = summarizeTurn(home, id);
  const files = s.files.length > 0 ? s.files.join(', ') : 'no file changes';
  console.log(`gate: allowed ${s.gate.allow} (hard-rule suspensions ${s.gate.hard}, fast review ${s.gate.fast}, slow review ${s.gate.slow}, escalated to human ${s.gate.ask})`);
  console.log(`changes: ${files}; ${s.bashCount} Bash call(s)`);
  // prematureStop or a failed command is a send-back signal; no proof.json means don't bother
  const proof = proofSummaryOf(runsDirOf(home, id));
  if (proof) {
    console.log(
      `evidence: ${proof.commands} command(s) (${proof.failed} failed), ${proof.artifacts} artifact(s), ${proof.unverified} unverified`
        + (proof.prematureStop ? ' — ⚠ the executor self-reported stopping early; acceptance will be strict' : ''),
    );
  }
  const last = readLast(home, id);
  if (typeof last?.resumeHint === 'string') console.log(`resume: ${last.resumeHint}`);
}

/** The queued line (no prefix); returns null when phase is not queued / ready. send --stream prints it on every poll. */
export function offPeakQueueLine(op) {
  const ticket = `ticket ${op?.ticketId}, ticket ${op?.ticketCount ?? 1}/${MAX_TICKETS}`;
  if (op?.phase === 'queued') return `off-peak: queued in position ${op.position ?? '?'} (${ticket})`;
  if (op?.phase === 'ready') return `off-peak: ticket ready, waiting to start (${ticket})`;
  return null;
}

/**
 * The extra human-readable lines status / follow show during an off-peak dispatch (SPEC-offpeak E),
 * without indentation or prefix; an empty array when there is nothing to say.
 * While the session is held by an off-peak dispatch (offPeakBusy): one line while queued / running,
 * another on how to resume when the runner is gone; one line for an orphan record nobody is
 * handling; one line for a ticket that failed to settle.
 */
export function offPeakLines(home, id) {
  const op = readOffPeak(home, id);
  if (!op) return [];
  const lines = [];
  const busy = offPeakBusy(home, id);
  const queueLine = busy ? offPeakQueueLine(op) : null;
  if (queueLine) lines.push(queueLine);
  if (busy && op.phase === 'running') {
    const deadline = op.activeDeadline ? `deadline ${formatLocalTime(op.activeDeadline)}` : 'unknown deadline';
    lines.push(`off-peak: running (ticket ${op.ticketId}, ${deadline})`);
  }
  if (busy && !livePidOf(home, id)) {
    const resumable = offPeakResumable(home, id);
    lines.push(`off-peak: ${resumable.reason ? `ticket ${op.ticketId} was left unclosed and the runner is gone: cancel will settle it` : resumeHint(id, resumable.offPeakId)}`);
  } else if (!busy && BUSY_PHASES.has(op.phase)) {
    lines.push(`off-peak: ticket ${op.ticketId} was left unclosed with no runner handling it: cancel or the next send will settle it`);
  }
  const unsettled = (op.unsettledTickets ?? []).map((u) => u.ticketId);
  if (unsettled.length > 0) lines.push(`off-peak: ticket(s) ${unsettled.join(', ')} not settled`);
  return lines;
}
