// This file is responsible for: the runner's start plan part (decisions D21) — createStartPlanRunner:
// reading the credentials once when the queue head is a start plan item (peek, for secrets and
// providerAuth), pushing provider/updateAccountConfig and assembling the send extra parameters
// (prepareSend).
// Not responsible: send --start-plan's precheck (lib/startplan-send.mjs), command-line parsing and
// printing (lib/cli/send.mjs), the rest of the runner's life (lib/run.mjs calls into here in a few
// places), the shapes of the authorization config and send parameters (protocol layer,
// lib/startplan-provider.mjs), credential decryption (lib/credentials.mjs). Start plan has no
// tickets: no waiting, retaking, or settling (that's off-peak's business, lib/offpeak-run.mjs).
// Counterparts: lib/run.mjs (caller), lib/credentials.mjs, lib/startplan-provider.mjs,
// lib/offpeak-send.mjs (reuses builtinPathFor), lib/queue.mjs, lib/runs.mjs, lib/registry.mjs,
// lib/tiers.mjs.
//
// Security boundary (RULES §8, D21): the JWT goes only into memory, the providerAuth JSON-RPC
// answer, and the secrets scrub list (secrets() is handed to AppServerClient.spawn and
// attachSession); never into events, error text, or any file on disk.
// The JWT does not go into send parameters — start plan's auth is answered by the host via the
// reverse request interaction/requestProviderRuntimeHeaders.
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { readStartPlanAuth } from './credentials.mjs';
import { buildStartPlanAccountConfig, buildStartPlanSendParams } from './startplan-provider.mjs';
import { builtinPathFor } from './offpeak-send.mjs';
import { builtinRevision } from './offpeak-provider.mjs';
import { nextQueueFile } from './queue.mjs';
import { appendEvent, readJsonOrNull, removeFileIfExists, runsDirOf, writeEndedLast } from './runs.mjs';
import { updateSession } from './registry.mjs';
import { reasoningLevelFor } from './tiers.mjs';

const REQUEST_TIMEOUT_MS = 20_000;

const now = () => new Date().toISOString();

/**
 * The runner's start plan part (decisions D21). One per runner; run.mjs peeks the queue head once
 * before starting a connection in the outer loop, and when it is a start plan item the JWT goes into
 * that connection's secrets and providerAuth (answering per providerId with
 * {headersApplied:true, requestAuth:{apiKey:<JWT>}}; shape source: the App host
 * createAccountProviderRequestAuthService.resolveCurrent, checked 2026-09-29). Normal queue items
 * never go through any method here.
 */
export function createStartPlanRunner({ home, sessionId, env = process.env }) {
  const dir = runsDirOf(home, sessionId);
  const eventsPath = path.join(dir, 'events.jsonl');
  let auth = null; // after peek: {family, jwt, providerId} or {providerId, error} (the credentials vanished again after send's precheck)
  const event = (type, extra) => appendEvent(eventsPath, { type, at: now(), ...extra });

  /** A start plan item ends as failed (like end/fail in lib/offpeak-run.mjs: write last.json, events, the registry; dequeue). */
  async function fail(queueFile, item, reason) {
    writeEndedLast(dir, { outcome: 'failed', reason, text: item.text, task: item.task });
    updateSession(home, sessionId, { lastOutcome: 'failed' });
    appendEvent(eventsPath, { type: 'executor.result', at: now(), outcome: 'failed', reason });
    removeFileIfExists(queueFile);
  }

  return {
    /**
     * Called before the outer loop starts a connection (run.mjs): when the queue head is a start
     * plan item, read the credentials once (decisions D26: once per runner; when they cannot be read
     * still record error, start the connection anyway, and end as failed in prepareSend).
     */
    peek(queueDir) {
      if (auth) return true;
      const head = existsSync(queueDir) ? nextQueueFile(queueDir) : null;
      const item = head ? readJsonOrNull(head) : null;
      const providerId = item?.startPlan?.providerId;
      if (!providerId) return false;
      const a = readStartPlanAuth({ env });
      auth = a.error ? { providerId, error: a.error } : { family: a.family, jwt: a.jwt, providerId };
      return true;
    },

    /** The JWT read by peek (empty array when none): handed to AppServerClient.spawn and attachSession for scrubbing. */
    secrets() {
      return auth?.jwt ? [auth.jwt] : [];
    },

    /**
     * The hook answering the reverse request requestProviderRuntimeHeaders (providerAuth in
     * lib/appserver.mjs): only the start plan providerId seen at peek is recognized, answering
     * {apiKey: <JWT>}; other providerIds return undefined (the caller answers headersApplied:false
     * for undefined, so the turn fails immediately instead of waiting out the full 180 seconds).
     */
    providerAuth(providerId) {
      return auth?.jwt && providerId === auth.providerId ? auth.jwt : undefined;
    },

    /**
     * After the connection is up, before session/send: push provider/updateAccountConfig to mark the
     * builtin start plan entry as available, assemble the send extra parameters (per-turn
     * modelSelection rerouting + execution scope). Records executor.startplan.started.
     * When the push errors or the receipt's revision mismatches, this dispatch ends as failed and
     * dequeues, returning null (a receipt of unchanged is not failure).
     */
    async prepareSend({ client, item, entry, providerObj, queueFile }) {
      if (!auth || auth.error || !item.startPlan || item.startPlan.providerId !== auth.providerId) {
        const why = auth?.error
          ? `cannot read the start plan credentials: ${auth.error}`
          : `the queue item's start plan dispatch ${item.startPlan?.providerId ?? '(missing providerId)'} does not match the connection's auth; this one will not run`;
        await fail(queueFile, item, why);
        return null;
      }
      let extraParams;
      try {
        const accountConfig = buildStartPlanAccountConfig({ family: auth.family, basedOnZCodeBuiltinRevision: builtinRevision(builtinPathFor(env)) });
        const reply = await client.request('provider/updateAccountConfig', accountConfig, { timeoutMs: REQUEST_TIMEOUT_MS });
        if (reply?.receivedRevision !== accountConfig.revision) {
          throw new ExecutorError(`provider/updateAccountConfig receipt mismatch: ${JSON.stringify(reply)}`, 2);
        }
        extraParams = buildStartPlanSendParams({
          family: auth.family,
          modelId: entry.modelId,
          // Same algorithm as when a normal dispatch creates the session (lib/run.mjs)
          reasoningLevel: reasoningLevelFor(entry.thoughtLevel, providerObj.models.find((m) => m.modelId === entry.modelId)),
        });
      } catch (err) {
        if (!(err instanceof ExecutorError)) throw err;
        await fail(queueFile, item, `the start plan authorization push failed: ${err.message}`);
        return null;
      }
      event('executor.startplan.started', { providerId: auth.providerId });
      return { extraParams };
    },
  };
}
