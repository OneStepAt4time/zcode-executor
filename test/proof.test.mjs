// Pure-function and collection/persistence tests for Proof Manifest / resume-from-checkpoint / investigate circuit
// breaker (ZCE-8/9/10).
// Covers: parsing (both the file-JSON and message-fence paths, malformed shapes dropped), scrubbing, old evidence
// never impersonating new evidence, checkpoint archiving, resume command generation conditions, circuit-breaker
// threshold judgment. The full mock chain (persisted proof / timeout resume / status circuit breaking) lives in run.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  archiveCheckpoint,
  collectProof,
  investigateSteerHint,
  parseProofFromMessage,
  parseProofText,
  proofSummaryOf,
  resumeHintFor,
  worktreeHasChanges,
} from '../lib/proof.mjs';
import { execFileSync } from 'node:child_process';

const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zcode-proof-'));
  dirs.push(root);
  const cwd = path.join(root, 'wt');
  const dir = path.join(root, 'runs', 'x_test0001');
  await mkdir(cwd, { recursive: true });
  await mkdir(dir, { recursive: true });
  return { cwd, dir };
}

// ---------- parseProofText: shape checks ----------

test('parseProofText: valid evidence passes verbatim, malformed commands are dropped one by one', () => {
  const good = parseProofText(JSON.stringify({
    commands: [
      { cmd: 'npm test', exitCode: 0, summary: '847 passed' },
      { cmd: 'npm run lint', exitCode: 1 }, // summary optional
      { cmd: '', exitCode: 0 }, // empty cmd: dropped
      { cmd: 'x' }, // missing exitCode: dropped
      { cmd: 'x', exitCode: '0' }, // exitCode not an integer: dropped
      'not-an-object', // not an object: dropped
    ],
    artifacts: ['out/a.png', 42, 'out/b.log'], // non-strings dropped
    unverified: ['not run on a real device', null],
    prematureStop: true,
  }));
  assert.equal(good.commands.length, 2);
  assert.equal(good.commands[0].summary, '847 passed');
  assert.equal(good.commands[1].summary, ''); // missing summary filled with an empty string
  assert.deepEqual(good.artifacts, ['out/a.png', 'out/b.log']);
  assert.deepEqual(good.unverified, ['not run on a real device']);
  assert.equal(good.prematureStop, true);

  assert.equal(parseProofText('not json at all'), null); // bad JSON
  assert.equal(parseProofText('{"commands": "not-array"}'), null); // commands not an array invalidates the whole object
  assert.equal(parseProofText('[1,2,3]'), null); // top level an array: not an evidence object
  assert.equal(parseProofText('"just a string"'), null);
});

test('parseProofText: prematureStop only accepts the true literal; truthy strings do not count', () => {
  const proof = parseProofText(JSON.stringify({ commands: [], prematureStop: 'yes' }));
  assert.equal(proof.prematureStop, false); // ambiguous values are not accepted: stopping early must be explicitly self-reported
});

// ---------- parseProofFromMessage: reply-fence fallback ----------

test('parseProofFromMessage: takes the last executor-proof fence; a plain json fence does not count', () => {
  const text = [
    'All done.',
    '```executor-proof',
    JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 1, summary: 'early draft' }] }),
    '```',
    'A lot was said in between',
    '```json', // a plain json fence does not count
    '{"commands": []}',
    '```',
    'Final version:',
    '```executor-proof',
    JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 0, summary: 'all green' }], prematureStop: false }),
    '```',
  ].join('\n');
  const proof = parseProofFromMessage(text);
  assert.equal(proof.commands[0].exitCode, 0); // the last fence wins
  assert.equal(parseProofFromMessage('a reply without any fence'), null);
  assert.equal(parseProofFromMessage('```executor-proof\n{bad json\n```'), null);
  assert.equal(parseProofFromMessage(null), null);
});

// ---------- collectProof: persistence and scrubbing ----------

test('collectProof: the workspace file wins and is persisted as proof.json, secrets scrubbed by value', async () => {
  const { cwd, dir } = await fixture();
  await writeFile(path.join(cwd, '.executor-proof.json'), JSON.stringify({
    commands: [{ cmd: 'curl -H "Authorization: Bearer sk-livekey-12345678" api', exitCode: 0, summary: 'ok' }],
    artifacts: ['shot.png'],
    unverified: [],
    prematureStop: false,
  }));
  const proof = collectProof({ cwd, dir, messageText: '', secrets: ['sk-livekey-12345678'] });
  assert.equal(proof.commands.length, 1);
  assert.equal(proof.commands[0].cmd.includes('sk-livekey-12345678'), false);
  assert.match(proof.commands[0].cmd, /<redacted>/);
  const disk = JSON.parse(readFileSync(path.join(dir, 'proof.json'), 'utf8'));
  assert.equal(disk.source, 'workspace-file');
  assert.equal(disk.commands[0].cmd.includes('sk-livekey-12345678'), false);
  assert.ok(disk.collectedAt);
});

