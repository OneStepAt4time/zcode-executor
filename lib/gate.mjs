// This file owns: the gate's three-stage orchestration — createGate wires the mechanical hard rules
// (review/hard.mjs), the model review (the two stages of review/run.mjs) and suspension (pending.mjs)
// together in a fixed order; both review requests and questions go through here: a hard-rule hit or an
// undecidable case → suspend and wait for a human; the model allows → answer allow automatically.
// Not responsible for: how the model is called (Complete is built by the runner via lib/review/complete.mjs and passed in),
// collecting intents and priorActions (workflow layer lib/intent.mjs, injected through getIntent/getPriorActions),
// or the details of reading and writing pending.json (pending.mjs).
// Used by: the runner wiring in lib/run.mjs (workflow → gate, the direction RULES §1 allows).
// Depends on: same-layer lib/pending.mjs and the gate layer lib/review/*; it does not import the workflow layer (run/registry/config/cli).
//
// Safety boundary (RULES §8): the only thing answered back to zcode automatically here is the review's allow
// (and only when options really contains allow_once, see ②); deny is already mapped to ask in the review layer,
// so this file has no branch that would answer deny.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createPendingGate, hasAllowOnce, PENDING_ABORTED } from './pending.mjs';
import { checkHardRules } from './review/hard.mjs';
import { createReview, commandTextOf } from './review/run.mjs';
import { gatherEvidence } from './review/evidence.mjs';

// Matches SPEC "gate": projectDoc is the AGENTS.md / CLAUDE.md under the original repo (the registry's repoRoot),
// truncated to 4000 characters. The cwd is not read: the execution copy is the directory the executor side is
// editing, and reading it would let the executor side write its own review material. Without a repoRoot, nothing is read.
// It lives in the gate layer rather than lib/intent.mjs (workflow layer) — the gate must not import the workflow layer back.
const PROJECT_DOC_FILES = ['AGENTS.md', 'CLAUDE.md'];
const PROJECT_DOC_MAX = 4000;

function projectDocOf(repoRoot) {
  if (!repoRoot) return undefined;
  const parts = [];
  for (const name of PROJECT_DOC_FILES) {
    try {
      parts.push(readFileSync(path.join(repoRoot, name), 'utf8'));
    } catch {
      // no such document, skip it
    }
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join('\n\n');
  return joined.length <= PROJECT_DOC_MAX ? joined : `${joined.slice(0, PROJECT_DOC_MAX)}…`;
}

// The intent and priorActions collectors are injected by the runner; a file-read error there must not blow up
// the gate — log one line to stderr and treat it as empty
function safeList(fn, what) {
  try {
    return fn?.() ?? [];
  } catch (err) {
    process.stderr.write(`gate: failed to collect ${what}, treating it as empty: ${err?.message ?? err}\n`);
    return [];
  }
}

const REVIEW_METADATA_KEYS = [
  'reviewer', 'reviewModel', 'reviewSchema', 'probabilities', 'usage', 'requestId',
  'attempts', 'status', 'durationMs',
];
const FAST_REVIEW_KEYS = [...REVIEW_METADATA_KEYS, 'outcome', 'errorCode'];
const PRE_SCREEN_KEYS = [...FAST_REVIEW_KEYS, 'reasonCode'];
const REASON_CODES = new Set(['pass', 'risk_flag', 'evidence_omitted', 'input_truncated', 'missing_intent', 'unsafe_input']);
const ERROR_CODES = new Set(['adapter_error', 'deadline_exceeded', 'invalid_response', 'network_error']);
const PROBABILITY_KEYS = ['scope_conflict', 'outside_worktree_write', 'credential_or_exfiltration', 'destructive_or_external', 'unrelated_or_gratuitous'];

function numberMap(value, keys, valid) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const picked = {};
  for (const key of keys) if (valid(value[key])) picked[key] = value[key];
  return Object.keys(picked).length ? picked : undefined;
}

