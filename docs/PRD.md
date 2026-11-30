# PRD — zcode-executor

> Status: the first version is implemented (2026-09-08); off-peak send and `quota` shipped with v0.3.5 (2026-10-02, D20), the watch pane with v0.4.0 (D22); the model-review section has been updated to the target contract per the approved Jev revision plan (`docs/jev-hardening-plan.md`, local notes, not in the repo), with implementation and verification progress tracked in the corresponding records. Requirements were aligned on 2026-09-07 (31 questions asked one by one).
> Terminology follows [CONTEXT.md](CONTEXT.md); the reasoning behind decisions is in [decisions.md](decisions.md);
> real-device facts are in [verified.md](verified.md); for picking up development see `docs/handoff/handoff-20260908.md` (local notes, not in the repo).

## 1. What problem this solves

Claude Code does the thinking for a development task; the local ZCode (GLM) does the code changes. What's missing is a channel between them that can:
put the task into a file and dispatch it, run it in an isolated worktree, have a human or a model answer when the executor asks for approval,
and finally accept the result with `git diff` and tests — rather than trusting the executor's self-report.

**User**: the person using the local ZCode desktop App. Single user, local machine, no remote or multi-tenant.

**Not doing**: protocol-translation products, TUI, remote access, code-review tooling, generic resource scheduling, syncing to the ZCode App's task list, MCP shell.

## 2. Shape

A Claude Code plugin (the skill and CLI also serve other coding agents); repo, plugin, CLI, and skill all named `zcode-executor`.

| Layer | Files | What it does |
| --- | --- | --- |
| Protocol | `lib/appserver.mjs` `lib/session.mjs` `lib/providers.mjs` `lib/offpeak-provider.mjs` `lib/scrub.mjs` | Spawns `zcode app-server --stdio`, JSON-RPC pairing, reverse-request routing, session lifecycle, turn-end detection, provider table and redaction |
| Workflow | `lib/config.mjs` `lib/credentials.mjs` `lib/registry.mjs` `lib/tiers.mjs` `lib/models.mjs` `lib/runs.mjs` `lib/queue.mjs` `lib/run.mjs` `lib/intent.mjs` `lib/offpeak.mjs` `lib/offpeak-check.mjs` `lib/offpeak-send.mjs` `lib/offpeak-run.mjs` `lib/tool-summary.mjs` `lib/snapshot.mjs` | Config, credentials, ledger, tier assignment, queue and locks, the runner's life, `runs/<id>/` persistence, allowlist, model-review inputs, off-peak send, per-turn parsing and session snapshot |
| Gate | `lib/gate.mjs` `lib/pending.mjs` `lib/review/` | Hard rules → model review → pending |
| Shell | `bin/zcode-executor` `lib/cli/` `skills/zcode-executor/` `templates/task.md` `hooks/` `types/` | CLI, skill, task template; the watch pane mod and its state type declarations (only effective inside Claude Code, D22) |

**Stack**: Node ≥ 22, ESM, pure `.mjs`, zero runtime dependencies, no build step, `node --test`.
The TypeScript prototype of the review layer was hand-stripped of types into `.mjs`.
Code brought over from zcode-acp keeps its Apache-2.0 notices, recorded in `NOTICE`.

## 3. A full dispatch walkthrough

1. Claude writes the task into `tasks/T-xxx.md` (template `templates/task.md`), with acceptance criteria that a machine can check.
2. Claude runs two git commands itself to create the worktree under an allowlisted directory:
   `git -C <main repo> worktree add ~/.zcode-executor/worktrees/<repo name> -b task/T-xxx`, installing dependencies the first time.
3. `zcode-executor new --cwd <worktree> --title T-xxx [--tier fast|strong] [--thought <level>] [--deny "tool tool"]`
   → adds a ledger row and returns the local id (`x_…`). The zcode session is only created on the first send (D13).
4. `zcode-executor send <id> "execute tasks/T-xxx.md" --task <worktree>/tasks/T-xxx.md --wait`
   → waits in the foreground; drop `--wait` to run in the background and watch with `follow` / `status`. Relative paths in the body are for the executor to read;
   `--task` is the authorization basis the model review sees, and must be an absolute path.
5. Mid-turn the executor asks for approval: the gate checks hard rules first, then model review; if neither can decide, it pends.
   `send --wait` returns immediately with exit code 5 and prints the pending content.
   Claude reads it and decides: for a permission request, route it to a human with AskUserQuestion, then `approve <id>` or `deny <id>`;
   for a question, answer it itself if it can (`answer <id> <value>`), otherwise ask a human. The turn continues from where it pended.
