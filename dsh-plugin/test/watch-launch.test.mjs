// Tests for the pure launch-command helper (src/watch-launch.ts). Every case passes an explicit
// env (platform / nodePath / comSpec) so the suite runs on any OS, and every expectation is a
// hardcoded literal (no values computed with the code under test). The helper is never spawned
// here: the cmd.exe path is not run on a real .cmd.
import test from 'node:test';
import assert from 'node:assert/strict';
import { watchLaunch } from '../src/watch-launch.ts';

test('off Windows the script runs directly (shebang + exec bit do the work)', () => {
  assert.deepEqual(watchLaunch('/usr/local/bin/zcode-executor', { platform: 'linux', nodePath: '/n' }), {
    command: '/usr/local/bin/zcode-executor',
    args: ['watch', '--json'],
    windowsVerbatimArguments: false,
  });
});

test('off Windows a .mjs script is not wrapped in node', () => {
  assert.deepEqual(watchLaunch('/tmp/stub-watch.mjs', { platform: 'linux' }), {
    command: '/tmp/stub-watch.mjs',
    args: ['watch', '--json'],
    windowsVerbatimArguments: false,
  });
});

test('win32 wraps the .js family (any case) in node', () => {
  const env = { platform: 'win32', nodePath: 'C:\\node\\node.exe' };
  assert.deepEqual(watchLaunch('C:\\t\\stub-watch.mjs', env), {
    command: 'C:\\node\\node.exe',
    args: ['C:\\t\\stub-watch.mjs', 'watch', '--json'],
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(watchLaunch('C:\\t\\STUB.MJS', env), {
    command: 'C:\\node\\node.exe',
    args: ['C:\\t\\STUB.MJS', 'watch', '--json'],
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(watchLaunch('C:\\t\\stub.cjs', env), {
    command: 'C:\\node\\node.exe',
    args: ['C:\\t\\stub.cjs', 'watch', '--json'],
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(watchLaunch('C:\\t\\stub.js', env), {
    command: 'C:\\node\\node.exe',
    args: ['C:\\t\\stub.js', 'watch', '--json'],
    windowsVerbatimArguments: false,
  });
});

test('win32 runs .cmd/.bat through cmd /d /s /c with an outer quoted pair', () => {
  const env = { platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' };
  assert.deepEqual(watchLaunch('C:\\Program Files\\zce\\zcode-executor.cmd', env), {
    command: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\Program Files\\zce\\zcode-executor.cmd" watch --json"'],
    windowsVerbatimArguments: true,
  });
  assert.deepEqual(watchLaunch('C:\\x\\run.BAT', env), {
    command: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\x\\run.BAT" watch --json"'],
    windowsVerbatimArguments: true,
  });
});

test('win32 passes an .exe and a bare name through', () => {
  const env = { platform: 'win32' };
  assert.deepEqual(watchLaunch('C:\\bin\\zcode-executor.exe', env), {
    command: 'C:\\bin\\zcode-executor.exe',
    args: ['watch', '--json'],
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(watchLaunch('zcode-executor', env), {
    command: 'zcode-executor',
    args: ['watch', '--json'],
    windowsVerbatimArguments: false,
  });
});

test('with no env the args are still watch --json', () => {
  assert.deepEqual(watchLaunch('/x/y').args, ['watch', '--json']);
});
