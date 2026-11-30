# zcode-executor Feature Map

The five sub-documents are split by functional area. **Pick one per task; don't read all five** — each one is self-contained, with the commands, behavior contracts and Gotchas (pitfall records, from real-machine verification and real bugs) for its area.

| Document | Covers | When to read it |
| --- | --- | --- |
| [01-basic-dispatch.md](01-basic-dispatch.md) | `new / send / follow / status / cancel`, the worktree whitelist | Dispatching, rework, checking status, stopping tasks |
| [02-permission-gate-and-jev.md](02-permission-gate-and-jev.md) | build-tier red lines, the three-level model review, the Jev pre-screen, `approve/deny/answer` | Handling suspensions (exit code 5), configuring the review chain |
| [03-offpeak-and-startplan.md](03-offpeak-and-startplan.md) | Off-peak dispatch, the Start Plan JWT, quota | The user picks off-peak compute, debugging dispatch failures |
| [04-watch-pane-and-dsh-plugin.md](04-watch-pane-and-dsh-plugin.md) | The `watch --json` line protocol, Claude Code hooks, the DSH plugin | Hooking up the watch pane, writing hooks, changing the plugin |
| [05-credentials-and-providers.md](05-credentials-and-providers.md) | credentials.json decryption, provider multi-source priority | Credentials won't decrypt, the wrong provider is picked, zero-token probes |

Also: the unified verification CLI is `scripts/control-executor.mjs` (doctor / zero-token / mock-matrix / orphan-check / live-smoke / flake-swarm), the entry point for acceptance and troubleshooting; the old `probe*.mjs`/`real-*.mjs` scripts were folded into a compatibility layer.

## Cross-area Gotchas (keep these three in mind before any of the five)

1. **The real body of a ZCode error is in details** — the numeric error code is in `error.code` (`err.details.code`), `error.data.details` carries the method name and the reason, and the top-level message is often boilerplate. Always expand details first when troubleshooting.
2. **Look at `--steer` submission and effect separately** — it can be submitted right after `turn.started` (queued/accepted), but it takes effect at the next tool boundary; injecting right as the turn starts can be lost.
3. **`hooks/` (the Claude Code mod) cannot rely on a full Node environment** — only stdio single-line JSON communication is available, and importing root `lib/` is absolutely forbidden (a static-scan red line; violating it fails the build).
