// This file owns: the runner's whole life — taking the lock, the registry and allowlist recheck, bringing up the
// connection, pending polling, consuming the queue, settlement and wrap-up (runSession, called by bin's _runner
// subcommand via lib/cli/runner.mjs).
// Not responsible: the runs directory's file primitives and pure reads (lib/runs.mjs), the queue (lib/queue.mjs),
// the exit-code table and CLI parsing (those belong to bin; this file only throws), producing approval answers
// (approve/deny/answer only write answer.json, which is consumed here), or producing zcode events in events
// (persisted by attachSession).
// Used by: lib/cli/runner.mjs. Depends on lib's config, registry, models, providers, gate,
// intent, pending, session and appserver (workflow → protocol, downward). Design decision (decisions D12):
// the runner is always in the background; while suspended the connection must be held unanswered by the runner,
// since a foreground --wait returning 5 cannot take the connection with it,
// so the foreground never acts as the runner: send enqueues → without a live runner, one is started detached.
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from './errors.mjs';
import { allowedRootFor, PRIVATE_DIR_MODE, resolveWhitelist, writeJsonAtomic } from './config.mjs';
import { getSession, sessionModeOf, updateSession } from './registry.mjs';
import { loadZcodeConfig, resolveReviewSelection, withExtraModels } from './models.mjs';
import { buildModelSelection, EXECUTOR_PROVIDER_ID, writePersonalProviderFile } from './providers.mjs';
import { reasoningLevelFor } from './tiers.mjs';
import { createGate } from './gate.mjs';
import { createComplete } from './review/complete.mjs';
import { createJevFastScreen } from './review/jev.mjs';
import { createProxyFetch } from './review/proxy-fetch.mjs';
import { nodeProbe } from './review/evidence.mjs';
import { gatherIntent, gatherPriorActions } from './intent.mjs';
import { attachSession } from './session.mjs';
import { AppServerClient } from './appserver.mjs';
import { acquireSessionLock, appendEvent, ensureRunsDir, readJsonOrNull, releaseLockIfOwned, removeFileIfExists } from './runs.mjs';
import { bumpAttempts, MAX_ATTEMPTS, nextQueueFile, nextSteerFile } from './queue.mjs';
import { archiveCheckpoint, collectProof, resumeHintFor, proofSummaryOf, snapshotProofFile, worktreeHasChanges } from './proof.mjs';
import { createOffPeakRunner } from './offpeak-run.mjs';
import { createStartPlanRunner } from './startplan-run.mjs';

const ANSWER_POLL_MS = 300; // how often answer.json is polled while suspended
const STEER_POLL_MS = 500;  // how often the steer queue items and cancel are polled mid-turn
// The grace the turn gets after cancel sends stop; tests can shorten it via the environment variable, normally 5 seconds
const CANCEL_GRACE_MS = Number(process.env.ZCODE_EXECUTOR_CANCEL_GRACE_MS) || 5000;

const now = () => new Date().toISOString();

/** Picks the fast screen only inside the runner; the Jev key never propagates to the app-server or the provider file. */
export function createConfiguredFastScreen(config, options = {}) {
  if (config?.review?.enabled === false) return undefined;
  const jev = config?.review?.jev;
  const apiKey = jev?.apiKey;
  if (apiKey === undefined) return undefined;
  const proxy = jev?.proxy;
  return createJevFastScreen({
    apiKey,
    knownSecrets: options.knownSecrets ?? [],
    ...(jev?.model === undefined ? {} : { model: jev.model }),
    // An explicit fetchImpl (the test seam) wins; otherwise with a proxy configured it goes out through a CONNECT tunnel (D24)
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl }
      : proxy === undefined ? {} : { fetchImpl: createProxyFetch(proxy) }),
  });
}

/**
 * The runner's life: clear stop and stale answers →
 * take the lock with a temp file + linkSync (a live runner throws 2, a dead lock is overwritten) → registry +
 * allowlist recheck (RULES §8) →
 * state.json → write the personal provider file → spawn → attach (no table push since 3.12, D14) →
 * while suspended consume answer.json every 300ms (its requestId must match the current pending) →
 * loop consuming the queue (deleted only after consumption; exited keeps it for redelivery; attempts past 2 are
 * dropped as failed) →
 * after close, glance at the queue once more and, if non-empty, loop back to reconnect → phase exited, remove the lock.
 * SIGTERM/SIGINT: send session/stop when possible, phase exited with a reason, remove the lock, exit.
 */
