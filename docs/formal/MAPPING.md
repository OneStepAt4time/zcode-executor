# ZCE-6 formal model ↔ code implementation mapping (TurnRunnerQueue & PermissionGateToolSummary)

> **Sync baseline**: `main@0677b96` + **F1–F4 source fixes closed out (including the R1 concurrency hardening)**
> **Fix notes** (all four source defects F1–F4 exposed by ZCE-6 are fixed; the original 4 finding configs have all flipped green to `exit 0`):
> - **F1 fix** ([lib/runs.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/runs.mjs), [lib/run.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/run.mjs)): added `acquireSessionLock` and `releaseLockIfOwned`; reclaiming a stale lock is serialized through an atomic `.reclaim` mutex in the same directory before re-checking liveness and cleaning up; `ENOENT` is distinguished from a dead `.reclaim` (only reclaimed after `RECLAIM_STALE_MS = 5000ms`) and `.reclaim` ownership is re-verified inside the `try`; `tryLinkLock` never deletes another owner's lock.
> - **F2 fix** ([lib/run.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/run.mjs)): `onSignal` owns teardown exclusively (the main `finally` defers with `if (signaled) return;` on its first line, and every queue-continue/dequeue loop checks `signaled` and exits early); after waiting for in-flight `spawnPromise` to settle and flushing `session/stop`, it calls `await clientRef?.close({ timeoutMs: 1500 })` to close the detached subprocess group, and only then `dispose()`es the temp key file, deletes `pending.json`, calls `offpeak.wrapUp(true)`, `releaseLockIfOwned(lockPath)`, and `process.exit(0)`.
> - **F3 fix** ([lib/tool-summary.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/tool-summary.mjs)): `parseTurn` backfill consumes the same-named `requestedByTool` queue only for entries with a non-empty `call.toolName`; the unnamed cross-tool borrowing fallback at `:238` was removed.
> - **F4 fix** ([lib/pending.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/pending.mjs), [lib/gate.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/gate.mjs), [lib/run.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/run.mjs)): `createPendingGate` gained an irreversible `close()` (`PENDING_ABORTED` propagates through the `catch` of `gate.mjs`'s `permission`/`question`); it rejects the current pending, later `tail` queue items, and late in-flight `review()` fallbacks after a timeout; `session.send().finally()` calls `gate?.close()`, `last.outcome === 'timeout'` breaks out of the inner queue loop to close the old connection, and when the queue is non-empty the outer loop continues with a new connection and a new gate.
>
> **Files covered**:
> - Subsystem 1: [lib/run.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/run.mjs), [lib/session.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/session.mjs), [lib/queue.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/queue.mjs) (and the related primitives [lib/runs.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/runs.mjs), [lib/providers.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/providers.mjs), [lib/appserver.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/appserver.mjs))
> - Subsystem 2: [lib/gate.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/gate.mjs), [lib/tool-summary.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/tool-summary.mjs) (and the related adjudication/pending modules [lib/review/run.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/review/run.mjs), [lib/review/parse.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/review/parse.mjs), [lib/review/hard.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/review/hard.mjs), [lib/pending.mjs](file:///Volumes/MacData/projects/zcode-executor/lib/pending.mjs))
> **Verification tooling**: TLC v2.19 (`/opt/homebrew/bin/tlc`) + `$pstack-statechart` (`/statechart` built into the `pstack` plugin). If any of the files above changes later, re-verify and update this mapping's sync baseline following the `/maintain-formal-verification-skill` process.

---

## 1. One-shot reproduction commands

```sh
# 1. Subsystem 1 (full concurrency mutual exclusion, retry bound, and terminal cleanup, 0 counterexamples)
tlc -workers 1 -metadir /tmp/zce6-meta-trq -config docs/formal/TurnRunnerQueue.cfg docs/formal/TurnRunnerQueue.tla

# 2. Subsystem 2 (full interleaving adjudication safety and same-name backfill, 0 counterexamples)
tlc -workers 1 -metadir /tmp/zce6-meta-pg -config docs/formal/PermissionGateToolSummary.cfg docs/formal/PermissionGateToolSummary.tla

# 3. Regression after the F1–F4 fixes (all pass with 0 counterexamples, exit 0)
tlc -workers 1 -metadir /tmp/zce6-meta-f1 -config docs/formal/TurnRunnerQueue-finding-stale-lock.cfg docs/formal/TurnRunnerQueue.tla
tlc -workers 1 -metadir /tmp/zce6-meta-f2 -config docs/formal/TurnRunnerQueue-finding-signal.cfg docs/formal/TurnRunnerQueue.tla
tlc -workers 1 -metadir /tmp/zce6-meta-f3 -config docs/formal/PermissionGateToolSummary-finding-unnamed-steal.cfg docs/formal/PermissionGateToolSummary.tla
tlc -workers 1 -metadir /tmp/zce6-meta-f4 -config docs/formal/TurnRunnerQueue-finding-timeout-wedge.cfg docs/formal/TurnRunnerQueue.tla

# 4. Re-render the two Mermaid state diagrams (requires a fresh empty output directory; generated by /statechart)
TLA2TOOLS=/opt/homebrew/share/tla/tla2tools.jar JAVA=/opt/homebrew/opt/openjdk@17/bin/java \
  /Volumes/MacData/Users/kyomio/.gemini/config/plugins/pstack/skills/statechart/scripts/statechart \
  docs/formal/TurnRunnerQueue.tla --config docs/formal/TurnRunnerQueue-chart.cfg \
  --view docs/formal/turn-runner-queue.view.mjs --out /tmp/zce6-chart-trq

TLA2TOOLS=/opt/homebrew/share/tla/tla2tools.jar JAVA=/opt/homebrew/opt/openjdk@17/bin/java \
  /Volumes/MacData/Users/kyomio/.gemini/config/plugins/pstack/skills/statechart/scripts/statechart \
  docs/formal/PermissionGateToolSummary.tla --config docs/formal/PermissionGateToolSummary-chart.cfg \
  --view docs/formal/permission-gate-tool-summary.view.mjs --out /tmp/zce6-chart-pg
```

---

## 2. TLC model-checking results at a glance (8/8 all green)

| Model and config | Bounds and parameters | States (Distinct / Generated) | Depth | Result |
|---|---|---:|---:|---|
| `TurnRunnerQueue.cfg` | `Runners={"R1","R2","R3"}`, `MaxAttempts=2`, `MaxQueue=1`, `AllowStaleLock=FALSE`, `AllowSignal=FALSE` | `11,453` / `20,852` | `23` | **exit 0 (0 counterexamples)** |
| `TurnRunnerQueue-chart.cfg` | `Runners={"R1"}`, `MaxAttempts=2`, `MaxQueue=1` (for `/statechart` rendering) | `69` / `123` | `10` | **exit 0 (0 counterexamples), 16 states / 28 edges** |
| `TurnRunnerQueue-finding-stale-lock.cfg` | `AllowStaleLock=TRUE` (includes a dead `.reclaim` initial state and freshness protection) | `4,969` / `9,209` | `18` | **exit 0 (0 counterexamples after the F1 fix)** |
| `TurnRunnerQueue-finding-signal.cfg` | `AllowSignal=TRUE` (covers `LockHeld` including the spawn window through execution) | `91` / `170` | `10` | **exit 0 (0 counterexamples after the F2 fix)** |
| `TurnRunnerQueue-finding-timeout-wedge.cfg` | `Runners={"R1"}`, `MaxQueue=2` (F4 `gate.close()` + reconnect with a new gate after timeout) | `163` / `309` | `15` | **exit 0 (0 counterexamples after the F4 fix)** |
| `PermissionGateToolSummary.cfg` | `AllowUnnamedOmitted=FALSE`, `ChartCompact=FALSE` (full interleaving) | `93,438` / `257,307` | `18` | **exit 0 (0 counterexamples)** |
| `PermissionGateToolSummary-chart.cfg` | `AllowUnnamedOmitted=FALSE`, `ChartCompact=TRUE` (for `/statechart` rendering) | `319` / `390` | `15` | **exit 0 (0 counterexamples), 23 states / 38 edges** |
| `PermissionGateToolSummary-finding-unnamed-steal.cfg` | `AllowUnnamedOmitted=TRUE` (F3 strictly restricts a named tool to consuming its own queue) | `134,386` / `362,059` | `18` | **exit 0 (0 counterexamples after the F3 fix)** |

---

## 3. `TurnRunnerQueue.tla` ↔ code implementation, item by item

Rendered state diagram: [turn-runner-queue.mmd](file:///Volumes/MacData/projects/zcode-executor/docs/formal/turn-runner-queue.mmd) (report: [turn-runner-queue-statechart-report.md](file:///Volumes/MacData/projects/zcode-executor/docs/formal/turn-runner-queue-statechart-report.md))

| TLA+ action | Implementation location (`file:line`) | Semantic mapping and abstraction notes |
|---|---|---|
| `TryAcquireLockSuccess` | `lib/run.mjs:163,171`; `lib/runs.mjs:224-243,254` (`tryLinkLock` / `acquireSessionLock`) | After `linkSync` wins the lock atomically, read back and verify `pid === process.pid`, and clear stale `pending.json`/`answer.json`. |
| `TryAcquireLockContendedLive` | `lib/runs.mjs:100-110,255-258` (`livePidOfLockFile`) | `livePidOfLockFile` throws `ExecutorError(..., 2)` immediately on a live process, without touching the lock or the scene files. |
| `ObserveDeadLock` / `AcquireReclaimLock` / `AcquireReclaimContended` / `ReverifyLiveAndAbort` / `ReverifyDead` / `UnlinkDeadLock` / `ReacquireAfterUnlink*` | `lib/runs.mjs:254-309` (`acquireSessionLock`) | **F1 fix**: first seize the `.reclaim` mutex (`ENOENT` → retry without deleting; a freshly dead `.reclaim` within the `5s` handover window refuses takeover; only an expired dead `.reclaim` is cleaned up and retaken); after entering `try`, re-verify `.reclaim` ownership first, then `ReverifyDead` (`livePidOfLockFile`), and only after confirming it is not a live lock `UnlinkDeadLock` (`removeFileIfExists`), preserving the fast path `TryAcquireLockSuccess` for the interleaving window where the lock is seized between the two steps. |
| `SpawnAndAttach` / `SpawnOrAttachFail` | `lib/run.mjs:242-265,361-390`; `lib/providers.mjs:183-192`; `lib/appserver.mjs:415-445` | First `writePersonalProviderFile` writes a `0600` temp file (`providerKeyFile=TRUE`), then `spawnPromise` calls `AppServerClient.spawn` + `attachSession`. Covers both paths into `finally`: `spawn` failure and `attachSession`/`session/create` throwing after `spawn`. |
| `TakeQueueItem` / `StartTurn` / `DropMaxAttempts` / `QueueEmptyFinish` | `lib/run.mjs:394-421,466,558`; `lib/queue.mjs:13,48-61` | Take the queue head first and persist the increment with `bumpAttempts` (`CheckingAttempts`), then check `attempts > MAX_ATTEMPTS` (`2`): over the limit, dequeue and drop directly, returning to `Connected` to keep looping; when the queue is empty and `ended='empty'`, exit the outer loop into `finally`. |
| `EnterBlocked` / `AnswerBlocked` / `LateReviewFallbackBlockedByClose` | `lib/run.mjs:280-346`; `lib/pending.mjs:120-256`; `lib/gate.mjs:157-244` | `onPending` writes `pending.json` and starts `ANSWER_POLL_MS` (300ms) polling; `gate.close()` sets the irreversible `closed` state (`gateClosed=TRUE`), so tail-queued pendings and late in-flight `review()` fallbacks after a timeout are all rejected with `PENDING_ABORTED` and never write `pending.json` again. |
| `SendSteer` / `DrainSteer` / `SteerStartNowFail` | `lib/run.mjs:425-462`; `lib/session.mjs:256-282` | `inTurnWatcher` confirms there is no `pending.json` and no `cancel`, then takes `nextSteerFile` and calls `session.steer`; the normal path takes effect at a tool boundary via `turn.steerDrained`; racing into a turn that just ended (`delivery='startNow'`) sends a `v4 stop` and records a `steerUnavailable` error without killing `session.send`. |
| `TriggerCancel` | `lib/run.mjs:180-203,288-309,429-433` | Triggerable from `Running`/`Blocked`/`SteerQueued`: set `cancelSeen=TRUE`, send `session/stop`, and start the `CANCEL_GRACE_MS` hard-cut timer; if in `Blocked`, the pending poll auto-answers `deny`/`decline` on the runner's behalf and clears `pending.json`. |
| `CancelSettleCancelled` / `CancelSettleRacedDone` | `lib/run.mjs:487,500,535-540` | `cancelled = cancelSeen && outcome.outcome !== 'done'`: if it did not finish normally before the stop, settle explicitly as `cancelled`; if `done` was obtained first, keep the completed fact and exit the loop with `cancelSeen`. |
| `TurnCompleteSuccess` / `TurnTimeout` / `SettleTimeout` / `CloseForReconnect` / `ChildCrash` | `lib/session.mjs:58-79,201-246`; `lib/run.mjs:466-558`; `lib/pending.mjs:233-246`; `lib/gate.mjs:144,197,238` | **F4 fix**: `session.send().finally()` calls `gate?.close()`; after `timeout`, `lib/run.mjs:543` breaks out of the inner loop into `CloseForReconnect`, closing the old connection and gate, and reconnects via `SpawnAndAttach` when the queue still has a next item. |
| `FinallyCleanup` | `lib/run.mjs:564-583`; `lib/session.mjs:294-300`; `lib/appserver.mjs:570-599` | The first line `if (signaled) return;` yields to the signal handler; on the non-signal path it closes `sessionRef`/`clientRef` in order, `providerFile.dispose()`, clears `pending.json`, and calls `releaseLockIfOwned(lockPath)` to reach the terminal state. |
| `ReceiveSignal` / `SignalCleanupExit` | `lib/run.mjs:104-156,242-258,395,477,549,561,565` | **F2 fix**: covers the whole window from `LockHeld` (including in-flight `spawnPromise`) through running/pending/reconnect; `onSignal` owns cleanup exclusively and blocks later queue consumption, dequeuing, and the main `finally` racing ahead to release the lock. |

---

## 4. `PermissionGateToolSummary.tla` ↔ code implementation, item by item

Rendered state diagram: [permission-gate-tool-summary.mmd](file:///Volumes/MacData/projects/zcode-executor/docs/formal/permission-gate-tool-summary.mmd) (report: [permission-gate-tool-summary-statechart-report.md](file:///Volumes/MacData/projects/zcode-executor/docs/formal/permission-gate-tool-summary-statechart-report.md))

| TLA+ action | Implementation location (`file:line`) | Semantic mapping and abstraction notes |
|---|---|---|
| `ReceivePermissionRequest` | `lib/gate.mjs:138-156` | The gate's `permission(params)` entry, wrapped entirely in `try/catch` (only `PENDING_ABORTED` propagates), and carrying the `hasAllowOnce \in BOOLEAN` property from the moment the request enters. |
| `HardRuleHit` / `HardRulePass` | `lib/gate.mjs:162-167`; `lib/review/hard.mjs:39-113` | Hitting `outside-worktree` or `self-modify-approval` records the event and writes `pending.json` to escalate to a human (`stage='hard'`) directly, never entering model review; if the original request carried `allow_once`, a human `approve` can still allow it. |
| `GateInternalError` | `lib/gate.mjs:143-155` | A non-`PENDING_ABORTED` exception is caught by the top-level `catch`, written as `stage='gate-error'`, and pended to a human (fail-safe by default). |
| `NoAllowOnce` / `HasAllowOnce` | `lib/gate.mjs:169-173`; `lib/pending.mjs:31-40` | Checks whether the request's own `options` contain `kind === 'allow_once'` (ignoring `allow_always`); if missing, pend with `stage='no-allow-option'`. |
| `ReviewDisabled` / `EnterJevPreScreen` / `SkipJevToFast` | `lib/gate.mjs:175-179`; `lib/review/run.mjs:71-86` | Without `complete`, escalate to a human immediately as `review-disabled`; with `fastScreen`, run Jev first, and only `pass` allows early — everything else falls back to ZCode's two-stage review. |
| `FastPass` / `FastFlag` / `FastCompleteError` | `lib/review/run.mjs:89-108`; `lib/review/parse.mjs:19-25` | `parseFast` returns `'pass'` only for a `Y/YES` that is unique and standalone in the full text; exceptions/timeouts pend as `review-failed`. |
| `SlowAllow` / `SlowAsk` / `SlowDenyCited` / `SlowDenyUncited` / `SlowParseAnomaly` / `SlowCompleteError` | `lib/review/run.mjs:111-151`; `lib/review/parse.mjs:105-214`; `lib/gate.mjs:207-227` | `SlowDenyCited` is force-mapped to `decision: 'ask'` at `review/run.mjs:140-141`; `SlowDenyUncited` is downgraded to `'ask'` at `parse.mjs:107-113` and `review/run.mjs:133-139`; `parseSlow === undefined` (malformed / quoted block / fenced block / truncated) or a call that throws lands in `review-failed` + `'ask'`. |
| `EmitAutoAllow` / `HumanApprove` / `HumanDeny` | `lib/gate.mjs:207-212`; `lib/pending.mjs:43-55,208-225` | Only the `gate` auto-answers `allow`; `deny` can only be produced by a human triggering `permissionResponse(pending, 'deny')`. |
| `ScheduleSlot1` / `ScheduleSlot2` / `ReceiveStreamOrInlineInput` / `ReceivePermRequest` | `lib/tool-summary.mjs:190-232` | Collects call records for the two slots: the `model.streaming` `tool_call` is the authoritative parameter source (even when `tool.updated` carries `inputOmitted: true`, `stream` can overwrite it), followed by the old-shaped inline `input`; `permission.requested` enters the `requestedByTool` queue by `toolName`. |
| `BackfillSlot1` / `BackfillSlot2` | `lib/tool-summary.mjs:233-240` | **Strict same-name attribution after the F3 fix**: only entries with a non-empty `call.toolName` are backfilled via `requestedByTool.get(call.toolName)`; unnamed calls no longer borrow input from any named queue. |

---

## 5. Mutation testing and reverse-fix falsification loop (15/15)

All mutations were executed in a temp directory (the repository's official specs are untouched); each one triggers a counterexample of the corresponding invariant and exits `12`:

| Mutation | Injected defect (corresponding source-level failure scenario) | Invariant violated | TLC result |
|---|---|---|---|
| **Mut1** | `TryAcquireLockSuccess` loses the `lockOwner = "none"` mutual-exclusion guard | `InvMutexSingleLockHolder` | **exit 12** (depth 3, 5 states) |
| **Mut2** | `FinallyCleanup` omits releasing `lockOwner` / `rLockHeld` | `InvTerminalReleasesLock` | **exit 12** (depth 4, 28 states) |
| **Mut3** | `FinallyCleanup` omits closing `childAlive` (misses `clientRef.close()`) | `InvTerminalZeroOrphans` | **exit 12** (depth 4, 29 states) |
| **Mut4** | `FinallyCleanup` omits cleaning up `providerKeyFile` (misses `providerFile.dispose()`) | `InvTerminalZeroTempKeyFiles` | **exit 12** (depth 4, 28 states) |
| **Mut5** | `CancelSettleCancelled` mis-settles the cancel-grace exit as `exited` | `InvSteerCancelExplicitSettlement` | **exit 12** (depth 9, 470 states) |
| **Mut6** | `StartTurn` relaxed to `attempts <= MaxAttempts + 1` (off-by-one) | `InvQueueAttemptBound` | **exit 12** (depth 17, 6,949 states) |
| **MutG1** | `SlowDenyCited` answers `deny` externally instead of mapping to `ask` | `InvGateNeverAutoDenies` | **exit 12** (depth 7, 4,373 states) |
| **MutG2** | `SlowParseAnomaly` mis-allows on a parse anomaly | `InvParseAnomalySafeAsk` | **exit 12** (depth 7, 4,374 states) |
| **MutG3** | `HardRuleHit` still takes the `allow` path after hitting a hard rule | `InvHardRuleAndAllowOnceGuard` | **exit 12** (depth 3, 8 states) |
| **MutT1** | `BackfillSlot` lets `Read` borrow `permQueue["Write"]` when absent | `InvSameToolAttribution` | **exit 12** (depth 6, 2,321 states) |
| **RevF1** | Reverting F1: drop the `.reclaim` mutex and the in-`try` ownership re-check | `InvMutexSingleLockHolder` | **exit 12** (depth 11, 2,091 states) |
| **RevF2** | Reverting F2: `SignalCleanupExit` misses closing `childAlive` | `InvTerminalZeroOrphans` | **exit 12** (depth 5, 13 states) |
| **RevF3** | Reverting F3: restore `callName = "None"` borrowing `permQueue["Read"]` | `InvNoUnnamedSteal` | **exit 12** (depth 6, 4,180 states) |
| **RevF4** | Reverting F4: `SettleTimeout` misses `gate.close()` and returns to `Connected` | `InvNoWedgedGate` | **exit 12** (depth 11, 94 states) |
| **RevF4b** | Reverting F4: `LateReviewFallbackBlockedByClose` writes `pending.json` after `gateClosed` | `InvNoWedgedGate` | **exit 12** (depth 7, 26 states) |

---

## 6. Out-of-scope statement

1. **Off-peak send / Start Plan queueing and ticket protocol** (`lib/offpeak-*.mjs`, `lib/startplan-*.mjs`): covered by integration tests; not included in these two TLA+ specs.
2. **Jev HTTP backoff retries, redaction regexes, and local proxy tunnel details** (`lib/review/jev.mjs`, `lib/review/proxy-fetch.mjs`): the spec abstracts Jev as "`pass` short-circuits to allow; everything else (`flag`/`skip`/`error`/throwing) safely falls back to Stage 1".
3. **Half-written atomic file writes and disk-full/permission errors** (`writeJsonAtomic`, `appendEvent`): the spec assumes the atomic file primitives work as specified.
4. **Cross-`sessionId` concurrency of multiple sessions and races when `cancel.mjs` deletes a queue independently**: `TurnRunnerQueue` focuses on a single session's worktree lock and the lifecycle of its runner/queue items.
5. **`tool-summary` text truncation on non-`inputOmitted` paths, Bash `perf` success/failure judgment, and Markdown tail truncation** (`toolSummary` / `replyLines` / `markdownTail`): pure text formatting logic, with no state-machine cross-tool attribution races involved.
