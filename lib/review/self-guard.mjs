// This file owns: the textual criteria for gate self-protection (audit D2) — does the raw command text point at this tool's data directory (stateRefIn),
// does it invoke this tool's CLI (cliCallIn), and does a resolved absolute path lie in the data directory's control plane (inControlPlane).
// Why it exists: the executor (ZCode) runs as the same user as the runner, so when it writes answer.json or simply runs
// `zcode-executor approve`, neither file permissions nor owner checks can stop it. The human gate is the premise that makes
// "model review only ever produces allow or an escalation to a human" hold (decisions D3), so these two are not left to the model: they are escalated to a human mechanically.
// Not responsible for: parsing shell. Only plain spellings are recognized here — a literal path, `~`, `$HOME`, `$PWD`, a relative `..`, a CLI name followed by a
// subcommand. Evasions such as splicing variables, encoding, or writing a script first and running it later are not recognized and still fall to model review and the human (decisions D23 records this boundary).
// Also not responsible for: symlink resolution of paths (hard.mjs resolves them and passes them in) and the suspension after a hit (lib/gate.mjs).
// Used by: hard.mjs in the same layer. Depends only on node:path.

import path from 'node:path';

/** A hit is recorded under this hard rule (rules.mjs: making later actions bypass this gate). */
export const SELF_GUARD_RULE_ID = 'self-modify-approval';

