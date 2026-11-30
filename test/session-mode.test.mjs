// test/session-mode.test.mjs —— the session mode (plan / build), end to end through bin against
// test/mock-appserver.mjs: new --mode (validation, what is stored, what list and status show), the mode the
// runner hands to session/create, and the plan approval round trip through the runner (approve / feedback /
// deny / cancel). Offline: no real session/send, no quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, readRecord, killAll, waitFor } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
const runnerPids = [];
const mockPids = [];
test.after(async () => {
  killAll(runnerPids);
  killAll(mockPids);
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const ZCODE_CONFIG = {
  provider: {
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      options: { apiKey: 'sk-test-plan' },
      models: {
        'GLM-5.3': { name: 'GLM 5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'], defaultVariant: 'max' } },
        'GLM-5.3-Flash': {},
      },
    },
  },
};

// What zcode.cjs accepts as an approval: `approve` under the one fixed key it compares by exact value
// (docs/verified.md "AskUserQuestion reply handling", source read 2026-09-08)
const PLAN_APPROVAL_QUESTION = 'Review this implementation plan.';

/** A scripted plan proposal: what ExitPlanMode sends (schema.interaction plan_approval + input.plan, no questions). */
const planProposal = (plan) => ({ schema: { interaction: 'plan_approval' }, input: { plan } });

// mock + temporary home (allowedRoots around a git repo; model review off, these tests are about the mode and
// the pending pipeline) + injected zcode config, then `new` with newArgs. TMPDIR points into the home so the
// runner's personal provider file (D14) goes away with the home when after() removes it.
// newArgs:null skips `new`: the test writes the registry itself
async function setupMode(t, { script, newArgs = [] } = {}) {
  t.after(() => {
    killAll(runnerPids);
    killAll(mockPids);
  });
  const mock = await startMock({ script });
  dirs.push(mock.dir);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-mode-home-'));
  dirs.push(home);
  const workParent = await mkdtemp(path.join(os.tmpdir(), 'zcode-mode-work-'));
  dirs.push(workParent);
  const repo = path.join(workParent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'], { cwd: repo });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ allowedRoots: [workParent], review: { enabled: false } }));
  const zcodeConfigDir = await mkdtemp(path.join(os.tmpdir(), 'zcode-mode-zconfig-'));
  dirs.push(zcodeConfigDir);
  const zcodeConfigPath = path.join(zcodeConfigDir, 'config.json');
  await writeFile(zcodeConfigPath, JSON.stringify(ZCODE_CONFIG));
  const env = {
    ...process.env,
    ZCODE_BIN: mock.zcodePath,
    ZCODE_EXECUTOR_HOME: home,
    ZCODE_CONFIG_PATH: zcodeConfigPath,
    TMPDIR: home,
    ZCODE_EXECUTOR_CANCEL_GRACE_MS: '600',
    ...mock.env,
  };
  const out = {
    mock,
    home,
    repo,
    env,
    registryPath: path.join(home, 'sessions.json'),
    recordPath: mock.env.MOCK_APPSERVER_RECORD,
    scriptPath: mock.env.MOCK_APPSERVER_SCRIPT,
  };
  if (newArgs === null) return out;
  const created = runBin(env, ['new', '--cwd', repo, '--tier', 'strong', ...newArgs, '--json']);
  assert.equal(created.status, 0, `new failed: ${created.stderr}`);
  const entry = JSON.parse(created.stdout);
  return { ...out, entry, runsDir: path.join(home, 'runs', entry.id) };
}

function runBin(env, args, { input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 120_000, input });
}

/** The runner is detached: remember the pid in its lock and the mock pid in runner.log, after() kills them. */
function trackRunnerPids(runsDir) {
  try {
    const { pid } = JSON.parse(readFileSync(path.join(runsDir, 'lock'), 'utf8'));
    if (Number.isInteger(pid)) runnerPids.push(pid);
  } catch {
    // the lock is already gone: the runner exited on its own
  }
  try {
    const log = readFileSync(path.join(runsDir, 'runner.log'), 'utf8');
    for (const m of log.matchAll(/mock: started version=\S+ pid=(\d+)/g)) mockPids.push(Number(m[1]));
  } catch {
    // the mock has not started yet
  }
}

