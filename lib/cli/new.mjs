// lib/cli/new.mjs — the new subcommand (shell layer): argument validation → whitelist → worktree →
// pick a model → write the registry. It does not create a zcode session (D13): the local dispatch id
// (x_ + 8 hex digits) has sessionId left empty, and the runner only does session/create on the first
// dispatch. Does not import the protocol layer.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ExecutorError } from '../errors.mjs';
import { allowedRootFor, checkDirExists, loadConfig, resolveWhitelist } from '../config.mjs';
import { loadZcodeConfig, resolveModels } from '../models.mjs';
import { loadRegistry, saveSession, SESSION_MODES } from '../registry.mjs';
import { thoughtLevelFor } from '../tiers.mjs';
import { parseFlags, sayConfigWarnings, worktreeStatus } from './common.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, {
    value: ['--cwd', '--title', '--tier', '--thought', '--deny', '--provider', '--mode'],
    boolean: ['--json'],
  });
  const { json, cwd: cwdArg, title, tier, thought, deny, provider, mode } = flags;

  // ① Arguments: --cwd is required, absolute, existing, and a directory; --tier only fast|strong
  // (illegal values exit 2 per the PRD table)
  if (cwdArg === undefined) throw new ExecutorError('missing --cwd. Usage: new --cwd <absolute path> [--title T] [--tier fast|strong] [--mode plan|build]', 1);
  if (!path.isAbsolute(cwdArg)) {
    throw new ExecutorError(`--cwd takes an absolute path, got: ${cwdArg}. Resolve it to an absolute path before passing`, 1);
  }
  const dirExists = checkDirExists(cwdArg);
  if (!dirExists.ok) throw new ExecutorError(dirExists.reason, 1);
  if (tier !== undefined && !['fast', 'strong'].includes(tier)) {
    throw new ExecutorError(`--tier must be fast or strong, got: ${tier}`, 2);
  }
  // --mode: plan (read-only, proposes a plan for approval) or build (edits; the default). Like --tier, any
  // other value is refused with the legal values listed. The app-server's other modes are not offered here
  if (mode !== undefined && !SESSION_MODES.includes(mode)) {
    throw new ExecutorError(`--mode must be one of ${SESSION_MODES.join(', ')}, received: ${mode}`, 2);
  }

  const config = loadConfig();
  sayConfigWarnings('new', config);

  // ② Whitelist: cwd and every allowedRoot are realpathed before the prefix compare (both the macOS
  // /tmp → /private/tmp spellings pass, nonexistent roots are skipped); the registry stores the
  // resolved path
  const whitelist = resolveWhitelist(config.allowedRoots, path.resolve(cwdArg));
  const cwd = whitelist.cwd;
  if (!allowedRootFor(whitelist.roots, cwd)) {
    throw new ExecutorError(
      `cwd is not in the whitelist: ${cwd}. Allowed roots: ${whitelist.roots.join(', ') || '(empty; configure allowedRoots in config.json first)'}`,
      2,
    );
  }

  // ③ Worktree detection: identical git-dir and git-common-dir (or not a git repository) only warns,
  // never rejects.
  // repoRoot is for the gate to read project docs: the repository as of dispatch, not the execution
  // copy the executor side is modifying
  const { isWorktree, repoRoot } = worktreeStatus(cwd);
  if (!isWorktree) console.error('new: cwd is not a worktree; creating anyway');

  // ④ A wrong --provider is refused (an explicit choice never falls back silently)
  if (provider !== undefined) {
    const { registry } = loadZcodeConfig();
    if (!registry.providers.some((p) => p.providerId === provider)) {
      throw new ExecutorError(
        `provider ${provider} is not in the provider table. Existing: ${registry.providers.map((p) => p.providerId).join(', ')}`,
        2,
      );
    }
  }
  // Since 3.12 the model list is computed locally from config.json and new does no handshake (the
  // handshake belongs to doctor): this command starts no child processes at all
  const resolved = await resolveModels({ config, providerId: provider, handshake: false });
  for (const w of resolved.warnings) console.error(`new: warning: ${w}`);
  let model = null;
  if (tier !== undefined) {
    model = resolved[tier];
    if (!model) throw new ExecutorError(`the ${tier} tier has no available model under ${resolved.provider.providerId}. Run models first to check`, 1);
  }
  if (!model) model = resolved.fast ?? resolved.strong;
  if (!model) throw new ExecutorError(`neither tier has an available model; dispatching is impossible. Run models first to see`, 1);
  // The registry's tier never stores null: look up the effective tier from assignTiers's tier mark
  // (resolveModels already attached it to available)
  const effectiveTier = tier ?? (resolved.available.find((m) => m.ref.modelId === model.ref.modelId)?.tier ?? null);

  // ⑤ Thinking level: default high, registered as null when absent from the model's thinking levels
  // (the runner falls back to the model's default level when creating the session,
  // reasoningLevelFor in lib/tiers.mjs); an explicitly given illegal one is thrown as 2 by
  // thoughtLevelFor
  const thoughtLevel = thoughtLevelFor(model, thought ?? 'high', { explicit: thought !== undefined });

  // ⑥ D13: new does not create a zcode session, it only registers. The local dispatch id is
  // x_ + 8 hex digits, sessionId left empty,
  // and the runner does session/create on the first dispatch and writes it back
  const toolDenylist = deny === undefined ? undefined : deny.split(/\s+/).filter(Boolean);
  const taken = loadRegistry(config.home).sessions; // read the registry first so bad JSON exits early
  let localId = `x_${randomBytes(4).toString('hex')}`;
  while (taken[localId]) localId = `x_${randomBytes(4).toString('hex')}`;
  const entry = {
    id: localId,
    sessionId: null,
    title: title ?? '',
    cwd,
    isWorktree,
    repoRoot,
    tier: effectiveTier,
    mode: mode ?? 'build', // session/create gets it from the registry on the first send; never null
    provider: resolved.provider.providerId,
    modelId: model.ref.modelId,
    thoughtLevel: thoughtLevel ?? null,
    toolDenylist: toolDenylist && toolDenylist.length > 0 ? toolDenylist : null,
    createdAt: new Date().toISOString(),
    lastOutcome: null,
  };
  saveSession(config.home, entry);

  // ⑦ Output
  if (json) {
    console.log(JSON.stringify(entry));
    return;
  }
  console.log(`new: ${localId} ${entry.provider}/${entry.modelId} thinking ${entry.thoughtLevel ?? 'default'} ${cwd} mode ${entry.mode}`);
}
