---
name: zcode-executor
description: Hand a development task that has already been thought through to the local ZCode (GLM) for execution: it edits code in an isolated execution copy, and you accept the result with git diff and tests. Use when the user says "let zcode do it", "dispatch it to zcode" or "hand it to the executor", or when the current session owns planning and the actual code changes go to zcode. Also used for off-peak dispatch (when the user opts in), checking zcode session status, interjecting into a running turn, and answering pending approval requests or questions.
---

# Dispatch tasks to zcode for execution

You are the planning hub; zcode is the executor. You write what to do as a task file, zcode makes the changes in an isolated execution copy (a git worktree), and you accept the result with objective evidence. The command is `zcode-executor`; the command blocks below can be copied and run as-is after replacing the placeholders.
In a terminal, run `command -v zcode-executor` first to confirm it is available; if it is not found, pick by host: it is already on PATH when the Claude Code plugin is installed; for standalone use, use the absolute path `<plugin root>/bin/zcode-executor`; or `npx zcode-executor …`.

## Setup notes for this fork

- **Node**: 22.5 or newer is required, because ZCode's `zcode.cjs` uses `node:sqlite`. Node 24 is recommended and must come first on `PATH`.
- **`ZCODE_BIN`** must point to ZCode's `zcode.cjs` (for example `D:\Zcode\resources\glm\zcode.cjs` on Windows).
- **Headless sessions need a Z.ai Coding Plan API key**, because the ZCode desktop app signs in with OAuth. Put the key in a private copy of ZCode's `config.json` (provider `builtin:zai-coding-plan`, `options.apiKey`) kept outside any repository, and point `ZCODE_CONFIG_PATH` at that copy. Never commit keys. The coding-plan endpoint is `https://api.z.ai/api/anthropic` (Anthropic protocol).
- **`~/.zcode-executor/config.json` keys**: `tiers` (`{"strong": "GLM-5.4", "fast": "GLM-5.3-Flash"}`), `extraModels` (model ids the ZCode app serves for the account but the local provider file does not list, for example `["GLM-5.4"]`; the app-server still decides whether it accepts the model) and `allowedRoots` (worktree roots).
- **Model choice**: `--tier strong` (GLM-5.4) for complex work, `--tier fast` (GLM-5.3-Flash) for mechanical or high-volume work.
- **Plan mode**: `new --mode plan` creates a session that only inspects the code and proposes a plan. The plan arrives as a pending item of kind `plan`, shown by `status` / `send --wait` / `follow`. `approve <id>` accepts it — the session continues in build mode, under the same approval gate. To ask for changes, decline the plan with `answer <id> -- <feedback>`: that rejects the plan and ends the turn (outcome `done`). Then send the same feedback, or a request to revise, as the next turn with `send <id> "<text>"`; the runner puts the session back into plan mode before every turn of a plan session (`session/setMode`), so the revised plan arrives as a new pending item of kind `plan`. If the switch back to plan mode fails, the turn fails instead of running without plan mode. No full-access mode is offered.
- **Windows**: the self-protection rule no longer flags commands that mention a path under the default worktrees root written with backslashes.

## Working mode: the main agent orchestrates, the original session closes the loop

- The main agent owns the task file, scheduling and evidence-based acceptance; implementation and rework belong to the execution session, and review and re-review belong to a separate review session (read-only). Record the execution id, the review id and the execution-copy path.
- **Rework → the original execution session; re-review → the original review session.** Put the review findings and the pass criteria into the rework task file and re-dispatch with `--task` after the turn ends; hand the latest diff and the rework file back to the original review session to close findings one by one. The main agent does not take over patching itself; only create a new session and hand over context when the original one is truly unrecoverable.
- **After dispatching, push independent work first; only wait when there is nothing else to do.** By default do not pass `--wait`; start `follow` in the background and note the job id. Plan the next step or prepare the acceptance checklist meanwhile, and do not touch the files the executor is changing. Do not replace background waiting with repeated `status` or sleep loops.

## Iron rules

1. **The task file is the contract; the message is only a doorbell.** Put all task content into the task file; a one-line dispatch body — "Execute tasks/T-xxx.md" — is enough.
   `send` must always carry `--task`: without the task file, the approval has no authorization basis and almost everything falls through to a human. The approval judges the **snapshot taken at enqueue time** — editing the file afterwards does not count; it counts only when re-dispatched with `--task`.
