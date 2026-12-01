// lib/cli/transcript.mjs — the transcript subcommand (shell layer): a read-only, zero-token chat of one session.
// Streams runs/<id>/events.jsonl through forEachEventLine so a huge log is never held whole, and builds the blocks
// with lib/transcript.mjs's buildTranscript (shared with the watch pane).
import path from 'node:path';
import { ExecutorError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { forEachEventLine, runsDirOf } from '../runs.mjs';
import { getSession } from '../registry.mjs';
import { buildTranscript } from '../transcript.mjs';
import { parseFlags } from './common.mjs';

// Only these event kinds can become chat blocks; telemetry, rpc lines and tool progress are skipped before JSON.parse.
const WANTED = ['"type":"executor.', '"type":"model.streaming"', '"type":"tool.updated"', '"type":"permission.requested"'];
const SKIPPED = ['"kind":"reasoning_delta"', '"kind":"progress"'];

export async function run(argv) {
  const flags = parseFlags(argv, { value: ['--tail'], boolean: ['--json'] });
  const id = flags.positional[0];
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: transcript <id> [--tail N] [--json]', 1);
  let tail = 120;
  if (flags.tail !== undefined) {
    tail = Number(flags.tail);
    if (!Number.isInteger(tail) || tail <= 0) throw new ExecutorError(`--tail takes a positive integer, got: ${flags.tail}`, 1);
  }
  const config = loadConfig();
  const entry = getSession(config.home, id); // unknown id: getSession throws exit code 2
  const events = [];
  forEachEventLine(path.join(runsDirOf(config.home, id), 'events.jsonl'), (line) => {
    if (!WANTED.some((w) => line.includes(w)) || SKIPPED.some((s) => line.includes(s))) return;
    try { events.push(JSON.parse(line)); } catch { /* a torn line is not a chat event */ }
  });
  const { blocks, omitted } = buildTranscript(events, { cwd: entry.cwd, maxBlocks: tail });
  if (flags.json) {
    console.log(JSON.stringify({ id, title: entry.title ?? null, omitted, blocks }));
    return;
  }
  // text form: one paragraph per block, a blank line between paragraphs
  const paras = [];
  if (omitted > 0) paras.push(`(${omitted} earlier messages not shown)`);
  for (const b of blocks) {
    if (b.kind === 'user') paras.push(`${b.steer ? 'You (steer)' : 'You'}:\n${b.text}`);
    else if (b.kind === 'assistant') paras.push(`Assistant:\n${b.text}`);
    else if (b.kind === 'tool') paras.push(`  ${b.ok === true ? '✓' : b.ok === false ? '✕' : '▸'} ${b.toolName}  ${b.summary ?? ''}`);
    else if (b.kind === 'approval') paras.push(`  approval: ${b.toolName ?? 'tool'} -> ${b.decision}`);
    else paras.push(`Result: ${b.outcome}${b.reason ? ` — ${b.reason}` : ''}`);
  }
  console.log(paras.length ? paras.join('\n\n') : 'No messages yet');
}
