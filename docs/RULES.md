# RULES — Development conventions

> Read this once before writing code. The rules are shaped by this project's traits: zero-dependency Node scripts, one stdio protocol, on-disk files as state,
> and every real-device send costs money. If a rule blocks your way, amend this file first, then break the rule.

## 1. Language and structure

- Node ≥ 22, ESM, `.mjs` file suffix. No TypeScript, no build step. Exception: `types/index.d.ts` is the state type declaration for the watch pane mod, checked only by `claude plugin validate`; it does not participate at runtime.
- Zero runtime dependencies. Adding a dependency requires a written rationale in decisions.md first. Tests use no framework either — `node --test`.
- Code, comments, messages, tests and docs are English; Chinese (`[\u4e00-\u9fff]`) may remain only where it is data — the recognition words of `lib/review/parse.mjs` and of the excuse-comment check, text imitating the real ZCode app, and fixtures of Chinese model output or deliberate non-ASCII round-trips — with each kept group marked by a `CJK data (A|B|C)` comment and listed with its category, reason and character ceiling in `scripts/cjk-allowlist.json`, which `scripts/check-boundaries.mjs` enforces under "no Chinese outside allowlisted data files": any other file containing Chinese fails, and so does an allowlisted file above its `max`.
- Files go where the layering table in AGENTS.md says: protocol layer `lib/appserver.mjs`, `lib/session.mjs`, `lib/providers.mjs`, `lib/offpeak-provider.mjs`, `lib/scrub.mjs`;
  workflow layer `lib/config.mjs`, `lib/credentials.mjs`, `lib/offpeak.mjs`, `lib/offpeak-check.mjs`, `lib/offpeak-send.mjs`, `lib/offpeak-run.mjs`, `lib/registry.mjs`, `lib/tiers.mjs`, `lib/models.mjs`, `lib/runs.mjs`, `lib/queue.mjs`, `lib/run.mjs`, `lib/intent.mjs`, `lib/tool-summary.mjs`, `lib/snapshot.mjs`;
  gate `lib/gate.mjs`, `lib/pending.mjs`, `lib/review/`; shell `bin/`, `lib/cli/`, `skills/`, `templates/`, `hooks/`.
  `hooks/` is a Claude Code mod running in the engine's own environment (no Node): it does not import `lib/`, and its only data source is the `watch` subcommand; pure functions that can be tested live in `hooks/view.mjs` and are tested with `node --test` (decisions D22).
  The only file shared across layers is `lib/errors.mjs` (`ExecutorError`). Before creating a new file, decide which layer it belongs to.
- Layers may only depend downward: shell → workflow → protocol. The gate is invoked by the workflow layer, and the gate depends only on the protocol layer. The protocol layer does not know
  about the `runs/` directory, the ledger, or exit codes. Exception: the shell may use the gate layer's **pure functions** directly (`readPending`, `optionClass`, `questionResponse`),
  so the CLI and the runner share one set of matching rules; no detour through the workflow layer.
- One file, one responsibility. Past five hundred lines, think about splitting a file, not growing it.
- File names in lowercase hyphenated; identifiers in camelCase; constants in UPPER_SNAKE; write a class only for things that hold state (the protocol client counts).

## 2. Terminology

- Code, output, and documentation use the words from [CONTEXT.md](CONTEXT.md) uniformly: session, task file, send, turn, permission request,
  question, gate, hard rule, review (model review), pending, tier, thoughtLevel.
- Do not use judge, verdict (the outcome of model review is called review result), run (the session directory is called `runs/` for historical reasons; the code
  does not create a Run concept), prompt (use send for a delivery, promptText for a prompt).
- Human-facing output is written in Chinese; identifiers, event types, and JSON field names are in English.

## 3. Code style

- Two-space indent, single quotes, semicolons at sentence ends. No hard number for line width: one line says one thing, and don't make people scroll sideways. No formatter; run `node --check` before committing.
- Prefer `export function`; no side-effect-producing statements at module top level (reading files, spawning processes).
- No `default export`.
- Errors use a single `ExecutorError` with an `exitCode`. Throw messages in English that say what to do (`session x_… is not in
  the registry; run zcode-executor list to see the sessions there are`), not stack-trace-style fragments.
- Never swallow errors. Anything caught and not handled is rethrown; if something must genuinely be ignored, add a one-line comment saying why it is safe to ignore.
- JSON-RPC errors record `error.data.details`; the `message` is a one-line summary, not enough for troubleshooting.
- Always `async` / `await`, never mixed with `.then`. Waits on subprocesses and files must have timeouts.

## 4. Comments

