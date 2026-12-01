// hooks/register.mjs — the engine side of the observation panel mod (decisions D22): spawns the watch child process to
// read snapshots, registers /zcode, draws the panel, status bar, and toasts, and auto-opens the panel when Claude
// sends. Only this file depends on the Claude Code engine; per-line handling, grouping, and copy live in view.mjs,
// layout in pane.mjs.
// The runtime has no Node, so lib/ is not imported: data comes only from `zcode-executor watch --json` (PRD section 4).
// The panel is view-only: suspends are handed over by Claude via AskUserQuestion (hard constraint in AGENTS.md), so no
// answer controls here. A card's "Open chat" button swaps the list for a read-only chat of that session (transcript subcommand).
// The engine's static checks require functions taking $ to be declared at file top level, so the functions below are
// kept out of register.
import { atom, read, update } from 'claude-code';
import { drawChat, drawPane } from './pane.mjs';
import { EMPTY_PANEL, applyLine, filterByRepo, startFailure } from './view.mjs';

const PANE = 'zcode';
const TITLE = 'zcode tasks';
const RESTART_MS = 5000; // how long to wait before restarting watch after an unexpected exit
const REDRAW_MS = 30000; // keeps the "running for N minutes" text ticking and collapses freshly finished cards to one line on time
const FRAME_MS = 250; // frame interval for the terminal spinner characters
const CHAT_REFRESH_MS = 3000; // how often an open chat re-reads its transcript
const CHAT_TAIL = 80; // most recent chat blocks fetched
const SEND_RE = /\bzcode-executor['"]?\s+send\b/; // matches a quoted absolute path, i.e. "…/zcode-executor" send

const panel = atom({ plugin: 'zcode-executor', key: 'panel' }, EMPTY_PANEL);
const frame = atom({ plugin: 'zcode-executor', key: 'frame' }, 0);
const expanded = atom({ plugin: 'zcode-executor', key: 'expanded' }, {}); // session ids whose replies are expanded → true
const chat = atom({ plugin: 'zcode-executor', key: 'chat' }, null); // null = session list; otherwise { id, title, loading, error, messages, omitted }

const clock = () => new Date().toTimeString().slice(0, 8);

// These start over on module reload (a reload restarts watch and begins a new baseline from hello); panel data lives
// in $.state and survives reloads.
// Whether the panel is open is not tracked here: ask the engine's $.ui.panes(), which still remembers after a reload.
let nodePath = '';
let baseline = {};
let frameTimer = null;
let chatTimer = null;
let chatBusy = false;
let startCwd = '';

async function onLine($, msg) {
  let result;
  await update($, panel, (p) => {
    result = applyLine(p, baseline, msg, clock());
    return result.panel;
  });
  baseline = result.baseline;
  for (const text of result.toasts) $.ui.toast(text);
  if (result.status !== null) $.ui.status(result.status);
}

// Run watch once and read until it exits. Exiting before synced counts as "failed to start" (node not found, registry
// unreadable, etc.; a retry would fail the same way), while exiting after synced counts as "ran, then dropped".
// The spawn loop cannot get an exit code, so synced serves as the dividing line.
async function runWatch($, cwd) {
  const bin = `${$.plugin.root}/bin/zcode-executor`;
  const argv = nodePath ? [nodePath, bin, 'watch', '--json'] : [bin, 'watch', '--json'];
  let buffer = '';
  let synced = false;
  let stderr = '';
  try {
    for await (const chunk of $.process.spawn({ argv, cwd })) {
      if (chunk.stream === 'stderr') {
        stderr = (stderr + chunk.text).slice(-500);
        continue;
      }
      buffer += chunk.text;
      let i;
      while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          $.ui.log(`zcode-executor: watch emitted a non-JSON line, skipping: ${line.slice(0, 120)}`, { to: 'debug' });
          continue;
        }
        if (msg.type === 'synced') synced = true;
        await onLine($, msg);
      }
    }
  } catch (err) {
    stderr = stderr || String(err?.message ?? err);
  }
  return { synced, stderr: stderr.trim() };
}

async function keepWatching($, cwd) {
  const { synced, stderr } = await runWatch($, cwd);
  if (!synced) {
    await update($, panel, (p) => ({ ...p, link: 'failed', message: startFailure(stderr) }));
    return;
  }
  const why = stderr ? ` (${stderr.split('\n').pop()})` : '';
  await update($, panel, (p) => ({ ...p, link: 'down', synced: false, message: `Live connection lost${why}; reconnecting in ${RESTART_MS / 1000} seconds` }));
  $.clock.after(RESTART_MS, () => void keepWatching($, cwd));
}

