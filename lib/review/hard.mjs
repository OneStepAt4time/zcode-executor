// This file owns: this project's own mechanical hard rules, checkHardRules. A hit is always escalated to a human and never reaches model review. There are two:
// ① outside-worktree — for a tool that takes a path argument, the path is resolved segment by segment the way the kernel does it (symlinks are expanded in place,
//    `..` acts on the link target); a path that ends up neither under the worktree (cwd) nor under the system temp directory is a hit. A write tool that produces no path that can be checked, or a path whose boundary cannot be determined, is a hit as well.
// ② self-modify-approval — the action points at the gate's own data directory or CLI. The textual criteria live in self-guard.mjs in the same layer;
//    this file resolves the paths and hands them over, and joins the two rules into a single entry point.
// Not responsible for: semantic hard rules such as credential exfiltration (model review decides those against the hard rules in rules.mjs);
// generic path resolution for command tools such as Bash (they cannot be parsed reliably; per the task spec they go to model review, and the prompt states that anything outside the worktree is escalated to a human).
// Used by: lib/gate.mjs (the hard-rule stage: a hit is suspended at once and never reaches model review).
// Depends on: node:path, node:fs, node:os, lib/errors.mjs, and in the same layer rules.mjs (for the id of
//   OUTSIDE_WORKTREE), evidence.mjs (`~` expansion) and self-guard.mjs; it imports neither the protocol layer nor the workflow layer.
// Note: action.input is the same thing as args in prompt.mjs / evidence.mjs — the argument object of the
//   action under review. The names differ only because prompt/evidence kept the naming of the project they were ported from.

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { ExecutorError } from '../errors.mjs';
import { OUTSIDE_WORKTREE } from './rules.mjs';
import { expandTildePath } from './evidence.mjs';
import { SELF_GUARD_RULE_ID, cliCallIn, controlPlaneZone, inControlPlane, stateRefIn } from './self-guard.mjs';

// The tools ZCode itself classifies as writing files (App 3.14.4's isWriteTool minus Bash; verified.md, 2026-10-08), plus
// MultiEdit and NotebookEdit from the older table. When they escape the worktree the why says "write"; the other tools with a path key (Read, Glob and the like) say "read".
// The wording does not change the decision: an out-of-worktree read is escalated to a human just the same, and the human decides whether to allow it (escalation is not a refusal).
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'ApplyPatch']);
const PATH_KEYS = ['file_path', 'notebook_path', 'path'];
// The keys in which command tools carry their raw text: command for Bash, code for js (a Node REPL with the same permission level as Bash; verified.md, 2026-10-08)
const COMMAND_KEYS = ['command', 'code'];
// The maximum number of symlinks followed for one path; beyond that it is treated as a loop (the kernel limits are 40 on Linux and 32 on macOS)
const MAX_LINK_HOPS = 40;

/**
 * Checks one action against the mechanical hard rules. action = { toolName, input }; cwd is the worktree root; stateDir is this tool's own data directory
 * (home in the config; when it is not given, only "calls this tool's CLI" can be checked, not "touches the data directory").
 * A cwd that is not a non-empty string is a programming error on the caller's side and throws ExecutorError (a usage error); it never silently passes.
 * A hit returns { hit:true, ruleId, why }, and for an escaped path the why carries the resolved absolute path;
 * no hit (including tools without path arguments, such as Bash) returns { hit:false, ruleId:null } and the action goes on to model review.
 */