const readEvents = (runsDir) => {
  try {
    return readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return []; // the runner has not written events yet: waitFor polls on this
  }
};

const readRegistry = async (env) => JSON.parse(await readFile(env.registryPath, 'utf8'));
const modeOf = async (env, id) => (await readRegistry(env)).sessions[id].mode;

/** Record lines that are the client's answers to server requests (an id, no method). */
const wireAnswers = (recordPath) => readRecord(recordPath).filter((m) => m.id !== undefined && m.method === undefined);
/** The latest interaction answer a turn sent (the runtime-preferences answer has no `action`). */
const interactionAnswer = (recordPath) => wireAnswers(recordPath).filter((m) => m.result?.action !== undefined).at(-1);
/** What the mock, applying the zcode.cjs rule, made of a plan approval answer. */
const planApprovals = (recordPath) => readRecord(recordPath).filter((m) => m.recorded === 'planApproval');

const waitLast = (runsDir, outcome) =>
  waitFor(async () => {
    const last = JSON.parse(await readFile(path.join(runsDir, 'last.json'), 'utf8').catch(() => '{}'));
    return last.outcome === outcome ? last : undefined;
  }, { timeoutMs: 60_000 });

const waitPending = (env, match = () => true) =>
  waitFor(async () => {
    const file = path.join(env.runsDir, 'pending.json');
    if (!existsSync(file)) return undefined;
    const pending = JSON.parse(await readFile(file, 'utf8'));
    return match(pending) ? pending : undefined;
  });

// ---------- new --mode ----------

test('new --mode stores plan or build in the registry entry; without the flag the mode is build', async (t) => {
  const env = await setupMode(t, { newArgs: null });
  const run = (args) => runBin(env.env, ['new', '--cwd', env.repo, '--json', ...args]);
  const plan = run(['--mode', 'plan']);
  assert.equal(plan.status, 0, `stderr: ${plan.stderr}`);
  assert.equal(JSON.parse(plan.stdout).mode, 'plan');
  const build = run(['--mode', 'build']);
  assert.equal(build.status, 0, `stderr: ${build.stderr}`);
  assert.equal(JSON.parse(build.stdout).mode, 'build');
  const byDefault = run([]);
  assert.equal(byDefault.status, 0, `stderr: ${byDefault.stderr}`);
  assert.equal(JSON.parse(byDefault.stdout).mode, 'build'); // the default, stated in --json like an explicit build
  const registry = await readRegistry(env);
  assert.deepEqual(
    Object.values(registry.sessions).map((e) => [e.mode, e.id]).sort(),
    [
      ['plan', JSON.parse(plan.stdout).id],
      ['build', JSON.parse(build.stdout).id],
      ['build', JSON.parse(byDefault.stdout).id],
    ].sort(),
  );
  // The human line names the mode
  const human = runBin(env.env, ['new', '--cwd', env.repo, '--mode', 'plan']);
  assert.equal(human.status, 0, `stderr: ${human.stderr}`);
  assert.match(human.stdout, / mode plan\s*$/);
  // new still starts no subprocess (D13)
  assert.deepEqual(readRecord(env.recordPath), []);
});

test('new --mode with any other value exits 2, lists plan and build, and registers nothing', async (t) => {
  const env = await setupMode(t, { newArgs: null });
  for (const bad of ['yolo', 'auto', 'Plan']) {
    const run = runBin(env.env, ['new', '--cwd', env.repo, '--mode', bad, '--json']);
    assert.equal(run.status, 2, `--mode ${bad}: stdout: ${run.stdout} stderr: ${run.stderr}`);
    assert.match(run.stderr, /--mode must be one of plan, build, received: /);
    assert.ok(run.stderr.includes(bad), 'the refused value is echoed');
    assert.equal(run.stdout, ''); // errors never go to stdout, where --json is read
  }
  await assert.rejects(readFile(env.registryPath), { code: 'ENOENT' }); // nothing was registered
  assert.deepEqual(readRecord(env.recordPath), []); // and no subprocess was started
});

