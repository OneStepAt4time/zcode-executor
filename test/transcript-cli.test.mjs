// test/transcript-cli.test.mjs — behavior tests for the transcript subcommand (T21): spawns
// node bin/zcode-executor transcript against a temp ZCODE_EXECUTOR_HOME holding a registry entry and
// runs/<id>/events.jsonl; the protocol layer is never touched, no quota is spent. Fixture events are
// literal JSON lines; expectations are literals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'zcode-executor');
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

const T = (n) => `2026-10-02T00:0${n}:00Z`;
const EVENTS = [
  { type: 'executor.send', at: T(0), text: 'do it' },
  { method: 'state.updated', params: {} }, // rpc noise, no "type" key: skipped before JSON.parse
  { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'Hel' } },
  { type: 'model.streaming', payload: { assistantMessageId: 'm1', kind: 'text_delta', delta: 'lo' } },
  { type: 'tool.updated', payload: { kind: 'progress', toolCallId: 'tc9', toolName: 'Bash' } }, // progress: skipped by the SKIPPED filter
  { type: 'permission.requested', payload: { requestId: 'perm_1', toolName: 'Bash' } },
  { type: 'executor.approve', at: T(5), requestId: 'perm_1', decision: 'allow' }, // requestId at the top level, as real events have it
];

/** Builds the temp home: sessions.json with one entry plus runs/s1/events.jsonl. Entries are objects
 * (serialized) or raw strings (written verbatim, for making torn JSON). */
async function makeHome(events = EVENTS) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-transcript-home-'));
  dirs.push(home);
  await writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: { s1: { id: 's1', sessionId: null, title: 't', cwd: null } } }));
  const dir = path.join(home, 'runs', 's1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'events.jsonl'), events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  return home;
}

/** Runs the CLI once and resolves with { code, stdout, stderr } when it exits. */
function runCli(home, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: home,
      env: { ...process.env, ZCODE_EXECUTOR_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout: out, stderr: err }));
  });
}

test('transcript --json prints the full block list', async () => {
  const home = await makeHome();
  const r = await runCli(home, ['transcript', 's1', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), {
    id: 's1',
    title: 't',
    omitted: 0,
    blocks: [
      { kind: 'user', at: T(0), text: 'do it', steer: false },
      { kind: 'assistant', text: 'Hello' },
      { kind: 'approval', toolName: 'Bash', decision: 'allow', at: T(5) },
    ],
  });
});

test('transcript --tail 1 keeps only the last block and counts the rest as omitted', async () => {
  const home = await makeHome();
  const r = await runCli(home, ['transcript', 's1', '--tail', '1', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), {
    id: 's1',
    title: 't',
    omitted: 2,
    blocks: [{ kind: 'approval', toolName: 'Bash', decision: 'allow', at: T(5) }],
  });
});

test('transcript text form prints one paragraph per block', async () => {
  const home = await makeHome();
  const r = await runCli(home, ['transcript', 's1']);
  assert.equal(r.code, 0);
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const want of ['You:', 'do it', 'Assistant:', 'Hello', 'approval: Bash -> allow']) {
    assert.ok(lines.includes(want), `expected a line ${JSON.stringify(want)} in:\n${r.stdout}`);
  }
});

test('transcript exit codes: unknown id is 2, missing id and bad --tail are 1', async () => {
  const home = await makeHome();
  assert.equal((await runCli(home, ['transcript', 'nope'])).code, 2);
  assert.equal((await runCli(home, ['transcript'])).code, 1);
  assert.equal((await runCli(home, ['transcript', 's1', '--tail', '0'])).code, 1);
});

test('transcript survives a torn last line and still prints the earlier blocks', async () => {
  const torn = EVENTS.slice(0, 2).concat('{"type":"executor.approve","at":"2026-10-02T00:05:00Z","requestId":"perm_1","decision":"al');
  const home = await makeHome(torn);
  const r = await runCli(home, ['transcript', 's1']);
  assert.equal(r.code, 0);
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  assert.ok(lines.includes('You:'));
  assert.ok(lines.includes('do it'));
});
