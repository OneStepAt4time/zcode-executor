// Behavior tests for lib/registry.mjs: registry read/write and lookup. Everything uses a temporary home; the real ~/.zcode-executor is never read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutorError } from '../lib/errors.mjs';
import { loadRegistry, saveSession, getSession, updateSession } from '../lib/registry.mjs';

const tmp = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-registry-test-'));
  dirs.push(dir);
  return dir;
};

// after() backstop: even if a case blows up before reaching its try, the temp dirs are cleaned here (T2.9 item 10)
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
const ENTRY = {
  id: 'x_test1ab',
  sessionId: 'sess_test-1',
  title: 't',
  cwd: '/tmp/wt',
  isWorktree: true,
  tier: 'fast',
  provider: 'builtin:bigmodel-coding-plan',
  modelId: 'GLM-5.3-Flash',
  thoughtLevel: 'high',
  toolDenylist: null,
  createdAt: '2026-09-08T00:00:00.000Z',
  lastOutcome: null,
};

test('loadRegistry: a missing file returns an empty registry', async () => {
  const home = await tmp();
  try {
    assert.deepEqual(loadRegistry(home), { sessions: {} });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('saveSession: the written shape is complete and reads back; two sessions, two records', async () => {
  const home = await tmp();
  try {
    saveSession(home, ENTRY);
    saveSession(home, { ...ENTRY, id: 'x_test2cd', title: 'second task' });
    const registry = JSON.parse(await readFile(path.join(home, 'sessions.json'), 'utf8'));
    assert.deepEqual(registry.sessions['x_test1ab'], ENTRY);
    assert.equal(registry.sessions['x_test2cd'].title, 'second task');
    assert.equal(Object.keys(registry.sessions).length, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('saveSession: the same sessionId overwrites the old entry', async () => {
  const home = await tmp();
  try {
    saveSession(home, ENTRY);
    saveSession(home, { ...ENTRY, title: 'changed title' });
    const registry = JSON.parse(await readFile(path.join(home, 'sessions.json'), 'utf8'));
    assert.equal(registry.sessions['x_test1ab'].title, 'changed title');
    assert.equal(Object.keys(registry.sessions).length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('getSession: an existing id returns the entry, a missing one throws ExecutorError(2) pointing at list', async () => {
  const home = await tmp();
  try {
    saveSession(home, ENTRY);
    assert.deepEqual(getSession(home, 'x_test1ab'), ENTRY);
    assert.throws(() => getSession(home, 'sess_missing'), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 2);
      assert.match(err.message, /list/);
      return true;
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('prototype-chain names given as an id also exit with code 2', async () => {
  const home = await tmp();
  try {
    saveSession(home, ENTRY);
    for (const id of ['constructor', '__proto__', 'toString']) {
      for (const call of [() => getSession(home, id), () => updateSession(home, id, { lastOutcome: 'done' })]) {
        assert.throws(call, (err) => {
          assert.ok(err instanceof ExecutorError);
          assert.equal(err.exitCode, 2);
          return true;
        });
      }
    }
    // no garbage record was written (before the fix an entry keyed "undefined" appeared)
    const registry = JSON.parse(await readFile(path.join(home, 'sessions.json'), 'utf8'));
    assert.deepEqual(Object.keys(registry.sessions), ['x_test1ab']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('loadRegistry: bad JSON throws ExecutorError(1) with the file path', async () => {
  const home = await tmp();
  try {
    await writeFile(path.join(home, 'sessions.json'), '{not json');
    assert.throws(() => loadRegistry(home), (err) => {
      assert.ok(err instanceof ExecutorError);
      assert.equal(err.exitCode, 1);
      assert.ok(err.message.includes(path.join(home, 'sessions.json')));
      return true;
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