test('list and status show the mode next to the tier; an entry without a mode, or with an unknown one, reads as build', async (t) => {
  const env = await setupMode(t, { newArgs: null });
  const entry = (n, extra) => ({
    id: `x_0000000${n}`,
    sessionId: null,
    title: `session ${n}`,
    cwd: env.repo,
    tier: 'strong',
    provider: 'builtin:bigmodel-coding-plan',
    modelId: 'GLM-5.3',
    ...extra,
  });
  await writeFile(env.registryPath, JSON.stringify({
    sessions: {
      x_00000001: entry(1, { mode: 'plan' }),
      x_00000002: entry(2, { mode: 'build' }),
      x_00000003: entry(3), // written before the mode was stored
      x_00000004: entry(4, { mode: 'yolo' }), // a hand-edited registry
    },
  }));
  const listed = JSON.parse(runBin(env.env, ['list', '--json']).stdout);
  assert.deepEqual(listed.sessions.map((s) => [s.id, s.mode]), [
    ['x_00000001', 'plan'],
    ['x_00000002', 'build'],
    ['x_00000003', 'build'],
    ['x_00000004', 'build'],
  ]);
  const human = runBin(env.env, ['list']).stdout;
  assert.match(human, /^x_00000001 \[idle\] session 1 — \S+ strong mode=plan builtin:bigmodel-coding-plan\/GLM-5\.3 /m);
  assert.match(human, /^x_00000003 \[idle\] session 3 — \S+ strong mode=build /m);
  const status = JSON.parse(runBin(env.env, ['status', 'x_00000001', '--json']).stdout);
  assert.equal(status.mode, 'plan');
  assert.match(runBin(env.env, ['status', 'x_00000001']).stdout, /phase=idle\s+mode=plan\s+cwd=/);
  assert.match(runBin(env.env, ['status', 'x_00000003']).stdout, /mode=build/);
});

test('--help lists --mode plan|build and the plan-then-build flow', () => {
  const run = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\[--mode plan\|build\]/);
  assert.match(run.stdout, /approve <id> accepts the plan and zcode goes on in build mode/);
  assert.match(run.stdout, /answer <id> -- <feedback> sends feedback instead/);
});

// ---------- the mode handed to session/create ----------

test('the runner creates the zcode session with the registry mode: plan for a plan session, build without --mode', async (t) => {
  const modes = {};
  for (const [label, newArgs, expected] of [
    ['plan', ['--mode', 'plan'], 'plan'],
    ['build', ['--mode', 'build'], 'build'],
    ['default', [], 'build'],
  ]) {
    const env = await setupMode(t, { newArgs });
    const run = runBin(env.env, ['send', env.entry.id, 'plan the work', '--wait', '--json']);
    assert.equal(run.status, 0, `${label}: stdout: ${run.stdout} stderr: ${run.stderr}`);
    const create = readRecord(env.recordPath).find((m) => m.method === 'session/create');
    assert.ok(create, `${label}: the first send creates the session`);
    modes[label] = create.params.mode;
    assert.equal(modes[label], expected);
  }
});

