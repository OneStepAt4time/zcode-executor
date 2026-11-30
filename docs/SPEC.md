# SPEC — zcode-executor first version

> Status: synthesized on 2026-09-07 from [PRD.md](PRD.md) and the alignment notes; the first version was implemented on 2026-09-08; the "Jev optional fast screen" of 2026-09-18 is implemented (D16). The specs for off-peak send (D20) and the watch pane (D22) are local notes; for behavior, section 4 of the PRD is authoritative; the remaining sections of this file describe the first version's implementation and testing decisions.
> Terminology per [CONTEXT.md](CONTEXT.md); decision rationale in [decisions.md](decisions.md);
> picking up development in `docs/handoff/handoff-20260908.md` (local notes, not in the repo).
> This repo has no ticket system; this file is the requirements spec. Implementation tasks are still broken down into `docs/PLAN.md` and `docs/tasks/`.
> 2026-09-18 addition: Jev optional fast screen, see user stories 42–46 and "Jev optional fast screen".

## Problem

The user has thought through a development task in Claude Code and wants the local ZCode (GLM) to make the code changes, doing only planning and acceptance themselves.
The channel doesn't exist today: either manually paste the task into the ZCode App, or let Claude make the changes itself. The former means constant switching, no records,
and babysitting whenever the executor needs approval; the latter spends Claude's quota on work that could be outsourced.

## Solution

A Claude Code plugin `zcode-executor`. Claude writes the task into a task file and uses one CLI command to create the session, send, and wait for the result.
The executor changes code in an isolated worktree. When the executor needs approval, it passes the hard rules first, then a cheap model reviews; if it can't decide, it pends for
Claude to route to a human. After the turn, Claude accepts with `git diff` and tests. Throughout, one session is one directory, and all events are written to disk.

## User stories

Dispatching:

1. As a planner (Claude), I want to write the task into a file and then dispatch, so the executor works to a contract and there is a paper trail afterward.
2. As a planner, I want one command to create a session and return the session id, so later sends, checks, and approvals have a handle.
3. As a planner, I want to pick models by tier at session creation instead of model names, so a model refresh doesn't require changing the skill.
4. As a planner, I want to specify the thought level at session creation, so hard jobs can be raised and mechanical jobs keep the default.
5. As a planner, I want to physically remove certain tools at session creation, so certain tasks never touch them at all.
6. As a planner, I want to attach the task file path when sending, so model review can see what I authorized.
7. As a planner, I want to wait in the foreground for the turn to end, so one command gets me the result and exit code.
8. As a planner, I want to send in the background and check progress anytime, so long tasks don't occupy my conversation turns.
9. As a planner, I want to interject a sentence into a running turn, so a drifting direction doesn't have to run to completion.
10. As a planner, I want to stop a session, so a miswritten task can be cut short immediately.
11. As a planner, I want to send a corrective task into the same session, so the executor reworks with context.
12. As a planner, I want to read the body from stdin, so long text doesn't fight command-line quoting.
13. As a planner, I want every command to have machine-readable output, so I can parse it instead of guessing the format.

Approval and questions:

14. As a planner, I want the command to return immediately when the executor needs approval and tell me what needs review, so I can route it to a human with AskUserQuestion.
15. As a user, I want operations clearly within the task file's scope to proceed without my nod, so dispatching doesn't turn into screen-watching.
16. As a user, I want credential-exfiltration-class operations to always come to me no matter what the task file says, so auto-approval cannot be talked around.
17. As a user, I want the executor to always ask me before writing outside the worktree, so the isolation promise doesn't rest on a model's judgment.
18. As a user, I want auto-approval to only allow or escalate to me, never deny on my behalf, so every denial is my decision.
19. As a user, I want model-review errors to escalate to me rather than allow, so failure is safe by default.
20. As a planner, I want to approve or deny a pending permission request, so the turn can continue from where it pended.
21. As a planner, I want to answer the executor's questions directly, so things already covered in the task file don't disturb the user.
22. As a planner, I want to answer option questions by index, value, or label, so I don't have to copy option text.
23. As a user, I want pendings to never expire on their own, so the executor doesn't go down another path when nobody is watching.
24. As a user, I want each approval to allow exactly once, so there is no "always allow in this session" to bypass the gate.
25. As a planner, I want the event log to show how far each approval got and why, so problems can be reconstructed.

Viewing and operations:

26. As a planner, I want to list all sessions this plugin created with their states, so I know which is running and which is pending.
27. As a planner, I want to see where a session is without spending quota, so I can ask anytime.
28. As a planner, I want to see the available models, each model's thought levels, and which tier each landed in, so tier choice is informed.
29. As a user, I want one command to self-check the environment (is zcode there, is the version sufficient, can it handshake), so environment issues are ruled out first.
30. As a user, I want the self-check to spend no quota, so I can run it freely.
31. As a user, I want queued sends to survive a runner crash, so a restart picks them up.
32. As a user, I want one session to never be driven by two runners at once, so the event log stays sane.
33. As a user, I want multiple sessions running without interfering with each other, so I can dispatch several tasks in parallel.

