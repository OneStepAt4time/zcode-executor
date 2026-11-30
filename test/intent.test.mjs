// Pure-function tests for the workflow-layer material gatherers in lib/intent.mjs:
// gatherIntent and gatherPriorActions. They now read events.jsonl line by line via
// forEachEventLine instead of loading and JSON-parsing the whole file, so the tests
// also prove a large file is handled quickly. Offline: everything goes into a temp dir,
// cleaned up in after().
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { gatherIntent, gatherPriorActions } from '../lib/intent.mjs';
import { snapshotTask } from '../lib/runs.mjs';

const tempDirs = [];
function makeDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zcx-intent-')));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function nowIso(i) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
}

function writeEvents(dir, lines) {
  const eventsPath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`);
  return eventsPath;
}

// ---------- gatherIntent ----------

test('gatherIntent: sends and steers are collected in time order; other event types are ignored', () => {
  const dir = makeDir();
  const eventsPath = writeEvents(dir, [
    JSON.stringify({ type: 'model.streaming', at: nowIso(0), payload: { x: 'noise' } }),
    JSON.stringify({ type: 'executor.send', at: nowIso(1), text: 'first send' }),
    JSON.stringify({ type: 'tool.updated', at: nowIso(2), payload: { kind: 'started', toolName: 'bash' } }),
    JSON.stringify({ type: 'executor.steer', at: nowIso(3), text: 'a steer' }),
    JSON.stringify({ type: 'executor.send', at: nowIso(4), text: 'second send' }),
    JSON.stringify({ type: 'gate.decision', at: nowIso(5), payload: {} }),
  ]);
  assert.deepEqual(gatherIntent(eventsPath), [
    { source: 'send', text: 'first send' },
    { source: 'steer', text: 'a steer' },
    { source: 'send', text: 'second send' },
  ]);
});

test('gatherIntent: a send with a task slip yields a task entry right after the send', () => {
  const dir = makeDir();
  const taskFile = path.join(dir, 'task.md');
  fs.writeFileSync(taskFile, 'the full task text');
  const taskSha256 = snapshotTask(dir, taskFile);
  const eventsPath = writeEvents(dir, [
    JSON.stringify({ type: 'executor.send', at: nowIso(1), text: 'do the thing', task: taskFile, taskSha256 }),
  ]);
  assert.deepEqual(gatherIntent(eventsPath), [
    { source: 'send', text: 'do the thing' },
    { source: 'task', text: 'the full task text' },
  ]);
});

test('gatherIntent: 12 sends keep only the latest 10 conversational entries; every task slip is kept', () => {
  const dir = makeDir();
  const taskFile = path.join(dir, 'task.md');
  fs.writeFileSync(taskFile, 'the full task text');
  const taskSha256 = snapshotTask(dir, taskFile);
  const lines = [];
  for (let i = 1; i <= 12; i++) {
    lines.push(JSON.stringify({ type: 'executor.send', at: nowIso(i), text: `send ${i}`, task: taskFile, taskSha256 }));
  }
  const eventsPath = writeEvents(dir, lines);
  const intent = gatherIntent(eventsPath);
  const tasks = intent.filter((e) => e.source === 'task');
  const conversational = intent.filter((e) => e.source !== 'task');
  assert.equal(tasks.length, 12, 'every task slip is kept and exempt from the latest-10 limit');
  assert.deepEqual(conversational.map((e) => e.text), ['send 3', 'send 4', 'send 5', 'send 6', 'send 7', 'send 8', 'send 9', 'send 10', 'send 11', 'send 12']);
});

test('gatherIntent: a bad JSON line that mentions executor.send is skipped without throwing', () => {
  const dir = makeDir();
  const eventsPath = writeEvents(dir, [
    '{ "type":"executor.send", this is not valid json ',
    JSON.stringify({ type: 'executor.send', at: nowIso(2), text: 'good send' }),
  ]);
  assert.deepEqual(gatherIntent(eventsPath), [{ source: 'send', text: 'good send' }]);
});

// ---------- gatherPriorActions ----------

test('gatherPriorActions: only tool.updated names after the last send, in order; nothing from before', () => {
  const dir = makeDir();
  const eventsPath = writeEvents(dir, [
    JSON.stringify({ type: 'tool.updated', at: nowIso(1), payload: { kind: 'started', toolName: 'bash-before' } }),
    JSON.stringify({ type: 'executor.send', at: nowIso(2), text: 'the send' }),
    JSON.stringify({ type: 'tool.updated', at: nowIso(3), payload: { kind: 'started', toolName: 'bash' } }),
    JSON.stringify({ type: 'tool.updated', at: nowIso(4), payload: { kind: 'result' } }),
    JSON.stringify({ type: 'tool.updated', at: nowIso(5), payload: { kind: 'scheduled', toolName: 'edit' } }),
    JSON.stringify({ type: 'tool.updated', at: nowIso(6), payload: { kind: 'started', toolName: 'read' } }),
  ]);
  assert.deepEqual(gatherPriorActions(eventsPath), ['bash', 'edit', 'read']);
});

test('gatherPriorActions: no executor.send → empty', () => {
  const dir = makeDir();
  const eventsPath = writeEvents(dir, [
    JSON.stringify({ type: 'tool.updated', at: nowIso(1), payload: { kind: 'started', toolName: 'bash' } }),
  ]);
  assert.deepEqual(gatherPriorActions(eventsPath), []);
});

test('gatherPriorActions: at most 30 tool names are returned', () => {
  const dir = makeDir();
  const lines = [JSON.stringify({ type: 'executor.send', at: nowIso(1), text: 'go' })];
  for (let i = 0; i < 40; i++) {
    lines.push(JSON.stringify({ type: 'tool.updated', at: nowIso(2 + i), payload: { kind: 'started', toolName: `tool${i}` } }));
  }
  const eventsPath = writeEvents(dir, lines);
  const names = gatherPriorActions(eventsPath);
  assert.equal(names.length, 30, 'capped at 30');
  assert.equal(names[0], 'tool0');
  assert.equal(names[29], 'tool29');
});

// ---------- large file ----------

test('both functions scan a ~20MB file of noise and return the right result quickly', () => {
  const dir = makeDir();
  const noise = JSON.stringify({ type: 'model.streaming', payload: { x: 'x'.repeat(300) } });
  const lines = [];
  for (let i = 0; i < 60000; i++) lines.push(noise);
  lines.push(JSON.stringify({ type: 'executor.send', at: nowIso(1), text: 'send one' }));
  lines.push(JSON.stringify({ type: 'tool.updated', at: nowIso(2), payload: { kind: 'started', toolName: 'bash' } }));
  lines.push(JSON.stringify({ type: 'executor.send', at: nowIso(3), text: 'send two' }));
  lines.push(JSON.stringify({ type: 'tool.updated', at: nowIso(4), payload: { kind: 'started', toolName: 'edit' } }));
  lines.push(JSON.stringify({ type: 'tool.updated', at: nowIso(5), payload: { kind: 'started', toolName: 'read' } }));
  const eventsPath = writeEvents(dir, lines);

  const t0 = process.hrtime.bigint();
  const intent = gatherIntent(eventsPath);
  const actions = gatherPriorActions(eventsPath);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  assert.deepEqual(intent, [
    { source: 'send', text: 'send one' },
    { source: 'send', text: 'send two' },
  ]);
  assert.deepEqual(actions, ['edit', 'read']);
  assert.ok(ms < 5000, `took ${ms.toFixed(0)}ms, expected under 5000ms`);
});
