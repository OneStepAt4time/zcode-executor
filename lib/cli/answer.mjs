// lib/cli/answer.mjs — the answer subcommand (shell layer): answer the current pending question.
// On a pending plan proposal (kind "plan") the one text given is feedback: zcode revises the plan.
// Value matching and validation call lib/pending.mjs's questionResponse directly — the runner uses
// the same rules when it consumes answer.json
// (gate.answer → questionResponse), and the shell reuses them so the two sides' judgments can never
// drift, instead of copying the regex. answer.json is written only after validation passes (with
// requestId). Does not import the protocol layer.
import { ExecutorError } from '../errors.mjs';
import { loadConfig, writeJsonAtomic } from '../config.mjs';
import { planResponse, questionResponse } from '../pending.mjs';
import { parseFlags, requirePending, waitAnswerOutcome } from './common.mjs';

export async function run(argv) {
  // `--` separator: everything before the first `--` is parsed as flags, everything after it is
  // free-text values that may themselves start with `--`
  const sep = argv.indexOf('--');
  const flagPart = sep === -1 ? argv : argv.slice(0, sep);
  const valuePart = sep === -1 ? [] : argv.slice(sep + 1);
  const flags = parseFlags(flagPart, { boolean: ['--json'] });
  const id = flags.positional[0];
  const { json } = flags;
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: answer <id> <value...> [--json]', 1);

  const config = loadConfig();
  const { pendingPath, answerPath, pending, pendingKind, entry } = requirePending(config, id);
  if (pendingKind === 'permission') {
    throw new ExecutorError('the current pending is an approval; approve it with approve or reject it with deny', 2);
  }
  const raw = [...flags.positional.slice(1), ...valuePart];
  let values;
  if (pendingKind === 'plan') {
    // The text is feedback for a revision. An empty answer must not pass for an approval: that is what approve is for
    if (raw.length === 0) {
      throw new ExecutorError(
        `A plan approval is pending: approve ${id} accepts the plan, or answer ${id} -- <feedback> tells zcode how to revise it`,
        2,
      );
    }
    values = [raw.join(' ')];
  } else if (pendingKind === 'question') {
    const questions = pending.questions ?? [];
    if (raw.length !== questions.length) {
      const wanted = questions
        .map((q, i) => {
          const multi = q.multiSelect ? ' (multi-select, comma-separated)' : '';
          const options = (q.options ?? []).map((o) => o.label ?? o.value).join(', ');
          return `question ${i + 1} "${q.question ?? ''}"${multi}${options ? `: options ${options}` : ' (free text)'}`;
        })
        .join('; ');
      throw new ExecutorError(`${questions.length} questions but ${raw.length} values given. ${wanted}`, 2);
    }
    // A multi-select question splits a single argument on commas (decisions D26)
    values = questions.map((q, i) => {
      const v = raw[i];
      if (q.multiSelect && String(v).includes(',')) return String(v).split(',').map((x) => x.trim()).filter(Boolean);
      return v;
    });
  } else {
    throw new ExecutorError(`Unknown pending kind "${String(pendingKind)}", it cannot be answered`, 2);
  }

  // Validate locally first (same rules as the runner's gate.answer): on mismatch exit 2 listing the
  // options, without writing answer.json
  try {
    if (pendingKind === 'plan') planResponse({ values });
    else questionResponse(pending, values);
  } catch (err) {
    throw new ExecutorError(err?.message ?? String(err), 2);
  }

  const requestId = pending.requestId;
  writeJsonAtomic(answerPath, { requestId, values });
  const { applied, event } = await waitAnswerOutcome({ config, id, requestId, pendingPath });

  if (json) {
    // id is the local id, sessionId is zcode's sess_ from the registry (may be null), same as list/status
    console.log(JSON.stringify({ id, sessionId: entry.sessionId ?? null, requestId, kind: 'answer', applied, pendingKind, eventType: event?.type ?? null }));
    return;
  }
  if (pendingKind === 'plan' && applied) console.log('answer: plan feedback sent, zcode revises the plan');
  else if (applied) console.log('answer: answered; the turn continues');
  else console.log('answer: the answer was written; no runner event seen yet');
}
