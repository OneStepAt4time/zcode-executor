# zcode-executor

Claude acts as the foreman: it hands well-defined development tasks to the local ZCode executor and accepts the results based on objective evidence.
This file only fixes terminology, not implementation; implementation decisions live in decisions.md and SPEC.md.

## Language

### Dispatching

**Session**:
A conversation on the ZCode side, identified by its `sess_` id. This project registers each session in the ledger under a local dispatch id (prefixed `x_`); the command line only uses the local id.
ZCode's `sess_` only exists after the first turn.
_Avoid_: run, task instance, job

**Local dispatch id (local id)**:
The key the ledger assigns to each session: `x_` plus 8 hex characters. The `<id>` in every command is this id; ZCode's `sess_` is only shown side by side in `list` and `--json`, for reconciliation.
_Avoid_: run id, task id

**Task file**:
The contract file Claude writes for the executor, stating the goal, which files to change, acceptance criteria, and no-go zones.
_Avoid_: prompt, message

**Task snapshot**:
The content of the task file at the moment it is enqueued for delivery, stored in the data directory (`runs/<id>/tasks/`). Model review reads only this snapshot, never the working copy in the worktree, which the executor is free to modify.
_Avoid_: task-file backup, cache (a "session snapshot" is the session state pushed by `watch` — a different thing)

**Send**:
Delivering a message to a session to trigger a turn. The message is just a doorbell; the content lives in the task file.
_Avoid_: submit, prompt

**Turn**:
The whole stretch of work the executor does from receiving one send until it stops.
_Avoid_: round, prompt, run

**Acceptance**:
Claude judges whether the task is done by looking at `git diff` and test results. The executor's self-report is not evidence.
_Avoid_: confirmation, review

**Off-peak send**:
A send whose turn waits for the server to release off-peak capacity before it starts. It uses the free off-peak quota of a Coding Plan subscription and does not consume plan quota.
Session, turn, and acceptance keep their meanings; only the start time is decided by the server.
_Avoid_: off-peak task (refers only to the same-named feature in the ZCode App), off-peak session (sessions have no type; off-peak is a property of a send), peak-shaving task

**Ticket**:
The credential an off-peak send uses to queue on the server; a single send may go through several tickets in sequence. Taking a ticket means entering the queue; once a ticket is ready, the run must start within a few minutes, and after starting there is a maximum runtime;
when it finishes, the ticket must be settled.
_Avoid_: token, queue entry, queue item

**Start-plan send**:
A send whose model requests for that turn are routed through the Start Plan subscription quota. It starts immediately like a normal send: no ticket, no waiting, no settlement.
Session, turn, and acceptance keep their meanings.
_Avoid_: start-plan task, Start Plan session (sessions have no type; start plan is a property of a send)

**Worktree**:
The git worktree the executor works in, isolated from the main checkout. Created by Claude; this project only records it.

### Approval

**Permission request**:
The "may I?" the executor sends before performing an operation.
_Avoid_: permission popup, permission prompt

**Question**:
A question the executor asks back, which wants an answer rather than an allow or deny.
_Avoid_: user input

**Gate**:
The entire flow that handles a permission request: hard rules → model review → pending.
_Avoid_: approver, filter

**Hard rule**:
A rule nobody can override; when it matches, the request goes straight to a human and never enters model review.
_Avoid_: blacklist, rigid rule

**Control plane**:
The part of this tool's data directory the executor must not touch: pendings and replies, the ledger, config, events, task snapshots — that is, the data directory minus the default worktree root `worktrees/` and this session's own worktree.
If an executor operation targets it, or invokes this tool's CLI, it hits the self-guard hard rule.
_Avoid_: state directory, internal directory

**Model review**:
A model judges layer by layer whether a permission request should be allowed or escalated to a human. It may include a pre-screen, a fast screen, and a slow review; the outcome is only ever allow or escalate, never deny.
_Avoid_: verdict, judge, auto-approval

**Pre-screen**:
An optional Jev judgment before the fast screen. When the evidence is sufficient and it passes, the request is allowed early; everything else continues into the normal fast screen, which it does not replace.
_Avoid_: fast-screen replacement, shadow

**Local skip**:
Known before sending that the evidence needed for the judgment is insufficient or cannot be reliably redacted, so Jev is not requested and the normal fast screen continues; it is not a model decision that the request is risky.
_Avoid_: flag, model denial

**Fast screen**:
The first stage of the ZCode model review; decides whether the request can be allowed directly. If the result fails or cannot be parsed, it goes to the slow review; if the call itself fails, it escalates to a human.
_Avoid_: Jev pre-screen, shadow, pre-review

**Slow review**:
The re-check that runs after the ZCode fast screen fails or cannot be parsed; it may allow or escalate to a human, never deny outright.
_Avoid_: second review, final review

**Pending**:
A permission request or question waiting for a human to respond; the turn halts there. Externally it shows as blocked.
_Avoid_: blocked, waiting for approval, stuck

**Receipt**:
The `executor.approve` / `deny` / `answer` event written to `events.jsonl` after the runner consumes a reply.
It is exactly the `eventType` in the `--json` output of `approve` / `deny` / `answer`; null when not found.
_Avoid_: ack, confirmation message

### Models

**Model tier**:
The classes ZCode models are grouped into by capability and cost. Dispatching, the ZCode fast screen, and the slow review select by tier, not by specific model name; Jev uses a fixed version and is not part of this tier table.
_Avoid_: model name, model type

**Thought level**:
How deeply the executor reasons within a turn, fixed at session creation.
_Avoid_: effort, reasoning, thinking gear

**Personal provider config file**:
A single-provider JSON we write for the app-server subprocess, converted from the selected provider
(sourced from `~/.zcode/v2/config.json`, or for account providers a platform key redeemed from the credentials file, D19); its path is passed to the subprocess via the environment variable `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` (decisions D14).
_Avoid_: provider table, registry

**Builtin provider config file**:
The `zcode-builtin.json` shipped with the ZCode App; its path is given to the subprocess via the environment variable `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`.
This project only computes and passes the path; it neither generates nor modifies the file's content.

**Account provider**:
A coding plan entry with the `account:` prefix in the builtin provider config file (personal / team plans). After the user signs in to the App with their account (OAuth),
the key is not written into config.json; instead the App redeems it on the user's behalf into the credentials file. This project extracts it and treats it as a normal platform key through D14's personal file path
(decisions D19).
_Avoid_: OAuth provider, zhipu-account

**Credentials file**:
`~/.zcode/v2/credentials.json`, the flat JSON where the ZCode App stores login credentials; values are mostly encrypted as `enc:v1:` (AES-256-GCM).
This project only reads and decrypts four keys (active provider, user_info, and the two coding plan api-keys); off-peak sends additionally decrypt `zcodejwttoken` (D20); all other keys are never read or decrypted.
_Avoid_: keystore, keychain

### Observability

**Watch pane**:
The pane in Claude Code that shows the live progress of each session in this project: the executor's replies, tools in use, pending items, off-peak queue progress.
Open it with `/zcode`; it also opens automatically when Claude sends. It is for viewing only — do not answer pendings in it; pendings are still handed to a human by Claude.
_Avoid_: monitoring pane, dashboard, instrument panel

**Owning repo (repo)**:
The main repository root that a session's worktree belongs to, determined via git's common data directory, never guessed from directory names. Empty when the worktree has been deleted or cannot be found.
Different from `repoRoot` in the ledger: `repoRoot` is the original repo recorded at `new` time and only exists when the cwd is a worktree; the owning repo has a value even when the cwd is the main repo (it is the repo itself).
_Avoid_: project name, workspace
