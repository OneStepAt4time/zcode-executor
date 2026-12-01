# AGENTS.md — zcode-executor (OneStepAt4time fork)

A Claude Code plugin. Claude acts as foreman: it hands one well-thought-out development task to the local ZCode agent, which executes it in an isolated git worktree. Claude accepts the result by `git diff` and tests, never by the executor's own report.

This is `OneStepAt4time/zcode-executor`, derived from `KyoMio/zcode-executor` 0.7.0 (Apache-2.0) and independent since 2026-12-01: no upstream remote, no merging from it. It is the primary installed plugin on this machine. [`CLAUDE.md`](CLAUDE.md) adds how to build, test, run and navigate the code; read this file first.

## Objective

1. Delegation that is safe by construction: every tool request of the executor passes the gate (hard rules, optional model review, self-guard) and anything doubtful ends with a human, never with a silent allow.
2. Delegation that is observable: every session leaves `events.jsonl`, `last.json` and a registry entry from which a reviewer can reconstruct what happened.
3. A plugin that other projects can use. Nothing here may depend on a particular consumer (MaxFarm uses it; it is not part of it).

## Develop this plugin with itself

Work on this repository goes through this plugin, with `thinkingcap` on the DGX Spark while the ZCode GLM quota is out. Claude plans, briefs, reviews and merges; the executor writes the code. The procedure (brief, worktree under `E:\zcwt`, supervisor, review, merge) and what went wrong before are in the "Working model" section of `CLAUDE.md`. Two consequences of using the tool to build the tool:

- **The installed copy is the delegation channel.** Claude Code runs the plugin from `~/.claude/plugins/cache/zcode-executor/zcode-executor/<version>`. A bad `main` that is reinstalled breaks the very mechanism used to fix it. Install only after the full suite is green and a zero-token handshake (`new`, `status`, `close`) works from the new tree, and keep the previous `main` commit at hand to reinstall.
- **Claude writes code itself only when the executor is unusable** (for example both quotas out, or the Spark down), and says so in the report. A failing executor for any other reason is a reason to fix the brief or the setup.

Documentation (this file, `CLAUDE.md`, `docs/`) is written by Claude directly.

## Layers

Dependencies point down only: shell, then workflow, then protocol. The gate is called by the workflow layer and depends on the protocol layer only. The exact file-to-layer assignment is the table in [`docs/RULES.md`](docs/RULES.md); `scripts/check-boundaries.mjs` enforces it.

| Layer | Where | Responsibility |
| --- | --- | --- |
| Protocol | `lib/appserver.mjs` `lib/session.mjs` `lib/providers.mjs` `lib/models.mjs` `lib/scrub.mjs` and the off-peak and start-plan providers | Start `zcode app-server --stdio`, pair JSON-RPC requests, route reverse requests, session lifecycle, build the personal provider file |
| Workflow | `lib/config.mjs` `lib/credentials.mjs` `lib/registry.mjs` `lib/runs.mjs` `lib/run.mjs` `lib/queue.mjs` `lib/tiers.mjs` `lib/intent.mjs` `lib/snapshot.mjs` and the off-peak and start-plan flows | Ledger of sessions, per-session event files, the runner of one turn, queue, tiers, task intent |
| Gate | `lib/gate.mjs` `lib/pending.mjs` `lib/review/` | Hard rules, model review, suspend for a human |
| Shell | `bin/zcode-executor` `lib/cli/` `skills/zcode-executor/` `templates/` `hooks/` | CLI, skill, and the Claude Code watch pane mod (`hooks/`, no Node in its runtime, never imports `lib/`, data only from `watch --json`) |

Shared across layers only: `lib/errors.mjs` (`ExecutorError`). `dsh-plugin/` is a separate TypeScript plugin that couples to the CLI only through the `watch --json` line protocol; it has its own tests (`cd dsh-plugin; node --test test/*.test.mjs`: 119 tests, 0 fail, see `CLAUDE.md` for the skips) and is not run by `npm test`. Its `lib/` is committed build output and lags `src/` except for `watch-process` and `watch-launch`; rebuild it with `npm run build` there at release time.

