// This file performs static scanning of the four-layer architecture boundaries and security red-lines (ZCE-1 / ZCE-7): pure Node fs plus lexical/syntactic scanning, zero third-party dependencies.
// Hooked to the end of npm test: any violation exits non-zero immediately, and every error message carries precise fix guidance.
// Checks:
//   1. Four-layer dependency direction — hooks/ must not import lib/; dsh-plugin/src/ must not import the root lib/ (only via watch --json);
//      lib/cli/ must not reach appserver.mjs directly; the protocol layer (appserver/session) must not import the workflow/gate layers in reverse.
//   2. Credentials read-only red-line — executable code anywhere in the repo must not write to, delete, or rename anything under ~/.zcode/v2.
//   3. Temp-secret cleanup guard — files calling mkdtemp / writePersonalProviderFile must have a try/finally or dispose cleanup path.
//   4. Doc test-count drift guard — the total test count in the README badge must match the static count from node --test.
//   5. No excuse comments — comments in lib/, hooks/, and dsh-plugin/src/ must not contain excuse wording in English (workaround/hack/stopgap/temporary fix/for now) or in Chinese (the 权宜/临时 patterns below), nor TODO/FIXME/XXX markers. (CJK data (A): the Chinese words named here are the check's recognition words.)
//   6. No Chinese outside allowlisted data files — a Chinese character (U+4E00–U+9FFF) may appear only in a file listed in scripts/cjk-allowlist.json,
//      with a category (A recognition words, B the real app's messages, C model-output and non-ASCII fixtures), a reason and a max count; any other file
//      holding Chinese fails, and so does a listed file above its max.
// Not covered: type checking (handled by tsconfig.checkjs.json) and runtime behavior verification (handled by test/).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// exts null means every file; includeHidden also descends into dot-directories (check 6 covers plugin manifests kept there)
function* walk(dir, exts, includeHidden = false) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || (!includeHidden && entry.name.startsWith('.'))) continue;
      yield* walk(full, exts, includeHidden);
    } else if (exts === null || exts.some((e) => entry.name.endsWith(e))) {
      yield full;
    }
  }
}

function linesOf(file) {
  return readFileSync(file, 'utf8').split('\n');
}

// ── Lexical comment extraction (shared with check 5) ──
// Skips single-/double-quoted strings, template literals (including nested ${...}), and single-line regex literals,
// so that URLs ('https://...') or words inside strings are not mistaken for comments.
const REGEX_PRECEDING_WORD = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'await', 'yield', 'in', 'instanceof', 'else', 'do', 'new',
]);
const REGEX_PRECEDING_CHAR = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>']);