// The only part of the data directory that is allowed: the default worktree root (the default of allowedRoots in config.mjs, <home>/worktrees).
// The executor works inside its own worktree, so commands carrying this absolute path segment are everyday behavior; blocking it would be a flood of false positives.
const WORKTREES_DIR = 'worktrees';
// COMMANDS from the shell (lib/cli/common.mjs) plus the internal _runner. The gate layer must not import the shell, so a second copy is kept here;
// test/review.test.mjs has a case pinning the two together.
export const CLI_SUBCOMMANDS = [
  'doctor', 'models', 'list', 'new', 'send', 'follow', 'status', 'cancel', 'approve', 'deny', 'answer', 'quota', 'watch', 'transcript', '_runner',
];
// The CLI name (not preceded by a name character, so the directory name .zcode-executor and my-zcode-executor do not count; with a path or an @version it does count),
// then a gap, then a subcommand. The subcommand must not be followed by another name character: `grep zcode-executor status.md` and
// `git clone …/zcode-executor new-dir` are not calls.
const cliCallPattern = (gap) => new RegExp(
  `(?:^|[^A-Za-z0-9_.\\-])(zcode-executor(?:@[\\w.\\-]+)?(?:${gap})+(?:${CLI_SUBCOMMANDS.join('|')}))(?![\\w.\\-/])`,
);
// In a shell a newline starts the next command (a line beginning with status= after `cd zcode-executor` is not a call); only a backslash line continuation keeps it the same command
const CLI_CALL_SHELL = cliCallPattern('[ \\t\'"]|\\\\\\r?\\n');
// In the js tool the form is spawn('zcode-executor', ['approve', …]), with commas, brackets and newlines between the arguments
const CLI_CALL_CODE = cliCallPattern('[\\s\'",[\\]]');
const NAME_CHAR = /[A-Za-z0-9_.\-]/;
// Where a path segment ends: whitespace, quotes and shell separators. It also stops at `$`, a backtick or a backslash, but stopping there means runtime-only
// content follows, and such a path gets no exemption
const PATH_REST = /^[^\s'"`;&|<>()$\\,:=]*/;
const TOKEN_SPLIT = /[\s'"`;&|<>()=,:]+/;
// Windows only. `C:/…` keeps its colon, and so does anything glued the same way (`/mnt<c:>/…`): cut there
// and pass ② gets the tail as a root-relative path, which resolves back into the data directory.
const TOKEN_SPLIT_WINDOWS = /[\s'"`;&|<>()=]+|:(?!\/)/;
const flattenBackslashes = (text) => text.replace(/\\/g, '/');
const SNIPPET_MAX = 200;

const unique = (list) => [...new Set(list)];
const clip = (text) => (text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text);

/**
 * The control plane: the spellings of the data directory (the configured one and the one after symlink resolution) and the spellings of the worktree.
 * realpathOf is supplied by hard.mjs (segment-by-segment resolution the kernel way); home is the user's home directory, used to expand `~` and `$HOME`.
 */
export function controlPlaneZone({ stateDir, cwd, home, realpathOf }) {
  const stateAbs = path.resolve(stateDir);
  const cwdAbs = path.resolve(cwd);
  return {
    states: unique([stateAbs, realpathOf(stateAbs)]),
    cwds: unique([cwdAbs, realpathOf(cwdAbs)]),
    cwd: cwdAbs,
    home,
  };
}

/** Returns the segments of child relative to parent when child is under it (an empty array when it is parent itself), null otherwise. Case-insensitive; see inControlPlane. */
function segmentsUnder(child, parent) {
  const c = child.toLowerCase();
  const p = parent.toLowerCase();
  if (c === p) return [];
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  if (!c.startsWith(prefix)) return null;
  return child.slice(prefix.length).split(path.sep).filter((s) => s !== '');
}

/**
 * Is an (already normalized) absolute path in the control plane: is it under the data directory and outside the two allowed parts — the default worktree root worktrees/
 * and the current session's own worktree (when that worktree lies inside the data directory; conversely, a worktree that contains the data directory gets no exemption).
 * The data directory is compared case-insensitively: the default macOS file system is case-insensitive, and `~/.ZCODE-EXECUTOR` is the same place;
 * on a case-sensitive system that blocks one more directory that does not exist, which does no harm. The two allowed parts are compared as is — better to allow too little.
 */
export function inControlPlane(absPath, zone) {
  for (const state of zone.states) {
    const rest = segmentsUnder(absPath, state);
    if (rest === null) continue;
    if (rest[0] === WORKTREES_DIR) continue;
    const ownCopy = zone.cwds.some((cwd) => {
      const cwdRest = segmentsUnder(cwd, state);
      if (cwdRest === null || cwdRest.length === 0) return false;
      return absPath === cwd || absPath.startsWith(cwd + path.sep);
    });
    if (ownCopy) continue;
    return true;
  }
  return false;
}

/** Replaces the plain shell spellings of the home directory, the current directory and the data directory with absolute paths, so the text can be searched literally afterwards. */
function expandShellPaths(text, zone) {
  return text
    .replace(/\$\{ZCODE_EXECUTOR_HOME\}|\$ZCODE_EXECUTOR_HOME(?![A-Za-z0-9_])/g, () => zone.states[0])
    .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, () => zone.home)
    .replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, () => zone.cwd)
    .replace(/(^|[\s'"`;&|<>()=,:])~(?=$|[/\s'"`;&|<>()])/g, (_, lead) => `${lead}${zone.home}`);
}

/**
 * The segment of the raw command text that points into the control plane; undefined when there is none. Two passes:
 * ① Look literally for the absolute path of the data directory (`~` and `$HOME` already expanded). It is found glued to an option (`-o/…/answer.json`), quoted,
 *   or with spaces; an occurrence in the middle of a longer path (`/mnt<data dir>`) does not count and is left to ②.
 * ② Resolve each token lexically against the worktree root, which catches relative spellings (the worktree sits inside the data directory by default, so `../../runs/…` is two steps away).
 *
 * sep is the separator the paths are written with (default path.sep). With `\\` (Windows) a backslash is
 * a path separator, not a sign of runtime-expanded content: the expanded text and every state path are
 * flattened to forward slashes first, and both passes then read them exactly as they read a POSIX path
 * (path.resolve on Windows accepts forward slashes). Tests pass sep explicitly to exercise either flavor
 * on any OS.
 */
export function stateRefIn(text, zone, sep = path.sep) {
  const flat = sep === '\\' ? flattenBackslashes : (value) => value;
  const expanded = flat(expandShellPaths(text, zone));
  const lower = expanded.toLowerCase();
  for (const state of zone.states) {
    const needle = flat(state.toLowerCase());
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      const end = at + needle.length;
      if (end < expanded.length && NAME_CHAR.test(expanded[end])) continue; // .zcode-executor-old is a different directory
      const lead = /[^\s'"`;&|<>()=,:]*$/.exec(expanded.slice(0, at))[0];
      if (lead.includes('/')) continue; // middle segment of a longer path
      const rest = PATH_REST.exec(expanded.slice(end))[0];
      const stop = expanded[end + rest.length];
      const settled = stop !== '$' && stop !== '`' && stop !== '\\' && !rest.includes('..');
      if (settled && !inControlPlane(path.resolve(`${state}${rest}`), zone)) continue;
      return clip(expanded.slice(at, end + rest.length));
    }
  }
  for (const token of expanded.split(sep === '\\' ? TOKEN_SPLIT_WINDOWS : TOKEN_SPLIT)) {
    if (token !== '..' && !token.includes('/')) continue;
    if (inControlPlane(path.resolve(zone.cwd, token), zone)) return clip(token);
  }
  return undefined;
}

/**
 * The segment of the raw text that invokes this tool's CLI (as in `zcode-executor approve`); undefined when there is none.
 * With code true it is read as js-tool code (commas, brackets and newlines may sit between the arguments), otherwise as a shell command.
 */
export function cliCallIn(text, { code = false } = {}) {
  const match = (code ? CLI_CALL_CODE : CLI_CALL_SHELL).exec(text);
  return match === null ? undefined : clip(match[1]);
}
