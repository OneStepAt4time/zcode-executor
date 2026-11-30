// This file owns: turning review requests (interaction/requestPermission) and questions
// (interaction/requestUserInput) into persisted suspensions (pending.json, shape per SPEC "gate"), and providing
// the functions that convert a human decision into a zcode answer.
// Not responsible for: the gate's hard-rule and model-review stages (lib/gate.mjs, lib/review/), persistence
// other than pending.json, or the exit-code table.
// Used by: lib/gate.mjs, lib/cli/. Depends only on lib/errors.mjs and the protocol layer's lib/scrub.mjs (scrub secrets by value before persisting).
//
// A third kind of pending is a plan proposal: zcode's ExitPlanMode arrives as interaction/requestUserInput with
// schema.interaction "plan_approval" and the plan in input.plan. It suspends as kind "plan" with the plan text
// (the question handler below tells it from a question), and its answer is the plan_approval shape (planResponse).
//
// Safety boundary (RULES §8): answers are only allow / deny / a literal accepted answer; deny's reason is fixed to
// "denied by a human", and there is no opening here for passing any other decision through to zcode. While
// suspended the connection is kept unanswered (the turn stays where it is).
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { scrubValues } from './scrub.mjs';

export const PENDING_ABORTED = 'PENDING_ABORTED';

// Windows refuses to replace a file by rename for as long as the target is open elsewhere (EPERM): send --wait and
// status poll pending.json and each of their reads holds the file for about a millisecond. The refusal clears by
// itself, so there the rename is retried with a short linear backoff; POSIX rename is not refused that way and runs
// on as before (the same retry sits in lib/config.mjs's writeFileAtomic).
const RENAME_RETRIES = 10;
const RENAME_RETRY_MS = 10;
const RENAME_RETRY_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function renameReplacing(tmp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return renameSync(tmp, target);
    } catch (err) {
      if (process.platform !== 'win32' || !RENAME_RETRY_ERRORS.has(err?.code) || attempt >= RENAME_RETRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS * (attempt + 1)); // a synchronous pause
    }
  }
}

