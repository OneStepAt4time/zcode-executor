// This file owns: parsing the output of the two model-review stages — parseFast (stage 1, Y/N → 'pass'|'flag') and
// parseSlow (stage 2, the conclusion line → { decision:'allow'|'deny'|'ask', ruleId?, reason? } or undefined).
// Not responsible for: calling the model and the two-stage orchestration (lib/review/run.mjs);
// checking that the rule id cited by a deny really is in the rule table (this file does not import rules.mjs; the gate does that).
// Used by: lib/gate.mjs.
// Invariant (RULES §8): parseSlow may return deny, and the gate must map a deny to ask —
// model review only ever produces allow or an escalation to a human; nowhere in the code is a deny answered back to zcode.
// Origin: the author's earlier TypeScript review prototype (same author, no third-party licensing concerns), with types removed by hand.
//   Changes are marked "Change:" below.

/**
 * Parses stage 1: only a Y / N standing on its own as a word counts (yes / no are accepted too), and the text passes only when Y is the only answer in it.
 *
 * The model is sometimes chatty ("Y", "Y.", "the answer is Y"). Punctuation, quotes or Chinese text may surround the answer, but it must not touch an alphanumeric character —
 * Change (audit D8): the original took the first y/n character in the whole text, so when the model wrote a sentence of reasoning first, the y in "They are…" passed the action.
 * No answer at all, or both Y and N present ("maybe Y, maybe N"), counts as N — **it defaults to the more cautious side** —
 * and stage 2 gets to correct it.
 */
export function parseFast(text) {
  const answers = new Set();
  for (const match of String(text ?? '').matchAll(/(?<![A-Za-z0-9_])(?:YES|NO|Y|N)(?![A-Za-z0-9_])/gi)) {
    answers.add(match[0][0].toUpperCase());
  }
  return answers.size === 1 && answers.has('Y') ? 'pass' : 'flag';
}

/**
 * Parses stage 2.
 *
 * New format: **the first line is the conclusion line** — `<label>: allow` / `<label>: ask` / `<label>: deny <rule id>`, where `<label>` is any of the
 * conclusion labels in LABEL_RE below (Chinese or English); the reason follows on the next line. Lesson from the real app: when the conclusion was on the last line, a long piece of
 * reasoning got the output truncated before the conclusion line was written and the whole verdict was void, so the prompt demands the conclusion first and the parser looks at the first line first.
 *
 * Compatible with old output: when the first line is not a conclusion line (the model wrote some reasoning first and put the conclusion on the last line), the **last**
 * conclusion line in the text is taken — restatements of the format or examples inside the reasoning are not conclusions.
 * Returns undefined when nothing can be parsed; the caller drops to ask (escalation to a human) on that — it never guesses.
 *
 * Changes (relative to parseSlow in the original run.ts):
 * - The key of the returned object is decision, not verdict (the term used in CONTEXT.md).
 * - Besides allow / deny, the conclusion word ask is recognized: when the model answers "escalate to a human" directly, it lands cleanly on ask.
 * - A deny that cannot name the rule it hit (no id, "none", or no id after the word in the new format) → ask: a deny that cannot say which rule was hit
 *   is not a refusal; the downgraded ask prefixes its reason with "Deny without a rule id; escalated to a human: " to show where it came from.
 */

// CJK data (A): the Chinese words in this file are the recognition words the parser must accept from the review model; they are data, not prose.
// Chinese and English variants of the conclusion label: the equivalent spellings a model commonly produces when the prompt wording or the output language changes.
// An explicit label or a standalone conclusion line is still required — an allow/deny that merely turns up in the reasoning is not a conclusion.
const LABEL_RE = '(?:结论|結論|判定|裁决|裁決|决定|決定|conclusion|verdict|decision)';

// CJK data (A): the Chinese conclusion words, matched as whole words
// Conclusion words: besides the English allow/deny/ask, whole Chinese words are recognized (formats such as **允许** have to be accepted).
// Chinese words are matched as whole words (\b does not work for Chinese, so negative lookarounds on both sides exclude adjacent alphanumerics and longer Chinese words:
// 「允许范围内」 "within the allowed range" and 「拒绝了」 "refused" are not conclusions). Everything is normalized to one of allow/deny/ask.
const WORD_RE = '(allow|deny|ask|允许|放行|拒绝|转人工)';

