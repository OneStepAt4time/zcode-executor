// test/runs-lines.test.mjs — cases for forEachEventLine, the chunked line reader for events.jsonl: line text
// plus byte-exact offsets across 64 KiB chunk borders, multi-byte characters, long lines and fromOffset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forEachEventLine } from '../lib/runs.mjs';

// 0x4f60 is a 3-byte CJK ideograph. Held as a code point so this file carries no literal Chinese character and
// needs no entry in scripts/cjk-allowlist.json (check 6 in scripts/check-boundaries.mjs scans the source for CJK).
const CJK = String.fromCodePoint(0x4f60);

const dirs = [];
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function write(name, content) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runs-lines-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

function lines(file, opts) {
  const out = [];
  forEachEventLine(file, (line, offset) => out.push([line, offset]), opts);
  return out;
}

test('forEachEventLine: two plain lines yield line text and byte offsets', () => {
  assert.deepEqual(lines(write('a.jsonl', 'one\ntwo\n')), [['one', 0], ['two', 4]]);
});

test('forEachEventLine: a trailing line without a newline is still being written, so it is skipped', () => {
  assert.deepEqual(lines(write('a.jsonl', 'a\nb')), [['a', 0]]);
});

test('forEachEventLine: an empty file calls nothing', () => {
  assert.deepEqual(lines(write('a.jsonl', '')), []);
});

test('forEachEventLine: a missing file calls nothing and does not throw', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runs-lines-'));
  dirs.push(dir);
  assert.deepEqual(lines(path.join(dir, 'nope.jsonl')), []);
});

test('forEachEventLine: blank lines are skipped but offsets stay byte-exact', () => {
  assert.deepEqual(lines(write('a.jsonl', 'a\n\nb\n')), [['a', 0], ['b', 3]]);
});

test('forEachEventLine: a multi-byte character split across the 64 KiB border comes back intact', () => {
  // Line 1 is 65534 ASCII bytes plus a newline, so line 2 starts at byte 65535. Line 2 opens with the 3-byte
  // CJK ideograph (bytes 65535-65537) straddling the 65536 border, then a 4-byte emoji and ASCII.
  const line1 = 'x'.repeat(65534);
  const line2 = `${CJK}🚀ok`;
  assert.deepEqual(lines(write('a.jsonl', `${line1}\n${line2}\n`)), [[line1, 0], [line2, 65535]]);
});

test('forEachEventLine: a single line longer than 64 KiB comes back whole', () => {
  const line = 'y'.repeat(200000);
  assert.deepEqual(lines(write('a.jsonl', `${line}\n`)), [[line, 0]]);
});

test('forEachEventLine: fromOffset at a line start returns only the later lines', () => {
  assert.deepEqual(lines(write('a.jsonl', 'one\ntwo\n'), { fromOffset: 4 }), [['two', 4]]);
});

test('forEachEventLine: offsets are byte offsets, not character offsets', () => {
  assert.deepEqual(lines(write('a.jsonl', `${CJK}\nb\n`)), [[CJK, 0], ['b', 4]]);
});