test('collectProof: without a workspace file it falls back to the final reply fence, source recorded as message-fence', async () => {
  const { cwd, dir } = await fixture();
  const message = `All done\n\`\`\`executor-proof\n${JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 0, summary: 'x' }] })}\n\`\`\``;
  const proof = collectProof({ cwd, dir, messageText: message, secrets: [] });
  assert.equal(proof.commands[0].cmd, 'npm test');
  const disk = JSON.parse(readFileSync(path.join(dir, 'proof.json'), 'utf8'));
  assert.equal(disk.source, 'message-fence');
});

test('collectProof: evidence in neither place removes the leftover — evidence from the previous turn must not impersonate this turn', async () => {
  const { cwd, dir } = await fixture();
  // First persist a piece of real evidence (the previous turn)
  await writeFile(path.join(cwd, '.executor-proof.json'), JSON.stringify({ commands: [{ cmd: 't', exitCode: 0 }] }));
  collectProof({ cwd, dir, messageText: '', secrets: [] });
  assert.ok(existsSync(path.join(dir, 'proof.json')));
  // This turn: the workspace file was cleaned up (or never written) and the reply has none either → proof.json must be removed along with it
  await rm(path.join(cwd, '.executor-proof.json'));
  const proof = collectProof({ cwd, dir, messageText: 'all done but no evidence written', secrets: [] });
  assert.equal(proof, null);
  assert.equal(existsSync(path.join(dir, 'proof.json')), false);
});

test('collectProof: a malformed JSON file falls back to the message fence instead of giving up', async () => {
  const { cwd, dir } = await fixture();
  await writeFile(path.join(cwd, '.executor-proof.json'), '{broken');
  const message = `\`\`\`executor-proof\n${JSON.stringify({ commands: [{ cmd: 'npm test', exitCode: 0 }] })}\n\`\`\``;
  const proof = collectProof({ cwd, dir, messageText: message, secrets: [] });
  assert.equal(proof.commands.length, 1); // a broken file does not block the way; the message fallback takes over
});

test('collectProof: a missing cwd or dir does not throw; returns null without breaking settling', async () => {
  const proof = collectProof({ cwd: '/nonexistent-wt-xyz', dir: '/nonexistent-runs-xyz', messageText: '', secrets: [] });
  assert.equal(proof, null);
});

// ---------- proofSummaryOf ----------

test('proofSummaryOf: folded counts; a broken or missing file gives null', async () => {
  const { dir } = await fixture();
  assert.equal(proofSummaryOf(dir), null); // file does not exist
  await writeFile(path.join(dir, 'proof.json'), 'broken{');
  assert.equal(proofSummaryOf(dir), null); // bad JSON
  await writeFile(path.join(dir, 'proof.json'), JSON.stringify({
    commands: [
      { cmd: 'a', exitCode: 0 },
      { cmd: 'b', exitCode: 1 },
      { cmd: 'c', exitCode: 2 },
    ],
    artifacts: ['x.png'],
    unverified: ['A not verified', 'B not verified'],
    prematureStop: false,
  }));
  assert.deepEqual(proofSummaryOf(dir), { commands: 3, failed: 2, artifacts: 1, unverified: 2, prematureStop: false });
});

// ---------- archiveCheckpoint ----------

test('archiveCheckpoint: copied from the workspace when present; returns null without touching the existing archive when absent', async () => {
  const { cwd, dir } = await fixture();
  assert.equal(archiveCheckpoint({ cwd, dir }), null); // nothing in the workspace
  await writeFile(path.join(dir, 'checkpoint.md'), 'the old checkpoint from the previous turn');
  assert.equal(archiveCheckpoint({ cwd, dir }), null);
  assert.equal(readFileSync(path.join(dir, 'checkpoint.md'), 'utf8'), 'the old checkpoint from the previous turn'); // not wiped
  await writeFile(path.join(cwd, '.executor-checkpoint.md'), 'A done\nB not done\nkey=sk-jev-test-12345');
  const dst = archiveCheckpoint({ cwd, dir, secrets: ['sk-jev-test-12345'] });
  assert.equal(dst, path.join(dir, 'checkpoint.md'));
  const saved = readFileSync(dst, 'utf8');
  assert.equal(saved.includes('sk-jev-test-12345'), false);
  assert.match(saved, /<redacted>/);
  assert.match(saved, /A done\nB not done/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(dst).mode & 0o777, 0o600);
  }
});