- Every file starts with one paragraph: what this file is responsible for, what it explicitly is not, and who it talks to.
- Inline comments say "why", not "what". If the code itself explains it, don't comment.
- When citing facts about the real device, include the source and date: `// verified.md 2026-09-07: unanswered reverse requests are resent once per second`.
- Code brought in from outside is marked in the file header with source, version, and license, and recorded in `NOTICE`. Modified spots are marked `// Changed: …`.
- <!-- CJK data (A): the parentheticals below quote the excuse words the check recognises -->Real architecture/protocol trade-offs are archived in [decisions.md](decisions.md) (continuing the `D` numbering); inline, only cite a number or a protocol fact where necessary. Source comments must never contain excuse wording — English (`workaround`, `hack`, `stopgap`, `temporary fix`, `for now`) or Chinese (`权宜`, `临时方案/补丁/做法/...`) — nor `TODO`/`FIXME`/`XXX` (`scripts/check-boundaries.mjs` blocks these statically; see §1).
- Things to do go into `docs/PLAN.md` (local notes) or the deferred items in decisions.md, never into source comments.

## 5. Output and exit codes

- stdout carries results only: a human-readable summary, or with `--json` one JSON object per line. Progress, warnings, and `--stream` all go to stderr.
- All output goes through `process.stdout` / `process.stderr` (`console.*` too): the entry point wraps both streams and replaces terminal control characters with literal `\uXXXX` (`lib/cli/terminal.mjs`) —
  tool names, rationales, model replies, and file names are all executor-controlled text. Do not bypass it by writing to the fd directly (`fs.writeSync(1, …)`, subprocesses with `stdio: 'inherit'`).
- Each stderr message is one line and starts with the command name or stage: `new: cwd is not a worktree; creating anyway`.
- The `--json` structure only gains fields, never loses them, and field meanings never change. If one changes, update section 4 of the PRD in sync.
- The exit code table is fixed at 0 / 1 / 2 / 3 / 4 / 5; meanings are in the PRD. New cases fold into existing codes; no new codes.

## 6. On-disk state

- The data directory is resolved from config exactly once; all paths are absolute.
- Writing a JSON file goes to a temp file in the same directory first, then `rename`, so nobody reads a half-written file. Temp file names carry a random segment and are created exclusively (`wx`): a guessable name invites a pre-planted symlink.
  Use `writeJsonAtomic` / `writeFileAtomic` from `lib/config.mjs`; don't roll your own temp names (the gate layer's `pending.json` cannot import the workflow layer, so it has its own copy of the same logic).
- Files this tool writes are 0600, and `runs/` plus its subdirectories are 0700 (`PRIVATE_FILE_MODE`, `PRIVATE_DIR_MODE`, `ensureRunsDir` in `lib/runs.mjs`). The data directory root is not tightened: the default worktree root also lives under it.
  That layer of protection targets other users on the same machine; the executor and the runner are the same user, and guarding against it is the gate's job (§8).
- `events.jsonl` is append-only, one object per line, and this project's own event `type` starts with `executor.`.
- Times are always ISO 8601 UTC strings.
- `runs/` and `worktrees/` stay out of the repository; tests use `mkdtemp` for temp directories and clean them up in `after()`.
- `~/.zcode/v2/config.json` is read-only, never written; a read apiKey is written only into a 0600 temp personal provider file created via mkdtemp
  (decisions D14), deleted when the subprocess winds down, and it never enters `runs/`, logs, or any output.
- `~/.zcode/v2/credentials.json` is likewise read-only, never written; only the four keys needed by account-type coding plans are decrypted, and off-peak sends additionally decrypt `zcodejwttoken` (D20 — memory and JSON-RPC parameters only, never written to disk); all other keys are never read or decrypted;
  a decrypted key gets the same treatment as the apiKey from config.json (decisions D19).

## 7. Protocol layer

- Every request carries a timeout; a timeout counts as a failure and names the method.
- Reverse requests are deduplicated by `params.requestId`; without a requestId, by "method + full parameters" (a resend has byte-identical parameters; different parameters mean a different request).
  Answers already produced are kept only until the turn boundary and cleared at the start of `Session.send`: when the peer reuses a requestId, last turn's approval must not be replayed to the new request. A reverse request with no handler gets a `-32601` error and one stderr line —
  never leave it unanswered (an unanswered peer resends every second). **Exception**: permission requests and questions are taken over by the session layer; when no handler is given, they are deliberately left unanswered so the turn halts (that is pending),
  and the client keeps only the most recent 5 envelope ids per request and answers only those (validated on a real device: approve after 75 seconds of pending works).