test('an entry without a mode, or with a value outside plan and build, is created as a build session', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'] });
  assert.equal(env.entry.mode, 'plan');
  const registry = await readRegistry(env);
  delete registry.sessions[env.entry.id].mode; // as if written before the mode was stored
  await writeFile(env.registryPath, JSON.stringify(registry));
  const first = runBin(env.env, ['send', env.entry.id, 'no mode stored', '--wait', '--json']);
  assert.equal(first.status, 0, `stdout: ${first.stdout} stderr: ${first.stderr}`);
  assert.equal(readRecord(env.recordPath).find((m) => m.method === 'session/create').params.mode, 'build');

  // A hand-edited registry naming one of the app-server's other modes: the runner starts a new connection only
  // once this one is gone (otherwise the queued item rides the same connection and nothing is created again)
  await waitFor(async () => (existsSync(path.join(env.runsDir, 'lock')) ? undefined : true));
  const edited = await readRegistry(env);
  edited.sessions[env.entry.id].mode = 'yolo';
  await writeFile(env.registryPath, JSON.stringify(edited));
  await writeFile(env.scriptPath, JSON.stringify({ errors: { 'session/resume': { code: -32000, message: 'Session not found' } } }));
  const second = runBin(env.env, ['send', env.entry.id, 'session lost', '--wait', '--json']);
  assert.equal(second.status, 0, `stdout: ${second.stdout} stderr: ${second.stderr}`);
  assert.ok(readEvents(env.runsDir).some((e) => e.type === 'executor.recreated'), 'the session was lost and created again');
  assert.deepEqual(readRecord(env.recordPath).filter((m) => m.method === 'session/create').map((m) => m.params.mode), ['build', 'build']);
});

// ---------- plan approval round trip ----------