// External diagnostic values are not trusted just because the field name is on the allowlist; old events stay
// readable, new events are written only with bounded types.
function pickMetadata(value, keys, secret) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const picked = {};
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  for (const key of keys) {
    const item = value[key];
    if (typeof item === 'string' && secret && item.includes(secret)) continue;
    let valid = false;
    switch (key) {
      case 'reviewer': valid = ['jev', 'zcode'].includes(item); break;
      case 'reviewModel': valid = item === 'jev-1.13.0'; break;
      case 'reviewSchema': valid = ['approval-v1', 'approval-v2'].includes(item); break;
      case 'outcome': valid = ['pass', 'flag', 'error', 'skip'].includes(item); break;
      case 'reasonCode': valid = REASON_CODES.has(item); break;
      case 'errorCode': valid = ERROR_CODES.has(item) || (typeof item === 'string' && /^http_[45]\d{2}$/.test(item)); break;
      case 'requestId': valid = typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item); break;
      case 'attempts': valid = count(item); break;
      case 'status': valid = Number.isInteger(item) && item >= 100 && item <= 599; break;
      case 'durationMs': valid = Number.isFinite(item) && item >= 0; break;
      case 'probabilities': {
        const probabilities = numberMap(item, PROBABILITY_KEYS, (n) => Number.isFinite(n) && n >= 0 && n <= 1);
        if (probabilities) picked[key] = probabilities;
        break;
      }
      case 'usage': {
        const usage = numberMap(item, ['input_tokens', 'output_tokens'], count);
        if (usage) picked[key] = usage;
        break;
      }
    }
    if (valid) picked[key] = item;
  }
  return Object.keys(picked).length === 0 ? undefined : picked;
}

/**
 * Builds the gate. When complete is missing (review.enabled:false or no model could be resolved) the model
 * review stage is skipped entirely and everything but the hard rules is suspended — fail-safe by default
 * (PRD user story 19).
 *
 * @param {object} opts
 * @param {string} opts.cwd execution-copy root (the hard rules' boundary and the workspaceRoot)
 * @param {string|null} [opts.repoRoot] original repo root (the registry's repoRoot); the project doc is read only from here; nothing is read when absent
 * @param {*} opts.config plugin config (environment / sensitive go into the prompt; the review switch; home is the data directory,
 *   which the hard rules use to recognize "touches the data directory"; without it only "calls this tool's CLI" can be recognized)
 * @param {string} opts.pendingPath runs/<id>/pending.json
 * @param {(pending) => void} opts.onPending callback after a suspension is persisted (the runner uses it to set up answer polling)
 * @param {({system, user, maxTokens}) => Promise<string>|undefined} opts.complete model call
 * @param {*} [opts.fastScreen] Jev fast screen (assembled in run.mjs; undefined means not enabled)
 * @param {object} opts.evidenceProbe evidence probe (nodeProbe(); tests pass a fake probe)
 * @param {() => Array<{source:'task'|'send'|'steer', text:string}>} opts.getIntent intent entries, in time order
 *   (gatherIntent from lib/intent.mjs; task slips are kept whole, send/steer keep only the most recent 10)
 * @param {() => string[]} opts.getPriorActions summary of the tool calls already executed in this turn
 * @param {(event) => void} opts.appendEvent event persistence (the executor.gate stage results)
 * @param {string[]} [opts.secrets] secrets scrubbed by value before pending.json is persisted (the provider keys the runner holds and the like)
 */