2. **Acceptance looks at `git diff` and tests, not at what it says.** The turn's answer is the executor's self-report; always go back to the main repo, look at the diff, run the tests and read the artifacts.
3. **After three or four rework rounds without passing, go back and fix the task file** — write `tasks/T-xxx-fix.md` describing what fell short, and dispatch it to the original session (it has the context).
4. **Triage suspensions first; never approve out-of-scope actions on the user's behalf.** What you can confirm and is within the authorization, answer per "Exit code 5"; what is out of scope or unverifiable, escalate to the user with the evidence. A suspension by itself is neither a sign of danger nor grounds for approval.
5. **Jev is only a config-enabled pre-screen**; it does not change the executor's approval-chain semantics. Details and configuration are at the end of the "Model tiers" section.

## The full walkthrough of one task

```bash
# 1. Write the task file first (template: templates/task.md): acceptance criteria must be machine-checkable;
#    one file covers one independently acceptable piece of work — split big jobs into several files dispatched serially.
#    A turn defaults to a 1-hour timeout; for longer dispatches pass a longer --timeout
#    (a timeout cancels the turn, and re-dispatching wastes quota)

# 2. Create the execution copy for the repo (one per repo; branch per task)
WT=~/.zcode-executor/worktrees/<repo-name>
git -C <main-repo-absolute-path> worktree add "$WT" -b task/T-xxx    # First time: install dependencies once inside $WT

# 3. Create the session: only a zero-token registration, returns a local id (x_ prefix); the zcode session is created on first dispatch
zcode-executor new --cwd "$WT" --title T-xxx --tier fast --json

# Before the first dispatch in each conversation: run zcode-executor quota (zero quota), tell the user in the words of the
# "Off-peak dispatch" section, then dispatch normally as usual
# 4. Non-blocking dispatch (--task is mandatory), then start follow <id> as a background task; keep pushing independent
#    work per "Working mode"
#    tasks/T-xxx.md in the message is a relative path for zcode to read itself inside the execution copy, so the task file
#    must live in $WT; --task is the authorization basis shown to the model approval — use an absolute path
zcode-executor send <id> "Execute tasks/T-xxx.md" --task "$WT/tasks/T-xxx.md"

# 5. After the completion notice, hand the result to a separate review session; the main agent checks objective evidence.
#    First glance at the evidence summary (ZCE-8): proofSummary from status --json — no evidence (null) means reject
#    outright; prematureStop=true or failed>0 means accept strictly — don't waste a review round on it
zcode-executor status <id>
#    zcode does not commit; the changes stay in the execution copy's working tree — stage untracked files before looking at the diff
git -C "$WT" add -A && git -C "$WT" diff --cached --stat && git -C "$WT" diff --cached
git -C "$WT" <command that runs the tests>
#    To also see the approval trail: the lines with type executor.gate in $ZCODE_EXECUTOR_HOME/runs/<id>/events.jsonl

# 6. Passed: commit inside $WT (git -C "$WT" commit -m "T-xxx: …"), then merge back in the main repo (next section).
#    Failed: git -C "$WT" reset to unstage, write tasks/T-xxx-fix.md, dispatch to the original execution session;
#    after completion hand it back to the original review session for re-review
```

By default a dispatch returns immediately and the background runner keeps working; start `follow` with the host's background-task tool (`run_in_background: true`) and note the returned job id.
Only wait on that background task when your very next step depends on the result and there is no independent work; `send --wait` is the optional blocking form and returns exit code 5 when the turn suspends.

## Plan first, then build (`--mode plan`)

English section. Use a plan session when the approach is not settled yet and you want to agree on a plan with zcode before it edits anything.
The mode is fixed by `new`; `list` and `status` show it as `mode=`.

```bash
# 1. Plan session: zcode only reads the code and proposes a plan (without --mode the session is build, the default)
zcode-executor new --cwd "$WT" --title T-xxx-plan --tier strong --mode plan --json

# 2. Ask for the plan. Nothing is edited in this turn.
zcode-executor send <id> "Read the code and propose an implementation plan for tasks/T-xxx.md. Do not edit anything." --task "$WT/tasks/T-xxx.md"

# 3. The turn suspends on a plan approval: exit code 5 from --wait / follow, and status prints the plan
zcode-executor status <id>        # human: "pending: plan approval" followed by the plan text; --json: pending.kind "plan", pending.plan

# 4a. Approve it: zcode switches to build mode and continues in the same turn
zcode-executor approve <id>

# 4b. Or decline it with feedback: this ends the turn. The next send is a plan turn again and asks for a revised plan
zcode-executor answer <id> -- "Step 2 should reuse the existing queue helper; drop step 3."
zcode-executor send <id> "Revise the plan as described in the feedback above and present it for approval."
```