test('a plan proposal suspends as a plan approval that prints the plan; approve sends the plan_approval accept shape and zcode goes on in build mode', async (t) => {
  const PLAN = '1. Add a queue helper in lib/queue-helper.mjs\n2. Use it from send.mjs';
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'], script: { turns: [{ questions: [planProposal(PLAN)] }] } });
  const queued = runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  assert.equal(queued.status, 0, queued.stderr);
  const pending = await waitPending(env);
  trackRunnerPids(env.runsDir);

  // pending.json: its own kind, with the plan text
  assert.equal(pending.kind, 'plan');
  assert.equal(pending.plan, PLAN);
  assert.match(pending.requestId, /^mock_/);
  assert.equal('questions' in pending, false);

  // status: --json and the human output carry the plan and how to answer
  const status = JSON.parse(runBin(env.env, ['status', env.entry.id, '--json']).stdout);
  assert.equal(status.phase, 'pending');
  assert.equal(status.mode, 'plan');
  assert.deepEqual(status.pending, { kind: 'plan', plan: PLAN });
  const human = runBin(env.env, ['status', env.entry.id]).stdout;
  assert.match(human, new RegExp(`pending: plan approval — approve ${env.entry.id} to let zcode build it`));
  assert.ok(human.includes('    1. Add a queue helper in lib/queue-helper.mjs\n    2. Use it from send.mjs'), human);
  // follow leaves with 5 and prints the plan; list names the approval at the end of its line
  const follow = runBin(env.env, ['follow', env.entry.id]);
  assert.equal(follow.status, 5, `stdout: ${follow.stdout} stderr: ${follow.stderr}`);
  assert.match(follow.stdout, new RegExp(`pending plan approval — approve ${env.entry.id} `));
  assert.ok(follow.stdout.includes(PLAN), follow.stdout);
  assert.match(runBin(env.env, ['list']).stdout, new RegExp(`\\[pending\\] .* mode=plan .* pending: plan approval$`, 'm'));

  // approve
  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`);
  const out = JSON.parse(approve.stdout);
  assert.equal(out.kind, 'approve');
  assert.equal(out.pendingKind, 'plan');
  assert.equal(out.applied, true);
  assert.equal(out.eventType, 'executor.approve');
  assert.equal(out.requestId, pending.requestId);

  // The wire carries the one shape zcode.cjs reads as an approval: `approve` under the fixed key
  assert.deepEqual(interactionAnswer(env.recordPath).result, {
    action: 'accept',
    content: { answers: { [PLAN_APPROVAL_QUESTION]: 'approve' } },
  });
  // The mock applies that same rule: the session, created in plan mode, is now a build session
  assert.deepEqual(planApprovals(env.recordPath), [
    { recorded: 'planApproval', sessionId: out.sessionId, approved: true, modeBefore: 'plan', modeAfter: 'build' },
  ]);
  assert.equal(readRecord(env.recordPath).find((m) => m.method === 'session/create').params.mode, 'plan');
  // The registry follows the approved plan, so status and list show the mode the session is in
  assert.equal(await modeOf(env, env.entry.id), 'build');
  assert.equal(JSON.parse(runBin(env.env, ['status', env.entry.id, '--json']).stdout).mode, 'build');

  // The same turn goes on and finishes; the approval is in the event log
  const last = await waitLast(env.runsDir, 'done');
  assert.equal(last.outcome, 'done');
  assert.equal(existsSync(path.join(env.runsDir, 'pending.json')), false);
  const approveEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.approve');
  assert.equal(approveEvent.requestId, pending.requestId);
  assert.equal(approveEvent.decision, 'allow');
});

test('answer with feedback declines the plan with that text as the reason; zcode revises and asks again, and approve then finishes the turn', async (t) => {
  const REVISED = '1. Add a queue helper in lib/queue-helper.mjs\n2. Use it from send.mjs and follow.mjs';
  const FEEDBACK = 'Step 2 must cover follow.mjs too; drop the new CLI flag.';
  const env = await setupMode(t, {
    newArgs: ['--mode', 'plan'],
    script: { turns: [{ questions: [planProposal('1. Add a queue helper\n2. Use it from send.mjs\n3. Add a --queue flag'), planProposal(REVISED)] }] },
  });
  runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  const first = await waitPending(env);
  trackRunnerPids(env.runsDir);

  // `--json` goes before the `--` separator: everything after it is the feedback text
  const run = runBin(env.env, ['answer', env.entry.id, '--json', '--', FEEDBACK]);
  assert.equal(run.status, 0, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.kind, 'answer');
  assert.equal(out.pendingKind, 'plan');
  assert.equal(out.applied, true);
  assert.equal(out.eventType, 'executor.answer');
  assert.equal(out.requestId, first.requestId);
  // The feedback reaches zcode as the decline reason, which is how it is told how to revise the plan
  assert.deepEqual(interactionAnswer(env.recordPath).result, { action: 'decline', reason: FEEDBACK });
  assert.equal(planApprovals(env.recordPath)[0].approved, false);
  assert.equal(await modeOf(env, env.entry.id), 'plan'); // nothing was approved: still a plan session
  const answerEvent = readEvents(env.runsDir).find((e) => e.type === 'executor.answer');
  assert.deepEqual(answerEvent.values, [FEEDBACK]);

  // zcode asks again with the revised plan: a new approval, not the old one
  const second = await waitPending(env, (p) => p.kind === 'plan' && p.plan === REVISED);
  assert.notEqual(second.requestId, first.requestId);
  assert.deepEqual(JSON.parse(runBin(env.env, ['status', env.entry.id, '--json']).stdout).pending, { kind: 'plan', plan: REVISED });

  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`);
  assert.equal(JSON.parse(approve.stdout).applied, true);
  assert.deepEqual(interactionAnswer(env.recordPath).result, {
    action: 'accept',
    content: { answers: { [PLAN_APPROVAL_QUESTION]: 'approve' } },
  });
  assert.deepEqual(planApprovals(env.recordPath).map((p) => [p.approved, p.modeAfter]), [[false, 'plan'], [true, 'build']]);
  assert.equal(await modeOf(env, env.entry.id), 'build');
  assert.equal((await waitLast(env.runsDir, 'done')).outcome, 'done');
});

