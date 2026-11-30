import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countChinese, extractComments, scanExcuseComments } from '../scripts/check-boundaries.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/check-boundaries.mjs');
// The CLI reports each violating file as relative(root, file), in the platform's separator; the expected spellings below are written with "/"
const reported = (stderr) => String(stderr ?? '').replaceAll(path.sep, '/');

// CJK data (A): the Chinese strings in this file are the excuse wording check 5 has to recognise and the sample text check 6 has to count;
// the checks are proven on them, so they stay.

test('check-boundaries: running against the real repository exits 0 and includes the excuse-comment check', () => {
  const out = execFileSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8' });
  assert.match(out, /no excuse comments — all passed/);
});

// CJK data (A): the Chinese excuse wording check 5 must catch
test('scanExcuseComments: catches workaround / hack / 权宜 / 临时方案 / TODO in comments', () => {
  const sample = [
    '// workaround:先跳过校验',
    '/* multi-line',
    '   dirty hack for now */',
    '// 临时方案：先绕过边界',
    '// 权宜：先这样凑合',
    '// TODO: clean this up',
    'const s = 1; // FIXME: later',
  ].join('\n');
  const hits = scanExcuseComments(sample);
  assert.equal(hits.length, 6);
  assert.deepEqual(
    hits.map((h) => [h.line, h.match]),
    [
      [1, 'workaround'],
      [3, 'hack'],
      [4, '临时方案'],
      [5, '权宜'],
      [6, 'TODO'],
      [7, 'FIXME'],
    ],
  );
});

// CJK data (A): the legitimate Chinese nouns and the wording inside literals that check 5 must leave alone
test('scanExcuseComments: exempts legitimate domain nouns and string/template/regex literals', () => {
  const sample = [
    '// 写临时文件并清理',
    '// 系统临时目录放行；临时个人 provider 文件 0600 落盘',
    'const url = "https://zcode.z.ai"; // 合法协议 URL 注释不误报',
    "const a = 'workaround hack 临时方案 权宜 TODO';",
    'const b = `https://example.com/${"hack"} // 临时补丁`;',
    'const re = /workaround|临时方案/;',
    'const jsxLike = "<a>hi</a>";',
  ].join('\n');
  assert.equal(scanExcuseComments(sample).length, 0);
  const comments = extractComments(sample);
  assert.equal(comments.length, 3);
});

// CJK data (A): the fixture carries the Chinese excuse wording check 5 must catch
test('check-boundaries CLI: a temp repo with an excuse comment exits 1 and gives repair guidance', (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-boundaries-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(path.join(tmp, 'lib'), { recursive: true });
  mkdirSync(path.join(tmp, 'test'), { recursive: true });
  writeFileSync(path.join(tmp, 'README.md'), '![tests](https://img.shields.io/badge/tests-passing-green)\n');
  writeFileSync(path.join(tmp, 'test', 'ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  writeFileSync(path.join(tmp, 'lib', 'bad.mjs'), '// workaround: 临时做法\nexport const x = 1;\n');

  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, '--root', tmp], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => {
      assert.equal(err.status, 1);
      const stderr = reported(err.stderr);
      assert.match(stderr, /\[no excuse comments\] lib\/bad\.mjs:1/);
      assert.match(stderr, /docs\/decisions\.md/);
      return true;
    },
  );
});

test('scanExcuseComments: apostrophes and bare URLs in JSX text are not code; a real comment inside braces still hits', () => {
  // negative case (legit copy): the apostrophe in JSX text and a bare URL containing TODO produce no hits
  const jsxText = 'export const View = () => <p>Don\'t close this. https://example.test/help/TODO</p>;';
  assert.equal(scanExcuseComments(jsxText).length, 0);

  // positive case (a real comment): the TODO block comment inside the braces code area must hit
  const jsxRealComment = "export const View = () => <p>Don't close this. {/* TODO: localize */}</p>;";
  const hits = scanExcuseComments(jsxRealComment);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 1);
  assert.equal(hits[0].match, 'TODO');

  // a brace-only comment (no apostrophe interference) hits as well; nested element text stays exempt
  const nested = [
    'export const View = () => (',
    '  <div>',
    '    <p>{/* TODO: localize */}Ready</p>',
    "    <span>It's fine — https://example.test/TODO</span>",
    '  </div>',
    ');',
  ].join('\n');
  const nestedHits = scanExcuseComments(nested);
  assert.equal(nestedHits.length, 1);
  assert.equal(nestedHits[0].line, 3);
});