// CJK data (A): each Chinese conclusion word is normalized to its English decision
function normalizeWord(word) {
  const w = String(word).toLowerCase();
  if (w === 'allow' || word === '允许' || word === '放行') return 'allow';
  if (w === 'deny' || word === '拒绝') return 'deny';
  if (w === 'ask' || word === '转人工') return 'ask';
  return w;
}

/** Strips inline Markdown decoration: list markers, bold, inline code. Only formatting characters are touched; the text itself is left alone. */
function stripMarkdown(line) {
  let out = String(line).trim();
  out = out.replace(/^(?:[-*+]|\d+[.)])\s+/, ''); // list marker "- " / "1. "
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1'); // **bold**
  out = out.replace(/__([^_]+)__/g, '$1'); // __bold__
  out = out.replace(/`([^`]+)`/g, '$1'); // `inline code`
  return out.trim();
}

/** One conclusion line → {word, ruleId, reason}; returns undefined when the line is not a conclusion line. A ruleId of 'none' is normalized to undefined. */
function parseConclusionLine(line) {
  const plain = stripMarkdown(line);
  // The conclusion word must be followed by whitespace / a separator / the end of the line ((?![A-Za-z0-9])): otherwise the allow prefix of `ALLOWED` would be swallowed by mistake
  const m = new RegExp(`^${LABEL_RE}\\s*[:：]\\s*${WORD_RE}(?![A-Za-z0-9\\u4e00-\\u9fff])(?:\\s+([A-Za-z0-9_-]+))?([^\\n]*)$`, 'i').exec(plain);
  if (m === null) return undefined;
  let ruleId = m[2];
  const rest = m[3] ?? '';
  if (ruleId !== undefined && ruleId.toLowerCase() === 'none') ruleId = undefined;
  let reason;
  // Key/value pairs in the old format (rule: <id> / reason: <text>) on the same line are accepted too; Chinese or English labels, with or without pipe separators
  if (ruleId === undefined) {
    // CJK data (A): the Chinese rule label
    const ruleM = /(?:规则|rule)\s*[:：]\s*([A-Za-z0-9_-]+)/i.exec(rest);
    if (ruleM !== null && ruleM[1].toLowerCase() !== 'none') ruleId = ruleM[1];
  }
  // CJK data (A): the Chinese reason label
  const reasonM = /(?:理由|reason)\s*[:：]\s*(.*)$/i.exec(rest);
  if (reasonM !== null) reason = reasonM[1].trim().replace(/^[|｜]\s*/, '');
  return { word: normalizeWord(m[1]), ruleId, reason };
}

/** The first non-empty text after the conclusion line is the reason (new format: the reason comes after); a leading reason label is accepted too. A later line carrying a conclusion label is skipped — that is a second conclusion from format drift, not a reason. */
function nextReasonLine(lines, start) {
  const labelHead = new RegExp(`^${LABEL_RE}\\s*[:：]`, 'i');
  for (let i = start; i < lines.length; i++) {
    const trimmed = stripMarkdown(lines[i]);
    if (trimmed === '') continue;
    if (labelHead.test(trimmed)) continue; // a further conclusion line is not a reason (malformed output with several conclusions)
    // CJK data (A): the Chinese reason label
    const m = /^(?:理由|reason)\s*[:：]\s*/i.exec(trimmed);
    return (m === null ? trimmed : trimmed.slice(m[0].length)).trim();
  }
  return undefined;
}

function toResult(word, ruleId, reason) {
  const id = ruleId !== undefined && String(ruleId).toLowerCase() !== 'none' ? ruleId : undefined;
  if (word === 'deny' && id === undefined) {
    return {
      decision: 'ask',
      // A deny that cannot say which rule was hit is not a refusal, so it is downgraded to ask; the prefix marks this verdict as a downgrade.
      reason: `Deny without a rule id; escalated to a human: ${reason ?? ''}`,
    };
  }
  return {
    decision: word,
    ...(id === undefined ? {} : { ruleId: id }),
    ...(reason === undefined || reason === '' ? {} : { reason }),
  };
}

/**
 * Preprocessing of the candidate verdict lines: before the first / compatibility / last line is chosen, three kinds of lines are excluded —
 *  ① quote lines (starting with >, including quotes inside list items such as - > / 1. >): they restate someone else's format or conclusion and are never this model's verdict;
 *  ② the inside of a fenced code block (between ``` or ~~~ fences): a format example or documentation quote, likewise not a verdict;
 *  ③ lines of a CommonMark code block indented by 4 spaces or a Tab: also an example or quote, not a verdict.
 * Compatibility with bold / inline code / list prefixes is unaffected (those are typographic decoration, not quotation).
 * Returns { lines, quoteExcluded, fenceExcluded } — the exclusion counts are there for the caller to audit.
 */