// ---------- resumeHintFor ----------

test('resumeHintFor: a command only when there are changes or a checkpoint, carrying the task path; quoted safely even with spaces in the path', () => {
  assert.equal(resumeHintFor({ sessionId: 'x_a', task: null, checkpointPath: null, hasChanges: false }), null); // nothing at all, no reason to resume
  const withCheckpoint = resumeHintFor({ sessionId: 'x_a', task: '/wt/tasks/T-1.md', checkpointPath: '/home/runs/x_a/checkpoint.md', hasChanges: false });
  assert.match(withCheckpoint, /^zcode-executor send x_a '/);
  assert.match(withCheckpoint, /read \/home\/runs\/x_a\/checkpoint\.md first/);
  assert.match(withCheckpoint, /--task '\/wt\/tasks\/T-1\.md'$/);
  const noCheckpoint = resumeHintFor({ sessionId: 'x_a', task: null, checkpointPath: null, hasChanges: true });
  assert.match(noCheckpoint, /check git status first/);
  assert.equal(noCheckpoint.includes('--task'), false); // no task file, not included
  const spaced = resumeHintFor({ sessionId: 'x_a', task: '/wt/my tasks/T-1.md', checkpointPath: null, hasChanges: true });
  assert.match(spaced, /--task '\/wt\/my tasks\/T-1\.md'/); // the spaced path is quoted; the whole line is copyable
});

// ---------- worktreeHasChanges ----------

test('worktreeHasChanges: git repos judged by porcelain; non-repos and missing paths give false', async (t) => {
  const { cwd } = await fixture();
  execFileSync('git', ['init', '--quiet', cwd]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '--quiet', '-m', 'init'], { cwd });
  assert.equal(worktreeHasChanges(cwd), false); // clean
  await writeFile(path.join(cwd, 'untracked.txt'), 'x'); // untracked also counts as a change (files newly written by the executor)
  assert.equal(worktreeHasChanges(cwd), true);
  assert.equal(worktreeHasChanges('/nonexistent-xyz'), false);
  const plain = await mkdtemp(path.join(os.tmpdir(), 'zcode-proof-plain-'));
  dirs.push(plain);
  assert.equal(worktreeHasChanges(plain), false); // exists but not a repo
});

// ---------- investigateSteerHint ----------

test('investigateSteerHint: past the threshold gives a copyable steer command; wrong type / not yet overdue / missing fields give null', () => {
  const nowMs = Date.parse('2026-11-27T10:00:00Z');
  const running = (taskType, startedAt) => ({ current: { text: 'chase the bug', startedAt, taskType } });
  const started1000sAgo = new Date(nowMs - 1000 * 1000).toISOString();

  const hint = investigateSteerHint({ state: running('investigate', started1000sAgo), sessionId: 'x_inv0001', nowMs, thresholdSec: 900 });
  assert.equal(hint.taskType, 'investigate');
  assert.equal(hint.elapsedSec, 1000);
  assert.match(hint.command, /^zcode-executor send x_inv0001 '.+' --steer$/);
  assert.match(hint.command, /Stop patching/);
  assert.match(hint.command, /minimal reproduction/);

  assert.equal(investigateSteerHint({ state: running('feature', started1000sAgo), sessionId: 'x_a', nowMs, thresholdSec: 900 }), null); // feature has no circuit breaker
  assert.equal(investigateSteerHint({ state: running('bugfix', started1000sAgo), sessionId: 'x_a', nowMs, thresholdSec: 900 }), null);
  const started500sAgo = new Date(nowMs - 500 * 1000).toISOString();
  assert.equal(investigateSteerHint({ state: running('investigate', started500sAgo), sessionId: 'x_a', nowMs, thresholdSec: 900 }), null); // not yet overdue
  assert.equal(investigateSteerHint({ state: running('investigate', 'bad-date'), sessionId: 'x_a', nowMs, thresholdSec: 900 }), null); // bad timestamp
  assert.equal(investigateSteerHint({ state: { current: null }, sessionId: 'x_a', nowMs, thresholdSec: 900 }), null); // not running
  assert.equal(investigateSteerHint({ state: running(null, started1000sAgo), sessionId: 'x_a', nowMs, thresholdSec: 900 }), null); // no type marked
});