- Unknown event types are stored as-is, without erroring.
- The approval reply shape is `{decision:'allow'|'deny'}` (verified.md "Approval"); before allowing, confirm the options contain an item with `kind` `allow_once` — if not, escalate to a human.
- The subprocess's stderr is forwarded entirely to this process's stderr with a `zcode:` prefix.
- The spawned zcode subprocess does not inherit the host agent's own credential environment variables (`HOST_CREDENTIAL_ENV` in `lib/appserver.mjs`, whether they come from this process's environment or the caller's `env`).
  To add a name, add it to that table; do not switch to an allowlist — miss one entry like `HOME` or `PATH` and functionality breaks.

## 8. Security floor (not bypassable at the code level)

- Model review's only exits are allow and ask. No code path replies deny to zcode, except a human running `deny` and `cancel`.
- `approve` allows only when the options contain `allow_once`, and only for that one time. No "always allow" is implemented. The check uses `hasAllowOnce` from `lib/pending.mjs`,
  shared by all three sites — gate approval, pending persistence, and `approve` — never written separately.
- The runner only accepts a reply from `answer.json` whose requestId matches the current pending; mismatches are dropped: an answer left over from the previous round must not approve this round.
- The allowlist check runs once at `new`, and again against the ledger's cwd when the runner starts.
- API keys, tokens, and similar strings are never printed. Only two places may store them on disk: D14's 0600 temp personal provider file, and `review.jev.apiKey` in the user-configured `~/.zcode-executor/config.json` (D15; when it holds a key, the file must be owned by the current uid, a regular non-symlink file, and no looser than 0600). `doctor` only reports whether a key is configured, never the key itself.
- The hard-rule table is a code constant and reads no config. The two mechanical hard rules (boundary breach, self-guard) live in `lib/review/hard.mjs`: for any new check, the failure direction can only be escalate-to-human; anything unjudgeable hits by default, and no ask path may be turned into auto-allow or auto-deny.
- Path boundary checks must never fold first and resolve later: `path.resolve`, `path.normalize`, and `fs.realpathSync` (whose JS implementation starts with `path.resolve`) lexically collapse `link/..`,
  while the kernel enters the link target first and then backs up one level. Boundary decisions go through `hard.mjs`'s segment-by-segment resolution.
- If the executor touches this tool's data directory or invokes this tool's CLI, mechanically escalate to a human (`lib/review/self-guard.mjs`). Only plain, explicit forms are recognized; the interception surface is never widened — worktrees live inside the data directory by default, so widening it means an ocean of false positives (decisions D23).
- Model review's intent reads only the task snapshot kept at enqueue time (`runs/<id>/tasks/`), never the original file in the worktree: the executor can modify that file.
- Processes the runner itself spawns inside the worktree (the approval probe's git) do not go through the gate; any repo-config switch that could make them run a program is turned off on the command line (`GIT_SAFE_OPTIONS` and `filterOverrides` in `lib/review/evidence.mjs`).

## 9. Testing

- One case per external behavior; case names describe the behavior, not the implementation: "cwd outside the allowlist exits with code 2".
- Assert three things: the exit code, the stdout JSON, and the on-disk files plus the mock's recording file. Never assert how many times an internal function was called.
- Tests run only against `test/mock-appserver.mjs` and `test/mock-offpeak.mjs` (the off-peak service). `npm test` never touches a real device or spends quota, under any circumstances.
- Real-device scripts live in `scripts/` with `real-` in the name; a script that spends quota prints "this will spend quota" before running and requires `--yes`.
- Cases that started background processes SIGKILL them all in `after()`, including subprocesses of subprocesses; mocks die on their own via stdin EOF.
- Scenario JSON used by tests lives next to the case; no fixtures directory.
- When changing protocol-layer behavior, change the mock first, then the client, so the mock remains "a replica of real-device behavior"; scenario fields note the real-device fact they correspond to.

## 10. Commits

- One task is one to a few commits; each commit must pass `npm test` on its own.
- Commit messages are in English, first line `<scope>: <what was done>`, with the scope being a layer or command name: `protocol: deduplicate reverse requests by requestId`,
  `send: --wait timeout now sends session/stop`. The body says why; it does not restate the diff.
- Never commit `runs/`, `worktrees/`, logs, or temp directories.
- Development happens directly on the main branch; tasks dispatched to the executor are done on `task/T-<number>` branches and merged after acceptance.

## 11. Documentation

- Change [PRD.md](PRD.md) or [SPEC.md](SPEC.md) first when behavior changes, then change the code.
- New real-device findings go into [verified.md](verified.md), dated, noting which version.
- Trade-offs go into [decisions.md](decisions.md): what was decided, why, and under what conditions to revisit.
- New vocabulary enters [CONTEXT.md](CONTEXT.md) before it is used.
- Bringing in code updates `NOTICE`.
- After finishing a task, check it off in `docs/PLAN.md`; at the end of a phase, record checkpoint results in the corresponding handoff. Both are local notes and stay out of the repository.
