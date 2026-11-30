# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

`OneStepAt4time/zcode-executor` is our fork of `KyoMio/zcode-executor` (upstream 0.7.0). It is a zero-dependency Node plugin for Claude Code: Claude hands a task to the local ZCode agent (app-server protocol) in an isolated git worktree, a permission gate (hard rules, optional model review, self-guard) decides each tool request, and Claude accepts the result by `git diff` and tests, never by the executor's report.

The fork is the **primary installed plugin** (`~/.claude/plugins/cache/zcode-executor/zcode-executor/0.7.0`, reinstalled from this repo's `main`). It exists to carry fixes upstream does not have. Read `docs/CONTEXT.md` (vocabulary), `docs/RULES.md` (conventions) and `docs/decisions.md` before changing behavior. This repo is also a tool used by another project (MaxFarm); changes here must not depend on MaxFarm.

## What the fork adds over upstream

- Windows self-guard fix (backslash paths were a false positive); three tests fail without `flattenBackslashes`.
- Plan mode: `new --mode plan|build`; a plan appears as a pending of kind `plan` and is approved or corrected from the CLI. `answer` on a plan declines it and ends the turn; the next `send` yields a new pending plan. `lib/run.mjs` re-arms plan mode with `session/setMode` before every turn of a plan session and fails the turn (sends nothing) if the switch fails.
- Everything English. The only Chinese allowed is data needed to recognise ZCode/Z.ai output, listed per file with counts in `scripts/cjk-allowlist.json` and enforced by `scripts/check-boundaries.mjs`. A new CJK character outside the allowlist fails the check.
- Custom Anthropic-compatible models (vLLM and the like): provider entry in the ZCode config, reasoning variants `enabled`/`disabled`, separate profile via `ZCODE_EXECUTOR_HOME`. Documented in the README.

## Build, test, run

Node **>= 22.5** is required (`node:sqlite`). The default `node` on this machine is v20 and fails; put Node 24 first on PATH: `E:\tools\node-v24.22.3-win-x64`. No build step, no dependencies.

```
node --test test/<file>.test.mjs               # one file
node --test --test-reporter=tap test/*.test.mjs # all (one hanging file stalls the run on Windows)
node scripts/check-boundaries.mjs               # layering, CJK allowlist, documented test count
node scripts/check-types.mjs                    # npm run verify
npm test                                        # tests + doc version + boundaries
```

Numbers to keep in mind (2026-11-30): fork main = 934 tests, 897 pass, 0 fail, 37 skipped in 46 files; the original fork state was 905/794/85/25. `dsh-plugin/` has its own 103 tests, 83 pass and 20 fail, identical on upstream 0.7.0 and not run by `npm test`. When the number of tests changes, `check-boundaries` asks you to update the documented count (`docs/` text): do it as the script's message says.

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
- The gate's `intent.mjs` re-reads the whole `events.jsonl` on every permission request; a 24 MB file crashed the runner with a native realloc assertion (task T1 below fixes it).
- ZCode ignores `limit.context` of a custom provider: sessions report `contextWindow: 1000000`, so auto-compaction is derived from the wrong window. The personal provider file has an empty `modelConfigRules.providerModelRules`; the app's schema accepts `{providerId, modelId, config:{properties:{contextWindow}, optionSpecs:{maxOutputTokens:{max}, reasoningLevel:{values}}}}` (task T4 below).
- A config JSON with a BOM is rejected by the plugin parser. On Windows write config files without BOM (for example `[IO.File]::WriteAllText(path, text, (New-Object Text.UTF8Encoding $false))`) and do not use `Set-Content -Encoding utf8`.
- Windows PowerShell 5.1 flattens `ConvertTo-Json` arrays of one element and mangles nested depth; prefer a `node -e` script to write JSON.
- `deny` takes the reason as a positional argument: `deny <id> "text"`.

## Working model

Claude Code orchestrates here and does not write the code of a task by default:

1. Write a short brief (`~/.zcode-executor-spark/briefs/T<n>-<name>.md`): goal, files in scope, exact behavior, offline tests with hardcoded expectations, a mutation check for every new test, the verify commands and a fixed report format. The ZCode skill `worktree-executor` (`~/.zcode/skills/worktree-executor/SKILL.md`) carries the common rules (small steps, one commit per step, no scratch files, English only, no secrets).
2. Create a worktree of this repo under `E:\zcwt\<branch>` from `main`, `new --cwd` it, `send` the brief. Briefs must not name secrets.
3. `E:\zcwt\babysit.ps1 -Map <json of {id,wt}> -Out <log>` supervises: it approves Edit/Write inside the session's own worktree and a short allowlist of Bash, and logs everything else as `NEEDS-HUMAN` without answering. Use a Monitor on the log for `NEEDS-HUMAN|final outcome|DONE`.
4. Review: `git diff main...<branch>`, run the touched test files and the full suite in Node 24, run the mutation check yourself on at least one new test, then merge to `main`. Executor reports are claims, not evidence.

Claude writes code itself only when the executor is unusable, and says so in the report.

### Which model runs the executor

- ZCode GLM quota (GLM-5.4 strong, GLM-5.3-Flash fast) is **exhausted until about 2026-12-06** (error 1310). Do not retry it.
- Work therefore runs on `thinkingcap`, a vLLM server on a DGX Spark reached over Tailscale, 256k context, Anthropic-compatible. Profile: `ZCODE_EXECUTOR_HOME=~/.zcode-executor-spark` (preferredProvider `vllm-spark`, both tiers `thinkingcap`, review off, allowedRoots include `E:/zcwt`). The provider entry lives in `~/.zcode-executor/zcode-config.json`. The server address, key and SSH login are in `deploy/SPARK_VLLM.md` of the MaxFarm repo (git-ignored). Never copy them into this repo, a brief, a commit or a report.
- The Spark has limited memory: about 18-20 tokens per second per request, KV cache for roughly four 256k sequences, two parallel requests still run at about 21 tok/s each. Run at most 3 sessions in parallel, one file per task, short briefs, edits instead of rewrites.
- Open goal item: prove the final plugin with GLM-5.4 and GLM-5.3-Flash once quota returns (a task with outcome `done` and writes inside the worktree). Until then the real-session proof of plan mode was done on `thinkingcap`.

## Current work (2026-11-30)

Wave 1 on `thinkingcap`, branches off `main` 19ee99c in `E:\zcwt`:

- T1 `t1-gate-tail`: `forEachEventLine` in `lib/runs.mjs`; `gatherIntent` and `gatherPriorActions` in `lib/intent.mjs` stop loading the whole `events.jsonl`. New `test/intent.test.mjs`.
- T2 `t2-test-runner`: `scripts/run-tests.mjs` (one process per test file, timeout, TAP totals) and an npm script `test:files`.
- T3 `t3-dsh-triage`: report only, `docs/dsh-plugin-test-triage.md` on why 20 of 103 `dsh-plugin` tests fail.
- T4 `t4-model-rules`: `buildPersonalProviderConfig` emits `providerModelRules` (context window, max output, reasoning levels). After merge, check live that a session reports `contextWindow: 262144` and a matching auto-compact threshold; if it still says 1000000 the fix is not enough.

Not merged until reviewed. Other leftovers: the plan round-trip script `E:\zcwt\plan_cycle.ps1` auto-approve reads `input.file_path` but the status JSON field is `filePath`; leftover directory `~/.zcode-executor-spark/worktrees/plan-cycle` could not be deleted (in use); the `mf-*` worktrees in `~/.zcode-executor/worktrees` belong to a MaxFarm session, do not touch them.

## Git and secrets

- Branch from `main`, merge with `--no-ff` after review; `main` is the only long-lived branch. Push to `origin` (OneStepAt4time/zcode-executor), never to upstream KyoMio.
- Commit messages and code are English. No `Co-Authored-By`, `Claude-Session` or "Generated with" lines, in commits and PRs alike.
- No keys, tokens or passwords in the tree or history (checked clean on all 37 fork commits). Provider keys exist only in `~/.zcode-executor/zcode-config.json` and in a temp file the runner writes with mode 0600 and deletes on exit.
- Do not run anything that hits the real ZCode app from a test; tests use `test/mock-appserver.mjs`.
