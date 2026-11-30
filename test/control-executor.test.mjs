// Gatekeeping and shape tests for control-executor (ZCE-4) — never actually runs doctor/zero-token/flake
// (those are acceptance-evidence work); it only pins a few red-line behaviors: the unknown-subcommand pointer,
// live-smoke without --confirm-spend rejecting before spawning anything, dry-run printing the script without
// spending, orphan-check defaulting to hands-off, and arg parsing rejecting unknown flags.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'control-executor.mjs');

const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: 'utf8',
  timeout: 60_000,
  ...(env ? { env } : {}),
});

// orphan-check lists the processes with ps, which does not exist on Windows: there the command exits 1 with
// "spawnSync ps ENOENT" before reporting anything, so what these cases assert cannot be observed on that platform
const noPs = process.platform === 'win32' && 'orphan-check lists the processes with ps, which does not exist on Windows';

test('unknown subcommand: exit code 1, stderr lists the available subcommands (pointing the way)', () => {
  const r = run(['no-such-command']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doctor/);
  assert.match(r.stderr, /flake-swarm/);
});

test('live-smoke without --confirm-spend: exit code 2 and never spawns (output points to the next step)', () => {
  const r = run(['live-smoke', '--json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--confirm-spend/);
  assert.match(r.stderr, /zero-token/); // pointing the way: the zero-credit alternative
});

test('live-smoke --confirm-spend --dry-run: prints the script without spending, exit code 0', () => {
  const r = run(['live-smoke', '--confirm-spend', '--dry-run', '--json']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.dryRun, true);
  assert.ok(Array.isArray(out.plan) && out.plan.length >= 3);
});

test('orphan-check without --cleanup: reports only, cleans nothing (cleaned=false)', { skip: noPs }, () => {
  const r = run(['orphan-check', '--json']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.cleaned, false);
  assert.ok(Array.isArray(out.findings.processes));
});

test('orphan-check --cleanup --dry-run together: dry-run wins (hands off)', { skip: noPs }, () => {
  const r = run(['orphan-check', '--cleanup', '--dry-run', '--json']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.cleaned, false);
});

test('unknown flag: exit code 2 and the available flag list is reported', () => {
  const r = run(['doctor', '--bogus-flag']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--json/);
});

test('flake-swarm arg validation: non-positive-integer rejected (exit code 2), extra positional args rejected', () => {
  const bad = run(['flake-swarm', '--runs', '0', '--json']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /positive integer/);
  const nan = run(['flake-swarm', '--runs', 'abc', '--json']);
  assert.equal(nan.status, 2);
});

test('live-smoke rejects extra positional args (the false of `--confirm-spend false` must not be swallowed silently)', () => {
  const r = run(['live-smoke', '--confirm-spend', 'false', '--json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /positional arguments/);
});

test('every subcommand rejects positional args, an invalid --timeout is rejected, concurrency past the cap is rejected', () => {
  for (const args of [
    ['orphan-check', '--cleanup', 'false', '--dry-run'],
    ['doctor', 'extra', '--json'],
    ['zero-token', 'extra', '--json'],
    ['mock-matrix', 'extra', '--json'],
    ['flake-swarm', 'extra', '--json'],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')} should exit 2, got ${r.status}`);
    assert.match(r.stderr, /positional arguments/);
  }
  for (const badTimeout of ['abc', '0', '-5', '1.5']) {
    const r = run(['live-smoke', '--confirm-spend', '--timeout', badTimeout, '--dry-run']);
    assert.equal(r.status, 2, `--timeout ${badTimeout} should exit 2, got ${r.status}`);
    assert.match(r.stderr, /--timeout/);
  }
  const okDry = run(['live-smoke', '--confirm-spend', '--dry-run', '--json']);
  assert.equal(okDry.status, 0);
  const badConc = run(['flake-swarm', '--concurrency', '99', '--json']);
  assert.equal(badConc.status, 2);
  assert.match(badConc.stderr, /concurrency|1\.\.32/);
});

test('orphan-check isolated TMPDIR behavior: >10m judged orphan and removed only with --cleanup, <10m judged owned, symlinks skipped without deleting their target', { skip: process.platform === 'win32' && 'the fixture uses a POSIX ps stub script and directory symlinks' }, (t) => {
  const isoRoot = mkdtempSync(path.join(os.tmpdir(), 'zcx-orphan-test-'));
  t.after(() => rmSync(isoRoot, { recursive: true, force: true }));
  const tmpDir = path.join(isoRoot, 'tmp');
  const homeDir = path.join(isoRoot, 'home');
  const targetDir = path.join(isoRoot, 'outside-target');
  const fakeBin = path.join(isoRoot, 'bin');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(targetDir, 'keep.txt'), 'must-survive');
  // isolates the test from concurrent tests/host processes, while also verifying that a bare zcode-executor
  // repo path does not falsely trigger the live-key process verdict
  const fakePs = path.join(fakeBin, 'ps');
  writeFileSync(fakePs, '#!/bin/sh\necho "  99999     1 node /Volumes/MacData/projects/zcode-executor/scripts/check-types.mjs"\n');
  chmodSync(fakePs, 0o755);

  const staleDir = path.join(tmpDir, 'zcode-executor-provider-stale');
  const freshDir = path.join(tmpDir, 'zcode-executor-provider-fresh');
  const linkPath = path.join(tmpDir, 'zcode-executor-provider-link');
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(path.join(staleDir, 'provider.json'), '{}');
  mkdirSync(freshDir, { recursive: true });
  writeFileSync(path.join(freshDir, 'provider.json'), '{}');
  symlinkSync(targetDir, linkPath, 'dir');

  // rewind staleDir's mtime by 15 minutes (>10m)
  const staleAt = new Date(Date.now() - 15 * 60_000);
  utimesSync(staleDir, staleAt, staleAt);

  const env = { ...process.env, TMPDIR: tmpDir, ZCODE_EXECUTOR_HOME: homeDir, PATH: `${fakeBin}:${process.env.PATH}` };

  // ① --cleanup --dry-run: stale judged orphan, fresh judged owned, link skipped, all kept
  const dry = run(['orphan-check', '--cleanup', '--dry-run', '--json'], env);
  assert.equal(dry.status, 0, dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.cleaned, false);
  const staleFinding = dryOut.findings.tempDirs.find((d) => d.path === staleDir);
  const freshFinding = dryOut.findings.tempDirs.find((d) => d.path === freshDir);
  const linkFinding = dryOut.findings.tempDirs.find((d) => d.path === linkPath);
  assert.equal(staleFinding?.ownership, 'orphan');
  assert.equal(freshFinding?.ownership, 'owned');
  assert.equal(linkFinding, undefined);
  assert.equal(existsSync(staleDir), true);
  assert.equal(existsSync(freshDir), true);
  assert.equal(existsSync(path.join(targetDir, 'keep.txt')), true);

  // ② --cleanup: staleDir removed, freshDir and the symlink target kept
  const clean = run(['orphan-check', '--cleanup', '--json'], env);
  assert.equal(clean.status, 0, clean.stderr);
  const cleanOut = JSON.parse(clean.stdout);
  assert.equal(cleanOut.cleaned, true);
  assert.equal(existsSync(staleDir), false);
  assert.equal(existsSync(freshDir), true);
  assert.equal(existsSync(path.join(targetDir, 'keep.txt')), true);
});
