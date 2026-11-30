// lib/cli/list.mjs — the list subcommand (shell layer): read the registry and give each entry a
// phase (judged by the same rules as status).
// Both the local id and sessionId columns are shown (D13). Reads files only; never touches the protocol.
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { phaseOf, runsDirOf } from '../runs.mjs';
import { loadRegistry, sessionModeOf } from '../registry.mjs';
import { parseFlags, readPendingChecked, repoOf } from './common.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, { value: ['--project'], boolean: ['--json'] });
  const { json, project } = flags;
  const config = loadConfig();
  let entries = Object.values(loadRegistry(config.home).sessions);
  if (project !== undefined) {
    // String() guards against a bad entry: one hand-edited broken registry entry must not blow up the whole list
    entries = entries.filter((e) => String(e.cwd ?? '').includes(project) || String(e.title ?? '').includes(project));
  }
  const rows = entries.map((e) => ({
    id: e.id,
    sessionId: e.sessionId ?? null,
    phase: phaseOf(config.home, e.id),
    title: String(e.title ?? ''),
    cwd: String(e.cwd ?? ''),
    // repo is computed only for --json (SPEC-watch-pane C): the human-readable output does not show
    // it, and computing it would spawn a git subprocess for nothing
    repo: json ? repoOf(e) : null,
    lastOutcome: e.lastOutcome ?? null,
    mode: sessionModeOf(e), // the session mode (new --mode); an entry that predates it reads as build
  }));
  if (json) {
    console.log(JSON.stringify({ sessions: rows }));
    return;
  }
  if (rows.length === 0) {
    console.log(project ? `list: no sessions matching "${project}"` : 'list: the registry is empty');
    return;
  }
  for (const r of rows) {
    const e = entries.find((x) => x.id === r.id) ?? {};
    const last = r.lastOutcome ? ` (last: ${r.lastOutcome})` : '';
    const zcode = r.sessionId ? `zcode: ${r.sessionId}` : 'zcode session not created';
    // Tier, session mode, and model land in the human-readable line; --json fields untouched (mode is its own field)
    const tierModel = `${e.tier ?? '?'} mode=${sessionModeOf(e)} ${e.provider ?? '?'}/${e.modelId ?? '?'}`;
    // The pending line ends with "pending: tool name"; a question has no tool name, so "question"; a plan approval says plan approval.
    // When the pending is consumed right after phaseOf (read as null), the note is omitted — never misreport
    let pendingNote = '';
    if (r.phase === 'pending') {
      const p = readPendingChecked(path.join(runsDirOf(config.home, r.id), 'pending.json'));
      if (p) pendingNote = ` pending: ${p.kind === 'plan' ? 'plan approval' : p.toolName ?? 'question'}`;
    }
    console.log(`${r.id} [${r.phase}] ${r.title || '(no title)'} — ${r.cwd} ${tierModel} ${zcode}${last}${pendingNote}`);
  }
}