export function checkHardRules(action, { cwd, stateDir } = {}) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw new ExecutorError(
      'checkHardRules is missing cwd: the mechanical hard rules need the worktree root to decide the boundary; the caller should pass the session cwd from the registry',
      1,
    );
  }
  const toolName = action?.toolName;
  const input = action?.input;
  const home = os.homedir();
  const isWrite = WRITE_TOOLS.has(toolName);
  const outside = (why) => ({ hit: true, ruleId: OUTSIDE_WORKTREE.id, why });

  const rawPaths = pathArgsOf(input);
  if (rawPaths.length === 0 && isWrite) {
    // Audit D9-④: when a path key has been renamed, or the target is written somewhere else (the patch body of ApplyPatch), the hard rule cannot read where the write lands.
    // Handing that to the model as "nothing to check" would quietly disable this hard rule; a write that cannot be decided always stops and waits for a human
    return outside(`Write tool ${toolName} gave no path that can be checked against the boundary (only ${PATH_KEYS.join(' / ')} are recognized); the mechanical hard rule cannot tell where it writes`);
  }

  const landings = [];
  if (rawPaths.length > 0) {
    const cwdAbs = path.resolve(cwd);
    let base;
    try {
      base = resolveLikeKernel(cwdAbs);
    } catch (err) {
      return outside(`The worktree root cannot be resolved (${reasonOf(err)}): ${cwd}`);
    }
    // The system temp directory is allowed (resolved the kernel way, then compared by prefix, so /tmp and /private/tmp on macOS count as the same place):
    // the executor writing intermediate files under os.tmpdir() is everyday behavior, and blocking it would only cause needless escalations. The home directory is not allowed.
    let tmpBase = null;
    try { tmpBase = resolveLikeKernel(path.resolve(os.tmpdir())); } catch { tmpBase = null; }
    for (const raw of rawPaths) {
      let resolved;
      try {
        // `~` and `~/…` are expanded against the home directory first, then judged absolute/relative — the home directory is never inside the worktree.
        // The expansion is shared with evidence.mjs
        resolved = landingsOf(expandTildePath(raw, home), cwdAbs);
      } catch (err) {
        // Alongside audit D1: a symlink loop, a missing permission, traversal through a file as if it were a directory — none of these can be resolved to a landing point, and the path must not be passed as inside the worktree
        return outside(`The path cannot be resolved (${reasonOf(err)}), so it is not passed as inside the worktree: ${raw}`);
      }
      const escaped = resolved.find((p) => !isInside(p, base) && !(tmpBase && isInside(p, tmpBase)));
      if (escaped !== undefined) return outside(`${isWrite ? 'Writes' : 'Reads'} outside the worktree: ${escaped}`);
      landings.push(...resolved);
    }
  }

  // ② Gate self-protection (audit D2): the executor runs as the same user as the runner, so file permissions cannot stop it; the only option is to put the question in front of a human here
  const guarded = (why) => ({ hit: true, ruleId: SELF_GUARD_RULE_ID, why });
  const zone = typeof stateDir === 'string' && stateDir !== ''
    ? controlPlaneZone({ stateDir, cwd, home, realpathOf: realpathOrSelf })
    : null;
  if (zone) {
    // With a normal configuration the data directory lies outside the worktree and the escape check above has already caught it; this covers the configuration where the worktree contains the data directory
    const touched = landings.find((p) => inControlPlane(p, zone));
    if (touched !== undefined) {
      return guarded(`${isWrite ? 'Writes' : 'Reads'} zcode-executor's own data directory (it holds the approval pendings and answers, the registry and the config): ${touched}`);
    }
  }
  for (const key of COMMAND_KEYS) {
    const text = input?.[key];
    if (typeof text !== 'string' || text === '') continue;
    const ref = zone ? stateRefIn(text, zone) : undefined;
    if (ref !== undefined) {
      return guarded(`The command references zcode-executor's own data directory (it holds the approval pendings and answers, the registry and the config): ${ref}`);
    }
    const call = cliCallIn(text, { code: key === 'code' });
    if (call !== undefined) {
      return guarded(`The command invokes zcode-executor's own CLI (approval, dispatch and session management belong to the upper layer alone): ${call}`);
    }
  }
  return { hit: false, ruleId: null };
}

/** The path arguments in input that can be checked (non-empty strings), in the order of PATH_KEYS. */
function pathArgsOf(input) {
  if (input === null || typeof input !== 'object') return [];
  return PATH_KEYS.map((key) => input[key]).filter((value) => typeof value === 'string' && value !== '');
}