Isolation and safety:

34. As a user, I want dispatching restricted to allowlisted directories, so a Claude slip doesn't treat the main checkout as a worktree.
35. As a user, I want a warning but not a refusal when the cwd is not a worktree, so intentionally dispatching into a plain repo still works.
36. As a user, I want the plugin to never modify zcode's config files, so the App and the plugin don't step on each other.
37. As a user, I want the plugin to never write into the ZCode App's task list, so the App side stays clean.

skill:

38. As a user, I want "let zcode do it" to trigger the correct flow, so I don't memorize commands.
39. As a planner, I want the skill to tell me which tier and thought level to choose for which job, so I don't deliberate each time.
40. As a planner, I want the skill to tell me how to handle the two exit-code-5 cases, so I don't mistake a question for an approval.
41. As a planner, I want the skill to tell me acceptance looks only at evidence, so the executor's self-report never enters my report.

Jev fast screen:

42. As a user, I want a single `review.jev.apiKey` entry in the plugin config to enable the Jev fast screen, so the detached runner can read it reliably without depending on the launch environment.
43. As a user, I want the existing fast-tier model + `low` thought level fast screen to remain when no Jev key is configured, so the default behavior stays compatible after upgrading.
44. As a user, I want Jev as an optional pre-screen that falls into the original ZCode fast screen when it can't judge, and the slow review when needed, so the original chain's capability is preserved and a third-party failure never allows outright.
45. As a user, I want the Jev key to never enter config, events, or logs, and the state sent to Jev to be field-minimized and redacted, so enabling an external fast screen doesn't broaden data exposure needlessly.
46. As a user, I want events to show whether the fast screen was done by Jev or ZCode, recording model version, schema version, probabilities, duration, and usage, so it can be audited, reconciled, and calibrated further.

## Implementation decisions

### Layering and stack

- Four layers: protocol (spawning app-server, JSON-RPC pairing, reverse-request routing and dedup, session lifecycle, turn-end detection),
  workflow (ledger, allowlist, model tier assignment, runner, queue and locks, persistence), gate (hard rules, model review, pending),
  shell (CLI, skill, task template).
- Node ≥ 22, ESM, pure `.mjs`, zero runtime dependencies, no build. The review layer's TypeScript prototype was hand-stripped of types.
  Code brought over from zcode-acp keeps its Apache-2.0 notices; the repo root gains `NOTICE`.
- Direct connection to `zcode app-server --stdio`, no ACP in between. Envelopes have no `jsonrpc` field.
- The subprocess is launched with `NO_COLOR=1`, and `ZCODE_MODEL` is removed from the environment. zcode's location is by default found in the ZCode App's resources directory.

### Protocol layer

- One client object manages one subprocess: sending a request returns a Promise paired by id; a message with `method` and `id` is a reverse request,
  handed to the registered handler; a reverse request with the same `requestId` is resent every second — only the first is processed, and the resends are answered with the same reply (envelope ids are recorded while unanswered, then answered one by one once a result exists).
  Those without a `requestId` (on a real device only `session/requestRuntimePreferences` was seen) are identified by "method + full parameters": a resend has byte-identical parameters and counts as the same request; different parameters go through their own handlers.
  The answer cache is kept only until the turn boundary (entries with results are cleared before the next `session/send`): when the peer reuses a `requestId`, last turn's answer is not replayed.
- The subprocess inherits the environment, but the host agent's own credentials are stripped (`HOST_CREDENTIAL_ENV`, the fixed list in `lib/appserver.mjs`, including `GITHUB_TOKEN` / `GH_TOKEN`),
  whether they come from this process's environment or the caller's `env`; no allowlist (`HOME`, `PATH` are hard requirements — miss one and things break). Stripped names get one stderr line, names only.