export async function runSession({ home, config, sessionId }) {
  const dir = ensureRunsDir(home, sessionId); // created and tightened to current-user-only (audit D5)
  const queueDir = path.join(dir, 'queue');
  const lockPath = path.join(dir, 'lock');
  const statePath = path.join(dir, 'state.json');
  const eventsPath = path.join(dir, 'events.jsonl');
  const pendingPath = path.join(dir, 'pending.json');
  const answerPath = path.join(dir, 'answer.json');
  const lastPath = path.join(dir, 'last.json');
  const stopPath = path.join(dir, 'stop');
  const cancelPath = path.join(dir, 'cancel');
  mkdirSync(queueDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const offpeak = createOffPeakRunner({ home, sessionId }); // the off-peak queue item's ticket wait, authorization and settlement (SPEC-offpeak B)
  const startplan = createStartPlanRunner({ home, sessionId }); // the start plan queue item's authentication and authorization (decisions D21)
  let state = null;
  let signaled = false; // SIGTERM/SIGINT wrap-up has begun: state is finalized as exited+reason and never overwritten by later flows
  const writeState = (patch) => {
    if (signaled) return;
    state = {
      ...(state ?? { sessionId, pid: process.pid, startedAt: now(), current: null }),
      ...patch,
      updatedAt: now(),
    };
    writeJsonAtomic(statePath, state);
  };

  // SIGTERM / SIGINT: send session/stop when possible, phase exited with a reason, remove the lock, exit.
  // Installed before the lock is taken: without a handler SIGTERM kills the process by system default, and a
  // signal arriving the moment the lock appears would make the runner die uncleanly (reproduced on CI)
  let lockHeld = false;
  let sessionRef = null;
  let gate = null;
  let providerFile = null;   // the current connection's personal provider file (with apiKey, D14); deleted when the connection wraps up, also on throw or signal
  const watchers = [];
  let turnWatchers = []; // the pending pollers installed for the current turn; cleared in the finally at turn end
  let clientRef = null;      // the current connection; closed no matter where the wrap-up happens
  let spawnPromise = null;   // the spawn in flight (awaited during signal wrap-up to prevent an orphan process)
  let cancelGraceTimer = null;
  const onSignal = (signal) => {
    if (signaled) return;
    signaled = true; // writeState is thereby finalized and runSession's finally yields; this function owns the wrap-up
    for (const w of watchers) clearInterval(w);
    for (const w of turnWatchers.splice(0)) clearInterval(w);
    if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
    gate?.close?.(`received ${signal}, closing the pending gate`);
    try {
      // Checked against the ZCode source on 2026-09-21: session/stop is a request with an id (no longer an
      // id-less notification); a failed send logs one line to stderr and does not disturb the signal wrap-up sequence
      sessionRef?.stop().catch((err) => {
        process.stderr.write(`runner: the wrap-up session/stop did not go out: ${err?.message ?? err}\n`);
      });
    } catch {
      // the connection is already gone
    }
    // The final state is written directly (writeState is blocked by signaled; this bypasses it to land the final state)
    state = {
      ...(state ?? { sessionId, pid: process.pid, startedAt: now(), current: null }),
      phase: 'exited',
      reason: `received ${signal}, session/stop sent for the current delivery`,
      updatedAt: now(),
    };
    if (lockHeld) writeJsonAtomic(statePath, state);
    // First wait for the in-flight spawn to land and leave a short window to flush session/stop, then close the
    // subprocess group through clientRef.close() (stdin EOF + SIGKILL on timeout), and only then dispose() the
    // temp key and release the lock, ruling out orphans and the early-unlock window
    void (async () => {
      try {
        if (spawnPromise) {
          const spawnedClient = await spawnPromise.catch(() => null);
          if (spawnedClient && !clientRef) clientRef = spawnedClient;
        }
        if (sessionRef || clientRef || lockHeld) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await clientRef?.close({ timeoutMs: 1500 });
      } catch (err) {
        process.stderr.write(`runner: closing the subprocess failed during signal wrap-up: ${err?.message ?? err}\n`);
      } finally {
        providerFile?.dispose();
        removeFileIfExists(pendingPath);
        try {
          await offpeak.wrapUp(true);
        } catch {
          // the signal path wraps up best-effort
        }
        if (lockHeld) {
          writeJsonAtomic(statePath, state);
          releaseLockIfOwned(lockPath);
        }
        process.exit(0);
      }
    })();
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));

  const bootAt = Date.now(); // noted before the lock is taken: a stop / cancel written after this moment is for this runner, not a stale leftover

  acquireSessionLock(lockPath, sessionId);
  lockHeld = true;

  // Stale stop, cancel, pending and stale answers are cleared only after the lock is taken (a runner that failed
  // to take the lock must not touch a live runner's on-site files): an answer left by the last suspension must
  // not automatically allow this round.
  // stop / cancel are deleted only when older than this runner's start: a cancel right after send would land
  // between taking the lock and this cleanup, and deleting unconditionally would swallow that command (reproduced
  // on slow CI machines)
  for (const stale of [answerPath, pendingPath]) removeFileIfExists(stale);
  for (const cmd of [stopPath, cancelPath]) {
    try {
      if (statSync(cmd).mtimeMs < bootAt) removeFileIfExists(cmd);
    } catch { /* absent */ }
  }

  let cancelSeen = false;    // the runner has seen the cancel file
  let cancelStopSent = false; // session/stop is sent only once
  const fireCancelStop = () => {
    cancelSeen = true;
    if (cancelStopSent) return;
    cancelStopSent = true;
    try {
      // Checked against the ZCode source on 2026-09-21: session/stop is a request with an id (no longer an
      // id-less notification); a failed send logs one line to stderr, and cancel still goes through the grace disconnect
      sessionRef?.stop().catch((err) => {
        process.stderr.write(`runner: cancel's session/stop did not go out: ${err?.message ?? err}\n`);
      });
    } catch {
      // the connection is already gone
    }
    // The event is recorded right after the stop: follow/status and the tests use it to confirm the runner consumed the cancel
    appendEvent(eventsPath, { type: 'executor.cancel', at: now() });
    // The 5-second grace: if the turn has not ended by then, the connection is force-closed so session.send settles
    cancelGraceTimer = setTimeout(() => {
      try {
        clientRef?.close();
      } catch {
        // already gone
      }
    }, CANCEL_GRACE_MS);
  };
  try {
    // Registry + allowlist recheck (RULES §8), the same realpath normalization as new.
    // Inside the lock's try/finally: a throw here has the finally remove the lock, so it no longer leaks.
    // A cwd that no longer exists (deleted/moved) is treated the same as failing the allowlist (state exited with error)
    const entry = getSession(home, sessionId);
    let whitelist;
    try {
      whitelist = resolveWhitelist(config?.allowedRoots, entry.cwd);
    } catch {
      writeState({ phase: 'exited', cwd: entry.cwd, error: `the registry's cwd does not exist or is not accessible: ${entry.cwd}` });
      throw new ExecutorError(`the registry's cwd does not exist or is not accessible: ${entry.cwd}`, 2);
    }
    if (!allowedRootFor(whitelist.roots, whitelist.cwd)) {
      // Failing the allowlist also writes state exited with error; the lock is cleared by the finally
      writeState({ phase: 'exited', cwd: entry.cwd, error: `cwd is outside the allowlist: ${entry.cwd}` });
      throw new ExecutorError(`the registry's cwd is outside the allowlist: ${entry.cwd}. Allowed roots: ${whitelist.roots.join(', ')}`, 2);
    }
    writeState({ phase: 'running', cwd: entry.cwd });
    for (;;) {
      if (!(await offpeak.awaitReady(queueDir))) break; // an off-peak item first waits for its ticket to be ready without starting the app-server (SPEC-offpeak B.1); false = the queue is empty
      startplan.peek(queueDir); // when the queue head is a start plan item, read the credentials once: the JWT must be in secrets and providerAuth before the spawn (D21)
      // Read the registry (ZCODE_CONFIG_PATH is read once, in models.mjs's loadZcodeConfig)
      // → find the registry entry's provider → write the personal provider file → spawn (secrets, the personal file, the key per providerId)
      // → attach the session (D13: without a sessionId in the registry, create first and write it back; with one,
      // resume, and recreate on Session not found). Since 3.12 the app-server reads the table from the personal
      // file itself; no more pushing the table (D14)
      const { registry } = loadZcodeConfig();
      const registryProvider = registry.providers.find((p) => p.providerId === entry.provider);
      const providerObj = registryProvider && withExtraModels(registryProvider, config.extraModels);
      if (!providerObj) {
        // The provider table changed (either source could be the cause: an account logout, config.json rewritten by the App):
        // the session cannot be created and no turn can run, so say which provider is gone
        throw new ExecutorError(
          `the registry's provider ${entry.provider} is no longer in the provider table (an account logout, or config.json changed).`
            + ' Rerun zcode-executor models to see the ones there are now, then new a session',
          2,
        );
      }
      const secrets = [...registry.providers.map((p) => p.apiKey?.value).filter(Boolean), ...offpeak.secrets(), ...startplan.secrets()];
      const workspace = { workspacePath: entry.cwd, workspaceKey: entry.cwd };
      if (signaled) break;
      providerFile = writePersonalProviderFile(providerObj);
      spawnPromise = AppServerClient.spawn({
        cwd: entry.cwd,
        secrets,
        personalProviderFile: providerFile.path,
        // The personal file carries only our one provider, so requestProviderRuntimeHeaders gets a key only for
        // this id; the start plan's providerId (when the queue head is a start plan item) answers the JWT per D21
        providerAuth: (providerId) => {
          if (providerId === EXECUTOR_PROVIDER_ID) return providerObj.apiKey?.value;
          return startplan.providerAuth(providerId);
        },
      });
      const client = await spawnPromise;
      spawnPromise = null;
      clientRef = client;
      if (signaled) break;
      // Gate wiring. The model review's Complete goes through workspace/generateText: the fast-tier model +
      // the review.thought tier (default low); with review.enabled:false or no model resolvable, complete is not
      // passed — the gate escalates everything but the hard rules to a human (fail-safe by default).
      let complete;
      let fastScreen;
      if (config.review?.enabled !== false) {
        try {
          const { selection } = resolveReviewSelection({ registry, providerId: entry.provider, config });
          complete = createComplete({ client, workspace, selection, timeoutMs: config.review?.timeoutMs });
          fastScreen = createConfiguredFastScreen(config, { knownSecrets: secrets });
        } catch (err) {
          process.stderr.write(`runner: model review unavailable; within this connection everything but the hard rules escalates to a human: ${err?.message ?? err}\n`);
        }
      }
      gate = createGate({
        cwd: entry.cwd,
        repoRoot: entry.repoRoot ?? null, // older registry entries lack this: the gate then reads no project doc
        config,
        pendingPath,
        onPending: (pending) => {
          writeState({ phase: 'pending' });
          // Before installing the poller for each suspension, clear any stale answer.json, then start waiting for a new answer
          removeFileIfExists(answerPath);
          const watcher = setInterval(() => {
            // The pending poller also watches cancel: cancelSeen or the file being present both count —
            // if the cancel file was just snatched and consumed by the mid-turn observer, cancelSeen still lets
            // this deny on the human's behalf; otherwise nobody would answer the pending and it would idle until
            // the grace disconnect. An approval is answered deny; a question is declined (decline)
            if (cancelSeen || existsSync(cancelPath)) {
              fireCancelStop();
              removeFileIfExists(cancelPath);
              // A permission request is answered deny; a question or a plan approval is declined
              const decline = pending.kind === 'question' || pending.kind === 'plan';
              try {
                gate.answer(decline ? { action: 'decline', reason: 'task cancelled' } : { decision: 'deny' });
              } catch (err) {
                process.stderr.write(`runner: answering the pending for cancel failed: ${err?.message ?? err}\n`);
                return; // the pending is still there; try again on the next tick
              }
              // Declining on the human's behalf is also recorded: when approve/deny collides with cancel, the eventType can be reported truthfully
              appendEvent(eventsPath, {
                type: 'executor.deny',
                at: now(),
                requestId: pending.requestId,
                reason: 'task cancelled',
                ...(decline ? { decline: true } : {}),
              });
              clearInterval(watcher);
              removeFileIfExists(answerPath);
              writeState({ phase: 'running' });
              return;
            }
            const answer = readJsonOrNull(answerPath);
            if (!answer) return;
            // The requestId must match the current pending; stale/misplaced answers are dropped
            if (answer.requestId !== pending.requestId) {
              process.stderr.write('runner: answer.json\'s requestId does not match the current pending, dropped\n');
              removeFileIfExists(answerPath);
              return;
            }
            // The decline marker that deny writes for a question, translated into the decline answer the gate understands
            const answerForGate = answer.decline === true ? { action: 'decline', reason: 'declined by a human' } : answer;
            try {
              gate.answer(answerForGate);
            } catch (err) {
              process.stderr.write(`runner: invalid answer.json, dropped: ${err?.message ?? err}\n`);
              removeFileIfExists(answerPath);
              return; // keep waiting for a correct answer
            }
            // An approved plan switches the zcode session to build (ExitPlanMode). Keep the registry in step so
            // status and list show the mode the session is in, and a session that has to be recreated is created
            // the same way. This is bookkeeping only: a failed write must not take the answer down with it
            if (pending.kind === 'plan' && answer.decision === 'allow') {
              entry.mode = 'build';
              try {
                updateSession(home, sessionId, { mode: 'build' });
              } catch (err) {
                process.stderr.write(`runner: could not record the approved plan's build mode in the registry: ${err?.message ?? err}\n`);
              }
            }
            const eventType =
              answer.decision === 'allow'
                ? 'executor.approve'
                : answer.decision === 'deny' || answer.decline === true
                  ? 'executor.deny'
                  : 'executor.answer';
            appendEvent(eventsPath, {
              type: eventType,
              at: now(),
              requestId: answer.requestId,
              ...(answer.decision !== undefined ? { decision: answer.decision } : {}),
              ...(answer.values !== undefined ? { values: answer.values } : {}),
              ...(answer.decline === true ? { decline: true, reason: 'declined by a human' } : {}),
            });
            clearInterval(watcher);
            removeFileIfExists(answerPath);
            writeState({ phase: 'running' });
          }, ANSWER_POLL_MS);
          watchers.push(watcher);
          turnWatchers.push(watcher); // installed for this turn: torn down together in the finally when the turn ends
        },
        complete,
        fastScreen,
        evidenceProbe: nodeProbe(),
        getIntent: () => gatherIntent(eventsPath),
        getPriorActions: () => gatherPriorActions(eventsPath),
        appendEvent: (event) => appendEvent(eventsPath, { at: now(), ...event }),
        // Scrubbed by value before pending.json is persisted (audit D5): the provider key, the off-peak
        // credentials, plus the Jev key used only inside the runner
        secrets: [...secrets, config.review?.jev?.apiKey].filter(Boolean),
      });
      // D13: without a sessionId in the registry, create first and write it back; with one, resume,
      // and when resume reports Session not found (the session was lost on zcode's side) → record executor.recreated and recreate
      let zcodeSessionId = entry.sessionId ?? null;
      if (zcodeSessionId) {
        try {
          sessionRef = await attachSession({ client, sessionId: zcodeSessionId, cwd: entry.cwd, eventsPath, handlers: gate.handlers, secrets: [...offpeak.secrets(), ...startplan.secrets()] });
        } catch (err) {
          if (!/Session not found/i.test(String(err?.message))) throw err;
          appendEvent(eventsPath, { type: 'executor.recreated', at: now(), oldSessionId: zcodeSessionId });
          zcodeSessionId = null;
        }
      }
      if (!zcodeSessionId) {
        // Since 3.12.2 the GLM 5.3 family rejects a create without reasoningLevel outright, and the registry's
        // thoughtLevel may be null, so the tier falls back through reasoningLevelFor; both model.options and the
        // top-level thoughtLevel are given — observed on a real device that with only options given,
        // settings.thoughtLevel.current comes back empty (docs/reference/zcode-app-server-protocol.md, "3.12.2 changes", 2026-09-18)
        const reasoningLevel = reasoningLevelFor(entry.thoughtLevel, providerObj.models.find((m) => m.modelId === entry.modelId));
        const createParams = {
          workspace,
          // The session mode chosen by `new --mode`; an entry without one is a build session (sessionModeOf).
          // The probes in lib/appserver.mjs and lib/offpeak-check.mjs keep their own hard-coded build: they
          // only create and close a session to read the model table
          mode: sessionModeOf(entry),
          persistence: 'immediate',
          titleGenerationEnabled: false,
          model: buildModelSelection(providerObj, entry.modelId, reasoningLevel),
          thoughtLevel: reasoningLevel,
        };
        if (entry.toolDenylist) createParams.toolDenylist = entry.toolDenylist;
        const created = /** @type {*} */ (await client.request('session/create', createParams, { timeoutMs: 20_000 }));
        zcodeSessionId = created.session.sessionId;
        updateSession(home, sessionId, { sessionId: zcodeSessionId });
        entry.sessionId = zcodeSessionId;
        sessionRef = await attachSession({ client, sessionId: zcodeSessionId, cwd: entry.cwd, eventsPath, handlers: gate.handlers, resume: false, secrets: [...offpeak.secrets(), ...startplan.secrets()] });
      }
      const session = sessionRef;

      // 5. Consume the queue. ended records why we stopped: empty = the queue is empty (it can be rechecked for
      // redelivery); exited = the subprocess died (left to the next runner; this one does not retry at once);
      // stop = the stop marker was received
      let ended = 'empty';
      for (;;) {
        if (signaled) { ended = 'stop'; break; }
        const queueFile = nextQueueFile(queueDir);
        if (!queueFile) break;
        let item = readJsonOrNull(queueFile) ?? {};
        if (offpeak.holdBack(queueFile, item)) break; // an off-peak item without a waited ticket, or an off-peak interjection whose turn already ended: hand back to the outer loop's awaitReady
        if (item.steer) {
          // A steer item picked up during idle time is handled as a plain delivery: clear the marker and take the same road
          item.steer = false;
          writeJsonAtomic(queueFile, item);
        }
        item = bumpAttempts(queueFile); // bumped and persisted at pickup, so the redelivery count survives a crash
        // Two redeliveries did not complete: settle as failed and dequeue (an off-peak item also settles its
        // ticket), then move to the next one; it must not hold the queue forever
        if (item.attempts > MAX_ATTEMPTS) { await offpeak.drop(queueFile, item, `did not complete after ${MAX_ATTEMPTS} redeliveries (the subprocess kept exiting); this delivery has been dropped`); continue; }
        const text = item.text ?? '';
        const task = item.task ?? null;
        const prepared = item.offpeak
          ? await offpeak.prepareSend({ client, item, entry, providerObj, queueFile })
          : item.startPlan
            ? await startplan.prepareSend({ client, item, entry, providerObj, queueFile })
            : {};
        if (!prepared) continue; // the off-peak or start plan authorization did not go through: already dequeued as failed. On a resume, prepared.sendText is the resume hint
        // taskSha256 is the task slip snapshot left at enqueue time (audit D3): the approval's intents recognize
        // only it, never the file the task path points at
        appendEvent(eventsPath, {
          type: 'executor.send', at: now(), text, task, ...(item.taskSha256 ? { taskSha256: item.taskSha256 } : {}), queueFile: path.basename(queueFile),
        });
        // "steer unavailable" only describes the current turn and resets when a new turn starts; taskType is what
        // the investigate damage-control hint recognizes
        writeState({ phase: 'running', current: { text, task, startedAt: now(), taskType: item.taskType ?? null }, steerUnavailable: null });
        const timeoutMs = ((item.timeoutSec ?? config?.waitTimeoutSec ?? 3600) || 0) * 1000;
        // While the turn runs, two observation points are checked every 500ms: the cancel file → send session/stop;
        // a steer queue item → interject via session.steer and delete it
        const inTurnWatcher = setInterval(() => {
          // While a pending exists this is left entirely to the pending poller: it consumes the cancel file and
          // answers deny/decline on the human's behalf; this side must not snatch it — once the cancel file is
          // snatched, nobody answers the pending and the turn can only wait out the grace disconnect
          if (existsSync(pendingPath)) return;
          if (!cancelSeen && existsSync(cancelPath)) {
            fireCancelStop();
            removeFileIfExists(cancelPath);
            return;
          }
          const steer = nextSteerFile(queueDir);
          if (!steer) return;
          // Delete the queue file before interjecting, so a crash never delivers twice (at-most-once, decisions D26)
          unlinkSync(steer.file);
          // Checked against the ZCode source / a local probe on 2026-09-21: since 3.12.2 an interjection goes
          // through v4/command's sendText (requestedDelivery:"guide", taking effect at the next tool boundary;
          // without a boundary it queues until after the turn).
          // The interjection text is recorded first either way: once picked up, executor.steer is recorded (with
          // text), and when the ACK comes back executor.steer_accepted is recorded separately (with delivery and
          // status); failures must be visible: the executor.steer_failed event (with text) + state.steerUnavailable,
          // which send --steer uses to reject early; once truly inserted, the marker is cleared.
          // The async wrapper gives a throwing handler somewhere to be caught (RULES §3):
          // the earlier shape of attaching two handlers with then left neither handler's own throw caught, which
          // became an unhandled rejection
          appendEvent(eventsPath, { type: 'executor.steer', at: now(), text: steer.item.text ?? '' });
          void (async () => {
            try {
              const ack = await session.steer(steer.item.text ?? '');
              // State first, event after: by the time executor.steer_accepted is read, state.steerUnavailable is
              // already on disk, closing the observer race window
              writeState({ steerUnavailable: null });
              appendEvent(eventsPath, { type: 'executor.steer_accepted', at: now(), delivery: ack.delivery, status: ack.status });
            } catch (err) {
              process.stderr.write(`runner: steer failed: ${err?.message ?? err}\n`);
              writeState({ steerUnavailable: err?.message ?? String(err) });
              appendEvent(eventsPath, { type: 'executor.steer_failed', at: now(), text: steer.item.text ?? '', reason: err?.message ?? String(err) });
            }
          })().catch((e) => {
            // The persistence inside the catch can itself throw (a cleared directory, a full disk): catch it too,
            // so the runner never crashes over bookkeeping
            process.stderr.write(`runner: the steer failure record could not be written: ${e?.message ?? e}\n`);
          });
        }, STEER_POLL_MS);
        // At turn start, snapshot the workspace evidence file's identity and content fingerprint; at settlement
        // only a file changed relative to this snapshot counts as this turn's output — an old file left by the
        // previous round never passes as this turn's evidence
        const proofBaseline = snapshotProofFile(entry.cwd);
        // A plan session must be in plan mode on EVERY turn: zcode leaves plan mode when a plan is declined or the
        // session unloads, and the resume above does not bring it back (ExitPlanMode then fails with "can only be
        // used while plan mode is active" and the revised plan arrives as plain text). A failed switch fails the
        // turn: a plan session that silently builds is a safety problem. Build sessions never call setMode
        let modeError = null;
        if (sessionModeOf(entry) === 'plan') {
          try {
            await client.request('session/setMode', { sessionId: zcodeSessionId, mode: 'plan' }, { timeoutMs: 20_000 });
          } catch (err) {
            modeError = err?.message ?? String(err);
            process.stderr.write(`runner: could not switch the session to plan mode, the turn is not sent: ${modeError}\n`);
          }
        }
        const turn = modeError
          ? Promise.resolve({
              outcome: 'failed',
              reason: `could not switch the session to plan mode: ${modeError}`,
              lastText: '',
              lastMessageText: null,
              usage: null,
              errorCode: null,
              errorReason: null,
              startedAt: now(),
              endedAt: now(),
            })
          : session.send(prepared.sendText ?? text, { timeoutMs, extraParams: prepared.extraParams, onAccepted: prepared.onAccepted });
        const outcome = await turn
          .finally(() => {
            clearInterval(inTurnWatcher);
            // With the turn over, no pending should remain: close the current gate to abort the undecided and
            // queued pendings and stop an in-flight review() from falling back and writing pending.json, then tear
            // down the pollers and remove the file
            for (const w of turnWatchers.splice(0)) clearInterval(w);
            gate?.close('the turn has ended, closing the pending gate');
            removeFileIfExists(pendingPath);
          });
        if (signaled) {
          ended = 'stop';
          break;
        }
        const lost = item.offpeak && !cancelSeen ? await offpeak.afterTurn({ outcome, item, queueFile }) : null; // dead ticket (SPEC-offpeak C), see afterTurn
        if (lost === 'cancelled' || (lost && existsSync(stopPath))) cancelSeen = true; else if (lost) { writeState({ current: null }); continue; } // a cancel arrived while retaking: wrap up as cancelled
        // A cancelled turn settles as cancelled, but only overrides a non-done outcome:
        // when the turn has already completed normally, however fast cancel arrives it stays done — the fact of
        // completion is not taken away.
        // Underneath it may be resultType=cancelled after the stop took effect (session settlement already says
        // cancelled), or exited after the grace disconnect; to the outside it only says "stopped by cancel", which
        // activates cancelled: 4 in the exit-code table
        const cancelled = cancelSeen && outcome.outcome !== 'done';
        // Settlement wrap-up (all best-effort collection guarded inside try, never allowed to wreck the settlement itself):
        // evidence lands in runs/<id>/proof.json — the workspace file wins, the final reply's executor-proof block is the fallback;
        // the checkpoint is archived into runs/<id>/checkpoint.md — the workspace copy may be overwritten by the
        // next turn or a cleanup, the runs copy is the record;
        // for a timed-out/cancelled turn with something still in the workspace (changes or a checkpoint), a
        // copyable resume command is given
        const persistSecrets = [
          ...secrets,
          ...offpeak.secrets(),
          ...startplan.secrets(),
          config.review?.jev?.apiKey,
        ].filter((s) => typeof s === 'string' && s !== '');
        collectProof({ cwd: entry.cwd, dir, messageText: outcome.lastMessageText ?? outcome.lastText ?? '', secrets: persistSecrets, baseline: proofBaseline });
        const checkpointFile = archiveCheckpoint({ cwd: entry.cwd, dir, secrets: persistSecrets });
        const lastOutcome = cancelled ? 'cancelled' : outcome.outcome;
        let resumeHint = null;
        if (lastOutcome === 'timeout' || lastOutcome === 'cancelled') {
          const archived = checkpointFile ?? (existsSync(path.join(dir, 'checkpoint.md')) ? path.join(dir, 'checkpoint.md') : null);
          resumeHint = resumeHintFor({
            sessionId,
            task,
            checkpointPath: archived,
            hasChanges: worktreeHasChanges(entry.cwd),
          });
        }
        const last = {
          kind: 'last',
          outcome: lastOutcome,
          reason: cancelled ? 'stopped by cancel' : outcome.reason,
          lastText: outcome.lastText,
          lastMessageText: outcome.lastMessageText ?? null, // the final reply verbatim: the snapshot's replyMarkdown source when watch has no reader
          usage: outcome.usage,
          startedAt: outcome.startedAt,
          endedAt: outcome.endedAt,
          text,
          task,
          proofSummary: proofSummaryOf(dir), // this turn's evidence digest (non-null only with evidence)
          resumeHint, // the copyable resume command for a timed-out/cancelled turn (null with no changes and no checkpoint)
        };
        writeJsonAtomic(lastPath, last);
        appendEvent(eventsPath, { type: 'executor.result', at: now(), outcome: last.outcome, reason: last.reason });
        updateSession(home, sessionId, { lastOutcome: last.outcome });
        if (last.outcome === 'exited') {
          // The subprocess is gone: the queue file is kept (attempts already persisted), this runner does not
          // retry at once, redelivery is left to the next runner
          ended = 'exited';
          writeState({ current: null });
          break;
        }
        // Fault-tolerant dequeue (a cancelled turn's queue file may already be gone, and the queue is not taken
        // from again afterwards); an off-peak item dequeues first and settles its ticket second, so being killed
        // mid-settlement never redelivers
        await offpeak.dequeue(queueFile, item);
        writeState({ current: null, phase: cancelSeen ? 'exited' : 'idle' });
        if (existsSync(stopPath) || cancelSeen) {
          ended = 'stop';
          break;
        }
        // A timed-out turn may have aborted the pending gate with the far end's state uncertain, so break out of
        // the inner loop and close the old connection;
        // if the queue still has a next item, the outer loop continues with a new connection and a new gate.
        if (last.outcome === 'timeout') break;
      }

      // After close, glance at the queue once more; non-empty means looping back to reconnect.
      // But no redelivery when ended is exited/stop: exited is left to the next runner, stop means wrapping up.
      // After exited the client may already be dead, and close throwing is a normal wrap-up; catch it so it does not spill
      if (signaled) break;
      try {
        await session.close();
      } catch (err) {
        process.stderr.write(`runner: wrap-up failed: ${err?.message ?? err}\n`);
      }
      sessionRef = null;
      gate = null;
      providerFile.dispose(); // the connection has wrapped up, nobody reads the personal file (with apiKey) anymore (D14); reconnecting in the loop writes a fresh one
      if (signaled || ended !== 'empty' || !nextQueueFile(queueDir)) break;
    }
  } catch (err) {
    if (signaled) return;
    writeState({ phase: 'exited', error: String(err?.message ?? err) });
    throw err; // the lock is removed in the finally: let others in only after the connection has truly wrapped up
  } finally {
    if (signaled) return; // the signal path's subprocess closing, key cleanup, state write and lock release are owned by onSignal
    for (const w of watchers) clearInterval(w);
    if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
    try {
      await sessionRef?.close();
    } catch (err) {
      process.stderr.write(`runner: wrap-up failed: ${err?.message ?? err}\n`);
    }
    try {
      await clientRef?.close();
    } catch (err) {
      process.stderr.write(`runner: closing the connection failed: ${err?.message ?? err}\n`);
    }
    providerFile?.dispose(); // the throw and cancel paths delete it too (D14; the signal path deletes it in onSignal's exit timer); dispose may be called repeatedly
    removeFileIfExists(pendingPath);
    await offpeak.wrapUp(cancelSeen); // an off-peak delivery left unwrapped while its queue item is already gone (cancelled before it could start): settle the ticket, backfill the ending — before the lock is removed
    writeState({ phase: 'exited' });
    releaseLockIfOwned(lockPath); // the lock is removed only while this process still holds it and close has finished
  }
}
