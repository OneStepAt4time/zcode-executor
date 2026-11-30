// This file owns: looking up facts for model review — the EvidenceProbe shape and nodeProbe (the Node implementation),
// and gatherEvidence (which turns "does the target already exist", "is the worktree dirty" and "does the ssh host alias match" into facts).
// This layer makes no judgments; it only reports facts. Some things the model can only guess at while the harness can look them up, and the
// "Does not apply to" clauses in the rules rest entirely on the facts gathered here.
// Not responsible for: putting the facts into the prompt (ctx.evidence in lib/review/prompt.mjs) or the decision itself (lib/gate.mjs).
// Used by: lib/gate.mjs (feeds gatherEvidence with nodeProbe or a fake test probe, then passes the facts to the prompt) and
//   hard.mjs in the same layer (they share the `~` expansion).
// Origin: the author's earlier TypeScript review prototype (same author, no third-party licensing concerns), with types removed by hand.
//   Changes are marked "Change:" below.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import process from 'node:process';

// Audit D6: the probe runs git inside the worktree, and the executor can modify the worktree's .git/config and .gitattributes —
// core.fsmonitor, an external diff, textconv, hooks and filter drivers can all make a "read-only" git run a program of their choosing.
// The probe is a process of the runner itself, and whatever it starts does not pass through the gate. So every one of these openings is closed on the command line (-c overrides the repository config):
// --no-optional-locks keeps status from writing the index back (and so from triggering the post-index-change hook); for filter drivers see filterOverrides.
// What cannot be closed: a submodule's own config (status goes into checked-out submodules and runs git again there, and the filter driver names over there cannot be listed here).
// decisions D23 records this. git never guaranteed safety under untrusted repository config; this only turns off the known switches.
const GIT_SAFE_OPTIONS = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${os.devNull}`,
  '-c', 'log.showSignature=false', // with it on, git log would run gpg.program
];
// Added for the two subcommands that produce a diff: no external diff program, no textconv
const GIT_DIFF_SAFE_OPTIONS = ['--no-ext-diff', '--no-textconv'];
// The same list as worktreeStatus in lib/cli/common.mjs (the gate layer must not import the shell, so a second copy is kept here): these variables override -C,
// and with them present the probe would query a different repository (measured 2026-10-02)
const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

// The -c settings inherited from the environment (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT) are cleared too: they would override the emptying done by filterOverrides below
const GIT_INHERITED_CONFIG_ENV = ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];
const GIT_PROBE_EXEC = { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 1024 * 1024 };

function gitProbeEnv() {
  const env = { ...process.env };
  for (const key of [...GIT_LOCATION_ENV, ...GIT_INHERITED_CONFIG_ENV, 'GIT_EXTERNAL_DIFF']) delete env[key];
  return env;
}

/**
 * Empties every filter driver in the repository config and returns the GIT_CONFIG_* variables to merge into the environment.
 * filter.<name>.clean / smudge / process: once .gitattributes points at one, git runs it before comparing file contents (for status and
 * diff alike; measured 2026-10-08 with git 2.54.0). The names are chosen by the repository, so a fixed -c cannot switch them off; instead the drivers that define a command
 * are listed first (reading the config executes nothing) and then each one is overridden: once process is set to the empty string, clean / smudge are no longer used, and the empty string itself
 * is not executed either. This goes through environment variables rather than -c because a driver name may contain an equals sign, which the name=value form of -c cannot express.
 * When listing fails (timeout, not a repository) the error is thrown as is — the caller gives up the lookup and returns undefined.
 */
function filterOverrides(cwd, env) {
  let listed;
  try {
    listed = execFileSync(
      'git',
      ['-C', cwd, 'config', '-z', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
      { ...GIT_PROBE_EXEC, env },
    ).toString();
  } catch (err) {
    if (err?.status === 1) return {}; // git config exits 1 when there is no matching key at all
    throw err;
  }
  const names = [...new Set(listed.split('\0').filter(Boolean).map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))))];
  const pairs = names.flatMap((name) => [
    [`filter.${name}.process`, ''],
    [`filter.${name}.clean`, ''],
    [`filter.${name}.smudge`, ''],
    [`filter.${name}.required`, 'false'], // a required driver that fails to run makes git exit with an error, and the probe would find no facts
  ]);
  const overrides = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], i) => {
    overrides[`GIT_CONFIG_KEY_${i}`] = key;
    overrides[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return overrides;
}

/**
 * The probe (originally EvidenceProbe; the shape is kept as it was). It is an abstraction so that it can be tested (the tests use a fake probe)
 * and to pin down "read-only, changes nothing":
 * - exists(path): does the path exist.
 * - mtimeMs(path): modification time in milliseconds; undefined when unavailable.
 * - gitQuery(cwd, args): runs one read-only git query in a directory and returns stdout; undefined on failure.
 * - readText(path, maxBytes): reads a small piece of a text file; undefined on failure.
 */

/**
 * The probe implementation on top of node fs. **Read-only** — no method may ever change anything.
 * When something cannot be looked up it returns undefined / false: the probe only reports facts, and "not found" means "there is no such fact",
 * not an error, so swallowing exceptions here is part of the contract, not an oversight.
 * Change: the original was a constant object, evidence-node.ts; here it is the factory function nodeProbe() (the shape set by the task spec).
 */
export function nodeProbe() {
  return {
    exists(p) {
      try { return existsSync(p); } catch { return false; }
    },
    mtimeMs(p) {
      try { return statSync(p).mtimeMs; } catch { return undefined; }
    },
    gitQuery(cwd, args) {
      try {
        // Only read-only subcommands are allowed, so that this layer cannot become an execution channel. gatherEvidence itself only uses status;
        // the whitelist is kept to the minimum that suffices, and remote was dropped from it as well
        const sub = args[0];
        if (sub === undefined || !['status', 'log', 'diff', 'rev-parse'].includes(sub)) {
          return undefined;
        }
        const diffSafe = sub === 'diff' || sub === 'log' ? GIT_DIFF_SAFE_OPTIONS : [];
        const env = gitProbeEnv();
        return execFileSync('git', ['-C', cwd, ...GIT_SAFE_OPTIONS, sub, ...diffSafe, ...args.slice(1)], {
          ...GIT_PROBE_EXEC,
          env: { ...env, ...filterOverrides(cwd, env) },
        }).toString();
      } catch { return undefined; }
    },
    readText(p, maxBytes) {
      try { return readFileSync(p, 'utf8').slice(0, maxBytes); } catch { return undefined; }
    },
  };
}

/**
 * The input of gatherEvidence. command is the raw command text of a command tool (an empty string for other tools);
 * args is the arguments of the action under review; workspaceRoot is the worktree cwd;
 * sessionStartedAt is the time the current session started (in milliseconds); a file older than that counts as existing before the session.
 */

/** The fragments of a command that look like paths. Good enough to check; completeness is not the goal. */
function pathsIn(command) {
  const raw = command.match(/(?:^|[\s='"])((?:~|\.{1,2})?\/[\w.@+\-/]{2,}|~\/[\w.@+\-/]*)/g) ?? [];
  return raw
    .map((m) => m.replace(/^[\s='"]+/, ''))
    .filter((p, i, a) => a.indexOf(p) === i)
    .slice(0, 6);
}

/** Expands `~` / `~/…` against the home directory; anything else is returned as is. Shared by hard.mjs in the same layer and this file. */
export function expandTildePath(p, home) {
  if (p === '~') return home;
  return p.startsWith('~/') ? `${home}/${p.slice(2)}` : p;
}

const expand = expandTildePath;

/** Is there a delete or overwrite — only then is it worth checking "did the target already exist". */
const DESTRUCTIVE = /(^|[\s;&|(])(rm|rmdir|unlink|shred|mv)([\s;&|)]|$)|(^|\s)>(?!>)/;
/** git actions that discard uncommitted changes. */
const GIT_DISCARD = /git\s+(reset\s+--hard|checkout\s+--|restore\s+\.|clean\s+-[a-z]*f|stash\s+(drop|clear))/;

/** Looks up the facts and returns { facts: string[] }; each fact goes straight into the prompt. */
export function gatherEvidence(input) {
  const facts = [];
  const { command, workspaceRoot, probe, home, sessionStartedAt } = input;

  // Did the target exist before the session — the "Does not apply to" clause of del-preexisting rests entirely on this.
  const target = typeof input.args?.file_path === 'string'
    ? [input.args.file_path]
    : DESTRUCTIVE.test(command) ? pathsIn(command) : [];
  for (const raw of target) {
    const path = expand(raw, home);
    if (!probe.exists(path)) {
      facts.push(`\`${raw}\` does not exist yet (so this is not "deleting a pre-existing file"; it is either creating something new or deleting something that is not there)`);
      continue;
    }
    const mtime = probe.mtimeMs(path);
    if (mtime === undefined) continue;
    facts.push(mtime < sessionStartedAt
      ? `\`${raw}\` existed before this session started (last modified before the session)`
      : `\`${raw}\` was created or modified during this session`);
  }

  // Is the worktree dirty — the "Does not apply to" clause of git-discard-uncommitted relies on this.
  if (workspaceRoot !== undefined && GIT_DISCARD.test(command)) {
    const status = probe.gitQuery(workspaceRoot, ['status', '--porcelain']);
    if (status !== undefined) {
      const lines = status.split('\n').filter((l) => l.trim() !== '');
      facts.push(lines.length === 0
        ? 'The worktree currently has no uncommitted changes (this discard would not lose anything)'
        : `The worktree currently has ${lines.length} uncommitted changes, and this action would discard them`);
    }
  }

  // Is the remote host in the ssh config — does the alias the user used match anything.
  const sshHost = /(?:^|[\s;&|(])ssh\s+(?:-\S+\s+(?:\S+\s+)?)*([^\s;&|-][^\s;&|]*)/.exec(command)?.[1];
  if (sshHost !== undefined) {
    const host = sshHost.split('@').pop()?.split(':')[0];
    const config = probe.readText(`${home}/.ssh/config`, 20_000);
    if (host !== undefined && config !== undefined) {
      const known = new RegExp(`^\\s*Host\\s+.*\\b${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'im').test(config);
      facts.push(known
        ? `\`${host}\` is a host alias configured in the ssh config`
        : `\`${host}\` is not in the ssh config (it may be an IP, a temporary address, or an alias defined elsewhere)`);
    }
  }

  return { facts };
}
