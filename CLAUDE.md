# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Read [`AGENTS.md`](AGENTS.md) first: it holds the objective, the layering, the hard constraints, the release rules and the rule that this plugin is developed with itself. This file only adds what is needed to build, test, run and navigate the code, and the current working state. Machine-local paths and where secrets live are in `CLAUDE.local.md` (git-ignored, loaded automatically).

## What this repository is

`OneStepAt4time/zcode-executor` is derived from `KyoMio/zcode-executor` 0.7.0 (Apache-2.0) and independent since 2026-12-01 (no upstream remote). It is a zero-dependency Node plugin for Claude Code: Claude hands a task to the local ZCode agent (app-server protocol) in an isolated git worktree, a permission gate (hard rules, optional model review, self-guard) decides each tool request, and Claude accepts the result by `git diff` and tests, never by the executor's report.

The fork is the **primary installed plugin** (`~/.claude/plugins/cache/zcode-executor/zcode-executor/0.7.0`, reinstalled from this repo's `main`). It carries the fixes the original does not have. Read `docs/CONTEXT.md` (vocabulary), `docs/RULES.md` (conventions) and `docs/decisions.md` before changing behavior. This repo is also a tool used by another project (MaxFarm); changes here must not depend on MaxFarm.


## What the fork adds over upstream

- Windows self-guard fix (backslash paths were a false positive); three tests fail without `flattenBackslashes`.
- Plan mode: `new --mode plan|build`; a plan appears as a pending of kind `plan` and is approved or corrected from the CLI. `answer` on a plan declines it and ends the turn; the next `send` yields a new pending plan. `lib/run.mjs` re-arms plan mode with `session/setMode` before every turn of a plan session and fails the turn (sends nothing) if the switch fails.
- Chat view in the `/zcode` pane (wave 4): every card has an "Open chat" button ("Chat" on the one-line ended rows) that swaps the list for a read-only chat of that session (your messages, the executor's replies, tools with ✓/✕, approvals, result), refreshed every 3 s, with a Back button. Data comes from the new subcommand `zcode-executor transcript <id> [--tail N] [--json]` (`lib/cli/transcript.mjs`, builder `lib/transcript.mjs`, drawing `drawChat` in `hooks/pane.mjs`, wiring in `hooks/register.mjs`). Reasoning text and tool results are deliberately not shown. `register.mjs` needs the real Claude Code engine and has no unit test; it was exercised once with a stub engine and the real CLI (click, load, Back), the real look is the user's check.
- Everything English. The only Chinese allowed is data needed to recognise ZCode/Z.ai output, listed per file with counts in `scripts/cjk-allowlist.json` and enforced by `scripts/check-boundaries.mjs`. A new CJK character outside the allowlist fails the check.
- Custom Anthropic-compatible models (vLLM and the like): provider entry in the ZCode config, reasoning variants `enabled`/`disabled`, separate profile via `ZCODE_EXECUTOR_HOME`. Documented in the README.


- Think before coding. State your assumptions. If a request can mean two things, say so instead of picking one. If something is unclear, stop and ask.
- Simplicity first. The least code that solves the problem. No features, abstractions or configuration nobody asked for.
- Surgical changes. Touch only what the task needs. Match the existing style. Clean up after your own change, and leave other dead code alone (mention it instead).
- Goal-driven execution. Turn the task into something you can check, like a test that should pass, then loop until it does.

## Build, test, run

Node **>= 22.5** is required (`node:sqlite`). The default `node` on this machine is v20 and fails; put Node 24 first on PATH: `E:\tools\node-v24.22.3-win-x64`. No build step, no dependencies.

```
node --test test/<file>.test.mjs               # one file
node --test --test-reporter=tap test/*.test.mjs # all (one hanging file stalls the run on Windows)
node scripts/check-boundaries.mjs               # layering, CJK allowlist, documented test count
node scripts/check-types.mjs                    # npm run verify
npm test                                        # tests + doc version + boundaries
```

Numbers to keep in mind (2026-12-01, wave 1, 2 and 3 merged): fork main = 979 tests, 942 pass, 0 fail, 37 skipped in 51 files (`node scripts/run-tests.mjs`, after the chat view, 2026-12-01); the original fork state was 905/794/85/25. `test/cli.test.mjs` failed once (1 test, name not captured) in a back-to-back run and not in 8 later runs nor in the full suite: unexplained, rerun it alone before blaming a change. `npm run test:files` (scripts/run-tests.mjs) runs one process per file with a timeout and prints one line per file. Under load the root suite can show one stray failure in a file that passes alone (seen once in `test/run.test.mjs`); rerun the file alone before blaming a change. `test/appserver.test.mjs` #61 ("while pending, only the last 5 envelope ids...") used to be flaky because the handler stalled a fixed 500 ms against 50 ms resend timers; it now waits for 8 sends from the mock (`resendIntervalMs: 200`, then 50 ms), is stable over 10 runs, and fails when the cap in `lib/appserver.mjs` is changed.

`dsh-plugin/` has its own suite, not run by `npm test`: `cd dsh-plugin; node --test --test-reporter=tap test/*.test.mjs`. Before (2026-12-01 start): 103 tests, 84 pass, 14 fail, 5 skipped. After wave 3: 119 tests, 0 fail; with `npm install` done in `dsh-plugin` 114 pass and 5 skipped (the 5 symlink tests, EPERM on this Windows), without `node_modules` 104 pass and 15 skipped (the 10 `reload` tests skip with "dsh-plugin dependencies are not installed"). What was fixed: `WatchProcess` now launches through `dsh-plugin/src/watch-launch.ts` (a Windows `.mjs/.cjs/.js` runs through node, a `.cmd/.bat` through `cmd.exe /d /s /c`; 12 tests failed with `spawn EFTYPE` before); the stub-process tests detect death by recorded pid because `child.kill()` is a hard terminate on Windows and the stub's SIGTERM handler never ran; the skill-link teaching test follows a git symlink that Windows checked out as a text file; `client-store` test "snapshot replay replaces the whole table" had a sampling race. Limits: a bare `zcode-executor` or an extensionless script is passed through unchanged (on Windows only an `.exe` resolves from PATH, so set `execPath` to the `.cmd` or `.mjs`); killing a `.cmd` launcher ends `cmd.exe` but may leave its node child until it next writes to the closed pipe. `dsh-plugin/lib/` is committed build output: only `watch-process` and `watch-launch` were refreshed with `tsc`; the rest of `lib/` is an older build that differs from a fresh one in comments and line endings, so run `npm run build` in `dsh-plugin` as part of a release.

npm and plugin messages, with their causes (checked 2026-12-01): (1) `claude plugin list` shows under zcode-executor "The packages it lists were not installed, because its package.json and package-lock.json list different dependencies". Cause, verified by comparing the installed cache copy `~/.claude/plugins/cache/zcode-executor/zcode-executor/0.7.0`: `peerDependencies.react` is `^18.2.0 || ^19.3.1` in `package.json` and `^18.2.0` in `package-lock.json` (devDependencies and dependencies are identical). Fixed in `main` by `npm install --package-lock-only` (commit d53a51c); the note stays until the plugin is reinstalled from a tree that contains it, and `npm install` at the root now prints no warning. (2) The "unset option" message is Claude Code's report for the plugin option `nodePath` (`userConfig` in `.claude-plugin/plugin.json`, optional, default empty): `claude plugin configure zcode-executor@zcode-executor` lists it and says whether it is set; it reads "optional, set" on this machine because `pluginConfigs` in `~/.claude/settings.json` holds the path. Reproduced on 2026-12-01 without touching the real settings: `CLAUDE_CONFIG_DIR=<temp dir>` containing only the installed plugin and an `enabledPlugins` entry (no `pluginConfigs`) makes the same command print `nodePath — Node path (optional, not set)`. So the "unset" message means exactly "no value stored for the optional `nodePath`", which is the state of a fresh install until `/plugin configure` (or `claude plugin configure <plugin> --values-stdin`) saves a value. No change needed: the option is only required on Windows for the watch pane, and its description says so. (3) `dsh-plugin/.npmrc` holds `auto-install-peers=false`, a pnpm-only key, so npm prints `Unknown project config "auto-install-peers"`; harmless (`packageManager` is `pnpm@11`). (4) `claude plugin validate .` warns that `CLAUDE.md` / `CLAUDE.local.md` at the plugin root are not loaded as plugin context; expected for a repo that doubles as a plugin (the git-ignored `CLAUDE.local.md` is not shipped).

When the number of tests changes, `check-boundaries` asks you to update the documented count (`docs/` text): do it as the script's message says.

Running the executor for real needs the ZCode desktop app on this machine:

```
ZCODE_BIN=D:\Zcode\resources\glm\zcode.cjs
ZCODE_CONFIG_PATH=%USERPROFILE%\.zcode-executor\zcode-config.json   # without it the gate reads the wrong config
ZCODE_EXECUTOR_HOME=<profile dir>                                    # optional: separate config/sessions/worktrees
node bin/zcode-executor new --cwd <worktree> --title <t> --json
node bin/zcode-executor send <id> "<message>"      # then status <id> --json, approve|deny <id> "text", answer, cancel
```

The installed copy is what Claude Code runs (`bin` path under the plugin cache). To ship a change: merge to `main`, push, then `claude plugin uninstall zcode-executor` and `claude plugin install`; `plugin update` does not refresh a version-pinned cache.

## Architecture (needs several files to see)

Layers depend downward only (shell, then workflow, then protocol); the exact table is in `docs/RULES.md`.

- Protocol: `lib/appserver.mjs` (JSON-RPC client to the ZCode app-server), `session.mjs`, `providers.mjs` (builds the personal provider file the app reads), `models.mjs`.
- Workflow: `config.mjs`, `registry.mjs` (ledger of `x_` ids), `runs.mjs` (per-session `events.jsonl`, `last.json`), `run.mjs` (the runner process of one turn), `queue.mjs`, `tiers.mjs` (fast/strong), `offpeak*.mjs`.
- Gate: `gate.mjs`, `pending.mjs`, `intent.mjs` (task slips as approval evidence), `review/` (hard rules, model review, self-guard).
- Shell: `bin/`, `lib/cli/*` (one file per subcommand), `skills/zcode-executor`, `hooks/`.
- `dsh-plugin/` is a separate plugin with its own `lib/` and tests.

Facts that are easy to get wrong:

- Pending kinds are `permission`, `question`, `plan`. Plan mode is only valid in plan mode; declining a plan ends the turn.
- `session/setMode` takes `{sessionId, mode}`.
- Custom anthropic-format models accept only the reasoning levels `enabled`/`disabled`; `high`/`low` are rejected.
- The gate's `intent.mjs` used to re-read the whole `events.jsonl` on every permission request; a 24 MB file crashed the runner with a native realloc assertion. Fixed: `forEachEventLine` in `lib/runs.mjs` reads 64 KiB chunks, `gatherIntent` and `gatherPriorActions` only parse the lines they need. Measured on a real 83 MB file: same results, RSS 521 MB to 71 MB. `fs.readSync` returns a number, not an object (this bug was in the first version of the reader).
- ZCode ignores `limit.context` of a custom provider unless the personal provider file carries `modelConfigRules.providerModelRules`. `buildPersonalProviderConfig` now writes `{providerId, modelId, config:{properties:{contextWindow}, optionSpecs:{maxOutputTokens:{max}, reasoningLevel:{values}}}}` per model. Live check: the main turn reports `contextWindow: 262144` for `thinkingcap` (was 1000000). The model list event still shows 200000, but that is only the list. Auto-compaction was verified live on 2026-12-01: a `thinkingcap` session that read about 1 MB of repo files (brief T12, read-only) made ZCode log `compact.auto.started` / `compact.auto.completed` in `~/.zcode/cli/log/zcode-YYYY-MM-DD.jsonl` with `contextWindow 262144`, `effectiveContextWindow 241144`, `threshold 228144`, and it triggered again later in the same turn (the first compaction took about 8 minutes on the Spark). The numbers match the bundle's formula: reserve = max(21000, floor(0.08 x window)), effective = window - reserve, threshold = effective - 13000 buffer. To re-check: grep the log for `compact.auto`; token counts in those lines are redacted.
- A `node --test` started from inside a test inherits `NODE_TEST_CONTEXT=child` and does not run; delete that variable from the child env (scripts/run-tests.mjs does).
- A config JSON with a BOM is rejected by the plugin parser. On Windows write config files without BOM (for example `[IO.File]::WriteAllText(path, text, (New-Object Text.UTF8Encoding $false))`) and do not use `Set-Content -Encoding utf8`.
- Windows PowerShell 5.1 flattens `ConvertTo-Json` arrays of one element and mangles nested depth; prefer a `node -e` script to write JSON.
- `deny <id> "text"` only rejects the tool call: the text never reaches the model (verified in events.jsonl). To tell a running session something, use `send <id> --steer "text"`; a plain `send` queues a new turn that starts after the current one.
- A turn has a 3,600,000 ms limit; a session that spends it probing instead of editing times out with nothing committed.

## Working model

Claude Code orchestrates here and does not write the code of a task by default:

1. Write a short brief (`~/.zcode-executor-spark/briefs/T<n>-<name>.md`): goal, files in scope, exact behavior, offline tests with hardcoded expectations, a mutation check for every new test, the verify commands and a fixed report format. The ZCode skill `worktree-executor` (`~/.zcode/skills/worktree-executor/SKILL.md`) carries the common rules (small steps, one commit per step, no scratch files, English only, no secrets).
2. Create a worktree of this repo under `E:\zcwt\<branch>` from `main`, `new --cwd` it, `send` the brief. Briefs must not name secrets.
3. `E:\zcwt\babysit.ps1 -Map <json of {id,wt}> -Out <log>` supervises: it approves Edit/Write inside the session's own worktree and a short allowlist of Bash, and logs everything else as `NEEDS-HUMAN` without answering. Use a Monitor on the log for `NEEDS-HUMAN|final outcome|DONE`.
4. Review: `git diff main...<branch>`, run the touched test files and the full suite in Node 24, run the mutation check yourself on at least one new test, then merge to `main`. Executor reports are claims, not evidence.

Claude writes code itself only when the executor is unusable, and says so in the report.

### Which model runs the executor

- ZCode GLM quota (GLM-5.4 strong, GLM-5.3-Flash fast) is **exhausted until about 2026-12-06** (error 1310). Do not retry it.
- Work therefore runs on `thinkingcap`, a vLLM server on a DGX Spark reached over Tailscale, 256k context, Anthropic-compatible. Profile: `ZCODE_EXECUTOR_HOME=~/.zcode-executor-spark` (preferredProvider `vllm-spark`, both tiers `thinkingcap`, review off, allowedRoots include `E:/zcwt`). The provider entry lives in `~/.zcode-executor/zcode-config.json`. The server address, key and SSH login are in `~/.zcode-executor-spark/SPARK_VLLM.md` (outside any repo; a copy also sits in the git-ignored `deploy/SPARK_VLLM.md` of a MaxFarm worktree that may be deleted). Never copy them into this repo, a brief, a commit or a report.
- The Spark is slow, not memory-bound: about 18-20 tokens per second for one request, about 15 each with two (30 total, measured), KV cache 11% used with two sessions, prefix cache hit 87%. More parallel sessions do not queue, but each gets slower. Use at most 2 sessions in parallel, one file per task, short briefs, edits instead of rewrites.
- What went wrong in practice and what worked: sessions spend their hour on exploration and probe scripts (temp files, `node -e` experiments) and time out with nothing committed. Brief them with the exact files and lines to read, forbid probe scripts, name the exact edit when you already know it, and send it with `send --steer`. Splitting one brief into two single-file briefs (T1b helper tests, T1c intent change) worked; the one big T1 brief timed out twice. The supervisor must read the full command of a pending Bash request from `events.jsonl` because `commandPreview` is cut at about 240 characters.
- Wave 3 lessons: `send --steer` works but is read between steps, so a session may run one more probe before it obeys; deny that request (`deny` only rejects the tool call) and steer again. Sessions still drift to probes and scratch files when a test fails for a cause the brief did not name: diagnose the cause yourself (two of the four flaky tests here were races in the test, not in the product) and put the exact edit in the steer. One session (T9) hit the 1-hour turn limit after committing a working change; judge the commit, not the report. The babysitter flags as NEEDS-HUMAN any command with an absolute `node.exe` path, any `git checkout -- <file>` (the brief's mutation revert) and any `node -e` that writes: read the full command from `events.jsonl`, approve it when it only touches the session's own worktree, deny the rest. Do not use `sleep` in a Monitor on this machine (not available in the Bash tool); a monitor on a log that does not exist yet needs `tail -F`.
- Review the executor's code yourself: the first `forEachEventLine` had `const { bytesRead } = readSync(...)` (readSync returns a number) and the supervisor's first review missed it; the border-of-chunk tests caught it.
- Open goal item: prove the final plugin with GLM-5.4 and GLM-5.3-Flash once quota returns (a task with outcome `done` and writes inside the worktree). Until then the real-session proof of plan mode was done on `thinkingcap`.

## Watch pane (needs a Claude Code with function-hook mods)

The plugin's `hooks/register.mjs` draws a pane with `/zcode`. On Windows it only starts if the plugin option `nodePath` is set (done on 2026-12-01: `E:\tools\node-v24.22.3-win-x64\node.exe`, stored in `~/.claude/settings.json` under `pluginConfigs`), because it spawns `bin/zcode-executor` directly and Windows cannot run an extensionless shebang script. It shows only sessions whose repo equals the repo of the folder Claude was opened in (all of them when that folder is not a git repo) and reads the default profile, so Claude must be started with `ZCODE_EXECUTOR_HOME=C:\Users\manus\.zcode-executor-spark` to show the Spark sessions. On 2026-12-01 `/zcode` answered "zcode observation panel is now open" in a Claude Code session started with these variables; if `/zcode` fails, the error text says whether node, the profile or the Claude Code version is the cause. Sessions started with plain `send` from a PowerShell tool do not auto-open it (the hook matches a Bash command containing `zcode-executor send`).

## Current work (2026-12-01)

Wave 1 and 2 on `thinkingcap` are merged into `main` (all reviewed, mutation checked by the supervisor):

- T1b/T1c: `forEachEventLine` and the streaming `gatherIntent` / `gatherPriorActions`, with `test/runs-lines.test.mjs` and `test/intent.test.mjs`.
- T2: `scripts/run-tests.mjs`, npm script `test:files`.
- T3: `docs/dsh-plugin-test-triage.md`. Of the 19 failing `dsh-plugin` tests, 12 (`watch-process`) fail because the stub `.mjs` is spawned directly (`spawn EFTYPE` on Windows): launch it as `node <stub.mjs>`; 5 `skill-link` tests need symlink privilege (EPERM), 1 needs a checked-out symlink, 1 file (`reload`) needs `npm install` in `dsh-plugin`. No product bug found. Fixed in wave 3 (T6a-T6d, T7, T8, T13; see the numbers above).
- T4: per-model `providerModelRules` in the personal provider file.

Wave 3 (merged, each reviewed with `git diff main...<branch>`, the touched files re-run and a mutation of my own run on every new or changed test): T6a `watch-launch.ts` + tests (mutations: drop `.mjs`, wrong verbatim flag, drop `/s`, drop `.bat`, drop `.cjs` all fail); T6b `WatchProcess` spawns through it (12 of 13 failed before, 3 after, 12 again with the old spawn restored); T6d pid-based death detection (mutations: no kill in `dispose`, no kill in `stopForIdle`, `dead()` always false all fail; 10 clean runs); T6c a real `.cmd` spawn test, Windows only (mutation: verbatim flag off fails it); T7 skill-link text-symlink read (mutation: helper disabled fails); T8 reload tests skip without deps (mutation: guard always rethrows fails to load); T9 appserver #61 deterministic (cap mutations `> 6` and deleted `shift` fail; 10 clean runs); T13 client-store race (guard removed brings back 3 failures in 6 runs); `package-lock.json` synced; `dsh-plugin/lib` refreshed for the two changed files; auto-compact verified (T12). Wave 4 (merged): the chat view above, T20 `lib/transcript.mjs` (7 tests), T21 `transcript` subcommand (5 tests; 4 of my mutations fail it), T22 `drawChat` + buttons in `hooks/pane.mjs` (3 new tests in `test/view.test.mjs`; 5 mutations fail them), T23 `register.mjs` wiring, T24 the self-guard list (`lib/review/self-guard.mjs` must name every subcommand; `test/review.test.mjs` caught the missing `transcript`). Review found one real bug the executor's test had encoded: `executor.approve`/`deny` carry `requestId` at the top level of the event, not in `payload` (fixed by me in T20, with a mutation that restores the old behavior). T20 and T22 both hit the 1-hour turn limit while probing; I finished their mutation checks. Open: the GLM proof once quota returns (about 2026-12-06); the `lib/` rebuild and the reinstall of the plugin are left to the user. Other leftovers: the plan round-trip script `E:\zcwt\plan_cycle.ps1` auto-approve reads `input.file_path` but the status JSON field is `filePath`; leftover directory `~/.zcode-executor-spark/worktrees/plan-cycle` could not be deleted (in use); the `mf-*` worktrees in `~/.zcode-executor/worktrees` belong to a MaxFarm session, do not touch them.

## Git and secrets

- Branch from `main`, merge with `--no-ff` after review; `main` is the only long-lived branch. Push to `origin` (OneStepAt4time/zcode-executor), there is no upstream remote any more.
- Commit messages and code are English. No `Co-Authored-By`, `Claude-Session` or "Generated with" lines, in commits and PRs alike.
- No keys, tokens or passwords in the tree or history (checked clean on all 37 fork commits). Provider keys exist only in `~/.zcode-executor/zcode-config.json` and in a temp file the runner writes with mode 0600 and deletes on exit.
- Do not run anything that hits the real ZCode app from a test; tests use `test/mock-appserver.mjs`.
