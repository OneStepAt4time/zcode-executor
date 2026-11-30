// Behavior tests for bin/zcode-executor: the doctor, models and new subcommands, all run against test/mock-appserver.mjs
// (ZCODE_BIN points at the mock, ZCODE_EXECUTOR_HOME at a temp dir, ZCODE_CONFIG_PATH injects the zcode config);
// no session/send goes out, no quota is spent (since 3.12 only doctor shakes hands: create deferred + close; models and new are purely local).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, writeFile, readFile, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { worktreeStatus } from '../lib/cli/common.mjs';
import { startMock, readRecord, killAll, skipWithoutPosixModes, symlinkDir } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const runnerPids = [];
const mockPids = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// repoRoot comes out of git (rev-parse --git-common-dir), which prints absolute paths with forward slashes on Windows
// too: compare spellings of one and the same directory rather than one spelling
const samePath = (actual, expected, message) => assert.equal(path.normalize(actual), path.normalize(expected), message);

// Mimics a real machine's zcode config: two enabled providers (same-named models coexist) + one disabled;
// Flash carries thinking-level variants like a real machine (T2.2b item 8)
const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plain' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': { name: 'GLM 5.3 Flash', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
      },
    },
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plan' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': { name: 'GLM 5.3 Flash', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
      },
    },
    'disabled-plan': { kind: 'anthropic', enabled: false, options: {}, models: { M: {} } },
  },
};

// Write a zcode config mimicking a real machine; returns its path
async function writeZcodeConfig(config = ZCODE_CONFIG) {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-cli-zconfig-'));
  dirs.push(configDir);
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  return configPath;
}

// Starts the mock, prepares the home dir and zcode config, runs the CLI via spawnSync; version is injected by startMock (T2.1b item 11);
// the mock env vars are spread wholesale via ...mock.env (since T6-C it includes ZCODE_DATA_BASE_DIR / ZCODE_CREDENTIAL_SECRET;
// the credentials option writes the account-type credential fixture); noBuiltin removes the builtin provider file's env var —
// there is no ../config/provider/zcode-builtin.json next to the mock, which is what "App below 3.12" looks like to doctor
async function runCli(args, { version, configPath, zcodeConfig, executorConfig, credentials, noBuiltin = false } = {}) {
  const mock = await startMock({ version, credentials });
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-cli-home-'));
  dirs.push(home);
  if (executorConfig !== undefined) {
    const executorConfigPath = path.join(home, 'config.json');
    await writeFile(executorConfigPath, JSON.stringify(executorConfig));
    await chmod(executorConfigPath, 0o600);
  }
  const zcodeConfigPath = configPath ?? (await writeZcodeConfig(zcodeConfig));
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    TMPDIR: home, // the personal provider file written by the doctor handshake lands in os.tmpdir() and is deleted together with the home dir by after()
    ...mock.env,
  };
  if (noBuiltin) delete env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  const run = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 60_000 });
  return { run, mock, zcodeConfigPath, recordPath: mock.env.MOCK_APPSERVER_RECORD };
}

// ---------- new (T2.2) ----------

// Prepares new's environment: home dir (allowedRoots in config.json includes workParent) + a git repo inside the
// whitelist + the injected zcode config (the real machine's ~/.zcode is never touched). With worktree:true a real
// worktree is created via git worktree add; script is passed through to the mock script
async function setupNew({ worktree = false, script, zcodeConfig } = {}) {
  const mock = await startMock({ script });
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-new-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-new-work-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  const git = (args, cwd = repo) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });
  git(['commit', '--allow-empty', '--quiet', '-m', 'init']);
  let cwd = repo;
  if (worktree) {
    cwd = path.join(workParent, 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '--quiet', cwd]);
  }
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent] }));
  const zcodeConfigPath = await writeZcodeConfig(zcodeConfig);
  return { mock, home, workParent, cwd, zcodeConfigPath, recordPath: mock.env.MOCK_APPSERVER_RECORD };
}

function runNew({ mock, home, zcodeConfigPath }, args, extraEnv = {}) {
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    ...mock.env,
    ...extraEnv,
  };
  return spawnSync(process.execPath, [BIN, 'new', ...args], { encoding: 'utf8', env, timeout: 60_000 });
}

test('new: outside the whitelist exits 2, stderr lists the allowed roots', async () => {
  const env = await setupNew();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'zcode-outside-')); // really exists but is not whitelisted
  dirs.push(outside);
  const run = runNew(env, ['--cwd', outside]);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /not in the whitelist/);
  assert.match(run.stderr, /Allowed roots/);
  assert.ok(run.stderr.includes(env.workParent));
  // a missing cwd is exit code 1 (T2.2b item 1: existence is checked before the whitelist)
  const missing = runNew(env, ['--cwd', '/nonexistent/xyz']);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /cwd does not exist/);
});