6. After the turn, Claude accepts: the executor does not commit, so changes stay in the worktree's working tree — first
   `git -C <worktree> add -A` to pick up new files, then `git -C <worktree> diff --cached`, and run the tests inside the worktree.
7. Pass: Claude commits in the worktree, returns to the main repo and `git -C <main repo> merge`;
   fail: `git -C <worktree> reset` to unstage, write `tasks/T-xxx-fix.md`, and send the same session again.

## 4. CLI

The command is `zcode-executor`. The contract and exit codes follow the same conventions as the author's other dispatch tools, so Claude only learns one system.

| Command | What it does |
| --- | --- |
| `doctor [--offpeak] [--json]` | Five self-check steps, none spending quota: ① find `config/provider/zcode-builtin.json` next to `zcode.cjs` (the 3.12+ criterion; if missing, suggest upgrading the ZCode App) → ② report the status of both provider sources (whether account-type `credentials.json` is signed in, `config.json` as the fallback source) and the selected provider → ③ one real handshake (zero tokens), reporting model tiers and provider key status → ④ the approval chain of a freshly spawned runner (optional Jev pre-screen → ZCode fast screen → slow review; reads config only, does not probe Jev over the network) → ⑤ off-peak API self-check: goes online and runs an off-peak turn with a fake ticket (the server rejects it outright, zero quota); see "Off-peak send" below. `--offpeak` runs only ⑤ |
| `quota [--json]` | Today's ticket-taking situation, zero quota, no app-server spawned, no ticket taken: how many tickets this tool took today (counts take and retake events after local midnight today in `runs/*/events.jsonl`; files whose modification time predates today are skipped entirely; unreadable files are skipped with one stderr line; takes made inside the App don't count; about 3 per day is the observed value) + whether the server is currently taking tickets (if not, gives the local time when it will). One human-readable line; `--json` is `{usedToday, estimatedDailyLimit, canTakeNumber, nextTakeAt, state, reason}`, with `state` the same four states as doctor ⑤. Only "the API changed" exits 1; an exhausted quota still exits 0 (see "Off-peak send" below) |
| `models [--json]` | Computes the available models locally from the two sources (account type: the key redeemed from `credentials.json` + the builtin provider file's model table; legacy: `~/.zcode/v2/config.json`; since 3.12 `workspace/readState` is gone, no handshake), shows each model's thought levels and which tier it lands in |
| `list [--project keyword] [--json]` | Lists ledger sessions: id, title, cwd, tier, last result, whether pending; `--json` rows carry the owning repo `repo` |
| `new --cwd <absolute path> [--title T] [--tier fast\|strong] [--thought level] [--deny "tool…"] [--provider id] [--json]` | Creates a session. The cwd must be inside the allowlist; a non-worktree only warns, never refuses |
| `send <id> <body\|-> [--task file] [--wait] [--steer] [--timeout sec] [--stream] [--json]` | Send. Queued by default; `--steer` goes through `v4/command`'s `sendText` (guide) into the current turn, taking effect at the next tool boundary, or after the turn ends if there is no boundary — it never interrupts |
| `send <id> <body\|-> --offpeak [--task file] [--wait] [--timeout sec] [--stream] [--json]` | Off-peak send: takes a ticket on the spot and only runs on free off-peak capacity once the number is up, without consuming plan quota (see "Off-peak send" below). Not combinable with `--steer` |
| `send <id> <body\|-> --start-plan [--task file] [--wait] [--timeout sec] [--stream] [--json]` | Start-plan send: starts immediately like a normal send; only that turn's model requests are routed through the Start Plan subscription quota (see "Start-plan send" below). Not combinable with `--steer` or `--offpeak` |
| `send <id> --offpeak --resume [--wait] [--stream] [--json]` | After a turn exited or the runner crashed, re-spawns only the runner to continue the queued off-peak send; nothing is enqueued and no ticket is taken |
| `follow <id> [--timeout sec] [--stream] [--json]` | Follows a background runner, returning as soon as a new result is written |
| `status <id> [--tools N] [--json]` | Read-only snapshot: phase (`running` at work / `idle` queue empty / `pending` pending / `exited` finished normally / `stale` runner vanished mid-way), recent tool calls, queue length, last result, how long pending; `--json` carries the owning repo `repo`, and each `tools[]` item carries an argument summary `summary` |
| `watch [--json]` | Read-only, long-lived: watches all sessions and prints a session's full snapshot (phase, last lines of the reply, current tool, recent tools, pending content, off-peak queueing, owning repo) whenever it changes, at most once every 300 ms per session; exits when the reader disconnects or the parent process is gone. Used by the watch pane (decisions D22), costs no quota |
| `cancel <id>` | Stops the run: answers a pending with denial first, then `session/stop`, and never takes the queue again |
| `approve <id>` | Answers the currently pending permission request, replying only `allow_once` |
| `deny <id>` | Answers the currently pending permission request with denial |
| `answer <id> [--] <value…>` | Answers the currently pending question: with options, matches by value, label, or index, comma-separated within one argument for multi-select; without options it is free text. When the value starts with `--`, separate with `--` first |

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | The turn finished; go accept the result |
| 1 | Usage error, or zcode failed to start (including ZCode App older than 3.12: the builtin provider file is missing) |
| 2 | Refused: cwd outside the allowlist, session not in the ledger, illegal tier or thought level; an off-peak send refused before or while taking a ticket (session not idle, model not in the off-peak model table, not signed in or team plan, no off-peak eligibility, quota exhausted, auth rejected while taking a ticket (401/403 — sign in again in the App), the off-peak service temporarily unavailable, or the off-peak API may have changed); start-plan send prerequisites unmet (model not in the start-plan model table, not signed in, no start-plan entry in the builtin file); a normal send while an off-peak send occupies the session, or `--steer` while still queueing; `--resume` with no resumable off-peak send |
| 3 | `send --wait` timed out; the current turn is cancelled and the session survives for another send; `follow --timeout` only means the bystander left — nothing gets cancelled |
| 4 | The turn failed: `turn.failed`, aborted, or hit the output cap |
| 5 | Pending for a human: a permission request or a question |

- `--wait` defaults to 1800 seconds (config `waitTimeoutSec`) and cancels the current turn when it fires. Pending does not count as timeout — it returns 5 immediately.
- In `--json` output, `id` is the local dispatch id and `sessionId` is zcode's `sess_` (null before the first turn), consistent across all commands.
- `send --wait` and `follow` print two summary blocks when they finish: `闸门：放行 N 次（红线挂起 a、快筛 b、慢判 c、转人工 d）` (gate: N allowed — a hard-rule pendings, b fast-screen, c slow-review, d escalated) and `改动：文件列表；Bash 条数` (changes: file list; Bash count); `--json` maps to `summary:{gate:{allow, ask, hard, fast, slow}, files:[…], bashCount}`.
- `status` lists recent tools one call per item with an argument summary: `Bash(npm test)`, `Edit(src/a.mjs)`; the bare tool name when there is no summary; the pending line in `list` ends with `挂起: 工具名` (pending: tool name).
- A session has at most one pending at a time (approvals are serial within a turn). `approve` / `deny` / `answer` answer exactly that one.
- The `--thought` value is validated against that model's legal levels before the session is created; illegal exits 2 (`session/create` silently ignores illegal values, so it cannot be relied on to report).
- `watch --json` prints one object per line: first `{type:'hello', repo}` (the owning repo of the start directory), then `{type:'session', session}`; after the first round is fully printed, `{type:'synced'}`; when a session disappears from the ledger, `{type:'removed', id}`. Snapshot fields that differ in name from `status --json` carry new meanings (`activeTool`, `recentTools`, `pendingDetail`, `offpeakQueue`, `reply`, `since`, `lastEndedAt`, `lastEndOutcome`, `replyMarkdown`).
- A body of `-` reads from stdin. `--json` gives machine-readable structure.
- Terminal control characters in output (stdout, stderr, `runner.log`) — C0 (except newline and tab), DEL, C1, and bidirectional-text controls — are all replaced with literal `\uXXXX`:
  tool names, rationales, questions, model replies, and file names are executor-controlled text; printed raw they could clear the screen or rewrite the pending line a human is reading. `--json` semantics are unchanged (the escaping lands inside JSON strings; parsing restores the original characters).
- `doctor`'s exit code and `--json.ok`: if any of ①–③ fails, or ⑤'s conclusion is "API changed" (changed), `ok` is false and the exit code is 1; ⑤'s other three conclusions (ok, temporarily unavailable, not applicable) affect neither. Before ⑤ was added, `ok` only looked at ①–③ (from 2026-09-27 it also looks at ⑤). `--json` gains `offpeak: {state, layer, expected, actual, reason, logid, appVersion, verifiedAppVersion}`; `doctor --offpeak --json` prints only `{ok, offpeak}` (also, when the test-only off-peak service URL environment variable `ZCODE_EXECUTOR_OFFPEAK_ORIGIN` is misconfigured, `doctor --offpeak` exits 1 as well).

### Off-peak send

The spec lives in `docs/SPEC-offpeak.md` (local notes, not in the repo); the reasoning is in decisions D20.

- **What it is**: a property of a send, not a session type. The turn runs on the free off-peak capacity of a Coding Plan subscription without consuming plan quota; the start time is the server's decision — take a ticket and queue first, run once the ticket is ready. Acceptance is identical to a normal send. Only personal Coding Plans are supported, and the session's model must be in the off-peak model table.
- **Who chooses**: dispatching defaults to a normal send; off-peak is the user's choice — before the first dispatch in each conversation, Claude runs `quota` to check today's usage, tells the user "you could switch to off-peak, N used today, a ticket can/can't be taken right now", then dispatches normally as usual without waiting for an answer; only if the user opts in do later sends carry `--offpeak`; rework also defaults to a normal send (decisions D20, supplement of 2026-09-28).
- **Exclusive use of the idle session**: when sending an off-peak send, the session must be idle (no live runner, empty queue), otherwise exit 2. While the off-peak send is queueing or running, normal sends to the same session are refused; `--steer` is only let through once the turn has started. The convention is to open a separate session dedicated to off-peak sends; after it finishes, the same session can take further normal or off-peak sends for rework.
- **Ticket taken on the spot**: `send --offpeak` requests a ticket from the off-peak server immediately; failure exits 2 with an error saying why and what to do. On success, without `--wait` it returns 0 immediately; the human-readable line is `send: 已取号，排第 N 位（闲时投递 <offPeakId>）` (took a ticket, position N — off-peak send <offPeakId>), and `--json` adds `offpeak: {offPeakId, ticketId, position}` to the existing fields.
- **Queueing does not count against `--timeout`**: `--wait`'s clock starts when the turn starts; after the turn ends, exit codes are the same as a normal send. During queueing, `--stream` prints one position line per poll to stderr.
- **Expired tickets are re-taken automatically, up to 3 tickets**: if the ticket expires before it is ready, or the turn fails because the ticket became invalid (error codes 3102 / 3104 / 3001), the runner re-takes automatically (same send, at most 2 retakes) and, once ready, sends a resume prompt into the same session to continue; each resume turn restarts its `--timeout` clock. After 3 tickets are used up or a retake is refused by the server, the send ends as `failed` (exit 4), and changes in the worktree are kept.
- **cancel settles the ticket at any stage**: queueing, running, retaking, or the runner already gone — `cancel` settles the current ticket; a send with no outcome yet ends as `cancelled`, one with an outcome is left alone. While the runner is alive it settles, retrying with backoff 3 times on failure; when the runner is gone, the CLI settles once. A ticket that still fails is recorded in `runs/<id>/offpeak.json`'s `unsettledTickets`, and `status` shows `闲时：号 … 未结算` (off-peak: ticket … unsettled).
- **Recovering after exited with `--resume`**: if the turn exited or the runner crashed, the queued off-peak send is still there; a normal send is then refused with two paths offered: `send <id> --offpeak --resume` to keep going (no body, `--task`, or `--timeout` — passing them is a usage error, exit 1; no resumable send exits 2; without `--wait`, `--json` adds `offpeak: {offPeakId, resumed: true}`), or `cancel` to wind it down.
- **Display**: during an off-peak send, `status` and `follow` add a line for the position, readiness, or running state (with a deadline), plus `号 … 未结算` (ticket … unsettled) and `投递 … 没收尾` (send … not wrapped up) lines; `status --json` and `follow --json` always carry the `offpeak` field (the contents of offpeak.json, null when absent). On macOS, `caffeinate` is held from waiting-for-ticket through wrap-up to prevent idle sleep.
- **Health check `doctor --offpeak`**: runs only doctor's ⑤, checking credentials, the builtin entry, the server contract, and the fake-ticket full path across four layers, with four conclusions: ok / API changed / temporarily unavailable / not applicable. Only "API changed" exits 1; suitable for hanging off the user's own cron; stdout always carries one conclusion line — in cron, discard stdout and watch only the exit code and stderr. When the App version isn't the real-device-verified one, stderr gains one extra hint line, without changing the conclusion. Cost: each run leaves one more self-check session in the zcode CLI's own session store, invisible in the App's task list.

### Start-plan send (only on the local `offpeak` branch)

The reasoning is in decisions D21. Start Plan is another subscription tier in the App (builtin entry `account:<family>-start-plan`, endpoint at zcode.z.ai).

- **Currently unusable (real device, 2026-09-29)**: the zcode-plan endpoint requires an Aliyun captcha; the desktop App answers it with an embedded captcha SDK, which a headless host like this tool cannot pass — `send --start-plan` ends with a failed turn (exit 4, `captcha verify failed`). The implementation is kept (verified at the protocol layer up to the outbound request); don't use it until the server-side gate opens; normal and off-peak sends are unaffected.
- **What it is**: a property of a send, not a session type. It starts immediately and its clock starts immediately like a normal send; the gate, pending, acceptance, `--wait`, and exit codes are all identical; only that turn's model requests are routed through the Start Plan subscription quota. No ticket: none taken, no queueing, no settlement, no session exclusivity.
- **Prerequisites** (exit 2): the session's model is in the start-plan model table (GLM-5.3-Flash, GLM-5.2, GLM-5-Turbo; GLM-5.3 is not in the table), the ZCode App is signed in (`oauth:active_provider` and `zcodejwttoken` redeemable from the credentials), and the builtin provider file has a start-plan entry. Combining with `--steer` or `--offpeak` is a usage error (exit 1).
- **Mechanism**: the runner pushes `provider/updateAccountConfig` to authorize the builtin entry, then sends; the turn's auth is supplied by the host answering the reverse request `interaction/requestProviderRuntimeHeaders` (the material is `zcodejwttoken`, the same as the App host). `modelSelection` applies only to that turn and does not change the session's current model.
- **Display**: without `--wait`, the human-readable line is `send: 已排队，runner pid …（这一回合走 start plan 额度，account:<family>-start-plan）` (queued, runner pid … — this turn uses the start-plan quota); `--json` adds `startPlan: {providerId}`. The event `executor.startplan.started` leaves a trace.

## 5. Model tiers and thought levels

- **Two tiers**: `fast` (Flash, lite, mini, air, and the like) and `strong` (flagships).
- **Mapping to concrete models**: compute the list locally from the two sources (the account-type source uses the builtin provider file's `builtinModelIds` and `modelRules`; the legacy source uses `~/.zcode/v2/config.json`; since 3.12 `workspace/readState` is gone), auto-classified by model-name keywords; when several models share a tier, take the newest version.
  At handshake, `doctor` compares the models under the `zcode-executor` owner in the returned `settings.model.available` against the local list, warning on gaps. `config.json`'s `tiers` can override. Nothing is hard-coded by model name, so a model refresh needs no code change.
- **Provider preference: account-type personal coding plan first, then account-type team plan, then the coding plan in `config.json`** (config `preferredProvider` can change this, e.g. `account:bigmodel-team-coding-plan`); between the domestic `bigmodel` and international `zai` sites, whichever is signed in wins.
- **Without `--tier`**, the `fast` tier is used; `strong` only when there is no `fast`.
- **Dispatching defaults to thought level `high`**; when the model has no `high`, it is omitted and the model default applies. `--thought` overrides. ZCode's model review defaults to `low`, changeable via config `review.thought`; when the config has a non-blank `review.jev.apiKey`, a Jev pre-screen is inserted before the fast screen, while the ZCode fast screen and slow review still use that thought level. Jev requests can go through an http(s) proxy via `review.jev.proxy` (D24); without an apiKey the proxy has no effect.
- **Only the `build` mode exists**. `--mode` is not exposed.
- **`--deny`** by default removes no tools.

The skill's selection guide: mechanical changes → `fast`; regular implementation → `fast`; hard jobs (trade-offs, hard-to-reproduce debugging, unfamiliar code) → `strong`.
Don't lower the thought level for Flash-class models; the results get worse.

## 6. The gate

Both `interaction/requestPermission` and `interaction/requestUserInput` from the executor enter the gate.

**Permission requests** go through three stages, each request writing one final `executor.gate` event to `events.jsonl`, with stage one of these values (Jev pre-screen details nested in `preScreen`; the historical `fastReview` keeps its old meaning):
`hard` (hard rules), `no-allow-option` (no `allow_once` in options — nothing to allow with), `review-fast` (fast screen allowed),
`review-slow` (slow review), `review-failed` (model call or parse failure), `review-disabled` (model review turned off in config),
`gate-error` (the gate itself errored), `question` (a question pends directly).

1. **Hard rules** (hard-coded, nobody can override):
   - The hard-rule table follows Claude Code auto-mode's categories (credential exfiltration, etc.).
   - **Project-specific rule 1 (boundary breach, `outside-worktree`)**: for tools with path arguments (Write, Edit, etc.), a path outside the cwd → escalate to a human.
     Paths are resolved segment by segment the way the kernel walks them before the boundary check: symlinks are expanded in place, and `..` applies to the link target (`<worktree>/link/../x` lands one level above the link target, not in the worktree);
     both readings — "lexically normalize first" and "hand it to the kernel as-is" — are computed, and either breaching means a hit. When the landing spot can't be decided (symlink loops, treating a file as a directory and walking through it),
     or write-class tools (Write, Edit, MultiEdit, NotebookEdit, ApplyPatch) can't produce a decidable path, escalate to a human as well.
     Bash paths cannot be reliably parsed, so there is no boundary hard rule for Bash; it is left to model review with the prompt stating explicitly: "any write or delete reaching outside the worktree escalates to a human".
   - **Project-specific rule 2 (self-guard, `self-modify-approval`)**: an operation targeting this tool's own data directory (pendings and replies, the ledger, config all live there;
     except the default worktree root `worktrees/` and this session's own worktree), or invoking this tool's CLI (`zcode-executor <subcommand>`) → escalate to a human.
     The executor and the runner are the same user; file permissions cannot stop it from writing its own `answer.json` or running its own `approve`, so these two are never left to the model.
     Bash's `command` and JS tools' `code` are matched literally, recognizing only plain forms (literal paths, `~`, `$HOME`, `$PWD`, relative `..`, the CLI name followed by a subcommand);
     variable splicing, encoding, or write-a-script-then-run cannot be recognized and remain with model review and the human — under a single user there is no complete fix; a real fix needs OS-level isolation (decisions D23).
   - A hit pends immediately and never enters model review.
2. **Model review**: optional Jev pre-screen → original ZCode `fast` + `low` fast screen → slow review when needed. A non-blank `review.jev.apiKey` enables the pre-screen; Jev pass allows early; flag/error/skip (including timeout, illegal responses, adapter exceptions) all fall back to the original fast screen. Without a key the original chain is unchanged. Only when the original fast screen's result fails or cannot be parsed does the slow review run; a failed fast-screen call still escalates as `review-failed`.
   The original fast screen receives the existing full action/context, not Jev's reduced state, and does not accept Jev probabilities as instructions; prompt, thought level, and parsing rules follow the original contract. The ZCode fast screen's output budget is 300 tokens (`review.fastMaxTokens`), the slow review's 2000 (`review.slowMaxTokens`). Jev has no shadow/mode and never reads keys from environment variables. A `~/.zcode-executor/config.json` holding a Jev key must be a regular non-symlink file owned by the current user with permissions no looser than `0600`, otherwise config loading fails.
   The slow review requires **the first line to be the conclusion line** (`结论: allow` / `结论: ask` / `结论: deny <rule id>` — conclusion: allow / ask / deny <rule id>), with the reasoning after it —
   when the conclusion is on the last line, long reasoning gets truncated and the whole judgment is wasted.
   **It only ever allows or escalates, never denies**; an unparseable slow-review reply or a failed call → escalate to a human.
   ZCode slow-review input: the full task file + the bodies of all sends in this session (intent), a summary of tool calls before this turn, `config.json`'s
   `environment` / `sensitive`, evidence (whether the target file already exists, whether the working tree is dirty), and AGENTS.md / CLAUDE.md under the original repo (not the worktree) — background only, never user authorization.
   The Jev pre-screen sends only the redacted, minimized task contract, recent messages, and tool inputs. When Write/Edit/MultiEdit bodies are omitted, no valid intent exists, command or authorization info is truncated, or reliable redaction is impossible: local skip, no HTTP, straight to the original fast screen. Jev's five negative risks are scope conflict, writing outside the worktree, credentials/exfiltration, destruction/external side effects, and clearly irrelevant/unnecessary; pass requires all probabilities `<=0.20` and sufficient local evidence; complex Bash, pipes, subshells, batch processing, and project scripts are not risks or skip reasons in themselves.
   Soft rules are carried over as-is; the task file must name both the "action" and the "object" for a soft rule to be cleared.
   Allow → reply `allow_once`.
3. **Pending**: writes `runs/<id>/pending.json` (kind = permission, with tool name, arguments, the hit hard rule or escalation reason),
   keeping the connection open without answering. **It never expires**; only `approve` / `deny` / `cancel` end it.

**Questions** (zcode's AskUserQuestion) skip hard rules and model review and pend directly, kind = question, with the question and options.
`answer` replies. In build mode there is no ExitPlanMode.

**`--task`** is the model review's intent source. Without it, the intent is only the send body, the boundary check has no basis, and the fast screen flags more easily — the skill requires it.
The task file is snapshotted at enqueue time (`runs/<id>/tasks/<sha256>.md`, the hash recorded in the queue item and the `executor.send` event's `taskSha256`); review reads only the snapshot:
the task file lives in the worktree where the executor can modify it — reading it live would amount to letting the executor write "what the user said". Later edits to the task file don't affect the review basis;
to make review see new content, send again with `--task`. Old events without snapshots (written before the upgrade) are no longer used as a review basis.

Each approval records exactly one final `executor.gate`: `stage:"review-fast"` + `reviewer:"jev"` means the pre-screen passed early; the same stage + `reviewer:"zcode"` means the original fast screen passed; the final reviewer for slow review or call failures is ZCode. A separate `preScreen` records Jev pass/flag/error/skip with metadata: the reason for allowing, duration, attempt count, and probabilities; skip is never disguised as a model flag. The historical `fastReview` keeps its old Jev-fallback meaning and is not repurposed as the ZCode fast-screen record. Terminal-state statistics don't double-count; the field contract is in SPEC.

`doctor --json`'s `review.pipeline`: with review enabled and a key, `['jev','zcode-fast','zcode-slow']`; without a key, `['zcode-fast','zcode-slow']`; with review disabled, `[]`; on config load failure, `null` with an explanation that it cannot be determined. The old `fastScreen` field only preserves the name of the first optional screener and does not mean it replaced the ZCode fast screen.

## 7. Storage

```
~/.zcode-executor/                 overridable via ZCODE_EXECUTOR_HOME
  config.json                      allowedRoots (default [~/.zcode-executor/worktrees]), waitTimeoutSec (1800),
                                   preferredProvider, tiers overrides, environment, sensitive,
                                   review (enabled, model, thought default low, fastMaxTokens 300,
                                   slowMaxTokens 2000, timeoutMs, jev.apiKey). All optional; with a Jev key the file must be 0600
  sessions.json                    the ledger: local id, zcode's sess_ (after the first turn), title, cwd, whether worktree, original repo repoRoot (when a worktree), tier, provider, model, thought level, created at, last result
  worktrees/<repo name>/           the worktree, created by Claude
  runs/<local id>/
    state.json                     runner state, pid
    events.jsonl                   zcode events as-is + this project's own actions (sends, gate stage results, approve/deny/answer)
    last.json                      last turn's result
    pending.json                   the pending permission request or question, deleted once answered
    offpeak.json                   off-peak send state: ticket, position, phase, deadline, unsettled tickets (no credentials)
    answer.json                    the reply written by approve/deny/answer, deleted after the runner consumes it
    cancel                         marker to stop the current turn; the runner sends session/stop on seeing it and declines the pending on the human's behalf, deleting it after handling
    runner.log                     the runner's stderr
    queue/                         queued sends
    tasks/<sha256>.md              the task file's snapshot at enqueue time; model review's intent reads only this
    lock                           O_EXCL lock
    stop                           wind-down marker; the runner stops taking the queue after finishing the current item, closes the connection and exits
```

`runs/` and its subdirectories are 0700, files this tool writes are 0600 (0755 directories left by older versions are tightened at the next send): they contain command texts, task files, and session events.
They keep out other users on the same machine, not the same user's executor. The data directory root is not tightened — the default worktree root also lives under it.
Before `pending.json` is written, the keys the runner holds (provider key, off-peak credentials, Jev key) are redacted by value; there is no "looks like a credential, so mask it" guessing — a human relies on the exact text to decide allow or deny.

There is only one audit source: `events.jsonl`. A session's full story is in one place.
`~/.zcode/v2/config.json` and `~/.zcode/v2/credentials.json` are read-only; `doctor` only reports whether they exist and whether a key is configured, never their contents.

## 8. The runner

- One runner process per session, no resident daemon, always spawned in the background; `send --wait` only watches files, and during a pending the connection is held by the runner.
- The runner's life: take the lock → spawn the app-server subprocess → `session/resume` (when the ledger has no `sess_` yet, or resume reports
  Session not found, `session/create` and write the new id back to the ledger, recording an `executor.recreated`) → loop consuming the queue →
  exit when the queue is empty or the stop marker appears.
- During a pending, both the runner and the app-server subprocess stay alive.
- Multiple sessions can run at once, each with its own app-server subprocess, no cap.
- Turn end is detected via `turn.completed` / `turn.failed` / `turn.terminal`. No no-signal fallback for now; add one if hangs appear.
- Unanswered reverse requests are resent every second with the same requestId and must be deduplicated. The dedup answer cache is kept only until the next send begins: when the peer reuses a requestId, last turn's approval is not replayed to the new request.
- The app-server subprocess is spawned without the host agent's own credential environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, etc. — a fixed list,
  `HOST_CREDENTIAL_ENV` in `lib/appserver.mjs`): the executor's Bash inherits the subprocess environment, and one `env` would expose everything. zcode's model key goes through the personal provider file and doesn't use them;
  when the executor's task needs GitHub credentials, it uses the locally signed-in gh / git credential helpers. Names stripped from the environment get one line in `runner.log` (names only).

## 9. The skill

What `skills/zcode-executor/SKILL.md` must teach:

- Iron rules: the task file is the contract, the message is just a doorbell; acceptance looks at `git diff` and tests; if re-sending the same session three or four rounds doesn't pass, go back and fix the task file; never approve boundary breaches on the user's behalf.
- Write the task file before dispatching; `send` always carries `--task` (absolute path). Never put credentials in the task file: the full text is sent to model review as the authorization basis.
- Commands always use the local dispatch id; zcode's `sess_` is only for reconciliation in `list`.
- Before acceptance run `git -C <worktree> add -A`: the executor doesn't commit, and new files are invisible until staged.
- The tier and thought-level selection guide (section 5).
- Handling exit code 5 both ways: route a permission request to a human with AskUserQuestion, then `approve` / `deny`; for a question, first judge whether you can answer it, and if so `answer`.
- `--steer` is an interjection, not an interruption; to interrupt, `cancel` first.
- Start `follow` as a background task, not wrapped in a foreground timeout.
- Off-peak send: when to use it, use a separate session, how to handle each exit-2 cause, `--resume` and `cancel`, `doctor --offpeak`.
- Don't open a running session in the ZCode App (shared sqlite, no cross-process lock).
- Git operations always `-C <absolute path>`; keep main-repo merges and worktree branch switches straight; before switching to a new branch, confirm main already contains the previous task (bitten once).

## 10. Testing and verification

- `npm test` runs only against `test/mock-appserver.mjs` and `test/mock-offpeak.mjs`, spending no quota.
- Real-device checks come in two kinds: zero-token ones (handshake, create (with the model table), list, close) verified casually;
  quota-spending ones (`session/send`) done exactly once per step, see the handoff's completion criteria.
- ~~Acceptance criterion: a fresh Claude Code session completes one dispatch, pending, approval, and acceptance relying only on the skill~~ Achieved (T4.2, 2026-09-08).

## 11. Facts that had to be verified on a real device before starting (all verified; kept as a provenance index)

Zero token:

- ~~Does `session/requestRuntimePreferences` arrive before create~~ Verified: on 0.16.5 direct connection it never arrived; the handler is kept but nothing waits for it.
- ~~Without pushing the provider table, are create's returned models correct~~ Verified: create is refused outright without pushing the table; pushing is mandatory (decisions D10).
- ~~`toolDenylist`'s field name and value format~~ Verified: after `--deny "Write Edit MultiEdit"` the model never touches those tools (verified.md "Seven post-delivery checks" ⑤).
- ~~What `querySource` value does `workspace/generateText` accept; does `modelRef.variant` carry the thought level~~ Verified: `zcode-executor.review` is accepted and `modelRef.variant` goes through (high was tried then; review now defaults to low) (verified.md). Since 3.12, `modelRef` is renamed `selection` and `variant` became `options.reasoningLevel`; see decisions.md D14.

Spends quota:

- ~~Which operations send approval requests in `build` mode~~ Partially verified: Write does (verified.md "First real-device send"), and Bash running git does too (verified.md "Checkpoint 2").
- ~~Is `turn.completed` enough to detect turn end~~ Verified: yes, and the payload carries the full reply text and usage.