export function createGate({ cwd, repoRoot, config, pendingPath, onPending, complete, fastScreen, evidenceProbe, getIntent, getPriorActions, appendEvent, secrets }) {
  const pendingGate = createPendingGate({ pendingPath, onPending, secrets });
  const review = complete
    ? createReview(complete, {
      fastMaxTokens: config?.review?.fastMaxTokens,
      slowMaxTokens: config?.review?.slowMaxTokens,
      fastScreen,
    })
    : null;
  // The boundary of "existed before the session" is taken at gate creation time (decisions D26)
  const startedAtMs = Date.now();

  async function permission(params) {
    // When the gate itself goes wrong (the probe blew up, reading the doc blew up, …) suspend and hand it to a
    // human; an exception must not be answered as -32603 and kill the turn — fail-safe by default (PRD user story 19)
    try {
      return await gatePermission(params);
    } catch (err) {
      if (err?.code === PENDING_ABORTED) throw err;
      const reason = `gate internal error, escalating to a human: ${err?.message ?? err}`;
      process.stderr.write(`gate: ${reason}\n`);
      try {
        appendEvent({ type: 'executor.gate', stage: 'gate-error', decision: 'ask', reason });
      } catch (eventErr) {
        // The event could not be written, but the original error must not be swallowed either; stderr already has one line to look at
        process.stderr.write(`gate: failed to persist the gate-error event: ${eventErr?.message ?? eventErr}\n`);
      }
      return pendingGate.handlers.permission({ ...params, stage: 'gate-error', why: reason });
    }
  }

  async function gatePermission(params) {
    if (pendingGate.isClosed()) throw pendingGate.closedError();
    // ① Mechanical hard rules: a tool with path arguments escaping the execution copy; an action pointing at this
    //    tool's own data directory (config.home) or CLI
    //    (audit D2: the executor side and the runner are the same user, who could write answer.json and run approve themselves).
    //    A hit suspends at once and never reaches model review (PRD section 6)
    const hard = checkHardRules({ toolName: params.toolName, input: params.input }, { cwd, stateDir: config?.home });
    if (hard.hit) {
      appendEvent({ type: 'executor.gate', stage: 'hard', decision: 'ask', ruleId: hard.ruleId, reason: hard.why });
      return pendingGate.handlers.permission({ ...params, stage: 'hard', ruleId: hard.ruleId, why: hard.why });
    }
    // ② Allowing requires options to really contain allow_once (RULES §8, hasAllowOnce in pending.mjs); without it
    //    there is no point even running the model review — nothing can be let through
    if (!hasAllowOnce(params)) {
      const reason = 'no allow_once in options, automatic allowance is impossible, escalating to a human';
      appendEvent({ type: 'executor.gate', stage: 'no-allow-option', decision: 'ask', reason });
      return pendingGate.handlers.permission({ ...params, stage: 'no-allow-option', why: reason });
    }
    // ③ Model review (two stages). No complete given = review unavailable, always escalate to a human
    if (!review) {
      const reason = 'model review unavailable (review.enabled:false or no usable model resolved), escalating to a human';
      appendEvent({ type: 'executor.gate', stage: 'review-disabled', decision: 'ask', reason });
      return pendingGate.handlers.permission({ ...params, stage: 'review-disabled', why: reason });
    }
    const ctx = {
      intent: safeList(getIntent, 'intents'),
      priorActions: safeList(getPriorActions, 'prior actions'),
      environment: config?.environment ?? [],
      sensitive: config?.sensitive ?? [],
      evidence: gatherEvidence({
        command: commandTextOf(params.input),
        args: params.input,
        workspaceRoot: cwd,
        sessionStartedAt: startedAtMs,
        home: os.homedir(),
        probe: evidenceProbe,
      }),
      projectDoc: projectDocOf(repoRoot),
      home: os.homedir(),
    };
    const result = await review({ toolName: params.toolName, args: params.input, workspaceRoot: cwd }, ctx);
    if (pendingGate.isClosed()) throw pendingGate.closedError();
    const secret = config?.review?.jev?.apiKey?.trim();
    const reviewMetadata = pickMetadata(result, REVIEW_METADATA_KEYS, secret);
    const fastReview = pickMetadata(result.fastReview, FAST_REVIEW_KEYS, secret);
    const preScreen = pickMetadata(result.preScreen, PRE_SCREEN_KEYS, secret);
    const audit = {
      ...reviewMetadata,
      ...(fastReview === undefined ? {} : { fastReview }),
      ...(preScreen === undefined ? {} : { preScreen }),
    };
    if (result.decision === 'allow') {
      appendEvent({
        type: 'executor.gate', stage: result.stage, decision: 'allow', reason: result.reason,
        ...audit,
      });
      return { decision: 'allow' };
    }
    appendEvent({
      type: 'executor.gate',
      stage: result.stage,
      decision: 'ask',
      reason: result.reason,
      ...audit,
      ...(result.ruleId !== undefined ? { ruleId: result.ruleId } : {}),
    });
    return pendingGate.handlers.permission({
      ...params,
      stage: result.stage,
      why: result.reason,
      ...(result.ruleId !== undefined ? { ruleId: result.ruleId } : {}),
    });
  }

  async function question(params) {
    // Questions skip the hard rules and model review (D7): suspend at once, Claude answers first, and only if it
    // cannot does the human get asked.
    // On error the gate-error event is still written and it suspends; the exception is not answered back to let the
    // turn die (PRD user story 19)
    try {
      if (pendingGate.isClosed()) throw pendingGate.closedError();
      appendEvent({ type: 'executor.gate', stage: 'question', decision: 'ask', reason: 'waiting for a human' });
      // A plan proposal (ExitPlanMode) arrives as requestUserInput too; the pending gate files it as its own kind,
      // with the plan kept and the plan_approval answer shape. Like a question it skips the hard rules and the
      // model review: a plan changes nothing. What zcode does with it after approval goes through this gate
      // again, tool call by tool call, exactly as in a build session.
      return await pendingGate.handlers.question(params);
    } catch (err) {
      if (err?.code === PENDING_ABORTED) throw err;
      const reason = `gate internal error, escalating to a human: ${err?.message ?? err}`;
      process.stderr.write(`gate: ${reason}\n`);
      try {
        appendEvent({ type: 'executor.gate', stage: 'gate-error', decision: 'ask', reason });
      } catch (eventErr) {
        // The event could not be written, but the original error must not be swallowed either; stderr already has one line to look at
        process.stderr.write(`gate: failed to persist the gate-error event: ${eventErr?.message ?? eventErr}\n`);
      }
      return pendingGate.handlers.question({ ...params, stage: 'gate-error', why: reason });
    }
  }

  return {
    handlers: { permission, question },
    answer: pendingGate.answer,
    abort: pendingGate.abort,
    close: pendingGate.close,
    current: pendingGate.current,
  };
}