function canPrecedingStartRegex(src, slashIdx) {
  let j = slashIdx - 1;
  while (j >= 0 && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j -= 1;
  if (j < 0) return true;
  const ch = src[j];
  // Exclude JSX closing tags `</tag>` and positions before self-closing tags, plus `++`/`--` postfix operators
  if (ch === '<' && src[slashIdx + 1] && /[A-Za-z>]/.test(src[slashIdx + 1])) return false;
  if (ch === '+' && src[j - 1] === '+') return false;
  if (ch === '-' && src[j - 1] === '-') return false;
  if (REGEX_PRECEDING_CHAR.has(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k -= 1;
    const word = src.slice(k + 1, j + 1);
    return REGEX_PRECEDING_WORD.has(word);
  }
  return false;
}

/**
 * Extracts all comment lines from the source, returning [{ line, text }] (1-based line numbers; block comments are split per line for precise reporting).
 *
 * JSX/TSX aware (ZCE-7/PR#19 follow-up fix): inside JSX text, an apostrophe is page copy, not the start of a string,
 * and // and /<star> are copy text, not comments — e.g. <p>Don't https://example.test/TODO</p>.
 * Only inside curly braces { ... } do we re-enter JavaScript code, and only comments there get extracted.
 * Decision rules (heuristics covering this repo's formatting style):
 *  - In code, a `<` followed by a letter/`>`, whose previous non-whitespace character is a JSX start context
 *    (whitespace itself, ( , [ { = : ; , ! & | ? + - * % ~ < >, or start of line) → JSX tag;
 *    a `<` glued to an identifier (generics like useState<string>, comparisons like a<b) is not treated as JSX.
 *  - In JSX text, `<` followed by a letter/`/`/`>` opens a new tag; `</` closes the current level; `/>` or `</>` adds no level.
 *  - In text, `{` enters code (consume until the matching `}` and return); the existing rules for strings, templates, and regexes are unchanged.
 * @param {string} src
 * @returns {Array<{ line: number, text: string }>}
 */
export function extractComments(src) {
  const out = [];
  const len = src.length;
  let line = 1;
  let i = 0;
  // Lexical mode stack: 'code' (top level or inside JSX braces/template ${}), 'template', 'jsxtext', 'jsxtag'
  const stack = ['code'];
  const braceDepths = [0];
  // JSX element nesting depth; when 0, popping the last JSX mode returns to pure code
  let jsxDepth = 0;

  const topMode = () => stack[stack.length - 1];
  const inCode = () => topMode() === 'code';
  const inJsx = () => topMode() === 'jsxtext' || topMode() === 'jsxtag';

  // Whether a `<` in code opens JSX: followed by a letter or >, with the preceding text at an expression-start position
  const jsxOpenAhead = (idx) => {
    const next = src[idx + 1];
    if (next === undefined) return false;
    if (!/[A-Za-z>]/.test(next)) return false;
    let j = idx - 1;
    while (j >= 0 && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j -= 1;
    if (j < 0) return true;
    const prev = src[j];
    if (prev === '>' && src[j - 1] === '=') return true; // arrow =>
    if ('([{=:;,!&|?+-*%~<>'.includes(prev)) return true;
    if (/[A-Za-z0-9_$]/.test(prev)) {
      // After keywords like return/throw/case we are at an expression start: treat < as JSX
      let k = j;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k -= 1;
      const word = src.slice(k + 1, j + 1);
      return ['return', 'throw', 'case', 'yield', 'await', 'else', 'do', 'typeof', 'void', 'delete'].includes(word);
    }
    return false;
  };

  while (i < len) {
    const mode = topMode();
    const ch = src[i];

    if (mode === 'template') {
      if (ch === '\\') {
        if (src[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        braceDepths.pop();
        i += 1;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        stack.push('code');
        braceDepths.push(0);
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (mode === 'jsxtext') {
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === '{') {
        // Curly braces re-enter JavaScript code; comments inside get extracted
        stack.push('code');
        braceDepths.push(0);
        i += 1;
        continue;
      }
      if (ch === '<') {
        const next = src[i + 1];
        if (next !== undefined && /[A-Za-z/>]/.test(next)) {
          const closing = next === '/';
          stack.push(closing ? 'jsxclosetag' : 'jsxtag');
          braceDepths.push(0);
          if (!closing) jsxDepth += 1; // </x> and </> are closings and add no level
          i += 1;
          continue;
        }
        i += 1;
        continue;
      }
      // Everything else (apostrophes, //, URLs, TODO-like text, ...) is copy text, not code
      i += 1;
      continue;
    }

    if (mode === 'jsxtag' || mode === 'jsxclosetag') {
      const isCloseTagMode = mode === 'jsxclosetag';
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (!isCloseTagMode && ch === '{') {
        // Expression braces in attributes re-enter code (closing tags have no attribute expressions)
        stack.push('code');
        braceDepths.push(0);
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < len) {
          if (src[i] === '\n') {
            line += 1;
            i += 1;
            break;
          }
          if (src[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (!isCloseTagMode && ch === '/' && src[i + 1] === '>') {
        // Self-closing open tag: this level never opens; pop it to restore the parent state (parent text or code)
        jsxDepth = Math.max(0, jsxDepth - 1);
        stack.pop();
        braceDepths.pop();
        if (jsxDepth === 0 && topMode() === 'jsxtext') {
          stack.pop();
          braceDepths.pop();
        }
        i += 2;
        continue;
      }
      if (ch === '>') {
        stack.pop();
        braceDepths.pop();
        if (isCloseTagMode) {
          // Closing tag: pop the matching text level and restore the parent level's state (when nested,
          // back to the parent element's text; when the outermost level hits zero, back to the code region
          // wrapping the JSX). Every opening tag pushed one jsxtext level, in one-to-one correspondence
          // with closing tags, so pop unconditionally here — popping only when the global depth reaches
          // zero would leave nested elements' text levels behind, and later real code would be swallowed as copy text.
          jsxDepth = Math.max(0, jsxDepth - 1);
          if (topMode() === 'jsxtext') {
            stack.pop();
            braceDepths.pop();
          }
        } else {
          // Opening tag ends; enter this element's text region
          stack.push('jsxtext');
          braceDepths.push(0);
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // ── mode === 'code' ──
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '<' && jsxOpenAhead(i)) {
      // Enter a JSX element (the decision to enter the text region for the first tag is made by jsxtag's >)
      jsxDepth += 1;
      stack.push('jsxtag');
      braceDepths.push(0);
      i += 1;
      continue;
    }
    if (ch === '<' && src[i + 1] === '/') {
      // Hitting a closing tag while in code (the tail of JSX embedded in a parenthesized expression): handle it as a closing tag
      stack.push('jsxclosetag');
      braceDepths.push(0);
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (src[i] === '\n') {
          line += 1;
          i += 1;
          break;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      stack.push('template');
      braceDepths.push(0);
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepths[braceDepths.length - 1] += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (stack.length > 1 && braceDepths[braceDepths.length - 1] === 0) {
        stack.pop();
        braceDepths.pop();
      } else if (braceDepths[braceDepths.length - 1] > 0) {
        braceDepths[braceDepths.length - 1] -= 1;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const startLine = line;
      i += 2;
      const start = i;
      while (i < len && src[i] !== '\n') i += 1;
      out.push({ line: startLine, text: src.slice(start, i) });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      let curLine = line;
      let segStart = i;
      while (i < len) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out.push({ line: curLine, text: src.slice(segStart, i) });
          i += 2;
          break;
        }
        if (src[i] === '\n') {
          out.push({ line: curLine, text: src.slice(segStart, i) });
          line += 1;
          curLine = line;
          i += 1;
          segStart = i;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] !== '>' && canPrecedingStartRegex(src, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && src[j] !== '\n') {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']' && inClass) inClass = false;
        else if (src[j] === '/' && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (j < len && /[a-z]/i.test(src[j])) j += 1;
        i = j;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

// Determine whether the tag owning position gtIdx (some `>`) is a closing tag: scan back to the paired `<` and check whether a / follows.
function isCloseTag(src, gtIdx) {
  let j = gtIdx - 1;
  while (j >= 0 && src[j] !== '<' && src[j] !== '>' && src[j] !== '\n') j -= 1;
  return j >= 0 && src[j] === '<' && src[j + 1] === '/';
}

// CJK data (A): the Chinese alternatives in these patterns are the excuse wording the check has to recognise
// Each rule detects the Chinese excuse wording it always has (kept verbatim: the codebase's history
// and any future Chinese comments must stay covered) plus the English equivalents now that the
// comments are English.
const EXCUSE_PATTERNS = [
  { label: 'English excuse/marker word', re: /\b(?:workaround|workarounds|hack|hacks|kludge|tempfix|hotfix)\b/i },
  { label: 'English TODO marker', re: /\b(?:TODO|FIXME|XXX)\b/ },
  { label: 'stopgap comment', re: /\bstopgaps?\b|权宜/ },
  {
    label: 'temporary-excuse comment',
    re: /\btemporary\s+(?:fix|patch|solution|measure|approach|handling|bypass|workaround|hack|shim)s?\b|临时(?:方案|补丁|做法|处理|绕过|凑合|跳过|先|顶着|保留|禁用|关闭|兼容|修复|改法|解决|措施|妥协|屏蔽|放行|兜底|代码|写死|改一下|一下|hack|workaround)/i,
  },
  {
    label: 'temporary-excuse comment',
    re: /\b(?:for\s+now|for\s+the\s+moment)\b|(?:先|仅|暂时)临时(?!(?:文件|目录|密钥|个人|provider|名|路径|空间|位置|句柄|缓存|副本))/i,
  },
];

/**
 * Scans a single file's source for excuse comments (comments only; does not false-positive on string literals or legitimate domain nouns like temporary file/directory/secret).
 * @param {string} src
 * @returns {Array<{ line: number, match: string, label: string }>}
 */
export function scanExcuseComments(src) {
  const hits = [];
  for (const c of extractComments(src)) {
    for (const { label, re } of EXCUSE_PATTERNS) {
      const m = re.exec(c.text);
      if (m) {
        hits.push({ line: c.line, match: m[0], label });
        break;
      }
    }
  }
  return hits;
}

// A Chinese character as check 6 counts it: the CJK Unified Ideographs block U+4E00–U+9FFF
const CJK_RE = /[\u4e00-\u9fff]/g;

/**
 * Counts the Chinese characters (U+4E00–U+9FFF) in a text and reports the first line that carries one (0 when none does).
 * @param {string} src
 * @returns {{ count: number, line: number }}
 */
export function countChinese(src) {
  let count = 0;
  let line = 0;
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const hits = lines[i].match(CJK_RE);
    if (hits === null) continue;
    if (line === 0) line = i + 1;
    count += hits.length;
  }
  return { count, line };
}

const IMPORT_RE = /import\s*['"]([^'"]+)['"]|(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsOf(file) {
  const src = readFileSync(file, 'utf8');
  const out = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (spec !== undefined) out.push({ spec, line: src.slice(0, m.index).split('\n').length });
  }
  return out;
}

/**
 * Runs all boundary and red-line checks under the given repo root, returning { violations, actual }.
 * @param {string} [root]
 */
export function runBoundaryChecks(root = defaultRoot) {
  const violations = [];
  const fail = (check, file, line, message, fix) => {
    violations.push({ check, file: relative(root, file), line, message, fix });
  };

  // ── Check 1: four-layer dependency direction ──
  // ① hooks/ must not import lib/ (its runtime lacks full Node capabilities, RULES §1)
  for (const file of walk(join(root, 'hooks'), ['.mjs', '.js'])) {
    for (const imp of importsOf(file)) {
      if (/(^|\/)lib\//.test(imp.spec) || imp.spec.startsWith('../lib')) {
        fail('four-layer boundary', file, imp.line,
          `hooks/ must not import ${imp.spec}`,
          'The hooks/ runtime lacks the full lib/ capabilities of Node. Shells and the backend must communicate over the watch --json line protocol; put cross-layer shared constants in a separate small file other than lib/errors.mjs and duplicate the needed logic.');
      }
    }
  }

  // ② dsh-plugin/src/ must not import the root lib/ (the only coupling is watch --json)
  for (const file of walk(join(root, 'dsh-plugin/src'), ['.ts', '.mts', '.js', '.mjs'])) {
    for (const imp of importsOf(file)) {
      if (/^\.\.\/\.\.\/lib\//.test(imp.spec) || /^\.\.\/\.\.\/\.\.\/lib\//.test(imp.spec)) {
        fail('four-layer boundary', file, imp.line,
          `dsh-plugin must not import the root lib/ (${imp.spec})`,
          'The only coupling between dsh-plugin and the CLI is the spawn watch --json line protocol. Move the needed logic into dsh-plugin/src, or switch to reading the watch output.');
      }
    }
  }

  // ③ lib/cli/ must not bypass the workflow layer and hit appserver.mjs directly (the protocol layer is only reachable via session.mjs/run.mjs)
  for (const file of walk(join(root, 'lib/cli'), ['.mjs'])) {
    for (const imp of importsOf(file)) {
      if (/appserver\.mjs$/.test(imp.spec)) {
        fail('four-layer boundary', file, imp.line,
          'lib/cli/ must not import appserver.mjs (protocol layer) directly',
          'The shell layer may reach the protocol layer only via the workflow layer (lib/run.mjs) or the session wrapper (lib/session.mjs). Move the needed call into run.mjs/session.mjs and export it from there.');
      }
    }
  }

  // ④ The protocol layer (appserver.mjs/session.mjs) must not import the workflow/gate layers in reverse (only protocol-internal files such as errors/scrub are allowed)
  const PROTOCOL_ALLOW = new Set(['./errors.mjs', './scrub.mjs']);
  for (const name of ['lib/appserver.mjs', 'lib/session.mjs']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    for (const imp of importsOf(file)) {
      if (imp.spec.startsWith('./') && !PROTOCOL_ALLOW.has(imp.spec)) {
        fail('four-layer boundary', file, imp.line,
          `Protocol layer ${name} must not import ${imp.spec} in reverse (workflow/gate/config layers)`,
          'Dependencies may only flow downward: shell → workflow → gate → protocol. Shared code needed by the protocol layer belongs in lib/errors.mjs or lib/scrub.mjs; higher-level logic is injected by callers as parameters and is not imported by the protocol layer.');
      }
    }
  }

  // ── Check 2: credentials read-only red-line ──
  const WRITE_RE = /\b(writeFileSync|writeFile|appendFileSync|appendFile|rmSync|rm\(|unlinkSync|unlink\(|renameSync|rename\()/;
  const ZCODE_V2_RE = /\.zcode|zcode\/v2/;
  for (const dir of ['bin', 'lib', 'hooks', 'scripts']) {
    for (const file of walk(join(root, dir), ['.mjs', '.js'])) {
      if (file.endsWith('check-boundaries.mjs')) continue; // exempt this scanner's own regex literals
      for (const [index, line] of linesOf(file).entries()) {
        if (WRITE_RE.test(line) && ZCODE_V2_RE.test(line)) {
          fail('credentials read-only', file, index + 1,
            'Writing to, deleting, or renaming anything under ~/.zcode/v2 is strictly forbidden',
            'Instead, use mkdtemp to create an isolated temp file under os.tmpdir() (mode 0600) and clean it up in a finally block. See writePersonalProviderFile in lib/providers.mjs.');
        }
      }
    }
  }

  // ── Check 3: temp-secret cleanup guard ──
  const TEMP_TRIGGERS = /\bmkdtemp(Sync)?\s*\(|writePersonalProviderFile\s*\(/;
  for (const dir of ['bin', 'lib', 'scripts']) {
    for (const file of walk(join(root, dir), ['.mjs', '.js'])) {
      const src = readFileSync(file, 'utf8');
      if (!TEMP_TRIGGERS.test(src)) continue;
      if (file.endsWith('check-boundaries.mjs')) continue;
      // The reference implementation this check points at; compared as the joined path, since a suffix with a slash misses it on Windows
      if (file === join(root, 'lib', 'providers.mjs')) continue;
      const hasFinally = /\bfinally\s*\{/.test(src);
      const hasDispose = /\.dispose\s*\(\s*\)/.test(src);
      const hasCleanupCall = /\brm(Sync)?\s*\(|\bunlink(Sync)?\s*\(/.test(src);
      if (!hasFinally && !(hasDispose && hasCleanupCall === false) && !(hasDispose || hasCleanupCall)) {
        fail('temp-secret cleanup', file, 1,
          'This file creates temp secret files/directories, but no try/finally, .dispose(), or rm/unlink cleanup path was found',
          'On spawn or network failure the temp secret files are left behind in os.tmpdir(). Put the cleanup statements inside a try { ... } finally { ... } block (see lib/offpeak-check.mjs), or make sure the caller disposes the handle (see lib/run.mjs).');
      } else if (!hasFinally && !hasDispose && hasCleanupCall) {
        fail('temp-secret cleanup', file, 1,
          'The rm/unlink cleanup in this file is not inside a finally block; the error path leaks temp secret files',
          'Move rm/unlink into try { ... } finally { ... } so cleanup runs even when spawn fails, the network errors, or the process gets cancelled.');
      }
    }
  }

  // ── Check 4: doc test-count drift guard ──
  function countTests() {
    let total = 0;
    const dir = join(root, 'test');
    if (!existsSync(dir)) return 0;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.test.mjs')) continue;
      const src = readFileSync(join(dir, entry), 'utf8');
      for (const _m of src.matchAll(/(?:^|\s)(?:test|it)(?:\.skip|\.todo)?\s*\(/g)) total += 1;
    }
    return total;
  }
  const actual = countTests();
  for (const readme of ['README.md']) {
    const file = join(root, readme);
    if (!existsSync(file)) continue;
    const src = readFileSync(file, 'utf8');
    if (/tests-passing/.test(src) && !/tests-\d+%20passing/.test(src)) continue;
    const m = /tests-(\d+)%20passing/.exec(src);
    if (m === null) {
      fail('doc test count', file, 1,
        `${readme} has no tests-NNN%20passing badge or unnumbered tests-passing badge`,
        'Either restore the badge and keep the number in sync, or remove the hand-written number and use the unnumbered badge (tests-passing) to eliminate the manual-sync burden.');
      continue;
    }
    const documented = Number(m[1]);
    if (documented !== actual) {
      fail('doc test count', file, 1,
        `${readme} badge says ${documented} passing, but the static count of test/ is ${actual}`,
        `Change tests-${documented}%20passing to tests-${actual}%20passing in the README, or switch entirely to a badge without a hard-coded number (eliminating the manual-sync burden). The release script sync-doc-version.mjs does not manage this number; this check is what keeps watch on it.`);
    }
  }

  // ── Check 5: no excuse comments ──
  for (const dir of ['lib', 'hooks', 'dsh-plugin/src']) {
    for (const file of walk(join(root, dir), ['.mjs', '.js', '.ts', '.tsx'])) {
      const src = readFileSync(file, 'utf8');
      for (const hit of scanExcuseComments(src)) {
        fail('no excuse comments', file, hit.line,
          `Comment contains a forbidden ${hit.label}: "${hit.match}"`,
          'Remove the workaround/hack/temporary-excuse/stopgap comment. If it reflects a real protocol or architecture trade-off, archive it in docs/decisions.md (continuing the D numbering) and keep only a brief decision reference or protocol fact where necessary; if it is a defect, fix the root cause directly.');
      }
    }
  }

  // ── Check 6: no Chinese outside allowlisted data files ──
  // The allowlist maps a repo-relative path (with "/" separators) to { category: 'A'|'B'|'C', reason, max }. A file may hold
  // Chinese only when it is listed there and its count does not exceed max.
  const CHECK_CJK = 'no Chinese outside allowlisted data files';
  const allowlistFile = join(root, 'scripts', 'cjk-allowlist.json');
  let cjkAllowlist = {};
  if (existsSync(allowlistFile)) {
    try {
      cjkAllowlist = JSON.parse(readFileSync(allowlistFile, 'utf8'));
    } catch {
      fail(CHECK_CJK, allowlistFile, 1,
        'scripts/cjk-allowlist.json is not valid JSON, so no file can be allowed to hold Chinese',
        'Restore the shape { "<path>": { "category": "A|B|C", "reason": "...", "max": <number of Chinese characters> }.');
    }
  }
  for (const file of walk(root, null, true)) {
    if (file.endsWith('.png') || file.endsWith('.map')) continue; // binary and generated files are not prose
    const src = readFileSync(file, 'utf8');
    if (src.includes('\0')) continue; // binary
    const { count, line } = countChinese(src);
    if (count === 0) continue;
    const name = relative(root, file).split(sep).join('/');
    const entry = cjkAllowlist[name];
    if (entry === undefined) {
      fail(CHECK_CJK, file, line,
        `File holds ${count} Chinese character(s) but is not in scripts/cjk-allowlist.json`,
        'Write it in English. Chinese is data only where it is recognition words the code must match, the real ZCode app\'s own messages, or a fixture of Chinese model output / a deliberate non-ASCII round-trip. If it is one of those, mark the lines with a CJK data (A|B|C) comment and add { "category": "A|B|C", "reason": "...", "max": <its count> } under the file\'s path in scripts/cjk-allowlist.json.');
    } else if (typeof entry.max !== 'number' || !['A', 'B', 'C'].includes(entry.category)) {
      fail(CHECK_CJK, file, line,
        `The allowlist entry for ${name} needs a category of A, B or C and a numeric max`,
        'Fix the entry in scripts/cjk-allowlist.json.');
    } else if (count > entry.max) {
      fail(CHECK_CJK, file, line,
        `File holds ${count} Chinese characters, above the allowlisted max of ${entry.max} (category ${entry.category})`,
        'Translate the new Chinese. When it is more of the same data, raise max to the new count in scripts/cjk-allowlist.json and keep the reason true.');
    }
  }

  return { violations, actual };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootArgIdx = process.argv.indexOf('--root');
  const targetRoot = rootArgIdx !== -1 && process.argv[rootArgIdx + 1]
    ? resolve(process.argv[rootArgIdx + 1])
    : defaultRoot;
  const { violations, actual } = runBoundaryChecks(targetRoot);
  if (violations.length > 0) {
    console.error(`check-boundaries: ${violations.length} violations\n`);
    for (const v of violations) {
      console.error(`✗ [${v.check}] ${v.file}:${v.line}`);
      console.error(`  Violation: ${v.message}`);
      console.error(`  Fix: ${v.fix}\n`);
    }
    process.exit(1);
  }
  console.log(`check-boundaries: four-layer boundary / credentials read-only / temp-secret cleanup / doc test count (${actual}) / no Chinese outside allowlisted data files / no excuse comments — all passed`);
}