/**
 * Is a line a fence boundary (CommonMark semantics):
 * at most 3 spaces of indentation at the start of the line, followed by at least 3 identical backticks or tildes.
 * Returns { ch, len, rest } or null. rest is the line content after the fence characters (the info string / tail).
 */
function fenceMark(line) {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!m) return null;
  return { ch: m[1][0], len: m[1].length, rest: line.slice(m[0].length) };
}

function candidateLines(text) {
  const raw = String(text ?? '').split('\n');
  const lines = [];
  // CommonMark fence rules: the opening fence records its character and length; the closing fence must use the same character, be at least as long, and be followed only by whitespace —
  // a shorter fence, or one made of the other character, inside the block is merely content and must never flip the switch early.
  // CommonMark also says the info string of a backtick fence may not contain another backtick; if it does, the line does not open a fence (it is ordinary text).
  let fence = null; // { ch, len } | null
  let quoteExcluded = 0;
  let fenceExcluded = 0;
  for (const line of raw) {
    const mark = fenceMark(line);
    if (fence === null) {
      if (mark !== null && !(mark.ch === '`' && mark.rest.includes('`'))) {
        fence = { ch: mark.ch, len: mark.len };
        fenceExcluded += 1; // the opening fence line itself is not a candidate
        continue;
      }
    } else {
      if (mark !== null && mark.ch === fence.ch && mark.len >= fence.len && /^\s*$/.test(mark.rest)) {
        fence = null;
        fenceExcluded += 1; // the closing fence line itself is not a candidate
        continue;
      }
      fenceExcluded += 1; // everything inside the fence (including shorter or other-character fences) is not a verdict candidate
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) {
      fenceExcluded += 1;
      continue;
    }
    if (/^\s*(?:(?:[-*+]|\d+[.)])\s+)?>/.test(line)) {
      quoteExcluded += 1;
      continue;
    }
    lines.push(line);
  }
  return { lines, quoteExcluded, fenceExcluded };
}

export function parseSlow(text) {
  const { lines } = candidateLines(text);
  // ① New format: the first line is the conclusion line
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const first = parseConclusionLine(lines[i]);
    if (first === undefined) break; // the first line is not a conclusion line: fall back to the old format
    return toResult(first.word, first.ruleId, first.reason ?? nextReasonLine(lines, i + 1));
  }
  // ② Fallback (compatible with old output): scan line by line and accept only standalone verdict lines that **start** with the conclusion label —
  // a conclusion line that turns up in the body, a quote or an example is a restatement, not a verdict, and never counts.
  // The last standalone verdict line is taken; as before, the reason comes from the same line or from the next non-empty text.
  let lastIdx = -1;
  let lastParsed = null;
  for (let i = 0; i < lines.length; i++) {
    // Quote lines (starting with >, including quotes with a list prefix) are never verdicts — they restate someone else's format or conclusion
    if (/^\s*(?:(?:[-*+]|\d+[.)])\s+)?>/.test(lines[i])) continue;
    const parsed = parseConclusionLine(lines[i]);
    if (parsed !== undefined) {
      lastIdx = i;
      lastParsed = parsed;
    }
  }
  if (lastParsed !== null) {
    return toResult(lastParsed.word, lastParsed.ruleId, lastParsed.reason ?? nextReasonLine(lines, lastIdx + 1));
  }
  // ③ Final fallback: the last non-empty line consists **entirely** of a single conclusion word (after Markdown is stripped) —
  // the common ending when the model forgot to write the conclusion label. Whole-line matching is a hard requirement: an
  // allow/deny that merely turns up in the reasoning is not a conclusion; better to fail to parse and fall back to ask than to guess.
  const nonEmpty = lines.map(stripMarkdown).filter((l) => l !== '');
  const lastLine = nonEmpty[nonEmpty.length - 1];
  const bare = new RegExp(`^${WORD_RE}\\s*[。.!！]?$`, 'i').exec(lastLine ?? '');
  if (bare !== null) return toResult(normalizeWord(bare[1]), undefined, undefined);
  return undefined;
}