async function paneIsUp($) {
  return (await $.ui.panes()).some((p) => p.id === PANE);
}

// Terminal frame ticking: stop it when the panel is closed or no session is running, restart on the next panel draw;
// the desktop build does not start this timer (it has Svg animation)
async function nextFrame($) {
  const p = await read($, panel);
  const running = filterByRepo(Object.values(p.sessions), p.repo).some((s) => s.phase === 'running');
  if (!running || !(await paneIsUp($))) {
    frameTimer?.cancel();
    frameTimer = null;
    return;
  }
  await update($, frame, (n) => ((n ?? 0) + 1) % 1000);
}

// Reads one session's chat through the transcript subcommand and stores it in the chat atom; a closed or switched chat is left alone.
async function loadChat($, id) {
  if (chatBusy) return;
  chatBusy = true;
  const bin = `${$.plugin.root}/bin/zcode-executor`;
  const argv = [...(nodePath ? [nodePath, bin] : [bin]), 'transcript', id, '--json', '--tail', String(CHAT_TAIL)];
  let out = '';
  let err = '';
  try {
    for await (const chunk of $.process.spawn({ argv, cwd: startCwd })) {
      if (chunk.stream === 'stderr') err = (err + chunk.text).slice(-300);
      else out += chunk.text;
    }
  } catch (e) {
    err = err || String(e?.message ?? e);
  }
  chatBusy = false;
  let data = null;
  try {
    data = JSON.parse(out);
  } catch {
    data = null;
  }
  await update($, chat, (c) => {
    if (!c || c.id !== id) return c;
    if (!data) return { ...c, loading: false, error: err.trim() || 'could not read the chat' };
    return { ...c, loading: false, error: null, title: data.title || c.title, messages: data.blocks ?? [], omitted: data.omitted ?? 0 };
  });
}

async function refreshChat($) {
  const c = await read($, chat);
  if (!c) {
    chatTimer?.cancel();
    chatTimer = null;
    return;
  }
  await loadChat($, c.id);
}

async function openChat($, id) {
  const p = await read($, panel);
  await update($, chat, () => ({ id, title: p.sessions?.[id]?.title || id, loading: true, error: null, messages: [], omitted: 0 }));
  chatTimer?.cancel();
  chatTimer = $.clock.every(CHAT_REFRESH_MS, () => void refreshChat($));
  await loadChat($, id);
}

async function closeChat($) {
  chatTimer?.cancel();
  chatTimer = null;
  await update($, chat, () => null);
}

/** @type {import('claude-code').Register} */
export const register = (on, options) => {
  nodePath = options?.nodePath ?? '';

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'zcode', description: 'Open the zcode task observation panel (live view of session progress in this project)' });
    startCwd = e.cwd;
    await update($, panel, (p) => ({ ...p, synced: false, link: 'starting', message: null }));
    void keepWatching($, e.cwd);
    // Only instances already drawn get redrawn; does nothing when the panel is closed
    $.clock.every(REDRAW_MS, () => $.ui.invalidate('ui.render'));
    return next(e);
  });

  on('command.run', { command: 'zcode' }, async ($) => {
    await $.ui.open({ id: PANE, title: TITLE });
    return { text: 'zcode observation panel is now open.' };
  });

  // Auto-open when Claude sends: does not wait for the panel, does not modify or block; the command proceeds as usual
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (typeof e.command === 'string' && SEND_RE.test(e.command)) {
      // No need to handle a failed open: with a narrow window the engine queues the panel until there is width, and
      // the user can always open it manually with /zcode
      $.ui.open({ id: PANE, title: TITLE }).catch(() => {});
    }
    return next(e);
  });

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const el = $.ui.resolve(e);
    const c = await read($, chat);
    if (c) {
      return drawChat(el, { id: c.id, title: c.title, messages: c.messages, omitted: c.omitted, loading: c.loading, error: c.error, onBack: () => void closeChat($) });
    }
    const p = await read($, panel);
    const sessions = filterByRepo(Object.values(p.sessions), p.repo);
    let f = 0;
    if (!el.Svg) {
      f = await read($, frame);
      if (!frameTimer && sessions.some((s) => s.phase === 'running')) frameTimer = $.clock.every(FRAME_MS, () => void nextFrame($));
    }
    const open = await read($, expanded);
    return drawPane(el, {
      expanded: open,
      onToggle: (id) => update($, expanded, (m) => ({ ...m, [id]: !m?.[id] })),
      onOpen: (id) => void openChat($, id),
      sessions,
      repo: p.repo,
      updatedAt: p.updatedAt,
      link: p.link === 'starting' ? 'live' : p.link,
      message: p.message,
      now: Date.now(),
      frame: f,
    });
  });
};
