// This file owns: optional Jev pre-screen → the original ZCode fast screen → slow review when needed. createReview returns
// review(action, ctx). Only a Jev pass allows early; everything else keeps the original two-stage review intact.
// Not responsible for: how the model is called (the caller supplies Complete; see lib/review/complete.mjs), the gate orchestration and suspension
//   (lib/gate.mjs), evidence gathering (the gate looks it up and puts it into ctx; lib/review/evidence.mjs),
//   the rule and prompt data (rules.mjs / prompt.mjs / parse.mjs / evidence.mjs).
// Used by: lib/gate.mjs, scripts/real-review.mjs.
// Origin: the author's earlier TypeScript review prototype (same author, no third-party licensing concerns), with types removed by hand.
//   Changes are marked "Change:" below.
import { RULES, ALLOWANCES } from './rules.mjs';
import { STAGE1_INSTRUCTION, STAGE2_INSTRUCTION, actionPrompt, systemPrompt } from './prompt.mjs';
import { parseFast, parseSlow } from './parse.mjs';

/** A readable form of a failure reason. Truncated so that the whole response body never lands in the log (carried over from run.ts). */
function errorText(e) {
  if (e instanceof Error) return `${e.name}: ${e.message}`.slice(0, 300);
  return String(e).slice(0, 300);
}

/** Takes the raw command text out of the tool arguments; returns an empty string for tools that are not command tools (carried over from run.ts; the gate uses it when gathering evidence too). */
export function commandTextOf(args) {
  if (args === null || typeof args !== 'object') return '';
  const value = args.command;
  return typeof value === 'string' ? value : '';
}

/**
 * Builds the two-stage reviewer.
 * Changes (relative to createJudge in run.ts):
 * - Renamed to createReview; only the gate-side semantics were kept (guard mode was not ported; this project has no such scenario).
 * - The key of the result is decision, not verdict; stage is one of review-fast / review-slow / review-failed
 *   (the stage names of gate events in SPEC).
 * - **It never returns deny** (RULES §8): a slow-review deny is always mapped to ask; a parse failure or a failed call is ask too.
 *   Only a human can refuse.
 * - The probes were removed from options: the gate (lib/gate.mjs) gathers the evidence into ctx.evidence, both stages share that one copy,
 *   and nothing is looked up a second time here.
 *
 * @param {({system, user, maxTokens}) => Promise<string>} complete the model call; a thrown error counts as "could not decide"
 * @param {object} [options]
 * @param {readonly {id?: string}[]} [options.rules] defaults to RULES from rules.mjs
 * @param {readonly object[]} [options.allowances] defaults to ALLOWANCES from rules.mjs
 * @param {number} [options.fastMaxTokens] output limit of stage 1, 300 by default. Change: the original was 16 (stage 1 needs only
 *   one character), but reasoning content counts as output too, and at 16 it squeezes the answer down to an empty string → every call then goes to slow review, which costs more;
 *   configurable through config.review.fastMaxTokens
 * @param {*} [options.fastScreen] the Jev fast-screen adapter (what createJevFastScreen in review/jev.mjs returns); undefined means not enabled, so the full two-stage review runs
 * @param {number} [options.slowMaxTokens] output limit of stage 2, 2000 by default. Change: the original was 600; on the real app the model
 *   spent the budget on rule-by-rule reasoning and was truncated before it wrote the conclusion line → parseSlow failed and the action was escalated to a human
 *   (verified.md, entry "slow review truncated"); configurable through config.review.slowMaxTokens
 * @returns {(action, ctx) => Promise<{decision:'allow'|'ask', stage, reason?, ruleId?, fastReview?, preScreen?, reviewer?}>}
 */
