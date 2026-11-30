// test/runs-dir.test.mjs — cases for ensureRunsDir tightening the directory (audit D5 + review feedback: a directory
// that cannot be tightened does not block deliveries, but it must be announced).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureRunsDir } from '../lib/runs.mjs';

const dirs = [];
test.after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

test('ensureRunsDir: when tightening succeeds, runs/ and the session directory are both 0700 with no warning', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcx-runsdir-'));
  dirs.push(home);
  const warnings = [];
  const dir = ensureRunsDir(home, 's1', { onWarn: (m) => warnings.push(m) });
  assert.equal(dir, path.join(home, 'runs', 's1'));
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(path.dirname(dir))).mode & 0o777, 0o700);
  }
  assert.deepEqual(warnings, []);
});

test('ensureRunsDir: a chmod failure does not throw and still returns the directory, but records one warning per untightened directory (not silently)', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcx-runsdir-'));
  dirs.push(home);
  const warnings = [];
  const chmod = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };
  const dir = ensureRunsDir(home, 's2', { onWarn: (m) => warnings.push(m), chmod });
  assert.equal(dir, path.join(home, 'runs', 's2'));
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((m) => m.includes('EPERM')), warnings.join(' | '));
  assert.ok(warnings.some((m) => m.endsWith(path.join(home, 'runs'))));
  assert.ok(warnings.some((m) => m.endsWith(dir)));
});
