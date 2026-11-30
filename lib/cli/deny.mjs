// lib/cli/deny.mjs — the deny subcommand (shell layer): reject the current pending (works for both
// approvals and questions).
// A pending plan proposal (kind "plan") is declined the same way, with no feedback (answer <id> -- <text> gives feedback).
// It only writes answer.json (with requestId); consumption and turn progression belong to the runner.
// Does not import the protocol layer.
import { ExecutorError } from '../errors.mjs';
import { loadConfig, writeJsonAtomic } from '../config.mjs';
import { parseFlags, requirePending, waitAnswerOutcome } from './common.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, { boolean: ['--json'] });
  const id = flags.positional[0];
  const { json } = flags;
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: deny <id> [--json]', 1);

  const config = loadConfig();
  const { pendingPath, answerPath, pending, pendingKind, entry } = requirePending(config, id);
  const requestId = pending.requestId;
  // An approval answers deny; a question and a plan approval write the decline marker, and the runner
  // answers {action:'decline', reason:'...'} on the user's behalf
  // (decline answer shape source: verified.md "approvals")
  const answer = pendingKind === 'question' || pendingKind === 'plan' ? { requestId, decline: true } : { requestId, decision: 'deny' };
  writeJsonAtomic(answerPath, answer);
  const { applied, event } = await waitAnswerOutcome({ config, id, requestId, pendingPath });

  if (json) {
    // id is the local id, sessionId is zcode's sess_ from the registry (may be null), same as list/status
    console.log(JSON.stringify({ id, sessionId: entry.sessionId ?? null, requestId, kind: 'deny', applied, pendingKind, eventType: event?.type ?? null }));
    return;
  }
  if (applied) console.log('deny: rejected; the turn continues');
  else console.log('deny: the answer was written; no runner event seen yet');
}
