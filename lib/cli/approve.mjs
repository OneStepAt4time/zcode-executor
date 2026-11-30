// lib/cli/approve.mjs — the approve subcommand (shell layer): approve the current pending approval.
// Also approves a pending plan proposal (kind "plan"): zcode then goes on in build mode, under the same gate.
// It only writes answer.json (with requestId); consumption and turn progression belong to the runner.
// Does not import the protocol layer.
import { ExecutorError } from '../errors.mjs';
import { loadConfig, writeJsonAtomic } from '../config.mjs';
import { hasAllowOnce } from '../pending.mjs';
import { parseFlags, requirePending, waitAnswerOutcome } from './common.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, { boolean: ['--json'] });
  const id = flags.positional[0];
  const { json } = flags;
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: approve <id> [--json]', 1);

  const config = loadConfig();
  const { pendingPath, answerPath, pending, pendingKind, entry } = requirePending(config, id);
  // A plan approval is approved the same way (the runner turns it into the plan_approval accept shape)
  if (pendingKind !== 'permission' && pendingKind !== 'plan') {
    throw new ExecutorError('the current pending is a question; answer it with answer (or reject it with deny)', 2);
  }
  // RULES §8: approving requires an allow-class (allow_once) option in options; with only allow_always
  // approval is not possible either.
  // The judgment shares the same hasAllowOnce as gate/pending — one standard across all three lines of defense
  // Only a permission request has options to check; a plan approval has none and takes no decision from zcode
  if (pendingKind === 'permission' && !hasAllowOnce(pending)) {
    throw new ExecutorError('options has no allow_once, so approval is impossible ("always allow for this session" does not exist). You can deny instead', 2);
  }

  const requestId = pending.requestId;
  writeJsonAtomic(answerPath, { requestId, decision: 'allow' });
  const { applied, event } = await waitAnswerOutcome({ config, id, requestId, pendingPath });
  // approve racing cancel: the runner handled it as deny, so report the rejection honestly
  const denied = event?.type === 'executor.deny';

  if (json) {
    // id is the local id, sessionId is zcode's sess_ from the registry (may be null), same as list/status
    console.log(JSON.stringify({ id, sessionId: entry.sessionId ?? null, requestId, kind: 'approve', applied, pendingKind, eventType: event?.type ?? null }));
    return;
  }
  if (denied) console.log('approve: your approval was overridden by deny/cancel; the pending was handled as rejected');
  else if (applied) console.log(pendingKind === 'plan' ? 'approve: plan approved, zcode continues in build mode' : 'approve: approved; the turn continues');
  else console.log('approve: the answer was written; no runner event seen yet');
}
