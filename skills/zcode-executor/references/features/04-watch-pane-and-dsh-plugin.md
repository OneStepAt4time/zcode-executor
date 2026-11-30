# 04 · The watch pane and the DSH plugin

## The watch --json line protocol

`watch` is read-only and long-lived: it watches all sessions in the registry and, whenever a snapshot changes, outputs one **complete snapshot** (single-line JSON). It is the only data source for the Claude Code watch-pane mod and `dsh-plugin/` — the plugin's only coupling to the CLI is this line protocol.

**Behavior contract**:

1. Snapshots are complete, not incremental — consumers don't merge state; they replace the whole line.
2. All exit conditions exit with 0: stdout EPIPE (the reader disconnected), the parent process is gone (ppid became 1), SIGTERM/SIGINT. It does not rely on stdin.
3. A file-read error for a single session only skips that session (one stderr line, `watch: <id> <reason>`); only 10 consecutive failed reads of the registry exit with 1.
4. The polling parameters come from environment variables (`ZCODE_EXECUTOR_WATCH_POLL_MS` etc., defaults 200ms / 2000ms idle / 300ms debounce), not from CLI flags.

## Claude Code hooks (hooks/)

**Red line: hooks/ runs in an environment without full Node capabilities; importing root `lib/` (including `lib/errors.mjs`) is absolutely forbidden** — the static scan (check-boundaries) goes red immediately; keep shared small logic self-contained inside `hooks/`. The only channel between hooks and the backend is stdio single-line JSON.

## dsh-plugin/

Its only coupling to the CLI is spawning `watch --json` and consuming it line by line. **Importing root `lib/` is forbidden** (the same static red line). The plugin's own SPEC and mockup live autonomously inside the `dsh-plugin/` directory.

## Gotchas

1. **Control characters in the output are neutralized** (audit D9-①): control characters in executor-controlled text (suspension echoes, streamed replies) are replaced with visible escapes, but newlines/tabs are kept, and `--json` parses them back exactly — consumers must not escape a second time.
2. **watch's phase text is the Chinese human-readable form** (执行中 / 挂起 / 执行进程已中断 — "running" / "suspended" / "run process interrupted") — machine consumers use the raw `phase` field value; don't parse the Chinese.
3. **The `watch` snapshot does not include `proofSummary`**: `proofSummary` is provided only in `status --json`, `runs/<id>/last.json` and the end-of-turn summaries of `send`/`follow`; `prematureStop` or failed commands are the reject signal, and it is `null` when there is no `proof.json` (simply absent, not an error).
