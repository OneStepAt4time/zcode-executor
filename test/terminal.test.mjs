// Tests lib/cli/terminal.mjs: neutralizing terminal control characters in CLI output (audit D9-①). Pure
// functions and a write-outlet wrapper, no subprocesses are started; the end-to-end cases through the real CLI live in test/run.test.mjs.
// The CJK fixtures below are deliberate: they pin multibyte passthrough — neutralization must escape controls without touching the surrounding Chinese text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { guardOutput, neutralizeControls } from '../lib/cli/terminal.mjs';

const ESC = '\u001b';

test('neutralizeControls: ESC, BEL, NUL, DEL, C1, and bidi layout controls become visible \\uXXXX escapes', () => {
  assert.equal(neutralizeControls(`a${ESC}[2Kb`), 'a\\u001b[2Kb');
  assert.equal(neutralizeControls(`${ESC}]0;标题\u0007`), '\\u001b]0;标题\\u0007'); // CJK data (C): multibyte text around the control characters passes through untouched
  assert.equal(neutralizeControls('x\u0000y\u007fz'), 'x\\u0000y\\u007fz');
  // the 8-bit CSI (U+009B) and OSC (U+009D): JSON.stringify does not escape them, and terminals that honor C1 would still execute them
  assert.equal(neutralizeControls('a\u009b2Jb\u009d0;t\u009c'), 'a\\u009b2Jb\\u009d0;t\\u009c');
  // bidi layout controls can make a line of text appear reversed (`\u202egnp.exe` displays as exe.png)
  assert.equal(neutralizeControls('\u202egnp.exe\u2066x\u2069'), '\\u202egnp.exe\\u2066x\\u2069');
});

test('neutralizeControls: newlines and tabs stay, \\r\\n collapses to \\n, a lone \\r is escaped (it could return to the line start and overwrite printed text)', () => {
  // CJK data (C): multibyte text around the controls passes through untouched
  assert.equal(neutralizeControls('一\t二\n三'), '一\t二\n三');
  assert.equal(neutralizeControls('一\r\n二\r\n'), '一\n二\n');
  assert.equal(neutralizeControls('send: 挂起·审批：rm -rf ~\rsend: done'), 'send: 挂起·审批：rm -rf ~\\u000dsend: done');
});

test('neutralizeControls: ordinary text passes through as-is (Chinese, emoji, backslashes, an already-literal \\u001b)', () => {
  const plain = '放行 3 次 —— 改动：a.txt、b.mjs 🎉 C:\\dir \\u001b "引号"'; // CJK data (C): non-ASCII text passes through as-is
  assert.equal(neutralizeControls(plain), plain);
  assert.equal(neutralizeControls(''), '');
});

test('neutralizeControls: running over JSON text does not change its meaning; parsing it back yields the identical value', () => {
  const value = {
    // CJK data (C): non-ASCII values survive the neutralized JSON round trip
    reason: `有副作用${ESC}[2K\r${ESC}]0;pwned\u0007`,
    input: { file_path: 'a\u009b2Jb.txt', note: '\u202egnp.exe', tail: '结尾是反斜杠\\', del: '\u007f' },
    lines: '一\r\n二\t三',
  };
  const text = neutralizeControls(JSON.stringify(value));
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  assert.deepEqual(JSON.parse(text), value);
});

test('guardOutput: strings are neutralized before writing; Buffers, other arguments and the return value pass through as-is', () => {
  const calls = [];
  const stream = {
    write(...args) {
      calls.push(args);
      return 'ret';
    },
  };
  guardOutput(stream);
  const done = () => {};
  assert.equal(stream.write(`a${ESC}[0m\n`, 'utf8', done), 'ret');
  const raw = Buffer.from([0x1b, 0x5b]);
  stream.write(raw);
  assert.deepEqual(calls[0], ['a\\u001b[0m\n', 'utf8', done]);
  assert.equal(calls[1][0], raw);
});
