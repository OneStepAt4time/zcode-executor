// Tests for the skill symlink (src/skill-link.ts). Everything runs inside a temp directory
// (mkdtemp) standing in as DSH_HOME; the real ~/.dsh is never touched. Assertions only look at
// filesystem facts and return values: whether the link was created, whether it points at this
// package, whether repeated calls leave it alone, whether dispose removes it, and whether other
// people's links are left untouched.
// Behavior spec provenance: tasks/todo.md Task 7 (following the precedent of dsh-llm-verifier's
// src/index.ts ensureSkillLink, with two additions: console.warn when the name is taken by
// something pointing elsewhere; dispose removes only links still pointing at this package,
// preventing dangling links).
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ensureSkillLink } from '../src/skill-link.ts';

// Probe once whether symlinks are allowed here: without the OS privilege fs.symlink throws EPERM (Windows), so the five symlink tests below are skipped in that case.
async function symlinksAllowed() {
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'skill-link-probe-'));
  try {
    const target = path.join(tmpDir, 'sub');
    await mkdir(target);
    await symlink(target, path.join(tmpDir, 'l'), 'dir');
    return true;
  } catch (err) {
    if (err.code === 'EPERM') return false;
    throw err;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const canSymlink = await symlinksAllowed();

// shortcut: a git symlink checked out as a plain file holds only the relative target path; follow it by hand.
async function readThroughMaterializedSymlink(url) {
  const text = await readFile(url, 'utf8');
  const target = text.trim();
  if (!target.includes('\n') && target.length < 200 && /^\.\.?\/.+\.md$/.test(target)) {
    return readFile(new URL(target, url), 'utf8');
  }
  return text;
}

test('dispatch teaching and announcement: original-session closed loop, non-blocking dispatch, authorization triage and safety boundaries', async () => {
  const skill = await readThroughMaterializedSymlink(new URL('../skills/zcode-executor/SKILL.md', import.meta.url));
  const host = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  for (const text of [skill, host]) {
    assert.match(text, /original execution session/);
    assert.match(text, /original review session/);
    assert.match(text, /independent work/);
    assert.match(text, /upper[- ](?:level|layer).*limits/);
    assert.doesNotMatch(text, /approval requests and questions must (always )?be (relayed|handed|transferred|passed) to the user|suspensions must (always )?be (relayed|handed|transferred|passed) to the user/i);
  }
  assert.match(skill, /expected-requestId\/CAS/);
  assert.match(skill, /external serialization/);
  const sends = skill.split('\n').filter(line => /^\s*zcode-executor send .*--task "/.test(line));
  assert.ok(sends.length > 0);
  assert.ok(sends.every(line => !line.includes('--wait')), 'the executable dispatch examples are non-blocking by default');
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fake ctx collecting the disposers registered via effect: ensureSkillLink only uses the ctx.effect face. */
function fakeCtx() {
  const disposers = [];
  return {
    disposers,
    effect(execute) {
      const result = execute();
      if (result) disposers.push(result);
      return result;
    },
  };
}

/** Temp DSH_HOME (exclusive per case, cleaned up afterwards). */
async function tempHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'zexec-skill-link-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

/** Absolute path of the in-package skill directory (what the symlink should point at), also asserting it really exists. */
function packageSkillTarget() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), '../skills/zcode-executor');
}

const linkPathIn = (home) => path.join(home, 'skills', 'zcode-executor');

test('link creation under a temp HOME: ~/.dsh/skills/zcode-executor is a symlink to the in-package skill directory', async (t) => {
  if (!canSymlink) return t.skip('symlinks need privilege on this OS (EPERM)');
  const home = await tempHome(t);
  const handle = await ensureSkillLink(fakeCtx(), home);
  const linkPath = linkPathIn(home);
  const st = await lstat(linkPath);
  assert.ok(st.isSymbolicLink(), 'skills/zcode-executor should be a symbolic link');
  assert.equal(await realpath(linkPath), await realpath(packageSkillTarget()), 'should point at the in-package skill directory');
  assert.equal(handle.outcome, 'created');
  assert.equal(handle.linkPath, linkPath);
});

test('repeated calls are idempotent: the second call leaves the existing link alone and reports outcome existing', async (t) => {
  if (!canSymlink) return t.skip('symlinks need privilege on this OS (EPERM)');
  const home = await tempHome(t);
  const ctx = fakeCtx();
  await ensureSkillLink(ctx, home);
  const linkPath = linkPathIn(home);
  const before = await readlink(linkPath);
  const second = await ensureSkillLink(ctx, home);
  assert.equal(await readlink(linkPath), before, 'the link target should not change');
  assert.equal(second.outcome, 'existing');
});

test('when the name points elsewhere: no overwrite, no throw, console.warn explains it, outcome reports foreign', async (t) => {
  if (!canSymlink) return t.skip('symlinks need privilege on this OS (EPERM)');
  const home = await tempHome(t);
  const other = await mkdtemp(path.join(tmpdir(), 'zexec-skill-foreign-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await mkdir(path.join(home, 'skills'), { recursive: true });
  await symlink(other, linkPathIn(home), 'dir');

  const warns = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warns.push(String(msg));
  try {
    const handle = await ensureSkillLink(fakeCtx(), home);
    assert.equal(handle.outcome, 'foreign');
    assert.ok(warns.some((msg) => msg.includes(linkPathIn(home))), `there should be a warn naming the occupied path, got: ${JSON.stringify(warns)}`);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(await readlink(linkPathIn(home)), other, "someone else's link should be left as-is");
});

test('dispose removes it: a link still pointing at this package is gone after the disposer', async (t) => {
  if (!canSymlink) return t.skip('symlinks need privilege on this OS (EPERM)');
  const home = await tempHome(t);
  const ctx = fakeCtx();
  await ensureSkillLink(ctx, home);
  const linkPath = linkPathIn(home);
  assert.ok((await lstat(linkPath)).isSymbolicLink());
  assert.equal(ctx.disposers.length, 1, 'exactly one disposer should be registered');
  await ctx.disposers[0]();
  await sleep(10);
  await assert.rejects(() => lstat(linkPath), { code: 'ENOENT' }, 'the disposer should remove this package\'s link');
});

test('dispose leaves foreign links alone: a foreign link survives the disposer as-is', async (t) => {
  if (!canSymlink) return t.skip('symlinks need privilege on this OS (EPERM)');
  const home = await tempHome(t);
  const other = await mkdtemp(path.join(tmpdir(), 'zexec-skill-foreign-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await mkdir(path.join(home, 'skills'), { recursive: true });
  await symlink(other, linkPathIn(home), 'dir');

  const ctx = fakeCtx();
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await ensureSkillLink(ctx, home);
  } finally {
    console.warn = originalWarn;
  }
  await ctx.disposers[0]();
  assert.equal(await readlink(linkPathIn(home)), other, "after dispose, someone else's link should still be there");
});

test('dshHome pointing at a regular file: mkdir fails → warn + outcome error, and the disposer does not delete it', async (t) => {
  const home = await tempHome(t);
  const fileHome = path.join(home, 'not-a-dir'); // dshHome is a regular file: mkdir(<file>/skills) must blow up
  await writeFile(fileHome, 'x');
  const ctx = fakeCtx();
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warns.push(String(msg));
  let handle;
  try {
    handle = await ensureSkillLink(ctx, fileHome);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(handle.outcome, 'error', 'link creation failure should report error without rethrowing');
  assert.ok(warns.some((msg) => msg.includes('Failed to create the skill symlink')), `there should be a failure warn, got: ${JSON.stringify(warns)}`);
  await ctx.disposers[0](); // must no-op without throwing: a regular file is not this package's link, the disposer must not touch it
  assert.equal(await readFile(fileHome, 'utf8'), 'x', 'the disposer must not touch the regular file at dshHome');
});
