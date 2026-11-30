export const title = "Turn / Runner / Queue Lifecycle (ZCE-6)";

export const colors = {
  setup: "blue",
  active: "teal",
  blocked: "orange",
  steer: "purple",
  closing: "yellow",
  terminal: "tan",
  fault: "pink",
};

const PHASE_LABEL = {
  Idle: "Idle (waiting to seize the lock)",
  ObservedDeadLock: "Dead Lock Observed",
  ReclaimLockHeld: "Reclaim Lock Held (.reclaim)",
  ReclaimUnlinked: "Reclaim Unlinked",
  LockHeld: "Lock Held (worktree lock held)",
  Connected: "Connected (app-server spawned)",
  CheckingAttempts: "CheckingAttempts (checking the bound after bumpAttempts)",
  Running: "Running (turn in progress)",
  Blocked: "Blocked (pending.json pending for a human)",
  SteerQueued: "Steer Queued (guide steer in flight)",
  Cancelling: "Cancelling (session/stop sent)",
  TimedOut: "Timed Out (stop triggered + 5s grace)",
  Reconnecting: "Reconnecting (reconnecting with a new gate after timeout)",
  Cleaning: "Cleaning (finally closes connections / deletes keys / releases the lock)",
  SignalClosing: "Signal Closing (closing the subprocess and removing keys)",
  Settled: "Settled (normal completion, zero residue)",
  Cancelled: "Cancelled (cancelled settlement, zero residue)",
  TimeoutSettled: "Timeout Settled (timeout settlement, zero residue)",
  Exited: "Exited (subprocess exited abnormally, queue kept for redelivery)",
  Failed: "Failed (failure exit, zero residue)",
};

export const state = (v) => {
  const phase = v.rPhase?.R1 ?? "Idle";
  if (phase === "Connected") {
    return v.queueItems > 0 ? "Connected (queue waiting to send)" : "Connected (queue empty)";
  }
  return PHASE_LABEL[phase] ?? phase;
};

export const group = (v) => {
  const phase = v.rPhase?.R1 ?? "Idle";
  if (phase === "Idle" || phase === "ObservedDeadLock" || phase === "ReclaimLockHeld" || phase === "ReclaimUnlinked" || phase === "LockHeld") return "setup";
  if (phase === "Connected" || phase === "CheckingAttempts" || phase === "Running") return "active";
  if (phase === "Blocked") return "blocked";
  if (phase === "SteerQueued") return "steer";
  if (phase === "Cancelling" || phase === "TimedOut" || phase === "Reconnecting" || phase === "Cleaning" || phase === "SignalClosing") return "closing";
  if (phase === "Exited" || phase === "Failed") return "fault";
  return "terminal";
};

const STEP_LABEL = {
  TryAcquireLockSuccess: "tryLinkLock acquired the lock",
  TryAcquireLockContendedLive: "exited on a live-lock conflict",
  ObserveDeadLock: "livePidOf judged the lock dead",
  AcquireReclaimLock: "seized the .reclaim lock",
  AcquireReclaimContended: "exited, .reclaim contended",
  ReverifyLiveAndAbort: "re-check found a live lock, exited",
  ReverifyDead: "re-check confirmed the lock dead",
  UnlinkDeadLock: "removed the dead lock",
  ReacquireAfterUnlinkSuccess: "atomic re-acquire succeeded, released .reclaim",
  ReacquireAfterUnlinkLost: "lost the re-acquire, released .reclaim and exited",
  SpawnAndAttach: "wrote the temp key file and spawned + attached",
  SpawnOrAttachFail: "spawn/attach failure entered finally",
  TakeQueueItem: "nextQueueFile + bumpAttempts",
  StartTurn: "attempts <= MAX_ATTEMPTS, send initiated",
  DropMaxAttempts: "attempts > MAX_ATTEMPTS, dropped",
  QueueEmptyFinish: "queue empty, winding down",
  EnterBlocked: "pending.json written, pending",
  BlockedOnWedgedGate: "gate pending chain wedged",
  AnswerBlocked: "consumed answer.json, execution resumed",
  LateReviewFallbackBlockedByClose: "closed gate intercepted the in-flight review fallback",
  SendSteer: "inTurnWatcher sends the guide steer",
  DrainSteer: "turn.steerDrained took effect",
  SteerStartNowFail: "startNow misfired a turn, v4 stop sent",
  TriggerCancel: "saw cancel, sent session/stop",
  CancelSettleCancelled: "cancel took effect or grace expired, settled cancelled",
  CancelSettleRacedDone: "cancel raced with completion, kept done",
  TurnCompleteSuccess: "turn.completed(success), dequeued",
  TurnTimeout: "turn timeout sends session/stop",
  SettleTimeout: "gate.close() settles timeout",
  CloseForReconnect: "closed the old connection, opened a new gate",
  ChildCrash: "subprocess exited, queue kept for redelivery",
  FinallyCleanup: "close + dispose + unlock",
  ReceiveSignal: "received SIGTERM/SIGINT",
  SignalCleanupExit: "closed the subprocess first, then removed keys and released the lock",
  Done: "stays in the terminal state",
};

export const step = (action, from, to) => {
  if (action === "Done" || action === "LateReviewFallbackBlockedByClose") return null;
  if (action === "TriggerCancel") {
    const f = from.rPhase?.R1;
    if (f === "SteerQueued") return "cancel during steerQueued";
    if (f === "Blocked") return "cancel while pending answers deny/decline on the runner's behalf";
    return "cancel while running sends session/stop";
  }
  if (action === "FinallyCleanup") {
    return `close + dispose + unlock -> ${to.rPhase?.R1 ?? "Terminal"}`;
  }
  return STEP_LABEL[action] ?? action;
};