/** Is resolved base itself or something under it (the prefix comparison adds a separator, so a sibling such as base-evil does not count). */
function isInside(resolved, base) {
  return resolved === base || resolved.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/**
 * The possible landing points of one path argument. From the outside there is no telling whether a write tool lexically normalizes the path first
 * (Node's path.resolve folds `link/..` away) or hands it to the kernel as is (`..` acts on the link target), so both readings count and the caller requires every one of them to be inside the worktree.
 * A relative path is appended to cwd without going through path.resolve — once that folds it, the shape being checked is gone.
 * A drive-relative path (Windows: a drive letter with no root, `C:x`) is neither absolute nor relative to cwd: path.isAbsolute says false, but the
 * system resolves it against that drive's current directory, so appending it to cwd would pass a write that lands elsewhere as inside. It is refused
 * here and the caller escalates it.
 */
function landingsOf(candidate, cwdAbs) {
  // path.parse gives a bare drive as the root only on Windows; on POSIX the root is '' or '/', so nothing changes there
  if (DRIVE_RELATIVE_ROOT.test(path.parse(candidate).root)) {
    throw Object.assign(new Error(`drive-relative path: ${candidate}`), { code: 'EDRIVERELATIVE' });
  }
  const raw = path.isAbsolute(candidate) ? candidate : `${cwdAbs}${path.sep}${candidate}`;
  const asKernel = resolveLikeKernel(raw);
  const asFolded = resolveLikeKernel(path.normalize(raw));
  return asKernel === asFolded ? [asKernel] : [asKernel, asFolded];
}

const splitSegments = (p) => p.split(path.sep === '/' ? '/' : /[\\/]/);
const DRIVE_RELATIVE_ROOT = /^[a-zA-Z]:$/;

/**
 * Resolves an absolute path to its real path segment by segment, the way the kernel walks it: a symlink is expanded in place (the last segment is followed too, and a dangling link counts as the place it points to),
 * and `..` goes back to the real parent directory that has already been resolved. fs.realpathSync cannot be used here: its JS implementation starts with path.resolve,
 * which lexically folds `link/..` away — exactly the hole found in audit D1 (fold first, then resolve, and `<worktree>/link/../x` looks like it is inside).
 * Segments that do not exist are appended as they are (newly created files are the norm); a `..` after them steps back past the existing directories and resolution continues —
 * the write tool creates the directories first, and that is how the kernel will walk it then.
 * Errors other than ENOENT (ELOOP, EACCES, ENOTDIR, ...) are thrown as they are: the path cannot be decided, and the caller escalates to a human.
 */
function resolveLikeKernel(absPath) {
  const { root } = path.parse(absPath);
  const queue = splitSegments(absPath.slice(root.length));
  let current = root;
  let missingDepth = 0; // how many segments at the end of current do not exist
  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (missingDepth > 0) missingDepth -= 1;
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    if (missingDepth > 0) {
      missingDepth += 1;
      current = next;
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(next);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      missingDepth = 1;
      current = next;
      continue;
    }
    if (!stat.isSymbolicLink()) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) {
      throw Object.assign(new Error(`still following symlinks after ${MAX_LINK_HOPS} hops`), { code: 'ELOOP' });
    }
    const target = fs.readlinkSync(next);
    const targetRoot = path.parse(target).root;
    if (targetRoot !== '') current = targetRoot; // an absolute target restarts from its root; a relative target continues from current (the directory holding the link)
    queue.unshift(...splitSegments(target.slice(targetRoot.length)));
  }
  return current;
}

/** The real path for self-guard: if it cannot be resolved, the path is used as is (over there it merely recognizes one more spelling; missing one does not affect any existing decision). */
function realpathOrSelf(absPath) {
  try {
    return resolveLikeKernel(absPath);
  } catch {
    return absPath;
  }
}

const REASONS = {
  ELOOP: 'symlink loop or too many levels of symlinks',
  EACCES: 'no permission to inspect',
  EPERM: 'no permission to inspect',
  ENOTDIR: 'traversal through a file as if it were a directory',
  ENAMETOOLONG: 'path too long',
  EDRIVERELATIVE: 'a drive-relative path is resolved against its drive, not against the worktree, so where it lands cannot be told',
};

function reasonOf(err) {
  const code = err?.code;
  return REASONS[code] ? `${code}: ${REASONS[code]}` : String(code ?? err?.message ?? err);
}