- Read the whole plan against the task file before approving. `deny <id>` rejects it without feedback; `answer <id>` with no text does not approve it (exit code 2).
- **Approving a plan is not a gate bypass.** Every tool call zcode makes after the approval goes through the hard rules, the model review and the pending approval, exactly as in a build session. The gate does not change with the mode.
- After an approval `status` and `list` show `mode=build`: that session builds from then on. To plan again, open a new plan session.
- Only `plan` and `build` can be selected; any other `--mode` value exits 2. A plain question from zcode (AskUserQuestion) is still answered with `answer <id> <values…>`, as described under Exit code 5.

## git always uses `-C <absolute path>`; don't rely on cd

The main repo and the execution copy are two directories; after a `cd`, later git commands may land in the wrong repo (this really happened: a merge landed inside the execution copy as a self-merge, the main repo was untouched, and the next task was missing the previous task's code).

```bash
git -C <main-repo-absolute-path> merge --ff-only task/T-xxx      # Merge into main: in the main repo
git -C <main-repo-absolute-path> log --oneline -1                # Before switching branches, confirm main already contains the previous task
git -C "$WT" checkout -b task/T-yyy main              # Switch to a new branch: in the execution copy
```

## Model tiers, thought levels and the Jev pre-screen

Pick the model by tier instead of writing model names (no habit changes when models are swapped); `models` shows the current assignment.

| Work | Suggestion |
| --- | --- |
| Mechanical changes (renames, moving code, adding tests from an explicit list) | `--tier fast` |
| Regular implementation (features with clear acceptance criteria) | `--tier fast` |
| Hard work (design trade-offs, hard-to-reproduce bugs, unfamiliar code) | `--tier strong` |

- **The thought level defaults to `high`; no need to adjust it.** Don't lower it for Flash-class models — measured results are worse.
- The provider is picked automatically for the best option (account-type individual > team > config.json coding plan); to override it, set `preferredProvider`.
- The tier is fixed when the session is created and reused afterwards; don't reuse a fast session for hard work.
- **Switch to a new session once the context exceeds 1M tokens** — the longer it is, the larger the fixed overhead, and old context is mostly noise for a new task.

Optional Jev pre-screen: a non-blank `review.jev.apiKey` enables an early pass layer — pass ends the approval; flag/error/skip fall back to the original ZCode `fast`+`low` fast-screen chain; when the body is omitted or an input is truncated, a local skip sends no HTTP. The config JSON and the permission checks are in `references/cli-and-jev.md`; the key never goes into command arguments, environment variables, task files or repository files. No fallback; `review.enabled:false` turns off all model review.

## Exit codes and how to respond

| Code | Meaning | What you should do |
| --- | --- | --- |
| 0 | The turn finished its work | Go do acceptance; don't just trust "it says it's done" |
| 1 | Usage error, or zcode cannot start | Read the error; for environment issues run `doctor` (a zero-quota self-check). Only ⑤ "off-peak interface changed" does not affect normal dispatch |
| 2 | Rejected: outside the whitelist, unknown session, invalid tier, off-peak ticket request refused | The error states the reason; act on that reason, don't retry as-is |
| 3 | `--wait` timed out, **the turn has been cancelled** | Dispatch again to continue the work (a `follow` timeout only means the observer left; it does not cancel the turn) |
| 4 | Turn failed: error, aborted, hit the output cap | Read the reason; if it hit the cap, split the task smaller and dispatch again |
| 5 | Suspended waiting for a person: approval request or question | See the next section; don't try to route around it |

## Exit code 5: the two kinds of suspension

Suspensions do not expire; the session stays where it is, waiting for a person. `send --wait` returns 5 immediately and prints the pending content; when running in the background, use `status <id>` to see it.

**Approval request** (the executor wants to do something and waits for your permission):

1. Read the full tool name, the arguments, the target paths and the stated reason; check them against the task file and the authorization; if the evidence is thin, do a read-only check first.
2. **You can confirm it yourself**: clearly within the authorization, not hitting a red line, and the upper layer allows autonomous answers → state the basis and `approve <id>` (this time only); it clearly violates a constraint and autonomous refusal is allowed → `deny <id>` and hand the reason back to the original execution session.
3. **A human must decide**: out of scope, new permissions, unauthorized irreversible effects, insufficient evidence, or the upper layer requires escalation → relay it verbatim with a recommendation (Claude Code: AskUserQuestion; DSH: raise it through the host), and only `approve`/`deny` once you have the decision. Never work around limits by editing the task file, turning off review, or swapping commands.

   Be extra careful when the rule is `self-modify-approval`: that is the executor touching zcode-executor's own data directory (approval suspensions and answers live in there) or invoking the `zcode-executor` CLI. Normal work never needs either; tell the user verbatim what it wants to do, and don't explain it away as harmless.

**Answer-binding limitation (applies to approve / deny / answer)**: the current CLI re-reads the pending item and takes no expected-requestId/CAS; two reads, or claiming a single-person operation, does not prevent cross-answering. Only execute the answer when a verified external serialization covers the whole "check the current request → CLI reads" window; otherwise leave the suspension in place and report the limitation so the user can coordinate safe handling — a human saying "allowed" does not remove the race either. Don't invent parameters or write answer.json directly.

**Question** (the executor asks you a question and wants an answer, not a permission):

1. If the task file has the answer, answer it yourself (without disturbing the user): `answer <id> <values…>` — options by index/value/label, multi-select comma-separated, free text when there are no options.
2. If you cannot answer, ask the person; once you have the answer, `answer` it back the same way.

## Evidence, checkpoints and cutting losses in investigations

**Proof Manifest.** The dispatch template has the executor write `.executor-proof.json` when wrapping up (real exit codes, artifact paths, unverified items); settlement automatically writes `runs/<id>/proof.json`, and `proofSummary` in `status --json` is its digest — **turns without evidence are rejected outright; don't send them to review**. If the file was forgotten, a ```` ```executor-proof ```` fenced block in the final reply counts too.

**Checkpoints.** For long/multi-stage tasks, dispatch with `--checkpoint`: the executor updates `.executor-checkpoint.md` after each stage; on timeout or cancellation the checkpoint is archived automatically and `status` gives a **copy-pasteable resume command** — when you see the `resume:` line, copy and run it; don't manually dig through the worktree guessing progress.

**Investigation stop-loss.** For investigation/locating/reproduction dispatches, pass `--task-type investigate`: the task file states "after the same hypothesis is falsified twice in a row, stop and write a minimal reproduction and report"; past 900 seconds without settlement, `status` shows a `steerHint` (a copyable `--steer` stop-loss command) — send it when you see it; don't let an investigation grind until the timeout.

## Interjecting, following, cancelling

```bash
zcode-executor send <id> "Change of direction: only change A for now" --steer   # Interject while the turn runs, without interrupting
zcode-executor follow <id> [--stream]                     # Follow the background runner; returns as soon as a new result is written
zcode-executor status <id>                                # Read-only snapshot: state, recent tools, queue, how long suspended
zcode-executor cancel <id>                                # Stop: pending items are answered as refusal first, then the turn stops; no more queue pickups
```

- **`--steer` interjects, it does not interrupt**: it takes effect at the next tool boundary, or is queued until after the turn when there is none; to interrupt, `cancel` first, then re-dispatch.
- **Start `follow` as a background task** (`run_in_background`); it calls you back when it exits. Don't wrap it in a foreground timeout — that only cuts off the observer; the turn keeps running.
- `status` is read-only and costs nothing. Phases: `running` in progress, `pending` suspended, `idle` queue empty, `exited` normal exit (read it together with the last result), `stale` the runner died midway (most in need of human attention).
- To watch while it runs, add `--stream`: tool summaries and the forming answer go to stderr.

## Off-peak dispatch and Start Plan dispatch

Before using off-peak (`--offpeak`) or Start Plan (`--start-plan`) quota, read `references/offpeak-and-start-plan.md`:
when to offer off-peak, the `quota` script, the full ticket/queue/resume commands, the exit-code-2 ticket-refusal lookup table, and the cron health check are all there.

## Deeper reference: the Feature Map

Split into five documents by functional area; **pick what you need, don't read them all**: `references/features/README.md` is the guide — 01 basic dispatch, 02 approval gate and Jev, 03 off-peak and Start Plan, 04 watch pane and plugin, 05 credentials and provider selection. Each contains behavior contracts and Gotchas (pitfalls verified on real machines). The repo-level verification entry point is `scripts/control-executor.mjs` (doctor / zero-token / mock-matrix / orphan-check / live-smoke / flake-swarm).

## The two session ids

- Commands always use the **local id** (the `x_` prefix); `sess_…` is only shown side by side in `--json` output, for reconciliation — don't type it into commands.

## What not to do

- **Don't open a running session in the ZCode App** — both sides write the same sqlite with no locking and stomp on each other.
- **Don't dispatch outside the execution copy** — the cwd whitelist is protection, not an obstacle; two agents editing the same files overwrite each other.
- **Don't treat "zcode says it's fixed" as acceptance** (iron rule 2); don't dispatch a fourth round (iron rule 3).
- **Don't put credentials in task files** — they enter the model approval as the authorization basis; with Jev enabled, a redacted summary is sent to TypeSafe.
- **Don't configure the Jev key via shell arguments or environment variables** — the only entry point is the `0600`-protected `review.jev.apiKey`.

## Command cheat sheet

```bash
zcode-executor doctor [--json]                  # Zero-cost self-check: zcode, config, handshake, tiers, the new runner's approval chain, the off-peak interface (⑤ touches the network and leaves one self-check session per run)
zcode-executor doctor --offpeak [--json]        # Only checks the off-peak interface (also leaves one self-check session); only exit code 1 (interface changed) needs action
zcode-executor quota [--json]                   # How many off-peak tickets this tool took today and whether the server allows one now; zero quota, takes no ticket
zcode-executor models [--json]                  # Available models, thought levels, why disabled, which tier each maps to
zcode-executor list [--project keyword] [--json]  # Sessions in the registry: local id, sess_, last result, whether suspended
zcode-executor new --cwd <absolute path> [--title T] [--tier fast|strong] [--mode plan|build] [--thought level] [--deny "tools…"] [--provider id] [--json]
zcode-executor send <id> <body|-> [--task file] [--wait] [--steer] [--timeout sec] [--task-type feature|bugfix|investigate] [--checkpoint] [--stream] [--json]
zcode-executor send <id> <body|-> --offpeak [--task file] [--wait] [--timeout sec] [--stream] [--json]  # Off-peak dispatch: takes a ticket on the spot
zcode-executor send <id> --offpeak --resume [--wait] [--stream] [--json]  # Continue an off-peak dispatch that never wrapped up
zcode-executor send <id> <body|-> --start-plan [--task file] [--wait] [--timeout sec] [--stream] [--json]  # Start Plan quota
zcode-executor follow <id> [--timeout sec] [--stream] [--json]
zcode-executor status <id> [--tools N] [--json]  # Running/idle/suspended/failed-exit, recent tool calls, queue length
zcode-executor cancel <id>                       # Stop: pending items are answered as refusal first; no more queue pickups afterwards
zcode-executor approve <id>                      # Answer a pending approval request; answers allow_once only
zcode-executor deny <id>                         # Answer a pending approval request as refusal
zcode-executor answer <id> <values…>             # Answer a pending question: by index/value/label, multi-select comma-separated
```

- The watch pane shows progress live: in Claude Code type `/zcode` to open it (it opens automatically on dispatch); in DSH, the "zcode tasks" tab in the right sidebar. The pane is view-only, never answering; behind it is the read-only `watch --json`.
- With `-` the body is read from stdin, avoiding shell quoting for long text (replace `SESSION_ID` with the actual session id — the local id from the `list` output; you can set it first with `SESSION_ID=abc123`):

  ```bash
  zcode-executor send "$SESSION_ID" - --task "$WT/tasks/T-xxx.md" <<'EOF'
  Execute tasks/T-xxx.md and self-check against the acceptance criteria item by item before stopping
  EOF
  ```
- `--deny` removes tools when the session is created. **If the task does not need the network, pass `--deny "WebFetch WebSearch"`** (Bash/js/MCP can still reach the network; a true air-gap needs OS-level limits).
- Main-environment credential variables (`ANTHROPIC_API_KEY` etc.) are not passed to the executor; GitHub credentials rely on the local `gh`/git credential helper.
- `id` in `--json` output is always the local id; `cwd` is resolved to the real path when registered (macOS `/tmp` → `/private/tmp`).
- Data directory `~/.zcode-executor/` (change with `ZCODE_EXECUTOR_HOME`): `sessions.json` is the registry; under `runs/<id>/` there are `events.jsonl`, `last.json`, `proof.json`, `checkpoint.md`, `pending.json`, `offpeak.json`, `runner.log`.