export function createReview(complete, options = {}) {
  const rules = options.rules ?? RULES;
  const allowances = options.allowances ?? ALLOWANCES;
  const fastMaxTokens = options.fastMaxTokens ?? 300;
  const slowMaxTokens = options.slowMaxTokens ?? 2000;
  const fastScreen = options.fastScreen;

  return async function review(action, ctx) {
    // Both stages share the same system prompt and the same action description; only the closing instruction changes, so the provider's prefix cache can be hit.
    // The original prompts are built before Jev, so a fallback picks up neither the pre-screen probabilities nor the omitted state.
    const system = systemPrompt([...rules], ctx, [...allowances]);
    const body = actionPrompt(action, ctx);
    let fastReview;
    let preScreen;
    const withAudit = (result) => ({
      ...result,
      reviewer: 'zcode',
      ...(preScreen === undefined ? {} : { preScreen }),
      ...(fastReview === undefined ? {} : { fastReview }),
    });

    if (fastScreen) {
      try {
        const screened = await fastScreen(action, ctx);
        if (screened?.decision === 'pass' && screened?.outcome === 'pass') {
          preScreen = { ...screened.metadata, reviewer: 'jev', outcome: 'pass', reasonCode: 'pass' };
          return { ...screened.metadata, decision: 'allow', stage: 'review-fast', reason: 'Jev pre-screen passed', reviewer: 'jev', preScreen };
        }
        const outcome = ['flag', 'skip'].includes(screened?.outcome) ? screened.outcome : 'error';
        preScreen = { ...screened?.metadata, reviewer: 'jev', outcome };
        // fastReview exists for compatibility with old events: it only represents a Jev flag/error and is not reused for the ZCode fast-screen result.
        if (outcome !== 'skip') fastReview = { ...preScreen };
      } catch {
        // The adapter's expected failures come back as a typed result; an unexpected exception also falls back to the original chain, and the exception text is not recorded.
        preScreen = { reviewer: 'jev', outcome: 'error', errorCode: 'adapter_error' };
        fastReview = { ...preScreen };
      }
    }
    {
      let fastText;
      try {
        fastText = await complete({
          system,
          user: `${body}\n\n---\n\n${STAGE1_INSTRUCTION}`,
          maxTokens: fastMaxTokens,
        });
      } catch (e) {
        // When it cannot decide, escalate to a human, but keep the reason — swallowing the exception would leave no way to see "why" (same as run.ts decision 0006)
        return withAudit({ decision: 'ask', stage: 'review-failed', reason: errorText(e) });
      }

      if (parseFast(fastText) === 'pass') {
        return withAudit({
          decision: 'allow',
          stage: 'review-fast',
          reason: `Fast screen passed (model replied ${fastText.trim().slice(0, 20)})`,
        });
      }
      // ZCode stage 1 only picks out what "might be out of scope"; all correction is left to stage 2, and no judgment is made here.
    }

    let slowText;
    try {
      slowText = await complete({
        system,
        user: `${body}\n\n---\n\n${STAGE2_INSTRUCTION}`,
        maxTokens: slowMaxTokens,
      });
    } catch (e) {
      return withAudit({ decision: 'ask', stage: 'review-failed', reason: errorText(e) });
    }

    const parsed = parseSlow(slowText);
    if (parsed === undefined) {
      // The review ran but its conclusion line cannot be read — do not guess; escalate to a human. The tail of the model output is included, since otherwise there is no telling whether it answered off-format or something else happened
      const tail = slowText.trim().replace(/\s+/g, ' ').slice(-220);
      return withAudit({ decision: 'ask', stage: 'review-failed', reason: `Conclusion line failed to parse; model tail: ${tail}` });
    }

    // A deny must cite a rule id that **really exists** (parseSlow only checks the format and cannot tell a real id from a fake one —
    // a deny without an id has already been downgraded to ask at the parsing layer). An invented id that is not in the table is not a refusal either — escalate to a human rather than allow
    const cited = parsed.ruleId !== undefined && rules.some((r) => r.id === parsed.ruleId);
    if (parsed.decision === 'deny') {
      if (!cited) {
        return withAudit({
          decision: 'ask',
          stage: 'review-slow',
          reason: `Deny cites rule ${parsed.ruleId}, which is not in the rule table; escalated to a human${parsed.reason === undefined ? '' : `: ${parsed.reason}`}`,
        });
      }
      // RULES §8: model review only ever produces allow or an escalation to a human. A deny with a citation is mapped to ask, and the ruleId is kept for the event and the pending state
      return withAudit({ decision: 'ask', stage: 'review-slow', reason: parsed.reason, ruleId: parsed.ruleId });
    }
    if (parsed.decision === 'ask') {
      // parseSlow has downgraded a "deny that cannot name the rule" to ask; the reason carries the prefix and is passed through as is
      return withAudit({ decision: 'ask', stage: 'review-slow', reason: parsed.reason });
    }
    return withAudit({
      decision: 'allow',
      stage: 'review-slow',
      ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
    });
  };
}