test('check-boundaries CLI: JSX exit codes for the positive and negative cases — copy with a TODO-bearing bare URL exits 0, a real brace comment exits 1', (t) => {
  const mkCase = (t, source) => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-jsx-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    mkdirSync(path.join(tmp, 'dsh-plugin', 'src'), { recursive: true });
    mkdirSync(path.join(tmp, 'test'), { recursive: true });
    writeFileSync(path.join(tmp, 'README.md'), '![tests](https://img.shields.io/badge/tests-passing-green)\n');
    writeFileSync(path.join(tmp, 'dsh-plugin', 'src', 'view.tsx'), source);
    return tmp;
  };

  // negative case: the whole file is just page copy, must exit 0
  const legit = mkCase(t, 'export const View = () => <p>https://example.test/help/TODO</p>;\n');
  const out = execFileSync(process.execPath, [SCRIPT, '--root', legit], { encoding: 'utf8' });
  assert.match(out, /no excuse comments — all passed/);

  // positive case: a real TODO comment inside the braces code area, must exit 1
  const violation = mkCase(t, 'export const View = () => <p>{/* TODO: localize */}Ready</p>;\n');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, '--root', violation], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => {
      assert.equal(err.status, 1);
      assert.match(reported(err.stderr), /\[no excuse comments\] dsh-plugin\/src\/view\.tsx:1/);
      return true;
    },
  );
});

test('scanExcuseComments: after nested JSX closes the scanner is back in code — a real comment after the element must hit (ZCE-7 R2)', () => {
  // once the nested element ends as a whole, the // TODO on the next line is a real code comment and must hit
  const nested = 'const v = <div><span>text</span></div>;\n// TODO: localize';
  const hits = scanExcuseComments(nested);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);

  // the same for fragment nesting
  const fragment = 'const v = <><span>text</span></>;\n// TODO: localize';
  assert.equal(scanExcuseComments(fragment).length, 1);

  // after a child element inside a conditional expression closes, comments in the braces code area must hit
  const conditional = 'const v = <main>{cond && <div>ready</div> /* TODO: localize */}</main>;';
  const condHits = scanExcuseComments(conditional);
  assert.equal(condHits.length, 1);
  assert.equal(condHits[0].match, 'TODO');

  // negative case preserved: bare URLs and apostrophes inside nested JSX text are still not code
  const prose = 'const v = <div><span>https://example.test/TODO</span>Don\'t</div>;';
  assert.equal(scanExcuseComments(prose).length, 0);
});

// ── check 6: no Chinese outside allowlisted data files ──
// CJK data (A): the sample text check 6 has to count (four characters on the file's second line)
const CHINESE_LINE = '// 一句中文\n';

// CJK data (A): the sample text countChinese is proven on
test('countChinese: counts the characters of the U+4E00–U+9FFF block and reports the first line carrying one', () => {
  assert.deepEqual(countChinese('plain text\n'), { count: 0, line: 0 });
  assert.deepEqual(countChinese('a\n一句中文\n結論\n'), { count: 6, line: 2 }); // 結 and 論 are in the block; punctuation is not counted
});

test('check-boundaries CLI: a temp repo with Chinese outside the allowlist exits 1 and names the file and its first Chinese line', (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-cjk-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  writeFileSync(path.join(tmp, 'README.md'), '![tests](https://img.shields.io/badge/tests-passing-green)\n');
  mkdirSync(path.join(tmp, 'lib'), { recursive: true });
  writeFileSync(path.join(tmp, 'lib', 'note.mjs'), `export const x = 1;\n${CHINESE_LINE}`);

  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, '--root', tmp], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => {
      assert.equal(err.status, 1);
      const stderr = reported(err.stderr);
      assert.match(stderr, /\[no Chinese outside allowlisted data files\] lib\/note\.mjs:2/);
      assert.match(stderr, /holds 4 Chinese character\(s\) but is not in scripts\/cjk-allowlist\.json/);
      return true;
    },
  );
});

test('check-boundaries CLI: an allowlisted file passes within its max and fails above it', (t) => {
  const mkCase = (max) => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'zce-cjk-allow-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    writeFileSync(path.join(tmp, 'README.md'), '![tests](https://img.shields.io/badge/tests-passing-green)\n');
    mkdirSync(path.join(tmp, 'test'), { recursive: true });
    writeFileSync(path.join(tmp, 'test', 'fixture.txt'), `sample\n${CHINESE_LINE}`);
    mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    writeFileSync(path.join(tmp, 'scripts', 'cjk-allowlist.json'), JSON.stringify({ 'test/fixture.txt': { category: 'C', reason: 'sample fixture', max } }));
    return tmp;
  };

  // exactly at max (the file's count of 4): passes, and the success line names the check
  const out = execFileSync(process.execPath, [SCRIPT, '--root', mkCase(4)], { encoding: 'utf8' });
  assert.match(out, /no Chinese outside allowlisted data files \/ no excuse comments — all passed/);

  // one below the file's count: fails and reports both numbers
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, '--root', mkCase(3)], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => {
      assert.equal(err.status, 1);
      const stderr = reported(err.stderr);
      assert.match(stderr, /\[no Chinese outside allowlisted data files\] test\/fixture\.txt:2/);
      assert.match(stderr, /holds 4 Chinese characters, above the allowlisted max of 3 \(category C\)/);
      return true;
    },
  );
});
