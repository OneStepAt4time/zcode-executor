// hooks/pane.mjs — layout for the watch pane (decisions D22): takes the sections and labels computed by view.mjs and draws a tree from the element table the engine provides.
// Fetches no data and never talks to the engine (hooks/register.mjs); does not import lib/. Elements are built with the global h(...) (the mod does not compile JSX).
// Colors are written as theme keys only (warning/success/error/suggestion/inactive); light and dark themes each resolve the colors in the engine — except the dynamic icons, see below.
import { cornerOf, headOf, outcomeOf, replyFold, repoName, scopeNote, sectionsOf } from './view.mjs';

// Dynamic icons: CSS keyframe animations inside an SVG, rendered as images (isInteractive off); the browser plays them on its own, no redraws needed.
// verified.md 2026-10-02: the sandbox frame around isInteractive content gets refreshed by the host at unpredictable intervals and flickers noticeably; image mode keeps playing without flicker.
// The loop's first and last frames match, so the seam does not jump. Theme keys are unreachable inside SVG, so these use mid tones legible on both light and dark themes.
const GREEN = '#2da44e';
const BLUE = '#2f81f7';
const svgDoc = (size, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 20 20">${body}</svg>`;

// Running: a solid dot breathing gently, with a ring expanding from the dot's edge and fading out at 75%
const pulseSvg = (size) => svgDoc(size, `<style>
.dot{animation:breathe 1.6s ease-in-out infinite}
.ring{animation:ring 1.6s ease-out infinite;transform-origin:10px 10px;opacity:.6}
@keyframes breathe{0%,100%{opacity:1}50%{opacity:.7}}
@keyframes ring{0%{transform:scale(1);opacity:.6}75%{transform:scale(2.3);opacity:0}100%{transform:scale(2.3);opacity:0}}
</style>
<circle class="ring" cx="10" cy="10" r="4" fill="none" stroke="${GREEN}" stroke-width="1.5"/>
<circle class="dot" cx="10" cy="10" r="4" fill="${GREEN}"/>`);

// Off-peak queued: an arc spinning at constant speed over a pale base ring
const waitSvg = (size) => svgDoc(size, `<style>
.arc{animation:spin 1.4s linear infinite;transform-origin:10px 10px}
@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
</style>
<circle cx="10" cy="10" r="6.5" fill="none" stroke="${BLUE}" stroke-opacity=".25" stroke-width="2"/>
<circle class="arc" cx="10" cy="10" r="6.5" fill="none" stroke="${BLUE}" stroke-width="2" stroke-linecap="round" stroke-dasharray="11 30"/>`);

// Terminals have no Svg: running uses spinner characters, with register.mjs swapping frames on a timer (frame increments)
export const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

// Code and Markdown allow only tab and newline as control characters, and at most 10000 characters, otherwise the whole tree is rejected (see the CodeProps and MarkdownProps type declarations)
const codeText = (text) => String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').slice(0, 10000);

const hhmm = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/**
 * Draws the pane. model:
 *   sessions   snapshots already filtered by owning repo
 *   repo       current repo (null means not in a git repository, show all projects)
 *   updatedAt  local clock text (HH:MM:SS) of the last received snapshot, null if none
 *   link       'live' streaming / 'down' disconnected, waiting to reconnect / 'failed' could not start; message is the explanation for down/failed
 *   now        millisecond timestamp, used to compute durations
 *   frame      frame index for the terminal spinner characters
 *   expanded   session id → true for sessions with their reply expanded
 *   onToggle   called with the session id when "Expand reply" / "Collapse" is pressed
 */
export function drawPane(el, { sessions, repo, updatedAt, link = 'live', message = null, now, frame = 0, expanded = {}, onToggle }) {
  const { Box, Text, Code, Svg, Markdown, Button } = el;
  const T = (props, ...kids) => h(Text, { wrap: 'truncate-end', ...props }, ...kids);
  const showRepo = repo === null || repo === undefined; // tag the repo name only when showing all projects
  const sections = sectionsOf(sessions, now);

  const icon = (kind, size) => {
    if (kind === 'pulse') return Svg ? h(Svg, { source: pulseSvg(size), alt: 'Running', width: size, height: size }) : h(Text, { color: 'success' }, SPINNER[frame % SPINNER.length]);
    return Svg ? h(Svg, { source: waitSvg(size), alt: 'Queued', width: size, height: size }) : h(Text, { color: 'suggestion' }, '◷');
  };
  const meta = (s) => T({ dimColor: true }, [s.id, showRepo ? repoName(s) : null, s.task].filter(Boolean).join(' · '));
  // Side-by-side row: the left marker and name never shrink (otherwise a long command wraps `✓ Bash` onto two lines and misaligns); the right side takes the remaining width and truncates when too long.
  // The right side needs minWidth 0: flex items by default never shrink below their content size, so a long command would push past the card border (verified on desktop v0.4.2); overflow clips as a fallback
  const fixed = (node) => h(Box, { flexShrink: 0 }, node);
  const fill = (node) => h(Box, { flexShrink: 1, flexGrow: 1, minWidth: 0, overflow: 'hidden' }, node);
  const card = (color, ...kids) =>
    h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: color, paddingX: 1, marginBottom: 1 }, ...kids);
  const headRow = (lead, label, color, s, corner) =>
    h(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      h(Box, { flexDirection: 'row', flexShrink: 1, minWidth: 0, alignItems: 'center', gap: 1 },
        fixed(lead),
        fixed(h(Text, { color, bold: true }, label)),
        fill(T({ bold: true }, ` ${s.title || s.id}`))),
      corner && fixed(h(Text, { dimColor: true }, corner)));
  // Reply: when the snapshot carries replyMarkdown (since v0.4.1, the raw text of the latest message), render it as Markdown, like Claude's own replies.
  // With at most two content lines, show the whole text with no button; past two lines, collapse by default to the first two lines (appending … to the end of the second) plus "Expand reply";
  // expanded shows the full text plus "Collapse". Falls back to line-by-line display when older watch builds lack the field.
  const markdownBox = (s) => h(Box, { paddingLeft: 2 }, h(Markdown, { text: codeText(s.replyMarkdown) }));
  const toggle = (s, label) => h(Box, { paddingLeft: 2 },
    h(Button, { key: `reply-${s.id}`, label, plain: true, dimColor: true, onPress: () => onToggle(s.id) }));
  const replyOf = (s, lastLines) => {
    if (!(s.replyMarkdown && Markdown)) return replyBlock(lastLines ? (s.reply ?? []).slice(-lastLines) : (s.reply ?? []));
    const { fold, lines } = replyFold(s.replyMarkdown);
    const canToggle = Boolean(Button && onToggle);
    if (!fold || !canToggle) return h(Box, { flexDirection: 'column', marginTop: 1 }, markdownBox(s));
    if (expanded[s.id]) return h(Box, { flexDirection: 'column', marginTop: 1 }, markdownBox(s), toggle(s, 'Collapse'));
    return h(Box, { flexDirection: 'column', marginTop: 1 },
      ...lines.map((line, i) => h(Box, { flexDirection: 'row' },
        h(Text, { color: 'success' }, '┃ '),
        fill(T({}, i === lines.length - 1 ? `${line} …` : line)))),
      toggle(s, 'Expand reply'));
  };
  const replyBlock = (lines) => lines.length > 0 && h(Box, { flexDirection: 'column', marginTop: 1 },
    ...lines.map((line) => h(Box, { flexDirection: 'row' },
      h(Text, { color: 'success' }, '┃ '),
      h(Box, { flexShrink: 1 }, h(Text, { wrap: 'wrap' }, line)))));
  const section = (title, note) =>
    h(Box, { marginTop: 1, marginBottom: 1 }, h(Text, { bold: true }, title), h(Text, { dimColor: true }, `  ${note}`));

  const todoCard = (s) => {
    const head = headOf(s);
    const lead = h(Text, { color: head.color, bold: true }, head.glyph);
    if (s.phase === 'stale') {
      return card('error', headRow(lead, head.label, head.color, s, cornerOf(s, now)), meta(s),
        T({}, 'The turn did not end cleanly; Claude needs to decide whether to re-dispatch it or cancel.'));
    }
    const p = s.pendingDetail ?? {};
    const body = p.kind === 'question' ? (p.questionTexts ?? []).map((q, i) => `${i + 1}. ${q}`).join('\n') : p.summary;
    return card('warning', headRow(lead, head.label, head.color, s, cornerOf(s, now)), meta(s),
      body && h(Box, { marginTop: 1 }, h(Code, { source: codeText(body), language: p.kind === 'question' ? 'text' : p.toolName === 'Bash' ? 'bash' : 'text' })),
      p.reason && T({ dimColor: true }, `Reason: ${p.reason}`),
      T({ dimColor: true }, 'Handled by Claude in the conversation'));
  };

  const doingCard = (s) => {
    const head = headOf(s);
    if (head.kind === 'wait') return card('suggestion', headRow(icon('wait', 16), head.label, head.color, s, cornerOf(s, now)), meta(s));
    return card('success',
      headRow(icon('pulse', 16), head.label, head.color, s, cornerOf(s, now)),
      meta(s),
      replyOf(s),
      s.activeTool && h(Box, { flexDirection: 'row', marginTop: 1 },
        fixed(h(Text, { color: 'success', bold: true }, `▸ ${s.activeTool.toolName}  `)),
        fill(T({}, s.activeTool.summary ?? ''))),
      ...(s.recentTools ?? []).map((t) => h(Box, { flexDirection: 'row' },
        fixed(h(Text, { color: t.ok === false ? 'error' : 'inactive' }, `${t.ok === false ? '✕' : '✓'} ${t.toolName}  `)),
        fill(T({ dimColor: true }, t.summary ?? '')))));
  };

  const recentCard = (s) => {
    const o = outcomeOf(s);
    return card(o.color,
      headRow(h(Text, { color: o.color, bold: true }, o.glyph), o.label, o.color, s, s.since ? hhmm(s.since) : null),
      meta(s),
      replyOf(s, 4));
  };

  const doneRow = (s) => {
    const o = outcomeOf(s);
    return h(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      h(Box, { flexDirection: 'row', flexShrink: 1, minWidth: 0 },
        fixed(h(Text, { color: o.color }, `${o.glyph} ${o.label}`.padEnd(6, '　'))),
        fill(T({}, `  ${s.title || s.id}`)),
        fixed(T({ dimColor: true }, `  ${repoName(s)}`))),
      s.since && fixed(h(Text, { dimColor: true }, hhmm(s.since))));
  };

  const { counts } = sections;
  const liveMark = link === 'live'
    ? h(Box, { flexDirection: 'row', alignItems: 'center', gap: 1 }, icon('pulse', 12), h(Text, { dimColor: true }, `Live · ${updatedAt ?? 'waiting for data'}`))
    : h(Text, { color: 'error' }, `● ${link === 'down' ? 'Disconnected' : 'Not connected'}`);

  return h(Box, { flexDirection: 'column', paddingX: 1 },
    h(Box, { flexDirection: 'row', justifyContent: 'space-between' },
      h(Box, { flexDirection: 'row' },
        h(Text, { color: 'warning', bold: true }, `Pending ${counts.todo}`),
        h(Text, { dimColor: true }, '  ·  '),
        h(Text, { color: 'success', bold: true }, `Running ${counts.doing}`),
        h(Text, { dimColor: true }, '  ·  '),
        h(Text, { dimColor: true }, `Ended ${counts.done}`)),
      liveMark),
    link !== 'live' && message && T({ color: 'error' }, message),
    scopeNote(repo) && T({ dimColor: true }, scopeNote(repo)),
    counts.todo > 0 && section('Pending', counts.todo),
    ...sections.todo.map(todoCard),
    section('Running', counts.doing),
    counts.doing === 0 && T({ dimColor: true }, 'No running turns'),
    ...sections.doing.map(doingCard),
    counts.done > 0 && section('Ended', `last ${sections.recent.length + sections.rows.length}`),
    ...sections.recent.map(recentCard),
    ...sections.rows.map(doneRow),
  );
}
