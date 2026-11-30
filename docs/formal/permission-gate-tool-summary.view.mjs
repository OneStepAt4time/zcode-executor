export const title = "Permission Gate and Tool Summary Attribution (ZCE-6)";

export const colors = {
  gateCheck: "blue",
  review: "purple",
  allow: "teal",
  pending: "orange",
  summary: "yellow",
  done: "tan",
};

const GATE_LABEL = {
  Idle: "Gate: Idle (waiting for a permission request)",
  CheckHard: "Gate: CheckHard (mechanical hard-rule check)",
  CheckAllowOnce: "Gate: CheckAllowOnce (validate allow_once)",
  CheckReviewEnabled: "Gate: CheckReviewEnabled (check review availability)",
  JevPreScreen: "Gate: JevPreScreen (Jev pre-screen)",
  ZCodeFast: "Gate: ZCodeFast (Stage 1 fast screen)",
  ZCodeSlow: "Gate: ZCodeSlow (Stage 2 slow review)",
  AutoAllowed: "Gate: AutoAllowed (adjudicated allow)",
  PendingHuman: "Gate: PendingHuman (pending.json written)",
  Resolved: "Gate: Resolved",
};

export const state = (v) => {
  if (v.gatePhase !== "Resolved") {
    if (v.gatePhase === "PendingHuman") {
      if (v.gateStage === "review-failed" || v.gateStage === "gate-error") {
        return `PendingHuman (${v.gateStage} safe fallback -> ask)`;
      }
      return `PendingHuman (${v.gateStage} -> ask)`;
    }
    if (v.gatePhase === "AutoAllowed") {
      return `AutoAllowed (${v.gateStage} -> allow)`;
    }
    return GATE_LABEL[v.gatePhase] ?? v.gatePhase;
  }
  if (v.summaryPhase === "Collecting") {
    if (v.callName?.[1] === "Unset") return "Summary: Collecting (calls left to record)";
    if (v.callName?.[2] === "Unset") return "Summary: Collecting (Read omitted recorded)";
    if ((v.permQueue?.Write ?? 0) === 0) return "Summary: Collecting (Read+Write omitted)";
    return "Summary: Collecting (Write permission.requested received)";
  }
  if (v.summaryPhase === "Backfill1") return "Summary: Backfill Slot 1 (Read consults only the Read queue)";
  if (v.summaryPhase === "Backfill2") return "Summary: Backfill Slot 2 (Write consults the Write queue)";
  return v.callInput?.[2] === "perm_Write"
    ? "Emitted (Read=none, Write=perm_Write)"
    : "Emitted (Read=none, Write=none)";
};

export const group = (v) => {
  if (v.gatePhase !== "Resolved") {
    if (v.gatePhase === "PendingHuman") return "pending";
    if (v.gatePhase === "AutoAllowed") return "allow";
    if (v.gatePhase === "JevPreScreen" || v.gatePhase === "ZCodeFast" || v.gatePhase === "ZCodeSlow") return "review";
    return "gateCheck";
  }
  if (v.summaryPhase === "Emitted") return "done";
  return "summary";
};

const STEP_LABEL = {
  ReceivePermissionRequest: "received interaction/requestPermission",
  HardRuleHit: "hard rule hit -> ask",
  HardRulePass: "hard rules pass",
  GateInternalError: "gate error -> safe fallback to ask",
  NoAllowOnce: "no allow_once -> ask",
  HasAllowOnce: "allow_once present",
  ReviewDisabled: "review unavailable -> ask",
  EnterJevPreScreen: "Jev pre-screen enabled",
  SkipJevToFast: "straight to Stage 1",
  JevPass: "Jev pass -> allow",
  JevFallback: "Jev flag/skip/error -> Stage 1",
  FastPass: "parseFast=pass -> allow",
  FastFlag: "parseFast=flag -> Stage 2",
  FastCompleteError: "Stage 1 error -> review-failed ask",
  SlowAllow: "parseSlow=allow -> allow",
  SlowAsk: "parseSlow=ask -> ask",
  SlowDenyCited: "parseSlow=deny(valid rules) -> map to ask",
  SlowDenyUncited: "parseSlow=deny(no/fake rules) -> downgrade to ask",
  SlowParseAnomaly: "parseSlow malformed/parse failure -> review-failed ask",
  SlowCompleteError: "Stage 2 error -> review-failed ask",
  EmitAutoAllow: "auto-answer allow",
  HumanApprove: "human approve -> allow",
  HumanDeny: "human deny -> deny",
  ScheduleSlot1: "record Read(inputOmitted)",
  ScheduleSlot2: "record Write(inputOmitted)",
  ReceivePermRequest: "received permission.requested for Write",
  StartBackfill: "start same-tool backfill",
  BackfillSlot1: "Read does not borrow Write input (stays none)",
  Done: "done",
};

export const step = (action, from, to) => {
  if (action === "Done") return null;
  if (action === "BackfillSlot2") {
    return to.callInput?.[2] === "perm_Write"
      ? "Write hits the same-queue backfill with perm_Write"
      : "Write has no approval input, stays none";
  }
  return STEP_LABEL[action] ?? action;
};
