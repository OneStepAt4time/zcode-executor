# 02 · The approval gate and the Jev pre-screen

## The three-level review chain

```
permission.requested → hard-rule red lines (local, zero cost)
                     → Jev pre-screen (optional, enabled by apiKey config)
                     → ZCode fast screen (shares `review.model`/the fast tier and `review.thought` with the slow judge, default low; 300-token budget)
                     → ZCode slow judge (same model and thought level; 2000-token budget)
                     → still unsure → suspend to a human (pending.json + exit code 5)
```

## Invariants (violating one is a bug)

1. **The adjudicator only produces `allow` or `ask`, never a silent `deny`** — a refusal can only be triggered by a human `deny` command. A model `deny` is always downgraded to `ask`.
2. **Any parse error/timeout degrades safely to `ask`** (writes `pending.json`). The parser tolerates Markdown bold (<!-- CJK data (A): a conclusion word the parser recognises -->`**允许**` — "allowed"), surrounding blank lines and common Chinese synonymous verdict lines; "both Y and N appear" counts as N — it defaults to the more cautious side.
3. **The two mechanical red lines** run before any model call: ① `outside-worktree` covers all read/write tools with path arguments and write tools lacking a valid path argument (`ApplyPatch` etc.), parsing segment by segment with kernel semantics (`../` and symlink traversal are judged the same), with `os.tmpdir()` itself (on macOS `/var/folders/...`, not `/tmp`; symlink escapes are still blocked) inside the whitelist; ② `self-modify-approval` intercepts operations that touch the data directory or invoke the `zcode-executor` CLI.
4. **When tool-summary fills in `inputOmitted` arguments it matches strictly by the same tool name** — it never borrows across tools (a real bug in 3.14.1: `Read` stole `Write`'s arguments).

## Human answers

- `approve <id>` / `deny <id>` / `answer <id> <text>`: the answer is written to `answer.json` (with requestId to prevent cross-answering); the runner polls it, picks it up and the turn continues.
- A stale `answer.json` (missing `requestId`, or with a `requestId` different from the current suspension) is discarded outright — this prevents a misplaced answer from landing on a new suspension.
- `send --wait` on an already-suspended session exits 5 immediately, without waiting again.

## The Jev pre-screen

- Config: `review.jev.apiKey` in `~/.zcode-executor/config.json` (any non-blank value enables it). **The key never goes into command-line arguments, environment variables, task files or repository files**; the config file must be `chmod 600` (permissions wider than 0600 are a hard config error).
- Behavior: pass allows directly and ends the review (zero ZCode calls); flag/error/skip fall back to the original ZCode chain. When the body is omitted, there is no valid intent, or a required input was truncated, it **skips locally without an HTTP call** (zero-cost protection).
- No environment-variable fallback, no mode/shadow switches. `review.enabled:false` turns off **all** model review (the runner then does not even send paid requests).

## Gotchas

1. **For troubleshooting, read `error.data.details` first** — the real cause of a model-call error (method name/error code) is in details; the top-level message is often boilerplate.
2. **A suspension is not a danger signal, nor grounds for approval** — check the task file and the existing authorization first; answer what you can confirm per the rules; escalate what is out of scope or unverifiable to the user with the evidence.
3. **A complex command by itself is not a reason for Jev to skip** — skip looks only at input completeness, not at command complexity.
4. **On `createComplete` timeout, call `cancelGenerateText` first (same operationId), then throw** — orphaned generateText calls keep burning money.
