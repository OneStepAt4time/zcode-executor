# 01 · Basic dispatch: new / send / follow / status / cancel

## Lifecycle

```
new (register, local id) → send (enqueue, runner starts) → the turn runs → follow/status to observe
                                                  → cancel (can stop at any time)
```

- `new`: registers a local session under `cwd` (which must be inside the whitelist) and returns a local id. It does not touch ZCode and costs zero tokens. `--tier fast|strong` picks the model tier; `--thought` picks the thought level.
- `send <id> <body|->`: enqueues the body and starts a detached runner. **`--task <file>` is mandatory by default** (the task is the contract; the approval judges authorization on the enqueue snapshot). `--wait` blocks until the turn settles; without it the command returns immediately — use `follow` or a background wait. Exit codes: `done=0 timeout=3 failed/exited/cancelled=4`, suspended (approval/question) `=5`.
- `follow <id>`: equivalent to attach, waits for the current turn to settle; the output has the same shape as `send --wait`.
- `status <id> [--json]`: phase (`pending/running/stale/idle/…`) + recent events + the proof summary. `--json`'s `pending` includes the redacted `toolName`/`commandPreview` (truncated at 240 characters)/`filePath` — for troubleshooting look here first; no need to dig through `runs/<id>/pending.json`.
- `cancel <id>`: writes a `stop`/`cancel` marker and, with a live runner, sends `session/stop` so the turn settles as `cancelled`; idempotent (when the runner is already gone, it cleans up leftover pending items/queue and exits 0 normally; only an unknown session id exits 2).

## State and file layout

`~/.zcode-executor/runs/<id>/`: `lock` (pid liveness check), `state.json`, `events.jsonl` (the line-by-line event stream), `last.json` (the settlement outcome), `pending.json` (suspension details), `proof.json` (the executor's proof manifest), `checkpoint.md` (the timeout checkpoint). **Acceptance looks at `git diff` and tests, not at the executor's self-report.**

## The worktree whitelist

`allowedRoots` in `config.json` and `cwd` are both passed through realpath before the prefix comparison (macOS `/tmp` → `/private/tmp`: both spellings pass). Not in the whitelist → exit code 2, and the error lists the allowed roots. A non-worktree only warns, it does not refuse; environment variables like `GIT_DIR` coming from git hooks are stripped, and worktree detection is based on cwd itself.

## Gotchas

1. **Turns default to a 3600s timeout**: pass a longer `--timeout` explicitly for long tasks; a timeout cancels the turn and re-dispatching wastes quota — in a timeout scenario, read `runs/<id>/checkpoint.md` first and resume from the checkpoint.
2. **`send` snapshot semantics**: the approval judges the content of the `--task` file at enqueue time. Editing the task file afterwards has no effect on that approval — once you edited it, re-dispatch with `--task`.
3. **Steer's submission moment and its effect moment are two different things**: on the submission side, mock testing showed `--steer` gets queued/accepted right after `turn.started` (no need to wait for the first tool event); on the effect side, the interjection lands at the **next tool boundary**, and when there is none it is queued to run after the turn ends. Injecting right as the turn starts (before turn.started) can still be lost — wait for `turn.started` to appear in events before sending. Since 3.12, `session/send` is refused outright while the turn is busy; interjections go through `v4/command sendText`.
4. **Runner lock**: isolated per session (an atomic `linkSync` lock at `runs/<id>/lock`), at most one live runner per session (a second `_runner` exits 2; a stale lock whose pid is dead is overwritten and taken over by the new runner); it does not protect the same worktree across sessions — don't share one working directory between multiple sessions.
5. **Investigate stop-loss**: with `--task-type investigate`, past 900s without settlement the CLI offers a `--steer` stop-loss injection to fall back to reporting — don't wait forever.
6. **After three or four failed rework rounds in a row, change the task file instead of re-dispatching**: the executor has full judgment; repeated failure usually means the task description was unclear. Write `tasks/T-xxx-fix.md` describing what fell short and dispatch it to the same session.