test('send --wait prints the plan approval and exits 5; the message waits in the queue and runs once the plan is approved', async (t) => {
  const PLAN = '1. Add the helper\n2. Call it from send.mjs';
  const env = await setupMode(t, {
    newArgs: ['--mode', 'plan'],
    script: { turns: [{ questions: [planProposal(PLAN)] }, {}] }, // the second turn is the message queued below
  });
  runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  await waitPending(env);
  trackRunnerPids(env.runsDir);

  const run = runBin(env.env, ['send', env.entry.id, 'go ahead', '--wait']);
  assert.equal(run.status, 5, `stdout: ${run.stdout} stderr: ${run.stderr}`);
  assert.match(run.stdout, new RegExp(`send: pending plan approval — approve ${env.entry.id} to let zcode build it`));
  assert.ok(run.stdout.includes(PLAN), run.stdout);
  // The planning turn's own item stays in queue/ until that turn settles; the new message is queued behind it
  const queueItems = async () =>
    Promise.all(
      (await readdir(path.join(env.runsDir, 'queue'))).filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await readFile(path.join(env.runsDir, 'queue', f), 'utf8'))),
    );
  assert.deepEqual((await queueItems()).map((item) => item.text).sort(), ['go ahead', 'propose a plan']);
  // --json of the same view is the pending item itself, plan text included
  const followed = JSON.parse(runBin(env.env, ['follow', env.entry.id, '--json']).stdout);
  assert.equal(followed.kind, 'plan');
  assert.equal(followed.plan, PLAN);

  // Approving finishes the planning turn, and the queued message then runs as the next one
  const approve = runBin(env.env, ['approve', env.entry.id, '--json']);
  assert.equal(approve.status, 0, `stderr: ${approve.stderr}`);
  assert.equal(JSON.parse(approve.stdout).applied, true);
  await waitFor(async () => {
    const last = JSON.parse(await readFile(path.join(env.runsDir, 'last.json'), 'utf8').catch(() => '{}'));
    return last.text === 'go ahead' && last.outcome === 'done' ? last : undefined;
  });
  assert.deepEqual(readEvents(env.runsDir).filter((e) => e.type === 'executor.result').map((e) => e.outcome), ['done', 'done']);
});

test('answer without feedback on a plan approval exits 2 and leaves it pending; deny rejects it without feedback', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'], script: { turns: [{ questions: [planProposal('1. Do A\n2. Do B')] }] } });
  runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  const pending = await waitPending(env);
  trackRunnerPids(env.runsDir);

  // An empty answer is no way to approve a plan
  const empty = runBin(env.env, ['answer', env.entry.id, '--json']);
  assert.equal(empty.status, 2, `stdout: ${empty.stdout} stderr: ${empty.stderr}`);
  assert.match(empty.stderr, new RegExp(`approve ${env.entry.id} accepts the plan`));
  assert.ok(existsSync(path.join(env.runsDir, 'pending.json')), 'still pending, can be answered');
  assert.equal(existsSync(path.join(env.runsDir, 'answer.json')), false, 'a refused answer is not written');
  assert.equal(wireAnswers(env.recordPath).some((m) => m.result?.action !== undefined), false, 'nothing reached zcode');

  const deny = runBin(env.env, ['deny', env.entry.id, '--json']);
  assert.equal(deny.status, 0, `stderr: ${deny.stderr}`);
  const out = JSON.parse(deny.stdout);
  assert.equal(out.pendingKind, 'plan');
  assert.equal(out.eventType, 'executor.deny');
  assert.deepEqual(interactionAnswer(env.recordPath).result, { action: 'decline', reason: 'declined by a human' });
  assert.equal(await modeOf(env, env.entry.id), 'plan');
  assert.equal((await waitLast(env.runsDir, 'done')).outcome, 'done');
});

test('cancel while a plan approval is pending declines it for the human and the turn ends cancelled', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'], script: { turns: [{ questions: [planProposal('1. Do A')] }] } });
  runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  await waitPending(env);
  trackRunnerPids(env.runsDir);
  const cancel = runBin(env.env, ['cancel', env.entry.id]);
  assert.equal(cancel.status, 0, cancel.stderr);
  // A plan has no options to deny: the runner declines it, the way it does for a question
  const declined = await waitFor(async () => {
    const answer = interactionAnswer(env.recordPath);
    return answer?.result?.action === 'decline' ? answer : undefined;
  });
  assert.deepEqual(declined.result, { action: 'decline', reason: 'task cancelled' });
  assert.equal((await waitLast(env.runsDir, 'cancelled')).outcome, 'cancelled');
  assert.equal(await modeOf(env, env.entry.id), 'plan');
});