Before creating a file, decide which layer it belongs to and what its one responsibility is. If you cannot say it in a sentence, it is doing too much.

## Hard constraints

- Verify protocol behavior on the zero-token path first (handshake, create, list, close). Every `session/send` to a real model spends quota or Spark time.
- A model review only produces allow or hand-to-human; a rejection also goes back to the human. Claude relays the human step with `AskUserQuestion`.
- Use the vocabulary of [`docs/CONTEXT.md`](docs/CONTEXT.md) (session, task slip, delivery, turn, approval request, question, hard rule, model review, pending, tier, thinking level). Name things for what they are.
- Plain `.mjs`, zero runtime dependencies, no build step. A dependency needs a written rationale in `docs/decisions.md` first.
- `~/.zcode/v2/config.json` and `~/.zcode/v2/credentials.json` are read-only: the first holds plaintext keys and the app rewrites it, the second is the app's encrypted store. Keys read from them land only in the temporary personal provider file (mode 0600, deleted when the runner exits). Never print, log, copy or commit them.
- Code, comments, log messages, tests, docs and commit messages are English. The only Chinese allowed is data that recognizes ZCode or Z.ai output, listed per file with counts in `scripts/cjk-allowlist.json`; a new CJK character fails `scripts/check-boundaries.mjs`.
- Code taken from `zcode-acp` keeps its Apache-2.0 notice and is recorded in `NOTICE`.
- A test must not touch the real ZCode app: use `test/mock-appserver.mjs`. A test that passes against wrong code is worse than none: break the thing it guards and confirm it fails, prefer hardcoded expected values, and state what a test does not cover.
- Debugging: `~/.zcode/cli/log/zcode-YYYY-MM-DD.jsonl`. JSON-RPC error details are in `error.data.details`; `message` is only a summary.
- Types carry invariants and illegal states should not be representable; do not build abstractions for requirements nobody has stated.

## Release and upstream

- The version lives only in `package.json`; `scripts/sync-doc-version.mjs` copies it into the READMEs and the plugin manifests (`.claude-plugin`, `.codex-plugin`, `.github/plugin`, `.grok-plugin`, `.antigravity-plugin`, `gemini-extension.json`, `plugin.yaml`) through the npm `version` lifecycle. `npm test` fails if they drift. The number of tests in the docs is not synced: update it by hand when `check-boundaries` asks.
- The fork has not bumped the version, tagged or published. Do not push a `v*` tag: `.github/workflows/publish.yml` publishes to npm through a trusted publisher configured for the original author's package and is not ours to trigger; the npm name `zcode-executor` is not ours, so an npm release needs a new package name first.
- Shipping a change means: merge to `main`, push to `origin` (`OneStepAt4time/zcode-executor`), then `claude plugin marketplace update zcode-executor`, `claude plugin uninstall zcode-executor@zcode-executor`, `claude plugin install zcode-executor@zcode-executor` (`plugin update` does not refresh a version-pinned cache). Never push to `upstream`.
- There is no upstream remote. If an idea from the original project is wanted, port it by hand and keep the attribution (Apache-2.0, `NOTICE`).

## When to read what

- What to build, how the CLI looks, how the gate runs: [`docs/PRD.md`](docs/PRD.md); implementation and test decisions: [`docs/SPEC.md`](docs/SPEC.md)
- Before writing code: [`docs/RULES.md`](docs/RULES.md) (style, comments, output, files on disk, tests, commits)
- Why it is the way it is, before changing direction, protocol or approval policy: [`docs/decisions.md`](docs/decisions.md)
- App-server methods, events and reverse requests: [`docs/reference/zcode-app-server-protocol.md`](docs/reference/zcode-app-server-protocol.md), then the measurements in [`docs/verified.md`](docs/verified.md)
- The `dsh-plugin/` test failures and their causes: [`docs/dsh-plugin-test-triage.md`](docs/dsh-plugin-test-triage.md)
- Local machine paths, profiles and the Spark: `CLAUDE.local.md` (git-ignored)
