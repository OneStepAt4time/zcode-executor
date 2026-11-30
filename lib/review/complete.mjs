// This file owns: wrapping workspace/generateText into the Complete function used by model review —
// createComplete({ client, workspace, selection, ... }) returns async ({ system, user }) => text.
// Where the parameter shape comes from: the `workspace/generateText` row in docs/verified.md (params carries workspace, messages (at least one),
// querySource (required), maxOutputTokens?, operationId?). Since 3.12.2 modelRef has been renamed selection, with the same shape as
// model in session/create: {providerId, modelId, options?: {reasoningLevel}}; the reasoning level goes in
// options.reasoningLevel (verified.md, "3.12.2 direct-connection probe" table, row 4, 2026-09-18).
// Not responsible for: the two-stage flow and output parsing (lib/review/run.mjs), the gate orchestration (lib/gate.mjs), exit codes (the protocol layer
//   defines no exit codes; RULES §1: errors carry details only, never an exit code).
// Used by: the runner wiring in lib/run.mjs, scripts/real-review.mjs.
// Timeout semantics (RULES §3, §7): when the deadline hits, send workspace/cancelGenerateText first and then throw; the error message names the method.
import { randomUUID } from 'node:crypto';
import { ExecutorError } from '../errors.mjs';

const CANCEL_TIMEOUT_MS = 5000;

/**
 * @param {object} opts
 * @param {object} opts.client AppServerClient
 * @param {object} opts.workspace {workspacePath, workspaceKey}
 * @param {object} opts.selection {providerId, modelId, options?: {reasoningLevel}} (buildModelSelection)
 * @param {string} [opts.querySource] defaults to 'zcode-executor.review' (verified on the real app; verified.md, 2026-09-08)
 * @param {number} [opts.maxOutputTokens] the default used when a call does not specify maxTokens: 800 (enough for stage-2 reasoning plus a one-line conclusion)
 * @param {number} [opts.timeoutMs] defaults to 60_000
 * @param {(raw: {text, usage, durationMs, maxOutputTokens}) => void} [opts.onRaw] the raw text and usage of each finished
 *   call (for real-review to print; Complete itself still returns only text)
 * @returns {({system: string, user: string, maxTokens?: number}) => Promise<string>}
 */
export function createComplete({
  client,
  workspace,
  selection,
  querySource = 'zcode-executor.review',
  maxOutputTokens = 800,
  timeoutMs = 60_000,
  onRaw,
} = {}) {
  // maxTokens comes from the two-stage flow (the fast screen and the slow review have different budgets); when absent, the default is used
  return async function complete({ system, user, maxTokens } = {}) {
    const operationId = `review_${randomUUID()}`; // a full UUID, so the cancel can be matched up in the logs
    const budget = maxTokens ?? maxOutputTokens;
    const params = {
      workspace,
      selection,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      querySource,
      maxOutputTokens: budget,
      operationId,
    };
    const startedAt = Date.now();
    // The client's own timeout gets 5 seconds of headroom: when the deadline hits, the race here sends the cancel first and then throws —
    // using the client timeout directly would lose the "cancel first" step
    const request = client.request('workspace/generateText', params, { timeoutMs: timeoutMs + CANCEL_TIMEOUT_MS });
    request.catch(() => {}); // a late fulfillment or rejection after a timeout/cancel has nobody waiting for it; do not let it become unhandled
    let timer;
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('complete-timeout')), timeoutMs);
    });
    try {
      const result = await Promise.race([request, timedOut]);
      if (typeof result?.text !== 'string') {
        throw new ExecutorError('generateText result has no text field, so the model-review conclusion cannot be parsed', {
          method: 'workspace/generateText',
          result: result ?? null,
        });
      }
      onRaw?.({
        text: result.text,
        usage: result.usage ?? null,
        durationMs: Date.now() - startedAt,
        maxOutputTokens: budget,
      });
      return result.text;
    } catch (err) {
      if (err?.message === 'complete-timeout') {
        // Cancel first, then throw (per the task spec); if the cancel cannot be sent (the process is already dead) so be it — the error is thrown regardless
        try {
          await client.request('workspace/cancelGenerateText', { operationId }, { timeoutMs: CANCEL_TIMEOUT_MS });
        } catch {
          // A failed cancel must not mask the original timeout
        }
        throw new ExecutorError(`Timed out waiting for the workspace/generateText result (${timeoutMs}ms); workspace/cancelGenerateText has been sent`, {
          method: 'workspace/generateText',
          operationId,
          timeoutMs,
        });
      }
      if (err instanceof ExecutorError) throw err;
      throw new ExecutorError(`workspace/generateText call failed: ${err?.message ?? err}`, {
        method: 'workspace/generateText',
        operationId,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}
