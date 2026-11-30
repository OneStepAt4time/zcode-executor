# DSH plugin (dsh-plugin/)

The DSH (DeepSeek Harness) half: it wires the local [zcode-executor](../) (the dispatch executor where
Claude Code is the foreman and local ZCode (GLM) is the executor) into DSH.
Two things — agent teaching + a watch pane:

1. **Dispatch teaching** — a SKILL.md symlinked into `~/.dsh/skills/` teaches the DSH agent the full dispatch flow (write the task file, create the worktree,
   `new` / `send --task` / acceptance, merge), plus a short announcement attached to the system prompt: rework/re-review in the original session, non-blocking progress, and routing pendings per authorization (answer-safety conditions in the skill).
2. **Watch pane** — an official right-sidebar "zcode tasks" tab showing the current project's zcode sessions live: pending (pendings/interrupts),
   running (latest reply rendered as Markdown, the tool in flight, off-peak queueing), and finished — three sections, auto-refreshing within about a second, zero quota.
3. **The boundary doesn't change** — the pane watches only, never answers: no approve / deny / answer controls; pendings are routed by the dispatch agent per the skill's authorization and answer-safety conditions, and only human decisions reach the user.

Data comes from a server-side resident `zcode-executor watch --json` subprocess, pushed to the client through the plugin's own NDJSON stream routing;
the only coupling surface with the zcode-executor repo is this line protocol (see [Architecture](#architecture-overview)).

> This file is written for the next session that receives this package and needs to install it or keep developing it. The full spec is in [SPEC.md](SPEC.md) (including testing decisions and boundaries).
> Development-process records (task files and checkpoint tables) stay out of the repo per the main repo's discipline; they live in the frozen old Gitea repo `kyomio/dsh-zcode-executor`.

## Installation

**The plugin is defined at the repo root**: the root `package.json`'s `dsh` field (the `cordis.patch.yml` bundle + the right-sidebar client);
the npm package `zcode-executor` is itself the plugin. On the desktop plugin page, install by the package name `zcode-executor`;
the App registers the bundle automatically — no `link:`, no manual profile edits.

Local development (changing this directory's source):

```sh
cd /Volumes/MacData/projects/zcode-executor/dsh-plugin
pnpm install
npm run build   # tsc with both tsconfigs + build-client.mjs inlines the client bundle; output lib/ is committed
```

Restart the DSH desktop app for it to take effect (`osascript -e 'quit app "DeepSeek Harness"' && open -a "DeepSeek Harness"`).
First load idempotently creates the symlink `~/.dsh/skills/zcode-executor` → the in-package skill directory
(with the npm install method, npm packaging skips the symlink, in which case it points at the repo root's `skills/zcode-executor`; see src/skill-link.ts;
if the name is occupied by something else it only warns without overwriting — move the occupant away manually and reload the plugin row).

**Installing on the child-client machine** (needed only to watch the main server's tasks remotely from another DSH desktop; see the
[Remote sessions](#remote-sessions-zen-remote-plugin-bridge) section): install `zcode-executor` by package name the same way on the desktop plugin page,
keeping the version identical to the main side (the bridge only handshakes on a match; e.g. `zcode-executor@0.4.5`). The child-client machine **does not need the `zcode-executor` CLI**: for local sessions the pane will show the failure explaining that watch
couldn't start (execPath doesn't resolve to an executable); remote sessions are unaffected — their data is forwarded through the plugin bridge from the main
server and has nothing to do with the local CLI.

**Uninstall**: delete the row from both places above → `pnpm install` → restart. On dispose, the plugin row removes skill
symlinks that still point at this package (never touching other people's files/links), leaving no dangling links.

## Configuration

Three fields for this plugin on the settings page; **changes take effect via hot reload of the plugin row, no host restart** (the fingerprint guard in `src/reload.ts`:
listening for `loader/volatile-update` events + a 2-second polling backstop; when the parsed value changes it `fiber.restart`s the plugin row,
and the watch process and routes are rebuilt with the new config):

| Field | Default | Effect |
| --- | --- | --- |
| `execPath` | `zcode-executor` on PATH | The watch CLI's executable path. A misconfiguration doesn't retry; it enters the `failed` state (see [Troubleshooting](#troubleshooting)) |
| `watchMode` | `always` | `always`: spawn watch as soon as the plugin row loads, resident until the row unloads; `on-demand`: start/stop by the active connection count of stream routes (no process while nobody has the pane open) |
| `announceToAgent` | on | The system-prompt dispatch announcement switch. Off, the agent loses one prompt paragraph; SKILL.md teaching still works (the announcement reloads with the symlink on the row reload, not granularly) |

## Architecture overview

```
zcode-executor watch --json (subprocess, stdout NDJSON line protocol)
        │  hello / session / synced / removed
        ▼
server lib/index.js (the Node half)
  WatchProcess: parses lines into the snapshot table; exit before synced = failed, no retry; exit after = down, restart in 5 seconds
  Three routes (all pass connection.admit first; non-GET always 405 + Allow: GET):
    GET /zcode-executor/stream    NDJSON push (connection-state lines + raw watch lines; a fresh client that is already synced first gets a full pass)
    GET /zcode-executor/snapshot  one-shot full snapshot (polling backstop)
    GET /zcode-executor/repo?cwd=…  resolves the owning repo via git's common data directory, cached in-process
    (since 0.2.0 all three routes may carry ?sessionId=<session id> (the plugin bridge uses it to reroute; see next section): for
     repo it resolves the session's cwd; when given together with ?cwd=, sessionId wins, and an unresolvable one returns {repo:null};
     stream / snapshot are whole-machine data and the server ignores that parameter)
        │  fetch (same-origin with cookies)
        ▼
client lib/client.js (the browser half, official right-pane API)
  store: streams the stream (15-second first-response alarm), falls back to snapshot polling every 1 second + a 3-second stream retry on stream break
  current project: main session cwd (retainedBy.mainView) → workspace path when no session → repo route to swap the filtered repo
  pane: the "zcode tasks" tab (sidebarRightTabs.register + the sidebar.right.pane.tab slot), rendering the three sections
```

**Line protocol contract**: the NDJSON of `zcode-executor watch --json` (hello / session / synced / removed;
the snapshot field table is in section 4 of the zcode-executor repo's PRD). The protocol only gains fields, meanings never change, and the plugin degrades tolerantly on missing fields
(e.g. falling back to `reply` line-by-line when an old CLI lacks `replyMarkdown`). The two repos release independently and don't lock each other's versions.

On host combinations lacking the `webServer` / `connection` services (e.g. an Electron without a web half), the routes and watch
are lazily injected via `ctx.inject` — the whole block isn't mounted but the plugin still loads; likewise, when the client meets an older DSH without the `sidebarRightTabs`
service, it logs one console line and the tab isn't mounted.

## Remote sessions (the zen-remote plugin bridge)

Since 0.2.0 this plugin is a cooperating plugin of the dsh-zen-remote plugin bridge: on machines with zen-remote 2.1+ installed, the plugin registers forwarding declarations for the three routes with its
`zenRemote` service; in a remote session opened by a zen-remote child client, the "zcode tasks"
pane shows the **main server's** tasks (data requests carry `?sessionId=<session id>`, and the child client's zen-remote reroutes requests carrying the
`zr~` virtual session id through the relay to the main server), with "this project" filtered by that session's repo on the main server;
switching back to a local session returns to local tasks.

Three preconditions; missing any one means "unbridged":

1. **Both ends have this plugin installed at the same version** (the bridge handshakes on a three-way match of "plugin name + version + declaration digest");
2. **The main server has dsh-zen-remote 2.1+** (older versions lack the `zenRemote` service, so registration never happens and it stays purely local);
3. **The main server's owner has allowed this plugin to forward whole-machine data in zen-remote's settings under "Plugin bridges"** — stream/snapshot
   cover all zcode tasks on the machine, which is whole-machine data and needs the owner's explicit consent; repo is session-level data and doesn't need this step.

When unbridged, the pane does not degrade to local data (showing local tasks would mix up machines); instead a banner at the top gives the reason, and fetching retries slowly
at no shorter than 5-second intervals, reconnecting automatically once the bridge recovers:

| Banner reason | What the problem is | What to do |
| --- | --- | --- |
| The main server doesn't have this plugin at the same version | The server lacks the plugin, or its version differs from the child client's | Bring both ends to the same version (installation above; the child-client machine installs from the git address with a version tag) |
| The main server hasn't allowed forwarding whole-machine data | The main server's owner hasn't consented to stream/snapshot forwarding | The main server's owner allows this plugin in zen-remote's settings under "Plugin bridges" |
| The relay is offline | The child client's remote link to the main server is down | Wait for the link to recover; the pane retries automatically; if it persists, check both ends' zen-remote pairing and network |
| The main server's zen-remote is too old | The main server's zen-remote doesn't understand the plugin-bridge handshake | Upgrade the main server's dsh-zen-remote to 2.1+ |
| Other (original reason attached) | Declaration mismatches, a changed main server, and other cases | Match against the reason in parentheses; reload the plugin row on both ends once and retry |

Details beyond the banner: local sessions (including when there is no session) fetch without `?sessionId=`, behaving exactly like 0.1;
remote sessions' `repo` requests are likewise forwarded to the main server, resolving the owning repo from that session's working directory there.

## Development and testing

```sh
node --test "test/*.test.mjs"   # 111 cases, zero quota: the pure-logic layer reads src/*.ts directly (relying on Node type stripping,
                                # verified working on local v22.22.3); the server half uses a fake ctx + a stub watch
                                # script (test/fixtures/stub-watch.mjs)
npm run build                   # produces lib/ (committed)
npm run verify                  # both tsconfigs with --noEmit
```

Tests create no DSH sessions and send no messages (dsh-plugins repo discipline). For how the test seams were chosen and precedents, see SPEC "Testing Decisions".

## Acceptance and checkpoint index

There are three real-device checkpoints: **checkpoint A** (after T1, install smoke), **checkpoint B**
(after T5, real-device C1–C5, C7), **checkpoint C** (after T8, real-device C1–C10 in full; C9, the agent really dispatching, is the only quota-spending
step and needs the user present). The real-device checkpoint details (C1–C10) are at the end of SPEC "Testing Decisions".

**Current status (2026-10-07)**: T1–T5, T7–T9 done (87 cases all green, build and verify green, the server really run with the first round's 244 lines complete within 1.0s); T6 done on the machine side
(`npm run preview` real rendering + side-by-side comparison with the mockup fixed four differences;
light/dark theme screenshots re-verified); **real-device checkpoints A/B/C all await acceptance** (require restarting the DSH desktop app and a human pass). Pass checkpoint C before real use.

## Troubleshooting

| Symptom | Meaning and what to do |
| --- | --- |
| Banner "live connection interrupted, retrying" (down) | The watch process died; the server restarts it in 5 seconds and it recovers when up; the client meanwhile falls back to 1-second polling and doesn't backfill changes missed during the break. If it persists: in a terminal, `pgrep -f "zcode-executor watch"` to see whether the process keeps dying |
| Banner shows the failed state (a "can't start" explanation + guidance) | watch exited before the first round of syncing finished (most likely a wrong `execPath` or the CLI not on PATH), **no retry** — retrying would fail the same way. Fix: set `execPath` correctly on the settings page (saving hot-reloads, and watch restarts with the new path). A GUI-launched host doesn't even have node on PATH; a global install falling back to PATH won't save it — see "execPath and GUI hosts' PATH" below |
| Banner "no access (admit denied): the local login may have expired; signing in to DSH again restores it" (snapshot replies 401/403) | The transport is actually fine; the root is auth: sign in to DSH again and the next polling round recovers — no plugin config changes needed |
| The plugin page shows active but the right pane has no "zcode tasks" tab | The host lacks the `sidebarRightTabs` service (DSH too old); the client console has one line explaining. This plugin pins peers `^0.1.7-rc.2 \|\| ^0.2.0-rc.1 \|\| ^0.2.1-alpha.1 \|\| ^0.2.2-alpha.0`; re-check after upgrading DSH |
| `~/.dsh/skills/zcode-executor` wasn't created / the agent won't dispatch | Look in the plugin page or host logs for a `[dsh-zcode-executor]` warn: link creation failed (non-fatal) or the path is occupied by something else (foreign — move the occupant away manually and reload the plugin row) |
| Pane data is frozen but the banner shows no error | watch simply has no lines when idle (no session running); confirm there really is an active session on the zcode side, or switch to "all projects" to check whether the repo filter is wrong |

**execPath and GUI hosts' PATH**: a DSH launched from Dock/Finder usually has a process PATH of only
`/usr/bin:/bin:/usr/sbin:/sbin` — it can't find a globally installed `zcode-executor`, and the node that the CLI shebang
`#!/usr/bin/env node` needs isn't there either (a pane reporting `spawn zcode-executor ENOENT`
is usually stuck at this layer; `npm install -g` plus clearing execPath won't save it). The reliable fix: make a wrapper script that doesn't depend on
PATH (absolute paths for both node and the CLI, `chmod +x`) and put its absolute path in `execPath`:

```sh
#!/bin/sh
exec /absolute/path/to/node /absolute/path/to/repo/bin/zcode-executor "$@"
```

(This is exactly how the local acceptance on 2026-10-07 was unblocked; the example lives at `~/.local/bin/zcode-executor`, with node at
`~/.local/bin/node` and the CLI at `/Volumes/MacData/projects/zcode-executor/bin/zcode-executor`.)

## Known boundaries

- **The pane watches only, never answers**: pending approval requests / questions are routed by the dispatch agent per the skill; neither the pane nor any other part of the plugin
  has answering controls. Autonomous answering remains bound by host instructions, task authorization, and the CLI's request-bound safety conditions; the plugin does not modify the executor's gate.
- **v1 is Chinese-only**: the copy is hard-coded Chinese, with an interface left in the locale pipeline but no dictionary filled.
- **Shipped in npm with the main package**: the plugin is defined in the root `package.json`, and when `zcode-executor` releases by tag it is packaged together via the root `files`
  (including `cordis.patch.yml` and `dsh-plugin/lib`); the desktop plugin page installs directly by package name — see [Installation](#installation).
- **Visual polish (T6) awaits real-device feedback**: the information architecture aligns with the CC mod and mockup/pane.html is the layout baseline, but the icon mapping table,
  density, and item-by-item checks across the two themes need a manual pass on a real device.
- The finished list holds at most 20 entries: within 30 minutes of ending it becomes a card, after that it shrinks to one line (a line expands into a card to see the reply; the card's "collapse" folds it back); reply folding replicates the CC mod semantics — a line with content of at most two lines of block Markdown shows directly, beyond that it collapses the first two lines by default with "expand reply" for the full text (fixed late on 2026-10-07: under the earlier "always collapse to one line" spec, a single-paragraph reply with no line breaks and the beginning of every new message while running were hidden entirely by CSS, invisible on the pane). The pane raises no toasts and no tab badges (the official registration surface has no badge field).
- The reply the pane shows is the latest message in the watch snapshot (advancing with the turn while running; the final reply once finished), **not** the full session history; for the full text go to the dispatching conversation or the zcode side. The finished card's "final reply" relies on `lastMessageText` that zcode-executor ≥0.4.5 writes into last.json (present in the local working tree since 2026-10-07, with existing data backfilled); when an older CLI lacks the field it falls back to the whole turn's concatenated text, with no plugin-side change needed.

## Pre-release checklist

- [ ] In SKILL.md (root `skills/zcode-executor/`), replace the hard-coded local CLI absolute-path examples with derivable forms
      (`command -v` / `npm root -g`) and remove the local volume paths — keep this as a todo when merging the merged skill.
- [ ] Re-check the DSH version dependency: re-run the official compatibility check for peer range `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-alpha.1 || ^0.2.2-alpha.0` when DSH 0.3 releases (SPEC "Further Notes"), and use `dsh plugin allow-version` to exempt if necessary.
- [ ] Child client (zen-remote plugin bridge) versions aligned on both ends: match the npm version number released by the main repo.