test('new: inside the whitelist passes, local id, sessionId null, --json matches the registry (D13)', async (t) => {
  const env = await setupNew();
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const run = runNew(env, ['--cwd', env.cwd, '--title', 't', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const entry = JSON.parse(run.stdout);
  assert.match(entry.id, /^x_[0-9a-f]{8}$/); // local dispatch id (D13)
  assert.equal(entry.sessionId, null); // new does not create a zcode session
  assert.equal(entry.cwd, realpathSync(env.cwd)); // the registry stores the realpathed path (T2.2b item 1)
  assert.equal(entry.title, 't');
  assert.equal(entry.provider, 'builtin:bigmodel-coding-plan'); // D6: with no preferred provider, coding-plan is picked
  // without --tier the rules land on fast (since 3.12 there is no readState current to consult)
  assert.equal(entry.modelId, 'GLM-5.3-Flash');
  assert.equal(entry.tier, 'fast');
  assert.equal(entry.thoughtLevel, 'high'); // Flash carries low/high/max like a real machine, registered for the runner (T2.2b item 8)
  assert.equal(entry.lastOutcome, null);
  assert.deepEqual(entry.toolDenylist, null);
  // no session/create in the mock record: new no longer creates a session (D13 case)
  assert.equal(readRecord(env.recordPath).some((m) => m.method === 'session/create'), false);
  // matches the registry (keyed by local id)
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  assert.deepEqual(registry.sessions[entry.id], entry);
});

test('new: a non-worktree only warns and is not refused; with a worktree isWorktree:true', async () => {
  const plain = await setupNew();
  const run = runNew(plain, ['--cwd', plain.cwd, '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /new: cwd is not a worktree; creating anyway/);
  assert.equal(JSON.parse(run.stdout).isWorktree, false);
  assert.equal(JSON.parse(run.stdout).repoRoot, null, 'a non-worktree records no original repo: the executor works on the cwd itself');

  const wt = await setupNew({ worktree: true });
  const runWt = runNew(wt, ['--cwd', wt.cwd, '--json']);
  assert.equal(runWt.status, 0, `stderr: ${runWt.stderr}`);
  assert.doesNotMatch(runWt.stderr, /not a worktree/);
  assert.equal(JSON.parse(runWt.stdout).isWorktree, true);
  samePath(JSON.parse(runWt.stdout).repoRoot, realpathSync(path.join(wt.workParent, 'repo')), 'a worktree records the original repo root, from where the gate reads project docs');
});

test('new: when the parent process carries a GIT_DIR pointing at another repo (inside a git hook), the worktree judgment still follows the cwd itself', async (t) => {
  const other = await setupNew({ worktree: true });
  const hookEnv = { GIT_DIR: path.join(other.workParent, 'repo', '.git', 'worktrees', 'wt') };

  const plainDir = path.join(other.workParent, 'plain'); // inside the whitelist, an ordinary non-git directory
  await mkdir(plainDir);
  const run = runNew(other, ['--cwd', plainDir, '--json'], hookEnv);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(JSON.parse(run.stdout).isWorktree, false, 'an ordinary directory must not be declared a worktree of another repo by GIT_DIR');
  assert.equal(JSON.parse(run.stdout).repoRoot, null, 'the gate must not read project docs from another repo');

  const wt = await setupNew({ worktree: true });
  const runWt = runNew(wt, ['--cwd', wt.cwd, '--json'], hookEnv);
  assert.equal(runWt.status, 0, `stderr: ${runWt.stderr}`);
  assert.equal(JSON.parse(runWt.stdout).isWorktree, true);
  samePath(JSON.parse(runWt.stdout).repoRoot, realpathSync(path.join(wt.workParent, 'repo')));
});

test('new: --tier fast picks flash, --tier strong picks non-flash', async () => {
  const env = await setupNew();
  const fast = runNew(env, ['--cwd', env.cwd, '--tier', 'fast', '--json']);
  assert.equal(fast.status, 0, `stderr: ${fast.stderr}`);
  assert.equal(JSON.parse(fast.stdout).modelId, 'GLM-5.3-Flash');
  const strong = runNew(env, ['--cwd', env.cwd, '--tier', 'strong', '--json']);
  assert.equal(strong.status, 0, `stderr: ${strong.stderr}`);
  assert.equal(JSON.parse(strong.stdout).modelId, 'GLM-5.3');
});

test('new: an explicitly invalid --thought exits 2 and lists the levels; a valid one is registered for the runner (D13)', async () => {
  const env = await setupNew();
  const ok = runNew(env, ['--cwd', env.cwd, '--tier', 'strong', '--thought', 'max', '--json']);
  assert.equal(ok.status, 0, `stderr: ${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).thoughtLevel, 'max'); // registered in the registry; create is issued by the runner

  const bad = runNew(env, ['--cwd', env.cwd, '--tier', 'strong', '--thought', 'nope']);
  assert.equal(bad.status, 2, `stderr: ${bad.stderr}`);
  assert.match(bad.stderr, /nope/);
  assert.match(bad.stderr, /low, high, max/); // the legal levels are listed
});

test('new: when the model has no high, thoughtLevel is registered as null and the runner falls back to the model default when creating the session (see run.test)', async () => {
  const env = await setupNew({
    zcodeConfig: {
      provider: {
        'builtin:bigmodel-coding-plan': {
          kind: 'anthropic',
          options: { apiKey: 'sk-test-plan' },
          models: { 'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low'] } } },
        },
      },
    },
  });
  const run = runNew(env, ['--cwd', env.cwd, '--tier', 'strong', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(JSON.parse(run.stdout).thoughtLevel, null); // high is not among the levels: registered as null
});

test('new: --deny splits on spaces into the registered array (carried down by create; see the run.test D13 case)', async () => {
  const env = await setupNew();
  const run = runNew(env, ['--cwd', env.cwd, '--deny', 'WebSearch Bash', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout).toolDenylist, ['WebSearch', 'Bash']);
});

test('new: no zcode session is created (D13); since 3.12 the model list is computed locally — no subprocess at all', async (t) => {
  const env = await setupNew();
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const run = runNew(env, ['--cwd', env.cwd, '--tier', 'fast', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.deepEqual(readRecord(env.recordPath), []); // no create, no send: the mock was never started
});

test('new: two new calls leave two entries in the registry', async () => {
  const env = await setupNew();
  const a = runNew(env, ['--cwd', env.cwd, '--title', 'first ticket', '--json']);
  const b = runNew(env, ['--cwd', env.cwd, '--title', 'second ticket', '--json']);
  assert.equal(a.status, 0, `stderr: ${a.stderr}`);
  assert.equal(b.status, 0, `stderr: ${b.stderr}`);
  const registry = JSON.parse(await readFile(path.join(env.home, 'sessions.json'), 'utf8'));
  assert.equal(Object.keys(registry.sessions).length, 2);
  assert.deepEqual(
    Object.values(registry.sessions).map((s) => s.title).sort(),
    ['first ticket', 'second ticket'],
  );
});

test('new: a nonexistent --provider exits 2 (an explicit choice never falls back silently)', async () => {
  const env = await setupNew();
  const run = runNew(env, ['--cwd', env.cwd, '--provider', 'no-such-plan']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /no-such-plan/);
});

test('new: the human-readable output starts with one line carrying the local id (D13)', async () => {
  const env = await setupNew();
  const run = runNew(env, ['--cwd', env.cwd, '--title', 't']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stdout.trim(), /^new: x_[0-9a-f]{8} \S+\/\S+ thinking \S+ \S/);
});

// ---------- repo (the owning repo, SPEC-watch-pane C) ----------

// Builds the environment from a hand-written registry: list/status only read the registry and runs/, no mock is
// started and zcode is never touched. The returned run() runs any subcommand against the same home, so list and
// status can be asserted side by side
async function setupRegistry(entries) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-home-'));
  dirs.push(home);
  await writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: Object.fromEntries(entries.map((e) => [e.id, e])) }));
  const env = { ...process.env, ZCODE_EXECUTOR_HOME: home };
  return {
    home,
    run: (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 60_000 }),
  };
}

// git init + one empty commit (worktree add needs a HEAD); returns the realpathed repo root (macOS /var → /private/var)
function initRepo(workParent, name) {
  const repo = path.join(workParent, name);
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init']);
  return realpathSync(repo);
}

test('the repo of list/status --json: when the registry carries repoRoot it is used as-is, even if the cwd is gone', async () => {
  const entry = { id: 'x_00000001', sessionId: null, title: 't', cwd: '/nonexistent/wt', repoRoot: '/nonexistent/main-repo' };
  const { run } = await setupRegistry([entry]);
  const listed = JSON.parse(run(['list', '--json']).stdout);
  assert.equal(listed.sessions[0].repo, '/nonexistent/main-repo'); // realpath fails (the dir is gone) and the value is returned verbatim
  const status = JSON.parse(run(['status', 'x_00000001', '--json']).stdout);
  assert.equal(status.repo, '/nonexistent/main-repo');
});

test('the repo of list --json: when repoRoot is a symlink to the main repo, the real path is given (same standard as hello)', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-root-'));
  dirs.push(workParent);
  const main = initRepo(workParent, 'repo');
  const link = path.join(workParent, 'root-link');
  await symlinkDir(main, link); // new did not realpath repoRoot when writing it: repoOf adds a realpath pass
  const entry = { id: 'x_00000001', sessionId: null, title: 't', cwd: null, repoRoot: link };
  const { run } = await setupRegistry([entry]);
  const listed = JSON.parse(run(['list', '--json']).stdout);
  assert.equal(listed.sessions[0].repo, main);
});

test('the repo of list/status --json: when the cwd is a real worktree and the registry has no repoRoot, the main repo root is given', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-work-'));
  dirs.push(workParent);
  const main = initRepo(workParent, 'repo');
  const wt = path.join(workParent, 'wt');
  execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', wt]);
  const entry = { id: 'x_00000002', sessionId: null, title: 't', cwd: realpathSync(wt) }; // deliberately without a repoRoot key
  const { run } = await setupRegistry([entry]);
  const listed = JSON.parse(run(['list', '--json']).stdout);
  assert.equal(listed.sessions[0].repo, main);
  const status = JSON.parse(run(['status', 'x_00000002', '--json']).stdout);
  assert.equal(status.repo, main);
});

test('worktreeStatus: when the cwd is the main repo itself, repo is that same path and repoRoot stays null', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-main-'));
  dirs.push(workParent);
  const main = initRepo(workParent, 'repo');
  assert.deepEqual(worktreeStatus(main), { isWorktree: false, repoRoot: null, repo: main });
  const entry = { id: 'x_00000003', sessionId: null, title: 't', cwd: main };
  const { run } = await setupRegistry([entry]);
  assert.equal(JSON.parse(run(['list', '--json']).stdout).sessions[0].repo, main);
  assert.equal(JSON.parse(run(['status', 'x_00000003', '--json']).stdout).repo, main);
});

test('worktreeStatus: when the cwd is a symlink to the main repo, repo takes the real path', async (t) => {
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-link-'));
  dirs.push(workParent);
  const main = initRepo(workParent, 'repo');
  const link = path.join(workParent, 'link');
  await symlinkDir(main, link); // git gives a relative .git path for the main repo, so the joined path is the link path; repo must be realpathed
  assert.deepEqual(worktreeStatus(link), { isWorktree: false, repoRoot: null, repo: main });
});

test('the repo of list/status --json: null when the cwd is not a git repo or no longer exists, and the command still exits 0', async (t) => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'zcode-repo-plain-')); // exists but is not a git repo
  dirs.push(plain);
  const entries = [
    { id: 'x_00000004', sessionId: null, title: 'not a repo', cwd: plain },
    { id: 'x_00000005', sessionId: null, title: 'deleted', cwd: '/nonexistent/xyz' },
  ];
  const { run } = await setupRegistry(entries);
  const listed = run(['list', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).sessions.map((s) => s.repo), [null, null]);
  const status = run(['status', 'x_00000005', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).repo, null);
});

test('doctor: the builtin provider file is missing (App below 3.12) → exit code 1, --json zcode.ok=false, ③ skipped', async () => {
  const { run } = await runCli(['doctor', '--json'], { noBuiltin: true });
  assert.equal(run.status, 1, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.zcode.ok, false);
  assert.equal(out.zcode.version, '0.16.5'); // the version is still obtained — it cannot tell 3.11 from 3.12
  assert.equal(out.zcode.builtinConfigPath, null);
  assert.equal(out.handshake.skipped, true);
  assert.match(run.stderr, /3\.12/);
  assert.match(run.stderr, /ZCODE_BUILTIN_PROVIDER_CONFIG_FILE/);
});

test('doctor: healthy → exit code 0, --json carries the builtin file, apiKey present, providers and tiers, config.sources', async () => {
  const { run, mock, zcodeConfigPath } = await runCli(['doctor', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.zcode.ok, true);
  assert.equal(out.zcode.version, '0.16.5');
  assert.equal(out.zcode.builtinConfigPath, mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
  assert.equal(out.zcode.minVersion, 'App ≥ 3.12.2'); // the field is kept (--json only adds, never deletes); the value became informational
  assert.equal(out.config.ok, true);
  assert.equal(out.config.providerCount, 2); // disabled providers are filtered out (the fixture writes no credentials.json, so the account source has 0)
  assert.equal(out.config.path, zcodeConfigPath);
  assert.equal(out.config.apiKeyPresent, true);
  // T6-C: sources report the state of both sources per the registry (no credential fixture = not logged in)
  assert.equal(out.config.sources.account.missing, true);
  assert.equal(out.config.sources.account.ok, false);
  assert.equal(out.config.sources.legacy.ok, true);
  assert.equal(out.config.sources.legacy.providerCount, 2);
  assert.equal(out.handshake.ok, true);
  assert.equal(out.handshake.providerId, 'builtin:bigmodel-coding-plan'); // D6 priority picks coding-plan
  assert.deepEqual(out.handshake.tiers.fast, {
    providerId: 'builtin:bigmodel-coding-plan',
    modelId: 'GLM-5.3-Flash',
    label: 'GLM 5.3 Flash',
  });
  assert.equal(out.handshake.tiers.strong.modelId, 'GLM-5.3');
  // registry.warnings are folded in: the only one is the not-logged-in reminder that credentials.json does not exist
  assert.equal(out.handshake.warnings.length, 1);
  assert.match(out.handshake.warnings[0], /credentials\.json does not exist/);
});

test('doctor: with review.jev.apiKey configured, it only reports configured-and-used-by-new-runners and never leaks the key', { skip: skipWithoutPosixModes() }, async () => {
  const secret = 'jev_doctor_secret_never_print';
  const { run, recordPath } = await runCli(['doctor', '--json'], {
    executorConfig: { review: { jev: { apiKey: secret } } },
  });
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.review, { enabled: true, fastScreen: 'jev', jevConfigured: true, pipeline: ['jev', 'zcode-fast', 'zcode-slow'] });
  assert.equal(run.stdout.includes(secret), false);
  assert.equal(run.stderr.includes(secret), false);
  const methods = readRecord(recordPath).map((message) => message.method).filter(Boolean);
  assert.deepEqual([...new Set(methods)].sort(), ['session/close', 'session/create']);

  const plain = await runCli(['doctor'], {
    executorConfig: { review: { jev: { apiKey: secret } } },
  });
  assert.equal(plain.run.status, 0, `stderr: ${plain.run.stderr}`);
  assert.match(plain.run.stdout, /Jev pre-screen → ZCode fast review → slow review/);
  assert.equal(`${plain.run.stdout}${plain.run.stderr}`.includes(secret), false);
});

test('doctor: with no Jev key configured, it reports that new runners use the ZCode fast review', async () => {
  const { run } = await runCli(['doctor', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout).review, {
    enabled: true,
    fastScreen: 'zcode',
    jevConfigured: false,
    pipeline: ['zcode-fast', 'zcode-slow'],
  });
});

test('doctor: review.enabled:false reports model review disabled and does not claim Jev will be used', { skip: skipWithoutPosixModes() }, async () => {
  const secret = 'jev_disabled_secret_never_print';
  const jsonRun = await runCli(['doctor', '--json'], {
    executorConfig: { review: { enabled: false, jev: { apiKey: secret } } },
  });
  assert.equal(jsonRun.run.status, 0, `stderr: ${jsonRun.run.stderr}`);
  assert.deepEqual(JSON.parse(jsonRun.run.stdout).review, {
    enabled: false,
    fastScreen: null,
    jevConfigured: true,
    pipeline: [],
  });
  assert.equal(`${jsonRun.run.stdout}${jsonRun.run.stderr}`.includes(secret), false);

  const plain = await runCli(['doctor'], {
    executorConfig: { review: { enabled: false, jev: { apiKey: secret } } },
  });
  assert.equal(plain.run.status, 0, `stderr: ${plain.run.stderr}`);
  assert.match(plain.run.stdout, /model review: disabled/);
  assert.doesNotMatch(plain.run.stdout, /will use Jev|will use ZCode/);
  assert.equal(`${plain.run.stdout}${plain.run.stderr}`.includes(secret), false);
});

test('doctor: with a broken plugin config the review chain is undecidable and ZCode is not claimed', async () => {
  const { run } = await runCli(['doctor', '--json'], {
    executorConfig: { review: { jev: { apiKey: 123 } } },
  });
  assert.equal(run.status, 1);
  assert.deepEqual(JSON.parse(run.stdout).review, {
    enabled: null, fastScreen: null, jevConfigured: null, pipeline: null,
  });
});

test('doctor: human-readable output — ① one line, ② two lines (account source and config.json) plus the picked line, ③④⑤ one each', async () => {
  const { run, mock } = await runCli(['doctor']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const lines = run.stdout.split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 7); // since T6-C ② splits into account + config.json lines with the picked line separate; OP3 added the ⑤ off-peak line
  assert.match(lines[0], /doctor ① zcode: version 0\.16\.5, builtin provider file /);
  assert.ok(lines[0].includes(mock.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE), lines[0]);
  assert.match(lines[1], /doctor ② account coding plan: not logged in \(credentials\.json does not exist\)/);
  assert.match(lines[2], /doctor ② config\.json: 2 usable providers \(fallback source\)/);
  assert.match(lines[3], /doctor ② picked builtin:bigmodel-coding-plan \(apiKey present\)/);
  assert.match(lines[4], /doctor ③ handshake: picked builtin:bigmodel-coding-plan/);
  assert.match(lines[5], /doctor ④ model review: enabled, newly started runners will use ZCode fast review/);
  assert.match(lines[6], /doctor ⑤ off-peak: not applicable \(No ZCode credentials file found/); // the fixture is not logged in; the off-peak server is never touched
});

test('doctor: the picked provider has no plaintext apiKey → ② reports it missing first, ③ fails, exit code 1 (out-of-supply warning)', async () => {
  const { run } = await runCli(['doctor', '--json'], {
    zcodeConfig: {
      provider: {
        'builtin:bigmodel-coding-plan': { kind: 'anthropic', options: {}, models: { 'GLM-5.3': {} } },
      },
    },
  });
  assert.equal(run.status, 1, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.config.ok, true); // the file itself is readable
  assert.equal(out.config.apiKeyPresent, false);
  assert.equal(out.handshake.ok, false);
  assert.match(run.stderr, /no plaintext apiKey/);
});

test('doctor: the zcode config cannot be read → exit code 1, stderr names the path, the third step is skipped', async () => {
  const missing = path.join(os.tmpdir(), `zcode-nonexistent-${Date.now()}.json`);
  const { run } = await runCli(['doctor', '--json'], { configPath: missing });
  assert.equal(run.status, 1, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.config.ok, false);
  assert.equal(out.handshake.skipped, true);
  assert.match(run.stderr, /nonexistent/);
});

// ---------- T6-C: the account-type coding plan source (2026-09-21) ----------

test('doctor: credentials.json only, no config.json → ② reports logged in, ③ the handshake succeeds, --json has config.sources, and no account key appears in the output', async () => {
  const missingConfig = path.join(os.tmpdir(), `zcode-no-config-${Date.now()}.json`);
  const { run, mock } = await runCli(['doctor', '--json'], { configPath: missingConfig, credentials: {} });
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.config.ok, true); // the account source being usable is enough; a missing legacy source no longer blocks
  assert.equal(out.config.providerCount, 2); // individual + team
  assert.equal(out.config.apiKeyPresent, true);
  assert.deepEqual(out.config.sources.account, {
    ok: true, providerCount: 2, error: null, missing: false, family: 'bigmodel', plans: ['individual', 'team'],
  });
  assert.equal(out.config.sources.legacy.ok, false);
  assert.equal(out.handshake.ok, true);
  assert.equal(out.handshake.providerId, 'account:bigmodel-individual-coding-plan'); // T6-C priority
  assert.equal(out.handshake.tiers.fast.modelId, 'GLM-5.3-Flash');
  assert.equal(out.handshake.tiers.strong.modelId, 'GLM-5.3');
  // the key values never enter any output (RULES §8)
  for (const key of Object.values(mock.accountKeys)) {
    assert.equal(run.stdout.includes(key), false);
    assert.equal(run.stderr.includes(key), false);
  }

  const plain = await runCli(['doctor'], { configPath: missingConfig, credentials: {} });
  assert.equal(plain.run.status, 0, `stderr: ${plain.run.stderr}`);
  const lines = plain.run.stdout.split('\n').filter((l) => l.trim());
  assert.match(lines[1], /doctor ② account coding plan: logged in \(bigmodel, individual key present, team key present\)/);
  assert.match(lines[2], /doctor ② config\.json: cannot be read \(/);
  assert.match(lines[3], /doctor ② picked account:bigmodel-individual-coding-plan \(apiKey present\)/);
  for (const key of Object.values(plain.mock.accountKeys)) {
    assert.equal(plain.run.stdout.includes(key), false);
    assert.equal(plain.run.stderr.includes(key), false);
  }
});

test('models: account:bigmodel-individual-coding-plan is listed too, and the account source wins when it coexists with legacy', async () => {
  const { run } = await runCli(['models', '--json'], { credentials: {} });
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.selectedProvider, 'account:bigmodel-individual-coding-plan');
  const account = out.providers.find((p) => p.providerId === 'account:bigmodel-individual-coding-plan');
  assert.ok(account, 'the account-type provider must be listed');
  assert.equal(account.selected, true);
  assert.deepEqual(account.models.map((m) => m.modelId).sort(), ['GLM-5.3', 'GLM-5.3-Flash']);
  assert.deepEqual(account.models[0].thoughtLevels, ['low', 'high', 'max']);
  assert.equal(out.providers.some((p) => p.providerId === 'builtin:bigmodel-coding-plan'), true); // legacy is listed too
  assert.equal(out.providers.some((p) => p.providerId === 'account:bigmodel-team-coding-plan'), true);

  const plain = await runCli(['models'], { credentials: {} });
  assert.equal(plain.run.status, 0, `stderr: ${plain.run.stderr}`);
  assert.match(plain.run.stdout, /account:bigmodel-individual-coding-plan ✓/);
});

test('models: --json carries each model\'s tier, and the coding-plan provider is marked selected', async () => {
  const { run } = await runCli(['models', '--json']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.selectedProvider, 'builtin:bigmodel-coding-plan');
  assert.equal(out.providers.length, 2);
  const plan = out.providers.find((p) => p.providerId === 'builtin:bigmodel-coding-plan');
  const big = out.providers.find((p) => p.providerId === 'builtin:bigmodel');
  assert.equal(plan.selected, true);
  assert.equal(big.selected, false);
  const strong = plan.models.find((m) => m.modelId === 'GLM-5.3');
  assert.deepEqual(strong.tier, 'strong');
  assert.deepEqual(strong.thoughtLevels, ['low', 'high', 'max']);
  const flash = plan.models.find((m) => m.modelId === 'GLM-5.3-Flash');
  assert.deepEqual(flash.tier, 'fast');
  assert.deepEqual(flash.thoughtLevels, ['low', 'high', 'max']); // Flash carries thinking levels like a real machine (T2.2b item 8)
  assert.equal(strong.disabledReason, null);
});

test('models: the human-readable output lists groups, the selected provider gets ✓, models get the ★ marker', async () => {
  const { run } = await runCli(['models']);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stdout, /builtin:bigmodel-coding-plan ✓/);
  assert.match(run.stdout, /builtin:bigmodel\n/);
  assert.match(run.stdout, /★fast\s+GLM-5\.3-Flash/);
  assert.match(run.stdout, /★strong\s+GLM-5\.3\s+GLM 5\.3\s+thinking levels: low\/high\/max/);
});

test('doctor and models spend zero tokens: doctor only does a deferred create + close, models starts no subprocess (review T2.1b item 5)', async () => {
  const a = await runCli(['doctor', '--json']);
  assert.equal(a.run.status, 0, `stderr: ${a.run.stderr}`);
  const doctorRecord = readRecord(a.recordPath);
  assert.deepEqual([...new Set(doctorRecord.map((m) => m.method).filter(Boolean))].sort(), ['session/close', 'session/create']);
  assert.equal(doctorRecord.find((m) => m.method === 'session/create').params.persistence, 'deferred');
  assert.equal(doctorRecord.some((m) => m.method === 'session/send'), false);
  const b = await runCli(['models', '--json']);
  assert.equal(b.run.status, 0, `stderr: ${b.run.stderr}`);
  assert.deepEqual(readRecord(b.recordPath), []); // models is purely local: not even the mock starts
});

test('unknown subcommand: exit code 1 and the available commands are listed', () => {
  const run = spawnSync(process.execPath, [BIN, 'bogus'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /unknown command bogus/);
  assert.match(run.stderr, /doctor, models/);
});

// ---------- T2.2b: whitelist realpath, concurrent registry writes, argument validation ----------

test('new: sibling directories are not caught in the net — <parent>/x is whitelisted, <parent>/x-evil exits 2', async () => {
  const mock = await startMock({});
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-home-'));
  dirs.push(home);
  const parent = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-parent-'));
  dirs.push(parent);
  for (const name of ['x', 'x-evil']) {
    const repo = path.join(parent, name);
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'i'], { cwd: repo });
  }
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [path.join(parent, 'x')] }));
  const env = { ...process.env, ZCODE_BIN: mock.zcodePath, ZCODE_EXECUTOR_HOME: home, ZCODE_CONFIG_PATH: await writeZcodeConfig(), ...mock.env };
  const good = spawnSync(process.execPath, [BIN, 'new', '--cwd', path.join(parent, 'x'), '--json'], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(good.status, 0, good.stderr); // <parent>/x itself passes
  const evil = spawnSync(process.execPath, [BIN, 'new', '--cwd', path.join(parent, 'x-evil'), '--json'], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(evil.status, 2, evil.stderr); // same prefix but no separator boundary: refused
  assert.match(evil.stderr, /not in the whitelist/);
});

test('new: a symlink inside the whitelist resolving outside → exit code 2 (review T2.2b item 2)', async () => {
  const mock = await startMock({});
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-work-'));
  dirs.push(workParent);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-outside-'));
  dirs.push(outside);
  execFileSync('git', ['init', '--quiet', path.join(outside, 'repo')]);
  const link = path.join(workParent, 'link');
  await symlinkDir(outside, link); // put a symlink to an outside repo inside the whitelist
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent] }));
  const env = { ...process.env, ZCODE_BIN: mock.zcodePath, ZCODE_EXECUTOR_HOME: home, ZCODE_CONFIG_PATH: await writeZcodeConfig(), ...mock.env };
  const run = spawnSync(process.execPath, [BIN, 'new', '--cwd', path.join(link, 'repo')], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(run.status, 2, run.stderr); // after realpath it points outside: refused
  assert.match(run.stderr, /not in the whitelist/);
});

test('new: both the /tmp and /private/tmp spellings work (realpath normalization, review T2.2b item 1)', { skip: process.platform === 'win32' && 'this verifies /tmp-style symlink normalization; Windows has no /tmp' }, async () => {
  const mock = await startMock({});
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-home-'));
  dirs.push(home);
  // on macOS /tmp is a symlink to /private/tmp: the whitelist uses the symlink spelling, the cwd the resolved spelling
  const workDir = await mkdtemp('/tmp/zcode-t22b-XXXX');
  dirs.push(workDir);
  for (const name of ['repo', 'repo2']) {
    execFileSync('git', ['init', '--quiet', path.join(workDir, name)]);
  }
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workDir] })); // the /tmp/... spelling
  const env = { ...process.env, ZCODE_BIN: mock.zcodePath, ZCODE_EXECUTOR_HOME: home, ZCODE_CONFIG_PATH: await writeZcodeConfig(), ...mock.env };
  const viaReal = spawnSync(
    process.execPath,
    [BIN, 'new', '--cwd', realpathSync(path.join(workDir, 'repo'))], // the /private/tmp/... spelling
    { encoding: 'utf8', env, timeout: 60_000 },
  );
  assert.equal(viaReal.status, 0, viaReal.stderr);
  const viaSym = spawnSync(process.execPath, [BIN, 'new', '--cwd', path.join(workDir, 'repo2')], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(viaSym.status, 0, viaSym.stderr); // and the other way round, a /tmp-spelled cwd must work too
});

test('new: an invalid --tier exits 2 (PRD table, review T2.2b item 7)', async () => {
  const env = await setupNew();
  const run = runNew(env, ['--cwd', env.cwd, '--tier', 'turbo']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /must be fast or strong/);
});

test('new: a wrong --provider exits 2 and starts no subprocess (review T2.2b item 6)', async () => {
  const env = await setupNew();
  const run = runNew(env, ['--cwd', env.cwd, '--provider', 'no-such-plan']);
  assert.equal(run.status, 2, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /no-such-plan/);
  assert.deepEqual(readRecord(env.mock.env.MOCK_APPSERVER_RECORD), []); // the mock was never started
});

test('new: four concurrent new calls → all four entries land in the registry (review T2.2b item 3)', async () => {
  const mock = await startMock({});
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-t22b-work-'));
  dirs.push(workParent);
  const repos = [];
  for (const name of ['a', 'b', 'c', 'd']) {
    const repo = path.join(workParent, name);
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'i'], { cwd: repo });
    repos.push(repo);
  }
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent] }));
  const env = { ...process.env, ZCODE_BIN: mock.zcodePath, ZCODE_EXECUTOR_HOME: home, ZCODE_CONFIG_PATH: await writeZcodeConfig(), ...mock.env };
  const children = repos.map((repo, i) =>
    spawn(process.execPath, [BIN, 'new', '--cwd', repo, '--title', `concurrent-${i}`, '--json'], { env }).on('close', () => {}),
  );
  await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          child.on('close', resolve);
        }),
    ),
  );
  const registry = JSON.parse(await readFile(path.join(home, 'sessions.json'), 'utf8'));
  const entries = Object.values(registry.sessions);
  assert.equal(entries.length, 4); // not a single one missing
  assert.deepEqual(
    entries.map((e) => e.title).sort(),
    ['concurrent-0', 'concurrent-1', 'concurrent-2', 'concurrent-3'],
  );
});

// ---------- T2.6 ----------

test('a plain Error (not ExecutorError) → exit 1, one stderr line; the stack is printed only with ZCODE_EXECUTOR_DEBUG=1 (T2.6 item 2)', async () => {
  const plain = spawnSync(process.execPath, [BIN, 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, ZCODE_EXECUTOR_TEST_THROW: 'deliberate plain error' },
    timeout: 60_000,
  });
  assert.equal(plain.status, 1, `stdout: ${plain.stdout} stderr: ${plain.stderr}`);
  assert.match(plain.stderr, /^doctor: deliberate plain error\n$/m); // one message line, no stack
  assert.doesNotMatch(plain.stderr, / at /);

  const debug = spawnSync(process.execPath, [BIN, 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, ZCODE_EXECUTOR_TEST_THROW: 'deliberate plain error', ZCODE_EXECUTOR_DEBUG: '1' },
    timeout: 60_000,
  });
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, / at /); // the stack appears only when troubleshooting
});

// ---------- steer path visibility (2026-09-21, checked against the ZCode source: since 3.12.2 a mid-turn session/send is rejected with -32010) ----------

// Builds a registered session + runs/<id>/state.json: no protocol interaction; send --steer's precondition check and status only read files
async function setupSessionWithState(t, state) {
  const env = await setupNew();
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const created = runNew(env, ['--cwd', env.cwd, '--json']);
  assert.equal(created.status, 0, `stderr: ${created.stderr}`);
  const entry = JSON.parse(created.stdout);
  const runsDir = path.join(env.home, 'runs', entry.id);
  await mkdir(runsDir, { recursive: true });
  if (state !== null) await writeFile(path.join(runsDir, 'state.json'), JSON.stringify(state));
  const spawnEnv = {
    ...process.env,
    ZCODE_BIN: env.mock.zcodePath,
    ZCODE_EXECUTOR_HOME: env.home,
    ZCODE_CONFIG_PATH: env.zcodeConfigPath,
    ...env.mock.env,
  };
  return { ...env, entry, spawnEnv };
}

test('send --steer: state.steerUnavailable non-empty and phase running → exit code 2, nothing enqueued', async (t) => {
  const env = await setupSessionWithState(t, {
    phase: 'running',
    steerUnavailable: 'session/send rejected: A prompt is already running for this session',
  });
  const run = spawnSync(process.execPath, [BIN, 'send', env.entry.id, 'a steer note', '--steer'], {
    encoding: 'utf8',
    env: env.spawnEnv,
    timeout: 60_000,
  });
  assert.equal(run.status, 2, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.match(run.stderr, /steer path is unavailable/);
  assert.match(run.stderr, /already running/);
  // a refusal means nothing is enqueued: the queue directory holds no delivery (and no runner was started)
  const queue = await readdir(path.join(env.home, 'runs', env.entry.id, 'queue')).catch(() => []);
  assert.equal(queue.filter((f) => f.endsWith('.json')).length, 0);
});

test('status --json carries a steerUnavailable field (string or null), and text mode shows a "steer: unavailable" line', async (t) => {
  const marked = await setupSessionWithState(t, {
    phase: 'running',
    steerUnavailable: 'session/send rejected: A prompt is already running for this session',
  });
  const jsonRun = spawnSync(process.execPath, [BIN, 'status', marked.entry.id, '--json'], {
    encoding: 'utf8',
    env: marked.spawnEnv,
    timeout: 60_000,
  });
  assert.equal(jsonRun.status, 0, `stderr: ${jsonRun.stderr}`);
  assert.match(JSON.parse(jsonRun.stdout).steerUnavailable, /already running/);
  const textRun = spawnSync(process.execPath, [BIN, 'status', marked.entry.id], {
    encoding: 'utf8',
    env: marked.spawnEnv,
    timeout: 60_000,
  });
  assert.match(textRun.stdout, /steer: unavailable \(.*already running/);

  const clean = await setupSessionWithState(t, { phase: 'idle' });
  const cleanRun = spawnSync(process.execPath, [BIN, 'status', clean.entry.id, '--json'], {
    encoding: 'utf8',
    env: clean.spawnEnv,
    timeout: 60_000,
  });
  assert.equal(JSON.parse(cleanRun.stdout).steerUnavailable, null);
  assert.doesNotMatch(cleanRun.stdout, /steer note/);
});

test('ZCE-10: an investigate turn unsettled past 900s → status gives a steerHint with a copyable command; a mismatched type or no timeout gives null', async (t) => {
  // judging phase as running needs a live pid in the lock: spawn a stand-in that lives 30s and kill it at the end
  // (a node process: Windows has no sleep command, and an unspawnable one emits an error event nobody listens to)
  const env = await setupSessionWithState(t, null);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => { try { sleeper.kill('SIGKILL'); } catch { /* already exited */ } });
  const runsDir = path.join(env.home, 'runs', env.entry.id);
  const writeLock = () => writeFile(path.join(runsDir, 'lock'), JSON.stringify({ pid: sleeper.pid, startedAt: new Date().toISOString() }));
  const writeState = (current) => writeFile(path.join(runsDir, 'state.json'), JSON.stringify({
    sessionId: env.entry.id, pid: sleeper.pid, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), phase: 'running', current,
  }));
  const statusJson = async () => {
    const run = spawnSync(process.execPath, [BIN, 'status', env.entry.id, '--json'], { encoding: 'utf8', env: env.spawnEnv, timeout: 60_000 });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    return JSON.parse(run.stdout);
  };

  // the investigate turn has run 1000 seconds and is still running: over the threshold, give the cut-loss hint
  await writeLock();
  await writeState({ text: 'chase the broken injection check', startedAt: new Date(Date.now() - 1000 * 1000).toISOString(), taskType: 'investigate' });
  const over = await statusJson();
  assert.equal(over.phase, 'running');
  assert.equal(over.steerHint.taskType, 'investigate');
  assert.ok(over.steerHint.elapsedSec >= 1000);
  assert.equal(over.steerHint.thresholdSec, 900);
  assert.match(over.steerHint.command, /^zcode-executor send \S+ 'The investigation has exceeded/);
  assert.match(over.steerHint.command, /--steer$/);
  assert.equal(over.steerHint.command.includes('\n'), false); // copyable into a shell: no newline
  const human = spawnSync(process.execPath, [BIN, 'status', env.entry.id], { encoding: 'utf8', env: env.spawnEnv, timeout: 60_000 });
  assert.match(human.stdout, /cut losses: investigate/);

  // the same task ran only 100 seconds: not yet due, null
  await writeState({ text: 'chase the broken injection check', startedAt: new Date(Date.now() - 100 * 1000).toISOString(), taskType: 'investigate' });
  assert.equal((await statusJson()).steerHint, null);

  // a feature task never gets a cut-loss hint, however long it runs
  await writeState({ text: 'build the new button', startedAt: new Date(Date.now() - 2000 * 1000).toISOString(), taskType: 'feature' });
  assert.equal((await statusJson()).steerHint, null);

  // an untyped delivery (an older one) gets none either
  await writeState({ text: 'build the new button', startedAt: new Date(Date.now() - 2000 * 1000).toISOString(), taskType: null });
  assert.equal((await statusJson()).steerHint, null);
});