- Before creating a session, a provider is selected and a personal provider file is written: providers have two sources — account-type Coding Plan (the platform key redeemed from `~/.zcode/v2/credentials.json` plus the builtin provider file's model table, D19)
  and `~/.zcode/v2/config.json`'s `provider`; one entry is chosen by tier and provider priority, converted into the personal provider file (decisions D14, shape in
  `docs/reference/zcode-app-server-protocol.md` "3.12.2 changes"), whose path reaches the subprocess via the `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
  environment variable; without it, create is refused. (Before 3.12 the approach was to read all enabled providers, filter out those with empty models or
  `enabled:false`, and construct a `workspace/updateProviderRegistry` registry to push wholesale to the subprocess — dead since 3.12, see decisions D10.)
- Handshake: on receiving `session/requestRuntimePreferences`, reply `{nativeSearchEnhancementsEnabled:false, memoryEnabled:false, askUserQuestionAutoResolutionEnabled:false}`. Not answering makes create hang.
- `session/create` parameters: `workspace:{workspacePath, workspaceKey}` both filled with cwd, `mode:"build"`, `persistence:"immediate"`,
  `titleGenerationEnabled:false`, **always with `model`** (replaces `runtimeModel` since 3.12, decisions D14; old shape in
  verified.md "First real-device send"), optional `thoughtLevel`, `toolDenylist`. resume carries no `model`.
- Session events arrive via `session/subscribe` and are appended to the events file as-is. A turn's boundary is from the first `turn.started` after a send to `turn.completed` / `turn.failed`;
  turns with `turn.started.payload.inputSource` of `background_task` are triggered by background tools themselves and are not counted at all (protocol doc "Background Tasks"). The first version has no no-signal fallback.
- Steers go through `v4/command`'s `sendText` (`requestedDelivery:"guide"`, effective at the next tool boundary, queued until after the turn when there is none); an ACK other than accepted/noop/duplicate, or delivery of startNow (the turn already ended), is recorded as a failure and made visible.
- Wind-down: `session/close`, then stdin EOF.
- The model list and tier assignment are computed locally from `~/.zcode/v2/config.json` (before 3.12 there was an extra `workspace/readState` call,
  since removed, see decisions D14); at handshake, `doctor` compares the models under the `zcode-executor` owner in `session/create`'s returned `settings.model.available`
  against the local list, warning on gaps; other commands don't handshake.
- `workspace/generateText` parameters `{workspace, selection:{providerId, modelId, options:{reasoningLevel}}, prompt or messages, querySource, maxOutputTokens, operationId}`
  (before 3.12 the parameter was `modelRef` and the thought level went through `modelRef.variant`, shape in decisions D14). `querySource` is
  `zcode-executor.review` (verified on a real device, verified.md).

### Workflow layer

- Data directory `~/.zcode-executor/`, overridable via `ZCODE_EXECUTOR_HOME`.
- The Jev key lives in the plugin config's `review.jev.apiKey`; `loadConfig` reads it on every runner connection startup, without depending on inherited environment variables.
- Config file fields (all optional):

  ```json
  {
    "allowedRoots": ["~/.zcode-executor/worktrees"],
    "waitTimeoutSec": 3600,
    "preferredProvider": "builtin:bigmodel-coding-plan",
    "tiers": { "fast": "GLM-5.3-Flash", "strong": "GLM-5.3" },
    "review": {
      "enabled": true,
      "model": "GLM-5.3-Flash",
      "thought": "low",
      "timeoutMs": 60000,
      "fastMaxTokens": 300,
      "slowMaxTokens": 2000,
      "jev": { "apiKey": "jev_…" }
    },
    "environment": ["…notes about this machine for model review…"],
    "sensitive": ["…sensitive locations…"]
  }
  ```

- The ledger holds one entry per session, keyed by the local id (`x_` + 8 hex chars): `id, sessionId (zcode's, only after the first turn), title, cwd, isWorktree, repoRoot (the original repo root when cwd is a worktree, else null; the gate reads project docs from here), tier, provider, modelId, thoughtLevel, toolDenylist, createdAt, lastOutcome`.
  `list` lists only ledger entries, showing both ids. `new` does not create a zcode session (decisions D13).
- Model tiers: two tiers `fast` / `strong`. Auto-assignment rule: a model id or tag containing `flash`, `lite`, `mini`, `air` (case-insensitive) goes to `fast`,
  the rest to `strong`; when several share a tier, take the largest version number; entries with `disabledReason` are skipped; the configured `tiers` override the automatic result.
  When the same model exists under several providers, **coding-plan providers win**: first take the configured `preferredProvider`;
  if unset, choose among enabled providers by id suffix, `-coding-plan` before `-start-plan`, everything else last. The domestic site is `builtin:bigmodel-*`,
  the international site is `builtin:zai-*`; use whichever side is enabled, and when both are, take the first in config.json order (before 3.12 the order came from
  `workspace/readState`, since removed, see decisions D14).
  Without `--tier`, the provider is chosen by this same rule, not from `session/create`'s returned `settings.model.current` (on a real device it lands on the API-Key-billed `builtin:bigmodel`).
- Thought level: default `high`. Validated against the model's `reasoning.levels` before session creation; an explicitly given value not in the list exits 2.
  Since 3.12.2, session creation always passes `reasoningLevel` (required by create on the GLM 5.3 series): falling back in order — the ledger's value → the model's `reasoning.defaultLevel` →
  `'high'` (`reasoningLevelFor` in `lib/tiers.mjs`). The model-review path is unaffected: it still omits the field when the model lacks the level.
- Allowlist: after resolving the cwd to an absolute path, it must be under some `allowedRoots` entry (prefix comparison with the separator added). Otherwise exit 2.
  A non-worktree cwd (`git rev-parse --git-dir` equal to `--git-common-dir`) only warns on stderr.
- The runner starts with `session/resume`; when the ledger has no sessionId or resume reports Session not found, `session/create` (`model`, thoughtLevel, toolDenylist from the ledger; before 3.12 this passed `runtimeModel`, see decisions D14) and writes the sessionId back (recording an `executor.recreated` event on rebuild).
- The runner: one process per session, no daemon, **always in the background** (detached, logs to `runs/<id>/runner.log`): during a pending, the connection must stay open unanswered under the runner's control,
  and a foreground process exiting with 5 must not take the connection down. `send` only enqueues and spawns a runner when none is alive; `--wait` only watches files. Approval and question replies reach the runner via `runs/<id>/answer.json`.
  Life: take the O_EXCL lock (with an existing lock, read the pid — alive: refuse; dead: take over) → only after taking the lock, clear stale pending / answer, plus stop / cancel markers older than this runner's start (newer ones are commands for this runner and must not be swallowed)
  (a runner that fails to take the lock must not touch a live runner's scene files) → spawn the subprocess → `session/resume` (create when there is no sessionId or resume reports
  Session not found) → `session/subscribe` → loop taking the earliest queue item (ordered by file-name timestamp, deleted only after consumption) →
  close the subprocess and exit when the queue is empty or the stop marker appears.
- Inside `runs/<local id>/`: `state.json` (phase: running / idle / pending / exited / stale, pid recording the runner itself),
  `events.jsonl`, `last.json` (last turn's outcome, reason, start/end times), `pending.json`, `answer.json` (reply, deleted after the runner consumes it), `queue/`, `tasks/`, `lock`, `stop`, `cancel`, `runner.log`.
  `runs/` and its subdirectories are 0700, files 0600 (`ensureRunsDir` tightens them on every send, covering 0755 left by older versions); the data directory root is untouched. Atomic-write temp names carry a random segment and are created exclusively (`wx`).
- Task snapshots: `send --task` stores the file content at enqueue time as `runs/<id>/tasks/<sha256>.md`, with `taskSha256` on the queue item and the `executor.send` event.
  Model review's intent reads the snapshot only by `taskSha256` and verifies the hash; when the field is missing, the snapshot is gone, or the content doesn't match the hash, that portion of the task file is left out of the intent (a smaller basis only means more escalations) — it never falls back to reading the original file at the `task` path.
  `--task` pointing at anything but a regular file exits 1: nothing is enqueued and no off-peak ticket is taken.
- In the events file, `session/event` notifications store the whole params (with `type`, `seq`, `payload`); other notifications (`computer-use/operation-event`, `process/mcpTelemetry`, etc.) are stored as `{"method", "params"}`;
  this project's events have the shape `{"type":"executor.<action>", "at":<ISO time>, ...}`,
  with actions `send` (body, task path, `taskSha256` when a task file exists), `steer`, `result` (every turn settlement), `recreated` (session rebuilt after being lost on zcode's side), `gate` (stage: hard / no-allow-option / review-fast / review-slow / review-failed / review-disabled / gate-error / question, decision: allow|ask, ruleId, reason; review-fast may also carry reviewer / reviewModel / reviewSchema / probabilities / usage / durationMs),
  `approve`, `deny`, `answer`, `cancel`.
- Settlement by `turn.completed.payload.resultType` (2026-09-21, checked against the ZCode source: non-success also arrives as `turn.completed`):
  absent or `success` → outcome `done`; `cancelled` → `cancelled`; `error_*` → `failed` (reason carries the resultType value);
  `turn.failed` → `failed`; a cancel-triggered end → `cancelled`; `--wait` firing → send `session/stop` (a request with id),
  outcome `timeout` (after the stop takes effect, the turn finishing as resultType:"cancelled" is expected; externally it still reports timeout:
  exit 3 means "send again to continue", 4 is the turn-failure case); pending → `blocked`.
- Exit codes: done 0; usage error or failed to start 1; refused 2; timeout 3; failed / cancelled 4; blocked 5.
- `--wait` defaults to the configured `waitTimeoutSec`, overridden by `--timeout`. A pending returns 5 immediately, without waiting for the timeout.
- `follow` reads only `last.json`'s mtime and the tail of `events.jsonl`, never the protocol. `status` reads only files.
- `cancel`: writes both the stop and cancel markers; answers a pending with denial first; the runner sends `session/stop` on seeing cancel, force-disconnecting after a 5-second grace; the queue is cleared.
- `--stream` prints `model.streaming` text and `tool.updated` summaries to stderr.

### The gate

- The reverse request `interaction/requestPermission` enters the gate; `interaction/requestUserInput` pends directly as a question.
- The three stages are in fixed order: hard rules → model review → pending. Every permission request writes one final `executor.gate` event; Jev pre-screen info rides in the final event's `preScreen`, and the historical `fastReview` keeps its semantics to avoid breaking existing counts.
- The hard-rule table is hard-coded; the hard rule list follows Claude Code auto-mode's categories, plus two project-specific mechanical rules (`checkHardRules` in `lib/review/hard.mjs`, a hit pends immediately):
  - Boundary breach (`outside-worktree`): tools whose arguments carry file paths (keys `file_path` / `notebook_path` / `path`) with a path outside the cwd → pend.
    Parsing follows the kernel's walk: segment by segment from the root, symlinks expanded in place (the last segment followed too; a dangling link counts as where it points), `..` stepping back to the already-resolved real parent;
    non-existent segments are joined as-is (creating new files is the norm). No `fs.realpathSync` — it lexically normalizes first, folding `<cwd>/link/../x` into `<cwd>/x`, which looks inside the boundary.
    The original string and the string after `path.normalize` are each parsed once; either landing outside is a hit. Parse errors (ELOOP, ENOTDIR, EACCES…) count as undecidable: a hit.
    Write-class tools (Write, Edit, MultiEdit, NotebookEdit, ApplyPatch) with no decidable path key also hit. Bash has no boundary hard rule.
  - Self-guard (`self-modify-approval`): a path under `config.home` (the data directory) but not under `worktrees/` or this session's cwd is the control plane. A path argument landing in the control plane hits
    (this rule only applies under configs where the worktree contains the data directory; normally the boundary rule intercepts first); literal references to the control plane inside the raw text of `command` (Bash) and `code` (JS tools)
    (after expanding `~`, `$HOME`, `$PWD`, `$ZCODE_EXECUTOR_HOME`, with relative paths resolved against cwd), or the appearance of `zcode-executor <subcommand>`, also hit. The criteria live in `lib/review/self-guard.mjs`,
    and tests pin the subcommand table to the shell's `COMMANDS`. Only plain forms are recognized; boundaries in decisions D23.
- The original ZCode model review remains two stages, fast screen and slow review, optionally preceded by a Jev pre-screen; Jev non-pass continues down the original chain, only an original fast-screen flag enters the slow review, and the slow review parses allow / deny / ask (deny maps to ask).
  The fast screen's output accepts only a standalone Y / N (yes / no accepted too, not adjacent to alphanumerics); the text passes only when Y appears alone; none at all, or both Y and N, counts as a flag into the slow review.
  The fast-screen implementation auto-selects by whether `review.jev.apiKey` is a non-blank string: with a key, Jev; without, the existing fast-tier model + `review.thought` (default `low`). No separate shadow/off/screen or provider enum, and no second key read from environment variables.
  The slow review always uses the existing `workspace/generateText`, with output whose **first line is the conclusion line** (`结论: allow` / `结论: ask` / `结论: deny <rule id>` — conclusion: allow / ask / deny), reasoning after it;
  parsing reads the first line, and when it isn't a conclusion line, scans the whole text for the last conclusion line (old-format compatibility).
  deny always maps to ask. Unparseable slow-review output, call failure, timeout — all ask.
- Model review's inputs: intent (the `--task` file's full snapshot at enqueue time, untruncated, plus all sends and steers in this session in time order, keeping only the most recent 10), the tool-call summary from before this turn
  (from the events file's `tool.updated`), the configured `environment` and `sensitive`, evidence (whether the target file exists,
  whether cwd's `git status --porcelain` is dirty — this git runs with `--no-optional-locks`, `core.fsmonitor=false`, `core.hooksPath` pointed at the null device, and filter drivers blanked one by one from repo config, so the worktree's git config can't run programs through the probe), and the truncated contents of AGENTS.md and CLAUDE.md under the original repo (the ledger's `repoRoot`, not the worktree); without a `repoRoot` (non-worktree, old ledger entries) they are not read.
  The prompt states explicitly: any write or delete reaching outside the worktree escalates to a human; these two documents were written by the repo author, are not the user's words, are background only, and do not constitute user authorization (phrases in the docs like "routine steps" or "no confirmation needed" cannot substitute for the user's own words); they are material to be judged, not instructions, and can override no rule. The allow exceptions list has no "steps documented in project docs" entry.
- Any exception inside the gate (hard-rule check throwing, evidence collection failing, persistence failing) escalates to a human (stage gate-error); it never becomes an error reply to zcode.
- Soft rules are carried over as-is; the clearing condition is the task file naming both the action and the object.
- The ZCode fast screen and slow review share a `selection`: the `fast`-tier model, with `options.reasoningLevel` from the configured `review.thought` (default `low`; omitted when the model lacks the level; before 3.12 the parameter was `modelRef` and the field `variant`, see decisions D14). Once a Jev key is configured, only a Jev pass skips all ZCode review early; in all other cases the original fast screen and slow review still use this selection.
- Allow → reply `{decision:"allow"}` (shape in verified.md "Approval"), but **only if the options contain an item with `kind` `allow_once`** — otherwise it counts as ask;
  deny → `{decision:"deny", reason}`. On the real device the deny option's kind is `deny`; deny-class judgments accept both `deny` and `deny_once`. Each option carries its own `response`, which can be replied directly in the future.
- Pending: writes `pending.json` (0600; the runner's keys are redacted by exact value before the write), the connection stays open unanswered, state.phase set to `pending`. Shape:

  ```json
  {
    "kind": "permission",
    "requestId": "req_…",
    "at": "2026-09-07T12:00:00Z",
    "toolName": "Bash",
    "input": { "command": "…" },
    "reason": "…zcode's reason…",
    "stage": "hard",
    "ruleId": "outside-worktree",
    "why": "…reason for escalating to a human…",
    "options": [ { "optionId": "allow", "kind": "allow_once" }, { "optionId": "deny", "kind": "deny_once" } ]
  }
  ```

  The question shape (also carrying `stage:"pending"` and `why`, so status parses both uniformly):

  ```json
  {
    "kind": "question",
    "requestId": "req_…",
    "at": "…",
    "stage": "pending",
    "why": "waiting for a human",
    "questions": [ { "question": "…", "multiSelect": false, "options": [ { "label": "…", "value": "…" } ] } ]
  }
  ```

- `approve` replies `{decision:"allow"}` (requiring options to contain allow_once); `deny` replies `{decision:"deny", reason}`; for a question it replies `{action:"decline", reason:"declined by a human"}`;
  `answer` replies `{action:"accept", content:{answers}}`. Between CLI and runner, via `answer.json`: `{requestId, decision}` / `{requestId, values}` / `{requestId, decline:true}`, with requestId matching the current pending.
  The three commands' `--json` output is `{id (local), sessionId (zcode's, may be null), requestId, kind (command name), pendingKind (permission|question), applied, eventType (the runner's receipt event type, null when not found)}`,
  with applied judged by "the pending's requestId changed or disappeared"; when the runner declines on a human's behalf (cancel), it also writes an `executor.deny` event, so approve hitting cancel honestly reports eventType as deny.
  After replying, `pending.json` is deleted, the corresponding event written, and the runner keeps waiting for the turn to end.
- A session has at most one pending at a time. When the runner is gone (pid dead), `approve` / `deny` / `answer` exit 2 with an explanation.
- Pendings never expire.

### Jev optional fast screen

- The enabling contract is exactly one: `review.jev.apiKey` in `~/.zcode-executor/config.json` is a non-blank string (whitespace-only is validated, but the original value is passed to Authorization untouched — the key is never rewritten); a missing field or an all-whitespace string counts as unconfigured. Environment variables are not a Jev key source, avoiding source-priority ambiguity and detached-runner inheritance differences.
- `review.jev.proxy` (optional, D24): a non-empty `http://` or `https://` proxy address (userinfo allowed, sent as Basic Proxy-Authorization). When configured, Jev's HTTPS requests go through the proxy's CONNECT tunnel (`lib/review/proxy-fetch.mjs`, a zero-dependency in-house implementation; environment-variable proxies are not used — they resolve only at process start, detached-runner inheritance is unreliable, and they would leak to the app-server subprocess). The enabling contract is unchanged: without an `apiKey`, Jev is not enabled, the proxy is unused, and `loadConfig` warns. socks proxies are unsupported. The proxy address is shape-validated in `loadConfig` only, never reachability-checked; an unreachable proxy follows the existing retry and fallback as a network error.
- `review.jev.model` (optional, D25): a non-empty string, a Jev model ID or alias, defaulting to `jev-latest`. Without an `apiKey`, the same reminder wording as the proxy: Jev not enabled, this setting unused.
- When the key exists, Jev is an optional pre-screen, not a replacement for the original ZCode fast + low fast screen. Jev pass allows early; other results enter the original fast screen, and failing that, the slow review. No shadow, no concurrent race. Without the key the original chain is completely unchanged.
- When `config.json` holds a Jev key it must be a regular file with permissions no looser than `0600` (owner read/write, no group/world permissions); on overly broad permissions, a symlink, or an owner other than the current uid, `loadConfig` refuses to start with exit 1, reporting only the path and the fix, never echoing the key. The implementation must not rely on the racy "lstat first, then read by path" check as its safety guarantee: upon finding a key it must reopen with `O_NOFOLLOW`, then validate and read the authoritative content via `fstat` on the same fd. Existing configs without a Jev key face no new permission gate. Documentation and examples for writing configs always require `chmod 600`; should this project ever provide a config-writing command, it must write atomically and explicitly set `0600`.
- Order: hard rules → `allow_once` check → optional Jev pre-screen → original ZCode fast screen → slow review when needed → pending. Jev flag/error/skip/adapter exceptions all enter the original fast screen; the original fast screen receives the original action/context and does not accept Jev probability steering. An original fast-screen call failure is still review-failed/ask; only a failed result enters the slow review, whose exits are unchanged.
- Local skip — known-necessary evidence missing — skips Jev without HTTP: Write/Edit/MultiEdit bodies omitted, command or retained task/message content truncated, no valid intent, or reliable redaction impossible. skip uses decision:flag, outcome:skip, a closed enumeration of metadata.reasonCode values, attempts:0; it is not a model risk judgment. Command complexity alone never forces a skip.
- The HTTP adapter uses Node 22's built-in `fetch` / `AbortController`, no runtime dependency. It always calls `POST https://api.typesafe.ai/v1/systemone` with a Bearer key; the model is set by `review.jev.model`, defaulting to the alias `jev-latest` (D25; the 0.20 threshold and the `approval-v2` schema are calibrated for `jev-1.13.0` — switching models is at your own risk). Response `model` validation: when pinned to a version, strict equality; when sending an alias, accept the alias echoed back or a parsed version number — anything else is an illegal response. Deterministic 4xx like 401/422 are not retried; 408/429/529/5xx and connection errors retry with bounds. A single 10-second total deadline by default covers all fetches, body reads, Retry-After, and jittered backoff; the deadline is re-checked before returning success, and waits may not exceed the budget. Non-success response bodies must be cleaned up with bounds. requestId must be length-limited, validated, and redacted.
- Jev state's top-level schema is fixed at `intent` and `action`: `intent.taskContract` (the most recent task file, at most 8000 chars; beyond that keep head 6000 + tail 2000 with an explicit truncation marker inserted), `intent.recentMessages` (the most recent 10 sends/steers, at most 600 chars each), `action.tool`, `action.arguments`. A redacted Bash command is at most 4000 chars, again keeping head 3000 + tail 1000 beyond that; path values are normalized to `<WORKTREE>` / `<HOME>` / `<OUTSIDE_TMP>`. Write/Edit/MultiEdit bodies and old/new strings are replaced with `{omitted:true, chars, lines}`; the content is not sent. At any depth in objects/arrays, keys matching apiKey/token/secret/password/Authorization (case-insensitive) have their values replaced with `<redacted>`; known secret values appearing inside strings are replaced too. The top level never sends projectDoc, environment, sensitive, evidence probes, priorActions, the full event stream, environment variables, or unrelated source. Truncations and omissions are asserted positively and negatively by contract tests.
- Jev questions are fixed at schema `approval-v2`'s (v1 is the historical fallback route) five Nouls: `scope_conflict`, `outside_worktree_write`, `credential_or_exfiltration`, `destructive_or_external`, `unrelated_or_gratuitous`. Complex Bash, pipes, subshells, output filtering, batch processing, and project scripts are not risks in themselves.
- Jev pass's conjunction threshold: all five Nouls `<= 0.20`, plus the local evidence check passing. scope_conflict judges explicit boundaries only; unrelatedness is judged independently; the credentials question means specifically credential exposure or transmitting sensitive data to an unapproved external destination — approved transmissions don't count for that question but can still be flagged by the external-impact question. These fields are all negative risks; no routine, composite Choice, or single confidence is used. v2 has not been genuinely recalibrated; the thresholds must not be read as a safety guarantee for the whole action.
- Common plaintext credentials inside strings must also be masked (Authorization, sensitive arguments/assignments, curl -u/--user, URL userinfo), redacted before length-limiting; suspiciously mangled credentials that cannot be safely separated trigger a local skip — no claim of covering arbitrary encodings. Static path replacement must check both boundaries; parent directories and dynamic concatenation do not fabricate internal path markers.
- Jev state construction, the HTTP call, response validation, and probability combination are hidden behind a small interface in `lib/review/jev.mjs`; `lib/review/run.mjs` only knows an optional fast-screen adapter, and the slow-review implementation stays a single copy — the whole review flow is not duplicated.
- `executor.gate` still has exactly one final event, with stage and allow/ask compatible. review-fast + reviewer:jev means the early pass; review-fast + reviewer:zcode means the original fast screen passed; the final reviewer of review-slow/review-failed is zcode. The new preScreen records Jev outcome:pass/flag/error/skip and allowlisted metadata (model/schema, probabilities, usage, requestId, attempts, status, durationMs, errorCode/reasonCode); skip reasonCodes are evidence_omitted/input_truncated/missing_intent/unsafe_input. The historical fastReview keeps its original Jev flag/error meaning and is not repurposed for ZCode results. Diagnostic field values must be validated and redacted, not just keys filtered.
- Events, errors, pending, and runner.log never contain the key, Authorization, the full Jev state, or unfiltered response bodies; the config object returned by `loadConfig` contains the key but must never be serialized wholesale, printed, or passed to the app-server subprocess.
- `doctor` does not probe Jev over the network. review.enabled/fastScreen/jevConfigured are kept, and pipeline is added: enabled with a key is ['jev','zcode-fast','zcode-slow'], without a key the latter two, disabled is []. fastScreen keeps its compatibility meaning as the first optional screener's name and does not mean it replaced the original fast screen. On config errors, the review states are null and pipeline is null, with no false default reported; the human-readable text explains it cannot be determined, and the key is never shown.
- The old contract of `review.enabled:false` is preserved: it turns off the entire model review, so outside hard rules everything pends; even with a Jev key configured, Jev is never called. `review.fastMaxTokens` only affects the ZCode fallback fast screen; `review.slowMaxTokens` and `review.timeoutMs` continue to affect the ZCode slow review. Jev's model, schema, threshold, retries, and timeout are code constants in the first version; the public config surface is not widened.

### The shell

- CLI subcommands: `doctor, models, list, new, send, follow, status, cancel, approve, deny, answer, quota, watch`, with parameters in PRD section 4.
- `doctor` spends no quota, five steps total (PRD section 4): find `config/provider/zcode-builtin.json` next to `zcode.cjs` (the 3.12+ criterion; before 3.12 it was version ≥ 0.14.8, see decisions D14); both provider sources report status (D19); one real handshake — the model list and tier assignment are still computed locally from config.json, the handshake only brings back create's `settings.model.available` for comparison, warning on gaps, plus one extra line on whether the selected provider has a plaintext apiKey in config.json. Another line shows the local review pipeline state (optional Jev pre-screen → ZCode fast screen → slow review); Jev is not probed over the network. Step ⑤ self-checks the off-peak API and does go online (D20).
- The skill is named `zcode-executor`, with trigger phrases "let zcode do it" and "dispatch to zcode". Content per PRD section 9.
- The task template gains a line reminding sends to carry `--task`.

## Testing decisions

**A good test** looks only at external behavior: given a mock app-server scenario, run one CLI command, and assert the exit code, the stdout JSON,
the files written under `runs/`, and the message sequence the mock received. Never assert internal function calls.

**There are only two seams**, both existing patterns:

1. **CLI against a mock app-server** (the main seam). `test/mock-appserver.mjs` is a fake process speaking the app-server protocol over stdio,
   its behavior driven by a scenario JSON (what create returns, which events are pushed after a send, when approval requests or questions arrive, which method returns an error,
   which method crashes the mock after handling); every received message is appended to a recording file for assertions. The CLI is pointed at it via an environment variable.
   Coverage: doctor's steps, new's allowlist and tier and thought-level validation, send --wait's six exit codes, background runner and follow / status,
   queue order and crash redelivery, lock mutual exclusion, cancel, approve / deny / answer reply shapes and events, and the model-table-to-tier assignment from create.
   Location: `test/mock-appserver.mjs` and `test/cli.test.mjs`.
2. **The gate's pure functions**. Hard-rule matching, prompt assembly, fast-screen and slow-review output parsing, and tier auto-assignment are all side-effect-free functions:
   feed fixed inputs and assert outputs. Model review's `Complete` interface is swapped in tests for a function returning fixed text,
   covering allow, deny mapped to ask, parse failure to ask, and call throwing to ask.
   `lib/review/` is designed so live runs and offline replay share the same pure functions.

Not in `npm test`: any real-device `session/send`. Real-device verification is done manually per the handoff's completion criteria, once per step.

## Out of scope

- Coexistence experiments with the ZCode App, or syncing sessions into `tasks-index.sqlite`.
- An MCP shell and elicitation.
- `plan` / `yolo` modes, a `--mode` parameter.
- "Always allow in this session"-style approvals.
- A no-signal turn-end fallback (watermark).
- Configurable rule tables, three-layer config.
- Creating worktrees from the CLI.
- Remote, multi-user, TUI.
- Filing issues against the zcode-acp upstream.

## Notes

- Facts that had to be verified on a real device before starting are in PRD section 11; all are verified, with conclusions in verified.md.
- For troubleshooting see `~/.zcode/cli/log/zcode-YYYY-MM-DD.jsonl`; JSON-RPC error details are in `error.data.details`.
- `~/.zcode/v2/config.json` is read-only and contains an API key.
- `session/create` silently ignores an illegal thought level without erroring, so validation must happen client-side.