/** Pure read: the pending at pendingPath; null when there is none. */
export function readPending(pendingPath) {
  try {
    return JSON.parse(readFileSync(pendingPath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The kind of a single options item splits into two classes (the shape of checkpoint 1 on the real device, 2026-09-07):
 * the allow class recognizes only allow_once — allow_always means "allow forever", RULES §8 does not implement it,
 * and accepting it would open a hole;
 * the deny class recognizes deny and deny_once — the real device records the deny item's kind as deny, while the
 * protocol doc and the older shape say deny_once.
 * Every other kind (including a missing one) belongs to neither class.
 */
export function optionClass(option) {
  if (option?.kind === 'allow_once') return 'allow';
  if (option?.kind === 'deny' || option?.kind === 'deny_once') return 'deny';
  return undefined;
}

/** Does options really contain an allow-class (allow_once) option (RULES §8's "may allow" premise)? */
export function hasAllowOnce(pending) {
  return (pending?.options ?? []).some((o) => optionClass(o) === 'allow');
}

/** Pure function: 'allow' → {decision:'allow'}; 'deny' → {decision:'deny', reason:'denied by a human'}; anything else throws. */
export function permissionResponse(pending, decision) {
  if (decision === 'allow') {
    // RULES §8: allowing requires options to really contain an allow-class (allow_once) option; without one there is no "allow"
    if (!hasAllowOnce(pending)) {
      throw new ExecutorError("this approval's options have no allow_once, cannot allow (RULES §8)");
    }
    return { decision: 'allow' };
  }
  // deny has no premise: for {decision:'deny'} the other side treats an unrecognized optionId as a denial all the
  // same (verified.md "approval"), so refusing must always be possible
  if (decision === 'deny') return { decision: 'deny', reason: 'denied by a human' };
  throw new ExecutorError(`decision must be 'allow' or 'deny', received: ${JSON.stringify(decision ?? null)}`);
}

/**
 * Pure function: values correspond to pending.questions in order. Each value is matched against
 * option.value, option.label, then the 1-based index; a multiSelect question may take an array, joined with ', ';
 * a question without options takes the text directly. → {action:'accept', content:{answers:{[original question]: answer}}}.
 * A value that matches nothing throws ExecutorError (source of the answer shape: the "approval" row of verified.md).
 */
export function questionResponse(pending, values) {
  const questions = pending?.questions ?? [];
  if (!Array.isArray(values)) {
    throw new ExecutorError('values must be an array, one per question in order');
  }
  if (values.length !== questions.length) {
    throw new ExecutorError(`${questions.length} questions, but ${values.length} answers given`);
  }
  const answers = {};
  questions.forEach((q, index) => {
    answers[q.question] = answerFor(q, values[index], index);
  });
  return { action: 'accept', content: { answers } };
}

function answerFor(question, given, index) {
  const label = `question ${index + 1} "${question.question ?? ''}"`;
  const options = question.options ?? [];
  const one = (value) => {
    if (value === null || value === undefined || value === '') {
      throw new ExecutorError(`${label}: the answer cannot be empty`);
    }
    const text = String(value);
    if (options.length === 0) return text; // a question without options takes the text directly
    const byValue = options.find((o) => o.value !== undefined && String(o.value) === text);
    // answer by label (decisions D26; see the "approval" row of verified.md)
    if (byValue) return byValue.label ?? String(byValue.value);
    const byLabel = options.find((o) => o.label !== undefined && o.label === text);
    if (byLabel) return byLabel.label;
    if (/^\d+$/.test(text)) {
      const byIndex = options[Number(text) - 1];
      if (byIndex) return byIndex.label ?? String(byIndex.value ?? text);
    }
    const choices = options.map((o) => o.label ?? o.value).join(', ');
    throw new ExecutorError(`${label} does not match the answer "${text}". Options: ${choices}`);
  };
  if (Array.isArray(given)) {
    if (!question.multiSelect) {
      throw new ExecutorError(`${label} is not a multi-select question, give exactly one answer`);
    }
    if (given.length === 0) {
      throw new ExecutorError(`${label}: the multi-select answer cannot be empty`);
    }
    return given.map(one).join(', ');
  }
  return one(given);
}

/**
 * The one answer zcode.cjs compares by exact value (docs/verified.md, "handling of AskUserQuestion answers", source read
 * 2026-09-08): approving a plan is `approve` under this fixed key. Every other answer key is passed through as is.
 */
const PLAN_APPROVAL_QUESTION = 'Review this implementation plan.';

/**
 * Is this interaction/requestUserInput a plan proposal (zcode's ExitPlanMode)? It is announced as
 * schema.interaction "plan_approval" with the plan in input.plan and carries no questions
 * (docs/reference/zcode-app-server-protocol.md, "interaction/requestUserInput").
 */
function isPlanApproval(params) {
  return params?.schema?.interaction === 'plan_approval';
}

/**
 * Pure function: the answer to a pending plan proposal (kind "plan").
 * {decision:'allow'} approves it. zcode.cjs compares this one answer by exact value, so the key is fixed and
 * the value must be `approve`; an empty answers object is "the user did not answer", not an approval.
 * {action:'decline', reason} declines it and hands reason to zcode, which revises the plan. The decline shape
 * is the one of verified.md's "approval"; that the reason reaches the model as redirection is how the app's plan form
 * describes it (docs/reference/zcode-app-server-protocol.md, "ExitPlanMode elicitation form"), not seen on a real
 * machine. {values:[feedback]} is that same decline with the feedback as the reason: exactly one non-blank text.
 * Anything else throws ExecutorError.
 */
export function planResponse(response) {
  if (response?.decision === 'allow') {
    return { action: 'accept', content: { answers: { [PLAN_APPROVAL_QUESTION]: 'approve' } } };
  }
  if (response?.action === 'decline') {
    return { action: 'decline', reason: typeof response.reason === 'string' ? response.reason : 'cancelled' };
  }
  if (Array.isArray(response?.values)) {
    const feedback = response.values.length === 1 ? response.values[0] : null;
    if (typeof feedback !== 'string' || feedback.trim() === '') {
      throw new ExecutorError('A plan approval takes exactly one non-blank feedback text');
    }
    return { action: 'decline', reason: feedback };
  }
  throw new ExecutorError(
    `A plan approval is answered with {decision:'allow'}, {action:'decline', reason} or {values:[feedback]}, received: ${JSON.stringify(response ?? null)}`,
  );
}

/**
 * Builds a pending gate. handlers.permission / handlers.question are handed to attachSession;
 * only one suspension exists at a time: a second reverse request queues first and is persisted as the current
 * pending once the first one is answered.
 * answer(response): {decision:'allow'|'deny'} or {values:[...]}; converted into the zcode answer it resolves the
 * pending Promise and removes pendingPath; with nothing pending it throws ExecutorError.
 * For a plan proposal (kind "plan") the same shapes mean approve / decline with the reason / decline with the
 * feedback as the reason (planResponse). Both an AskUserQuestion and a plan proposal arrive on handlers.question;
 * the kind written to pending.json follows the request (question / plan).
 * secrets (optional): strings scrubbed by value before persisting (the provider keys the runner holds and the like; RULES §8 "never persisted").
 */
export function createPendingGate({ pendingPath, onPending, secrets = [] }) {
  let currentEntry = null; // { pending, resolve, reject }
  let tail = Promise.resolve(); // the queue chain: serializes suspensions
  let closed = false;
  let closeReason = 'pending gate is closed';
  const abortedError = (reason) => Object.assign(new ExecutorError(reason), { code: PENDING_ABORTED });

  // Persisted for the current user only (0600), known secret values scrubbed by value (audit D5): pending.json is
  // printed verbatim to the upper layer by send --wait and status. Only exact values are scrubbed — no "looks like
  // a credential so mask it" guessing: the human decides whether to allow based on this verbatim text, and masking
  // arguments would mean asking them to approve blind.
  // The temp file name carries a random segment and is created exclusively, like lib/config.mjs's writeFileAtomic
  // (the gate layer does not import the workflow layer, so it is written out again here).
  function writePending(pending) {
    mkdirSync(path.dirname(pendingPath), { recursive: true, mode: 0o700 });
    // RULES §6: write the temp file first, then rename, so nothing reads half of it
    const tmp = `${pendingPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, scrubValues(JSON.stringify(pending), secrets) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      renameReplacing(tmp, pendingPath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      throw err;
    }
  }

  function removePending() {
    try {
      unlinkSync(pendingPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  // The SPEC "gate" pending shape: common fields plus the params of the category passed through (the gate stages
  // carry stage / ruleId; defaults land when they are absent)
  function buildPending(kind, params) {
    const base = {
      kind,
      requestId: params.requestId,
      at: new Date().toISOString(),
      stage: params.stage ?? 'pending',
      why: params.why ?? 'waiting for a human',
    };
    if (kind === 'permission') {
      // options are persisted verbatim, but the answer is still built uniformly from the decision; option.response is not passed through directly
      return {
        ...base,
        ...(params.ruleId !== undefined ? { ruleId: params.ruleId } : {}),
        toolName: params.toolName,
        input: params.input,
        reason: params.reason,
        options: params.options,
      };
    }
    if (kind === 'plan') {
      // The plan text as zcode wrote it; a request without a string plan still suspends, with nothing to show
      return { ...base, plan: typeof params.input?.plan === 'string' ? params.input.plan : null };
    }
    return { ...base, questions: params.questions };
  }

  async function runPending(kind, params) {
    const pending = buildPending(kind, params);
    // Create the Promise and register currentEntry first, then write to disk, then call onPending —
    // if onPending answers() synchronously, currentEntry is already in place and nothing deadlocks
    const waitAnswer = new Promise((resolve, reject) => {
      currentEntry = { pending, resolve, reject };
    });
    writePending(pending);
    onPending?.(pending);
    try {
      return await waitAnswer;
    } finally {
      removePending(); // removing the pending lives in exactly one place: whether answered or aborted, the file is cleaned up here
    }
  }

  function enqueue(kind, params) {
    if (closed) return Promise.reject(abortedError(closeReason));
    const p = tail.then(() => {
      if (closed) throw abortedError(closeReason);
      return runPending(kind, params);
    });
    tail = p.catch(() => {}); // one suspension being rejected must not poison the ones queued behind it
    return p;
  }

  const handlers = {
    permission: (params) => enqueue('permission', params),
    // requestUserInput carries an AskUserQuestion or a plan proposal (ExitPlanMode): the kind follows the request.
    // Classifying here, not in the caller, is what keeps every wiring of this handler from turning a plan into
    // a question with nothing in it
    question: (params) => enqueue(isPlanApproval(params) ? 'plan' : 'question', params),
  };

  function answer(response) {
    if (!currentEntry) {
      throw new ExecutorError('no pending approval or question right now, answer() has nowhere to go');
    }
    const { pending, resolve } = currentEntry;
    let zcodeAnswer;
    if (pending.kind === 'permission') {
      zcodeAnswer = permissionResponse(pending, response?.decision);
    } else if (pending.kind === 'plan') {
      zcodeAnswer = planResponse(response);
    } else if (response?.action === 'decline') {
      // declining to answer (used by cancel): the shape follows the {action:"decline", reason} row of verified.md's "approval"
      zcodeAnswer = { action: 'decline', reason: typeof response.reason === 'string' ? response.reason : 'cancelled' };
    } else {
      zcodeAnswer = questionResponse(pending, response?.values);
    }
    currentEntry = null; // the file is removed by runPending after the resolve, in one place
    resolve(zcodeAnswer);
    return zcodeAnswer;
  }

  function abort(reason = 'pending gate aborted') {
    if (!currentEntry) {
      removePending();
      return false;
    }
    const { reject } = currentEntry;
    currentEntry = null;
    reject(abortedError(reason));
    return true;
  }

  function close(reason = 'pending gate is closed') {
    closed = true;
    closeReason = reason;
    return abort(reason);
  }

  return {
    handlers,
    answer,
    abort,
    close,
    isClosed: () => closed,
    closedError: () => abortedError(closeReason),
    current: () => readPending(pendingPath),
  };
}