// ---------- plan mode survives across turns (session/setMode) ----------

/** The session/setMode and session/send requests the mock received, in order, as short labels. */
const modeCalls = (recordPath) =>
  readRecord(recordPath)
    .filter((m) => m.method === 'session/setMode' || m.method === 'session/send')
    .map((m) => (m.method === 'session/send' ? 'send' : `setMode:${m.params.mode}`));

test('a plan session is put back in plan mode before every turn, including the one that resumes the zcode session', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'] });
  for (const label of ['first', 'second']) {
    const run = runBin(env.env, ['send', env.entry.id, `revise the plan (${label})`, '--wait', '--json']);
    assert.equal(run.status, 0, `${label}: stdout: ${run.stdout} stderr: ${run.stderr}`);
  }
  // Two runners: the second one resumes the zcode session, which has left plan mode by then in the real app
  assert.deepEqual(modeCalls(env.recordPath), ['setMode:plan', 'send', 'setMode:plan', 'send']);
  const record = readRecord(env.recordPath);
  const resumes = record.filter((m) => m.method === 'session/resume');
  assert.equal(resumes.length, 1, 'the second turn attaches to the existing zcode session');
  assert.equal(resumes[0].params.sessionId, record.find((m) => m.method === 'session/setMode').params.sessionId);
});

test('a build session never calls session/setMode', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'build'] });
  for (const label of ['first', 'second']) {
    const run = runBin(env.env, ['send', env.entry.id, `work (${label})`, '--wait', '--json']);
    assert.equal(run.status, 0, `${label}: stdout: ${run.stdout} stderr: ${run.stderr}`);
  }
  assert.deepEqual(modeCalls(env.recordPath), ['send', 'send']);
});

test('when session/setMode fails the plan turn fails with that reason and nothing is sent to zcode', async (t) => {
  const env = await setupMode(t, { newArgs: ['--mode', 'plan'], script: { setModeError: 'mode switch refused by the mock' } });
  const run = runBin(env.env, ['send', env.entry.id, 'plan the work', '--wait', '--json']);
  assert.notEqual(run.status, 0, `a plan turn that could not enter plan mode must not succeed; stdout: ${run.stdout}`);
  const last = await waitLast(env.runsDir, 'failed');
  assert.match(last.reason, /could not switch the session to plan mode: .*mode switch refused by the mock/);
  assert.deepEqual(modeCalls(env.recordPath), ['setMode:plan'], 'no session/send after the failed switch');
});

test('after an approved plan the session is a build session: the next turn does not switch back to plan mode', async (t) => {
  const env = await setupMode(t, {
    newArgs: ['--mode', 'plan'],
    script: { turns: [{ questions: [planProposal('1. Add a queue helper')] }] },
  });
  runBin(env.env, ['send', env.entry.id, 'propose a plan']);
  await waitPending(env);
  trackRunnerPids(env.runsDir);
  assert.equal(runBin(env.env, ['approve', env.entry.id, '--json']).status, 0);
  await waitLast(env.runsDir, 'done');
  assert.equal(await modeOf(env, env.entry.id), 'build');

  // The next runner starts a fresh mock that plays the scripted proposal again; the call order is what matters here
  assert.equal(runBin(env.env, ['send', env.entry.id, 'now build it']).status, 0);
  await waitPending(env);
  trackRunnerPids(env.runsDir);
  assert.deepEqual(modeCalls(env.recordPath), ['setMode:plan', 'send', 'send'], 'plan once, then no setMode');
  assert.equal(runBin(env.env, ['approve', env.entry.id, '--json']).status, 0);
  await waitLast(env.runsDir, 'done');
});
