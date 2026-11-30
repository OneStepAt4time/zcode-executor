# Decision log

Each entry records "what was decided, why, and under what conditions it's worth reopening." D1–D5 were set on 2026-09-07; D6–D9 were added the same day during requirements alignment;
D10 was added after the T0.2 probe, D11 was forced out by Checkpoint 1, D12 and D13 were set while doing phase 2 on 2026-09-08;
D14 was added on 2026-09-18 adapting to ZCode App 3.12.2, D15 the same day when the Jev optional fast screen was settled; D16 records this round's approved Jev pre-screen revision, superseding D15's routing and audit scheme;
D17, D18, D19 were added on 2026-09-21 while doing lines A/B/C against the ZCode open source (3.14.0): D17 steers move to v4 commands, D18 the old protocol surface's retirement risk, D19 the account-type Coding Plan source.
D20 was added on 2026-09-27 before implementing off-peak send, after an end-to-end real-device run, and revises D19's read scope. D21 (start-plan send) was added 2026-09-29, removed wholesale on 2026-10-02 because of the captcha gate, reopened 2026-10-09.
D22 (the watch pane as a Claude Code mod) was added on 2026-10-02 while making v0.4.0. D23 (gate self-guard and the security audit's trade-offs) was added on 2026-10-08;
D24 (Jev proxy) and D25 (Jev model alias) were added on 2026-10-28; D26–D28 were added on 2026-11-28 during comment governance (ZCE-7), archiving the runtime, off-peak, and pane/DSH boundary trade-offs from source comments.

## D1 Positioning: the dispatch and acceptance layer; the protocol is someone else's problem

Three third-party projects (zcode-open-bridge, zcode-acp, coder-mcp-bridge) have already been over zcode's
app-server protocol three times; none of them touches "how Claude writes task files, which worktree to dispatch to,
how to queue, how to accept, how to keep accounts." This project does only the latter.

**Explicitly not doing**: protocol-translation products, TUI, remote access, review tooling, generic resource scheduling.

Reopen when: zcode officially ships dispatch/acceptance capability.

## D2 Connect directly to app-server, no ACP in between

The original plan was to go through the ACP transport layer, translated by zcode-acp-server.
ACP is only a common language when simultaneously connecting multiple executors; this project connects only to zcode, so it is one layer of redundant translation.

Connecting directly made three of the original four problems disappear: `session/create` returns a real `sess_` id immediately
(lazy sessions and the list namespace were invented by zcode-acp for editors); `session/close` already existed;
`mode` and `toolDenylist` can be passed at create time; `interaction/requestPermission`
lands directly in our hands. The remaining provider-table sync is a few lines of filtering.

The cost: maintaining our own ~800–1200-line app-server client, with the core ported from zcode-acp
(Apache-2.0, notices preserved). zcode-acp shipped ten minor versions in two days and is steering toward TUI and remote;
the risk of depending on it as a runtime is higher than maintaining our own small client.

Reopen when: zcode changes the app-server protocol faster than we can follow.

## D3 Approval: hard rules → model review → pending for a human

Sessions use `build` mode (which sends approval requests), with an optional `toolDenylist` to physically remove tools.
Approval requests enter the gate:

1. Hard rules are judged first (the few that cannot be cleared).
2. Model review judges via `workspace/generateText`, quota billed to zcode's coding plan,
   without creating a session or polluting the App list. Logic references Claude Code auto mode's fast/slow two-stage approval.
3. If it can't decide, pend: the request is written into `runs/<id>/pending.json`, the connection held unanswered
   (no timeout on the app-server side), `send --wait` returns `blocked`. Claude asks
   a human with AskUserQuestion, then runs `zcode-executor approve|deny <id>`.

**Model review only ever allows or escalates.** Denials also go to a human. This is the precondition for "reviewing itself" being acceptable.

Why Claude Code's native channels were not chosen: MCP elicitation is the only way to pop an external request into Claude
Code's dialog, but it requires the bridge to be a resident MCP service, the prompt to happen during some tool call,
and non-interactive mode simply fails; hooks and `--permission-prompt-tool` point the other way, governing only Claude's
own tool calls. Kept as an upgrade item for the MCP-shell phase.

Reopen when: Claude Code opens an approval entry point for external processes.

## D4 One executor, an independent project

No universal bridge "bridging one front end to many backends." This project connects only to ZCode; what it borrows are patterns
proven in the author's earlier dispatch tools (the runner's life, queue and locks, runs persistence, acceptance), without referencing their code.

## D5 The name: zcode-executor

Repo, plugin, CLI, and skill share the name, symmetric with the author's other dispatch skills; saying
"let zcode do it" triggers it. The name contains no bridge (all three third-party projects are called bridge)
and no protocol name (the protocol is an implementation detail).

## D6 Models are picked by tier, not by name

Both dispatching and model review use the `fast` / `strong` tiers, auto-assigned by name keywords from the list `workspace/readState` provides;
`config.json` can override. Dispatching's thought level defaults to `high`, overridable by `--thought`; model review defaults to `low` (changed 2026-09-08: review only judges whether something is routine work — high wastes time and tokens, and the slow review once burned its budget on reasoning and got truncated).

Model names are not hard-coded because models get refreshed; hard-coding means changing code and the skill at every refresh. Flash-class models' thought levels are not lowered —
the user measured that lowering them hurts quality.

**Provider priority (added after T0.2b)**: the same model can exist under multiple providers, and zcode defaults to the API-Key-metered `builtin:bigmodel`.
We prefer coding plans: config `preferredProvider` > ids ending `-coding-plan` > `-start-plan` > others, chosen only among enabled ones.
The domestic `builtin:bigmodel-*` and international `builtin:zai-*` sites are treated equally — whichever is enabled.

Reopen when: a third, clearly different class of model appears that two tiers can't hold.

## D7 The executor's questions also pend, answered by Claude first

zcode's AskUserQuestion skips hard rules and model review and pends directly; `send --wait` returns 5,
and Claude reads the question to decide whether to `answer` itself or route it to a human.

Not auto-answering "decide per the task file": that would fob off the moment the executor most needs a human. Not denying outright: Claude is the foreman;
most questions are answered in the task file, and it can answer them itself without alarming a human every time.

Reopen when: in practice Claude's wrong-answer rate gets high enough that routing everything to a human is better.

## D8 cwd allowlist, by default only `~/.zcode-executor/worktrees/`

The allowlist stops Claude's slips treating the main checkout as cwd; the hard rules stop the executor's boundary breaches; the two don't overlap.
A non-worktree cwd only warns, never refuses: putting a plain repo in the allowlist is the user's deliberate choice.

## D9 Pure `.mjs`, zero dependencies, no build

The review layer's TypeScript prototype was hand-stripped of types. A few hundred lines don't justify a build;
Node 22.18's runtime type stripping would raise the Node floor and add a second file kind.

Reopen when: ported code exceeds two or three thousand lines and hand-maintaining two copies starts producing errors.

## D10 The provider table must be pushed before creating a session, so we must read `~/.zcode/v2/config.json` (dead since 3.12, see D14)

The T0.2 probe confirmed: connecting directly to app-server without pushing `workspace/updateProviderRegistry`, `session/create` is refused outright
(Model config is missing), and readState can't get the model list either. app-server doesn't read v2 config itself;
only the App and zcode-acp push it. So we must read `~/.zcode/v2/config.json` to build the registry,
with the apiKey inlined to the subprocess.

What stays unchanged: this file is **read-only, never written**; the apiKey appears only in the stdin sent to the subprocess, never on disk, never printed;
providers with empty models or `enabled:false` are filtered out. The old RULES line "check existence only, don't read contents" becomes
"read-only, and the contents never leave the protocol layer."

Reopen when: zcode lets app-server read the config itself.

From 2026-09-18, ZCode 3.12.2 removed `workspace/updateProviderRegistry` / `runtimeModel`; see D14.

## D11 Session creation carries `runtimeModel`; we specify model and provider (dead since 3.12, see D14)

Checkpoint 1 confirmed: after pushing the provider table, create without `runtimeModel` still fails the turn on a provider missing a key, and the default model lands on
the API-Key-billed provider. Carrying `runtimeModel` (model ref + provider definition including inline apiKey) makes both problems disappear.
So `new` always computes the model ref by tier and provider priority, builds the runtimeModel and passes it to create; resume carries none.

Reopen when: zcode lets app-server resolve provider auth itself.

From 2026-09-18, ZCode 3.12.2 removed `workspace/updateProviderRegistry` / `runtimeModel`; see D14.

## D12 The runner is always in the background; foreground commands only read files

The original design had `send --wait` act as the runner in the foreground. But this project must **hold the connection unanswered** during a pending; after the foreground returns with exit code 5 the connection cannot drop,
so the runner must be an independent background process, and foreground `send --wait`, `follow`, `status` only read files under `runs/<id>/`,
while `approve / deny / answer` hand their replies to the runner via `answer.json`. The cost is one more detached process and a layer of file polling.

Reopen when: never.

## D13 `new` does not create a zcode session; the ledger uses the local dispatch id

Confirmed on a real device: a session that never ran a turn cannot resume once its process closes, and create doesn't accept a custom sessionId. So `new` does only the zero-token model validation and registration;
the ledger's key is the local id (`x_` plus 8 hex chars), with the `sessionId` field left empty; on the first send the runner runs `session/create` (with runtimeModel, thoughtLevel,
toolDenylist) and writes `sess_` back to the ledger; everything after is `session/resume`. Every command's `<id>` parameter is the local id.
If the runner's resume reports Session not found (the session was lost on zcode's side) → record the `executor.recreated` event and create again; never fail silently.

Cost: two id systems, local and zcode; `list` shows both columns. CONTEXT.md's "session" entry was rewritten accordingly.

Reopen when: zcode allows custom sessionIds or empty sessions to persist.

## D14 From 3.12 a personal provider file is built in; keys go to a temp file

What was decided: ZCode App 3.12.2 changed the provider table from "the host pushes it to app-server" to "app-server reads two files itself";
`workspace/updateProviderRegistry` and `runtimeModel` disappeared along with it (see D10, D11). We switched to spawning the subprocess with two
environment variables: `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` pointing at the ZCode App's builtin provider file (`zcode-builtin.json`,
a CONTEXT.md entry), and `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` pointing at a personal provider file we write ourselves — containing only
one provider, with providerId fixed as `zcode-executor` (not reusing config.json's `builtin:bigmodel-coding-plan`;
same reasoning as D11: in the new version the `builtin:` / `account:` prefixes carry reserved meanings). `session/create`'s model parameter changed from `runtimeModel` to
`model:{providerId:'zcode-executor', modelId, options:{reasoningLevel}}`, and `workspace/generateText`'s
`modelRef` became the same-shaped `selection`. zcode.cjs also gained a new reverse request,
`interaction/requestProviderRuntimeHeaders` (asking the host for runtime headers before model requests); checkpoint 5 confirmed on a real device that api-key-type
providers never send it (verified.md, 2026-09-18 table row 5); the client keeps the builtin answer in case an account-type provider uses it: with a key it answers
`{headersApplied:true, requestAuth:{apiKey}}`, without, `{headersApplied:false, errorMessage}`.

Why: app-server now reads files itself and no longer accepts a pushed table; both `workspace/updateProviderRegistry` (D10) and
`runtimeModel` (D11) were deleted, so we needed a new way to hand it the key and model table. Every no-disk-write path we tried dead-ends:
`provider/updateAccountConfig` accepts only the `access.type:"zhipu-account"` account-type provider; stuffing in an `apiKey` is
refused outright; the reverse request `requestProviderRuntimeHeaders` only arrives at model-request time, and at session creation the registry still needs the provider
present first — it can't be used to insert one temporarily. Writing the user's own `~/.zcode/v2/provider_config.json` doesn't work either: the App rewrites that file,
it would fight the user's own config, and it violates the "`~/.zcode` is read-only" constraint (RULES §6). So the only way is writing our own personal provider file
for app-server to read.

Where the key goes: the personal provider file lives in a temp directory created with `mkdtemp` under `os.tmpdir()`, mode 0600, deleted in the subprocess's wind-down
`finally`; it never enters `runs/<id>/` (that directory is for later inspection and must not hold keys).

Residual boundary: only when the runner is SIGKILLed or the machine crashes does this temp file stay behind in `os.tmpdir()` — no production path
SIGKILLs the runner; `cancel` uses file signals (`answer.json` / `stop.json`), not process kills; macOS's
`$TMPDIR` itself is 0700 (only the current user can enter) and the system cleans it periodically — two layers of backstop.

Reopen when: zcode provides a way to push api-key-type providers without touching disk; or the legacy `~/.zcode/v2/config.json`
no longer stores plaintext apiKeys (which would dissolve the key-persistence problem at the root).

## D15 Jev is selected by the key in the plugin config for the fast screen, with no shadow stage (historical decision; routing superseded by D16)

> What follows preserves the decision and rationale of the time; it is not the current routing. The original fast-screen replacement, fail-directly-to-slow-review, and `fastReview` write scheme were revised by D16; the constraints on key source, file protection, and no-shadow remain. Historical calibration is not safety or performance evidence for the new route.

What was decided: when `review.jev.apiKey` in `~/.zcode-executor/config.json` is non-empty, the gate's first stage uses a pinned Jev version directly; without a key it falls back to the existing ZCode fast tier + `low` thought level fast screen. Jev only replaced the fast screen; flags and any call/validation failure entered the same ZCode slow review. Hard rules, `allow_once`, the slow review, and pending were unchanged. The first version offered no shadow/off/screen, provider enum, or environment-variable key source.

Why: local historical replay had completed calibration, and the user chose to skip shadow. A config file is more stable for a detached runner than inherited environment variables, and `doctor` can check it deterministically; with one key source there is no priority ambiguity. Letting a Jev failure fall back to the slow review rather than pending outright kept the two-stage model review usable; keeping the slow review on ZCode avoided widening an external service's failure into a storm of human approvals.

Security and data boundaries: a config holding a Jev key must be a regular non-symlink file owned by the current uid, no looser than `0600`; otherwise reading is refused. Only the minimal state under the field allowlist is sent; Write/Edit bodies never leave the machine; paths and credentials are redacted; the key, Authorization, the full state, and raw response bodies never enter events, pending, runner.log, or the app-server subprocess. Jev questions are all independent negative risks, with no "routine operation" or composite confidence. Events keep the existing stage/decision and only attach the reviewer and filtered typed metadata; the slow-review event explains the Jev flag/failure reason via a nested `fastReview`.

Cost: the key sits in plaintext in a config file in the user's home directory, so file owner/mode must be enforced, retiring the old RULES constraint of "no keys on disk except the temp provider file"; this is a trade-off the user explicitly chose for stable reads. Config changes only affect runners started/restarted by commands afterward that re-read config; already-running connections don't hot-reload.

Reopen when: system keychain, enterprise secret store, a custom TypeSafe endpoint/model, or multiple key sources are needed; Jev is unstable enough that "failure falls back to the slow review" is still unacceptable; or the user explicitly needs per-session/per-project switches.

## D16 Jev becomes an optional pre-screen; the original ZCode fast screen is fully preserved

What was decided: per the approved fix-and-hardening plan (`docs/jev-hardening-plan.md`, local notes, not in the repo), Jev is an early-pass layer and no longer replaces the ZCode fast screen. Hard rules and `allow_once` come first; a non-blank `review.jev.apiKey` enables Jev. A pass with sufficient evidence and all five probabilities in range allows early; flag/error/skip, timeouts, illegal responses, and adapter exceptions all enter the original ZCode fast + low fast screen, and only a failed or unparseable result goes to the slow review. An original fast-screen call failure is still `review-failed` / ask; slow-review failure is still ask. Without a key the original chain is preserved; with review disabled, the original pending contract is unchanged.

Why: preserving the original fast screen's chance to judge lets Jev fall back into the existing approval chain when it cannot pass early, instead of forcing the slow review. The pre-screen still holds early-allow power — adding a layer is not itself a safety proof; the necessary-evidence gate, input redaction, response validation, and strict deadlines must all hold simultaneously.

Evidence boundaries: when Write/Edit/MultiEdit bodies are omitted, no valid intent exists, command or authorization info is truncated, or reliable redaction is impossible: local skip, zero Jev HTTP requests. Complexity is not risk: complete, task-relevant pipelines, subshells, batch processing, and project scripts can still be pre-screened; only genuinely missing necessary facts fall back. The original fast screen receives the original action/context and accepts no Jev probability steering; bodies are not uploaded to buy a higher pass rate, and the original privacy surface is not widened.

Audit and diagnostics: each request still has exactly one final `executor.gate`; `preScreen` separately records Jev pass/flag/error/skip, and the final stage/reviewer distinguishes a Jev early pass, a ZCode fast-screen pass, and the slow review. The historical `fastReview` keeps its old Jev-fallback meaning and is not silently repurposed. `doctor` gains `review.pipeline`: with a key `['jev','zcode-fast','zcode-slow']`, without a key the latter two, disabled `[]`, config failure `null` (undeterminable); keeping `fastScreen` compatible does not mean it replaced the original fast screen.

Kept: the config file as the sole key source, owner and permission checks, no environment-variable backdoor, no shadow/mode, pinned model, zero runtime dependencies; no concurrent racing. This round's question dedup and boundary revision upgraded to `approval-v2` (model still `jev-1.13.0`), not yet genuinely recalibrated; the threshold stays 0.20 and is not loosened.

Cost: a Jev non-early-pass adds serial waiting; a local skip skips that HTTP cost. Body-omitted writes no longer enjoy the Jev fast pass. End-to-end latency, early-pass rate, fallbacks, and cost must be compared on the same sample batch; the old real Write passes and the old calibration are historical evidence only and must not be rewritten as "the new route is verified."

Reopen when: paired measurement shows no net benefit and the applicable scope or budget needs shrinking; restoring the fast pass for body-omitted writes, or sending original fast-screen call failures to the slow review, requires a separate decision and acceptance — never smuggled in through this round.

## D17 Steers move to v4/command's sendText; sessions and the event stream stay on the old session/* methods

What was decided (2026-09-21, T6-B): a mid-turn steer no longer sends a second `session/send` (refused since App 3.12.2 with -32010
"A prompt is already running"); it sends a `v4/command` `sendText` command with `requestedDelivery:"guide"`:
on a busy turn it is injected after the next tool batch and before the next model request; with no tool boundary or with attachments, zcode itself falls back to queueing,
executing as the next input after the turn ends — both count as a successful steer (real-device checkpoint 6b: the guide took effect, injected between b.txt and c.txt).
An ACK returning `startNow` means the turn had already ended when the steer arrived and an unplanned turn started; send a v4 `stop` immediately and record it as a failure.
Sessions are still created with the old `session/create` (it's needed for `toolDenylist`, and the model list only comes from it), still subscribing to the old `session/subscribe`,
and approvals and questions still answer the old reverse requests. The protocol layer gains only one thin `AppServerClient.command()` wrapper.

Why: in source, `v4/command` only checks the session exists — it doesn't require subscribing to v4 topics first or a handshake, and sessions created by the old create
are in the table too (confirmed by the local zero-token probe); the desktop App itself uses the old create and v4 commands side by side. v4's `createSession` has no
`toolDenylist`, and the model catalog exists only in the old `session/create` result, so v4 is not made the main path.

Reopen when: any of the old `session/create` / `session/subscribe` / `session/event` returns -32601 (see D18).

## D18 The old protocol surface is on the retirement track; v4 subscriptions and projections deferred

What was decided (2026-09-21): ZCode 3.14 source marks `session/send` (partially), `session/stop`, `session/fork`
@deprecated, with the comment "once the old session/* are removed, v4/ is the only protocol surface." We don't migrate now: the desktop itself still uses the old `session/create`;
migration has no functional benefit, only workload (v4's downstream frames are a projection model of a snapshot plus five delta kinds, ≥1 MiB chunks, requiring an applier).
The trigger is hard-coded: any old method returning -32601 on a new App, or release notes announcing removal of the old `session/*`. The route is written out in
`docs/PLAN-v4.md` line D (`v4/conversation/subscribe` → apply snapshot/deltas → turn end read from
`turnHeader.state` / `control.phase`); D17's `command()` is the starting point; approvals still answer reverse requests and need not become `resolveInteraction`.

## D19 Account-type Coding Plan redeems the platform key from credentials.json, through D14's same path

What was decided (2026-09-21, T6-C): the provider table gains a second source. From `~/.zcode/v2/credentials.json` (the platform API keys the ZCode App
redeems for OAuth-signed-in users, values like `enc:v1:<iv>.<tag>.<ciphertext>`, AES-256-GCM, key =
sha256(`ZCODE_CREDENTIAL_SECRET` or `zcode-credential-fallback:<platform>:<homedir>:<username>`)) only four keys are read:
`oauth:active_provider`, `oauth:<family>:user_info` (for the id), and the two
`account-provider:coding-plan:...:api-key` keys for personal and team plans. The redeemed keys are combined with the baseUrl and model table of the
`account:*-coding-plan` entries in the builtin provider file (`modelRules` regexes match modelId case-insensitively; later matches overwrite earlier ones)
into registry elements shaped like the legacy config.json (`buildAccountProviders`). From there the temp personal provider file, session creation, and model review all follow D14's
existing path with zero protocol-layer changes; the personal file's `access.type` is still `api-key` — the redeemed key is an ordinary platform key,
which is how the App uses it itself. pickProvider's priority gains the two account-type tiers (`preferredProvider` > `account:*-individual-coding-plan`
> `account:*-team-coding-plan` > `-coding-plan` > `-start-plan` > others). A missing source logs only a warning; an error is raised only when
the two sources combined yield no provider at all (the message carries both reasons, and doctor ② reports each source's status on its own line).

Why not `provider/updateAccountConfig`: it accepts only `access.type:"zhipu-account"` account-type entries; stuffing in an `apiKey` is
refused outright; answering the account-type `interaction/requestProviderRuntimeHeaders` needs the same key anyway — one more revision scheme for nothing;
start-plan uses an expiring jwt; and writing the user's `~/.zcode/v2/provider_config.json` would fight the App (already ruled out in D14).

Risks and boundaries: key derivation depends on platform/homedir/username (a new machine or renamed user breaks decryption — when it breaks, report "unavailable" clearly,
never silently); the App signing out deletes the keys from credentials.json, and once the source is gone we fall back to legacy; the key names are the App's private implementation, and a change
makes them unreadable too. credentials.json is read-only and only four keys are decrypted; all other keys (OAuth tokens and the like) are never read or decrypted; a redeemed key gets
the same treatment as config.json's apiKey (RULES §6, §8).

2026-11-19 supplement (App 3.18 enc:v2, issue #6): from 3.18 credentials are stored as `enc:v2:<source>:<first 24 hex of sha256(key)>:<iv>.<tag>.<ciphertext>`.
For the `os` source the key is a 32-byte random value in the system keychain (service `ZCode Credential Encryption`, account =
hex of sha256(resolved credentials path)); on macOS this plugin reads it with the system `security` command; on Windows/Linux the App uses
@napi-rs/keyring (DPAPI/Secret Service), with no equivalent implemented yet — report "unsupported". The `env` source = sha256(managed secret),
with the managed secret from `ZCODE_CREDENTIAL_SECRET` / `ZCODE_CREDENTIAL_SECRET_FILE` / the `credential-secret` file next to the credentials
(32–4096 bytes; a file explicitly named by `ZCODE_CREDENTIAL_SECRET_FILE` is not permission-bit-checked, matching the App). The `credential-source` pin file
accepts only `os\n`; any other pinned value refuses the whole decryption, per the App's behavior. The v1 candidate list follows the App: first the resolved managed secret
(env verbatim > SECRET_FILE file > credential-adjacent credential-secret), then the platform derivation; a key fingerprint mismatch is classified unavailable per the App
(pointing to re-signing in to the App, not upgrading the plugin). The old implementation treated unrecognized `enc:` values as plaintext,
which would misreport v2 ciphertext as "oauth:active_provider is not zai or bigmodel" — now an unrecognized enc: prefix errors out directly.

Reopen when: zcode provides a no-disk-write push method for account-type providers; or keys no longer live in credentials.json / are no longer encrypted this way.

## D20 Off-peak task: we take and queue the ticket ourselves; the turn runs on the official off-peak provider; credentials.json additionally reads `zcodejwttoken`

What was decided (2026-09-27): the off-peak task (off-peak — free with a Coding Plan subscription, not consuming plan quota) is implemented by us for the desktop host's half:
connecting directly to `https://zcode.z.ai/api/v1/off-peak`'s take, poll, and settle endpoints; once the ticket is ready, the app-server first pushes
`provider/updateAccountConfig` to mark the builtin `account:<family>-offpeak-idle-plan` authorized
(`basedOnZCodeBuiltinRevision` = `zcode-builtin:<builtin file revision>:<sha256(builtin file absolute path)>`),
then `session/send` with `modelSelection`, `modelExecution.requestAuth` (JWT, Coding Plan key, ticket id),
`offPeakTaskId`, `offPeakRunType`. For this, credentials.json decrypts one more key beyond D19's four: `zcodejwttoken`,
revising D19's "OAuth tokens and the like are never read or decrypted" — only this one key is opened up; everything else stays unread.

Why: the off-peak server only accepts this JWT; there is no other source. The turn does not send HTTP itself and instead uses the CLI's official off-peak provider: the CLI forces client signing for the
z.ai domain, and only account-type off-peak is exempt; plus the CLI ships the "3105/429 still queueing — retry with backoff" and "3102
ticket expired" judgments. Verified end-to-end on a real device (verified.md "Off-peak task probe"). It is not made the only entry point behind the CLI's reverse request `offPeak/create`:
that one only arrives when the executor's own model requests off-peak; the foreman's dispatches use our own entry; the reverse request can be added later over the same core.

Risks and boundaries: the endpoints and key names are the App's private implementation; if they change, the off-peak road breaks while normal dispatching is unaffected; the JWT has no expiry and broad powers,
getting the same treatment as the plan key — memory, the secrets-redaction list, and JSON-RPC parameters only, never on disk, never in runs/ or logs (the probe confirmed the CLI
doesn't write requestAuth into ~/.zcode/cli); free takes are limited, so retakes of expired tickets are capped; readiness lasts only about 5 minutes and a run at most 3 hours.

Rules (set in the 2026-09-27 grill; details in docs/SPEC-offpeak.md, local notes, not in the repo):
- The entry point is `send <id> <body> --offpeak`; sessions have no type — off-peak is a property of a send. An off-peak send exclusively occupies an idle session: refused if the session has a live runner or
  a non-empty queue (exit 2); other sends to the same session are refused while it queues. The convention is a separate session dedicated to off-peak sends; after completion, the same session can take
  normal or off-peak sends for rework.
- The ticket is taken on the spot; failure (no eligibility, quota exhausted, API changed) exits 2; without `--wait`, success returns 0 immediately; `--wait`'s timeout counts only from
  when the turn starts.
- Model and thought level follow the session; the model must be in the off-peak list; only personal plans of the two families are supported.
- The gate is unchanged: pendings are answered by the dispatcher; model review still uses the normal provider.
- An expired or invalidated ticket is retaken automatically, at most 2 retakes per send, ending as a turn failure (exit 4) when used up; every ending settles the ticket, with 3 settlement retries before
  the hint is left in status only. On macOS, caffeinate prevents idle sleep while waiting and running.
- doctor item ⑤ / `doctor --offpeak` checks four layers at zero quota (credentials, builtin entry, server contract, fake-ticket full chain), concluding
  ok / changed / unavailable / not-applicable, with only changed making the exit code 1; the verified App version is recorded, and a mismatch only hints.
- Not doing: auto-running the self-check before send, scheduled self-checks (users set up their own cron); handling the CLI's reverse request `offPeak/create`; team plans.
- 2026-09-28 user supplement: dispatching **defaults to a normal send**. Off-peak is only offered as an option — before the first dispatch in each conversation, run the zero-quota `quota`,
  explaining "you could switch to off-peak (free, start time server-decided); this tool has used N today and a ticket can/can't be taken now"; only if the user opts in does `--offpeak` go out; rework also defaults to a normal send
  (replacing the earlier "rework over 20 minutes may let Claude decide on off-peak itself"). Rationale: the server doesn't reveal the remaining count, and the roughly 3-per-day allowance is easily eaten by one send's retakes;
  whether to use off-peak should be the user's informed decision.

Reopen when: ZCode puts the off-peak queue into app-server (the CLI queues itself) or offers an official API; or the server starts requiring client signing.

## D21 Start-plan send: the session doesn't switch models; per-turn detour; the host feeds the JWT via reverse request

What was decided (2026-09-29, reopening PLAN-v4 line 3 "start-plan not doing"): `send <id> <body> --start-plan`. A property of the send (D20's same philosophy:
sessions have no type), it enqueues, passes the gate, and times out with the same exit codes as a normal send, with no ticket, no waiting, no settlement; only that turn's model requests detour through the builtin
`account:<family>-start-plan` entry (endpoint `https://zcode.z.ai/api/v1/zcode-plan/anthropic`), consuming Start Plan subscription quota.
send prerequisites (exit 2): the session's model is in that entry's `builtinModelIds` (GLM-5.3-Flash, GLM-5.2, GLM-5-Turbo — GLM-5.3 is not in the table),
the credentials can redeem the family (`oauth:active_provider`) and `zcodejwttoken` (`readStartPlanAuth`; the coding plan key and user_info are not needed),
and the builtin file has that entry. Combining with `--steer` / `--offpeak` / `--resume` is a usage error (exit 1). Before opening its connection, the runner checks the queue head; for a start-plan
item it first puts the JWT into secrets and providerAuth; before send it pushes `provider/updateAccountConfig` to authorize the entry (revision prefix
`zcode-executor-start-plan:`, same shape as D20), and send carries `modelSelection` (per-turn detour) and
`modelExecution:{selectionScope:"execution", memoryExtraction:"skip"}`, recording the `executor.startplan.started` event.

Why this way (2026-09-29, against the local App 3.14.1's zcode.cjs and app.asar; provenance and evidence in docs/tasks/T8-startplan.md):
- The CLI only honors inline `modelExecution.requestAuth` in send parameters for turns with `mode:"off-peak"`; all other zhipu-account (including start-plan)
  cases send the reverse request `interaction/requestProviderRuntimeHeaders` before every model request. So start-plan's auth can only go through the reverse request,
  and appserver.mjs's existing providerAuth hook answer shape (`{headersApplied:true, requestAuth:{apiKey}}`) fits exactly.
- What the App host supplies for start-plan (app.asar `createAccountProviderRequestAuthService.resolveCurrent`) is just
  `{apiKey: <zcodejwttoken>}`: the JWT alone as the credential, no extra headers, no coding plan key needed — credentials.json never had
  a start-plan key key to begin with. This is also why `readStartPlanAuth` doesn't require user_info or the two plan keys.
- The CLI exempts `mode:"start-plan"` zhipu-account from client signing (zcode.cjs `wEs`); a personal provider file is an api-key-type provider,
  and pointing it at zcode.z.ai gets domain-forced signing, while a JWT isn't the `id.secret` shape (verified.md 2026-09-28, "the signing key must have one dot"),
  so the shortcut of "assembling an api-key-type provider into the personal file" is dead; the account type is mandatory.
- `modelExecution.selectionScope` must be `"execution"` (a required literal in the send parameter schema): its semantics are the per-turn detour. Without it,
  modelSelection can land on the session's current model, later normal sends get dragged along the detour, and that runner holds no JWT — the turn can only fail.

Why reopen PLAN-v4 line 3: the note from then (2026-09-21) that "start-plan uses an expiring jwt requiring our own OAuth refresh" was wrong twice —
`zcodejwttoken` was already decrypted in D20 and never seen expiring on a real device; and the host's start-plan requestAuth needs no OAuth refresh either — feeding the same JWT to app-server via the reverse request suffices.

Risks and boundaries: the endpoints and key names are the App's private implementation; if they change, this channel breaks while normal dispatching is unaffected; a busy Start Plan (3008/3009/3010) has the CLI's own
backoff and recovery; on captcha (3007) the CLI asks for runtime headers once more (we answer the same JWT), and when a human must pass the captcha the turn ends in error. If providerAuth
can't answer (credentials gone), the turn fails immediately rather than waiting 180 seconds. The JWT's treatment follows D20: memory, the secrets-redaction list, and JSON-RPC replies only.
No doctor ⑥: missing credentials or entry are caught by send's prerequisite checks, and an API change will surface in the next send's turn error.

Reopen when: the CLI starts accepting other auth sources for start-plan turns; or the builtin entry's mode or model table changes (the model table is read from the builtin file's `startPlanModelIds`; follow the App if it changes).

Real-device verification (2026-09-29, details in verified.md "start-plan send real-device probe"): the implementation worked end to end as designed (authorization push, detour,
host feeding the JWT, requests reaching the zcode-plan endpoint), but the server refused with HTTP 400 `captcha verify failed` — the zcode-plan endpoint requires
an Aliyun captcha (`x-aliyun-captcha-verify-param`), which the desktop App host answers with its embedded captcha SDK and a headless host cannot fabricate;
the CLI's standalone port consequently only supports individual-coding-plan. **Conclusion: the start-plan channel is currently App-UI-dependent;
the executor-side implementation is kept but unusable**; `--start-plan` ends with a clear turn failure (exit 4), and normal and off-peak sends are unaffected.
Reopen condition added: the server drops the captcha requirement for account-type start plan (e.g. issuing platform keys as coding plan does), or provides headless-reusable verification credentials.

**Removal (2026-10-02; reopened 2026-10-09)**: it was once removed wholesale because of the captcha gate above (revert of e26fedb); on 2026-10-09 the server no longer requires human verification for account-type
start plan (reopen condition met), and the old implementation was re-adopted (e26fedb's code and tests); see verified.md for the real-device verification.

## D22 The watch pane is a Claude Code mod, with data coming only from the `watch` subcommand

What was decided (2026-10-02): the plugin gains a watch pane effective only inside Claude Code (`hooks/`, Claude Code's function-hook plugin, colloquially a mod).
Opened with `/zcode`, auto-opened when Claude sends, it live-displays each session's replies, tools, pendings, and off-peak queueing for this project; with a status-bar summary and pop-up hints.
The CLI gains a resident read-only `watch --json` pushing session snapshots, and the mod spawns a `watch` subprocess that lasts until the session ends.

Why this way:
- Dispatched tasks could previously only be polled by Claude via `status` / `follow`, invisible to the human; the mod can draw a pane, status bar, and hints, at zero quota.
- The mod's runtime has no Node and cannot import `lib/`. Having it read `runs/` directly would mean rewriting the phase logic inside the mod (`phaseOf` must check whether the process is alive — the mod can't),
  so data comes only from the CLI and the judgment logic stays in one copy. A resident `watch` pushes rather than the mod polling `status` on a timer: the events file reaches 121MB, and reading it from the start each time is untenable.
- The pane only watches and never answers: approvals and questions are still routed by Claude with AskUserQuestion (an AGENTS.md hard constraint); the pane carries no approve button.
- It shows only the sessions of the repo the current Claude session is in (the owning repo is determined via git's common data directory; see CONTEXT.md).
- The desktop's dynamic icon uses `Svg`'s image mode with CSS animation inside the SVG: measured 2026-10-02, `isInteractive`'s sandbox frame gets refreshed by the host at irregular intervals and flickers visibly, while image mode plays on without flicker (verified.md).

Risks and boundaries: the mod interface is marked early-preview inside Claude Code and may change between versions; so the mod uses only a few interfaces and the logic lives in the CLI. Only Claude Code recognizes mods;
Codex, Gemini, Copilot, and Grok keep only the skill and CLI. Whether function hooks are enabled by default in properly installed plugins is subject to checkpoint measurements.

Reopen when: Claude Code removes or heavily changes the function-hook interface; or pendings need to be answered from the pane (requires changing AGENTS.md's hard constraint first).

Measured (2026-10-02, verified.md "Claude Code mod"): desktop checkpoints W1–W9 reported pass by the user; the pane auto-opened when Claude sent, width normal; `watch`'s first round covered 219 local sessions in about 0.4 seconds, steady-state CPU about 4%.
v0.4.1 (2026-10-03): replies render the latest message as Markdown (the snapshot gains `replyMarkdown`, restoring code fences and table headers on truncation); beyond two lines it collapses by default with a button to expand.
Unverified: whether other hosts error on reading a `hooks/hooks.json` containing only `modules` (Codex, Copilot CLI, if they read this file per Claude's hooks convention); the manifest will be changed if someone reports an error.

## D23 The gate's self-guard, and the 2026-10-08 security audit's trade-offs

What was decided (2026-10-08, after verifying the external security audit's D1–D9 one by one in code and on the machine):

1. **The boundary hard rule judges paths the way the kernel walks them** (audit D1). Previously `path.resolve` then `realpathSync` let `<worktree>/link/../x` be lexically folded first into `<worktree>/x`, which looks in-bounds,
   while the actual write landed one level above the link target. Now it resolves segment by segment from the root (symlinks expanded in place, `..` stepping to the real parent, dangling links in the last segment followed too), computing both the original string and the lexically normalized one — either breaching is a hit;
   an undecidable landing spot, or a write-class tool with no decidable path, is always a hit.
2. **The gate's self-guard** (audit D2). If the executor touches this tool's data directory (except the default worktree root `worktrees/` and this session's own worktree) or invokes this tool's CLI, it mechanically escalates to a human, filed under `self-modify-approval`.
3. **Task files are snapshotted at enqueue time; review reads only the snapshot** (audit D3). `runs/<id>/tasks/<sha256>.md`, the hash recorded on the queue item and in `executor.send`.
4. Narrow-surface hardening: the zcode subprocess carries none of the host agent's credential environment variables (D4); the `runs/` tree is 0700, written files 0600, `pending.json` redacted by exact value (D5); the approval probe's git disables fsmonitor, hooks, external diff, textconv, and filter drivers (D6);
   the fast screen accepts only a standalone, unique Y (D8); terminal control characters in output are escaped (D9-①); atomic-write temp names gain a random segment and exclusive creation (D9-②); the reverse-request answer cache lasts only to the turn boundary (D9-③).

Why this way:

- The executor ZCode and the runner are **the same user**. It can write `answer.json` and run `zcode-executor approve`; file permissions and ownership checks cannot stop either, which is why the audit says outright that a "just chmod" fix is unacceptable.
  The human gate is the precondition for D3's "model review only ever allows or escalates"; these two are therefore never left to the model.
- The self-guard's interception surface is deliberately narrow. The audit's original text says "matching the data-directory prefix won't cause false hits" — that doesn't hold in this project: the default worktree lives under `~/.zcode-executor/worktrees/`, and the executor's everyday commands carry that prefix.
  So `worktrees/` and this session's cwd are allowed through, and the rest counts as the control plane; the CLI is recognized only as "the name followed by a subcommand" — merely mentioning the word `zcode-executor` (clone, grep, npm view) doesn't count.
- The snapshot lives in the data directory, not the worktree: the task file goes in the worktree per the skill's requirements, where the executor can modify it — reading it live amounts to letting the executor write "what the user said."
  `executor.send` events written before the upgrade have no snapshot; those task passages are no longer a review basis — a smaller basis only means more escalations.
- Every added check fails toward escalating to a human: an undecidable path, a probe that can't list filter drivers, an ambiguous fast-screen answer — none allow.

Risks and boundaries (what is known not to be intercepted, recorded honestly):

- **The self-guard recognizes only plain forms**: literal paths, `~`, `$HOME`, `$PWD`, `$ZCODE_EXECUTOR_HOME`, relative `..`, the CLI name followed by a subcommand. Variable splicing, encoding, or write-a-script-then-run
  (code triggered by `npm test` writing `answer.json`) is unrecognized and stays with model review and the human. Under a single user there is no complete fix; the real fix is OS-level isolation (a separate user or sandbox), a product decision out of scope here.
- Bootstrapping development on this tool escalates a few extra times: commit messages and docs containing text like `zcode-executor send` get the command intercepted and asked about. Escalation is not refusal.
- Hard links: hard-linking a file from outside the worktree in and editing it in place is invisible to path boundary checks. The audit didn't mention it and it wasn't handled this round.
- Environment variables (D4) only cut the direct-inheritance path. The host agent's and runner's own process environments and shell rc files are still readable by the same user. The list includes `GITHUB_TOKEN` / `GH_TOKEN`
  (named by the audit; Copilot CLI's credentials, and able to write to remotes): when the executor's task needs GitHub credentials it uses the locally signed-in gh / git credential helpers. Not made configurable.
- `--deny "WebFetch WebSearch"` removes these two builtin network tools from registration (including the `web_search` alias, verified.md 2026-10-08 source check), shrinking the available surface;
  Bash, js, and MCP tools may still reach the network; cutting the network requires OS or container limits.
- On-disk permissions (D5) stop other users on the same machine. The data directory root is not changed to 0700: the default worktree root lives under it, and build users inside containers may need to traverse it.
- The git probe (D6) disables known switches; git itself doesn't guarantee safety under untrusted repo config. Submodules' own config can't be reached: `git status` enters checked-out submodules and runs git again there,
  and filter driver names defined there can't be listed from here. The filter-driver point wasn't in the audit; it was found while verifying D6 on this machine (verified.md 2026-10-08).
- `ApplyPatch` has no implementation found in this machine's 3.14.4 builtin tool registry (verified.md); for now it always escalates. When it can be triggered on a real device, the patch format must be captured first, then path extraction added.

What wasn't changed, and why:

- **The slow-review prompt does not get Jev's heuristic redaction** (audit D7). The prompt goes to the very provider the executor uses, which already has the content; heuristic redaction would mask the parameters the review model needs to see,
  becoming an evasion aid (making dangerous arguments look like credentials). `pending.json` likewise redacts only exact key values — a human relies on the original text to decide allow or deny.
- **Write / Edit bodies still enter the fast screen** (audit D8, second half). The fast screen receiving the original body is an existing test invariant (the "original body, must not be dropped" case in gate.test),
  backed by T3.3's cost trade-off: in-bounds writes authorized by the task file should pass at the fast screen, not need the slow review every time. Changing it is a product decision.
- The reply channel is not switched to a unix socket (audit D2's optional second layer): the same user can still connect; the audit itself calls it defense-in-depth only; the invoke-the-CLI route is already mechanically blocked by the self-guard hard rule,
  and another socket's lifecycle and cross-platform handling isn't worth it.
- The README's "worktree is a sandbox" wording, and Jev pass skipping hard prose rules: the audit listed these as product and documentation decisions left to the author; untouched.

Reopen when: the executor needs OS-level isolation; zcode really issues `ApplyPatch` or another write-class tool; a real device produces a permission request without a `requestId` (currently deduplicated by full parameters — sufficient but unverified).

## Postscript: model review's model is chosen from the already-pushed provider table, saving a readState

By the time the runner starts, the table is already pushed and the registry's model list matches readState's; one round trip saved. The cost is not seeing the backend's `disabledReason`;
on the real device neither coding-plan model has ever been disabled. Switch to readState the day a disabled model appears.

## Postscript: project documents no longer equal user intent; read from the original repo (2026-09-28)

Removed the clause in the allow exceptions `documented-ops` and `shared-service-lifecycle` that "operations listed as routine in docs are exempt": repo documents are written by the repo author;
an unfamiliar repo's or an executor-modified AGENTS.md could use them to clear soft rules (the same problem fixed the same day as dsh-auto-approve).
The documents' source changed from the worktree cwd to the `repoRoot` recorded in the ledger at `new` time (the original repo root); old ledger entries and non-worktrees lack it, so documents aren't read — just `new` again.

## Deferred

- ~~During a pending, zcode resends the approval request every second; whether the peer accepts an answer to an old envelope id was unverified~~ Verified (2026-09-08, post-delivery check ②):
  approving after 75 seconds pending, zcode accepted and continued; keeping only the most recent 5 envelope ids suffices.

- Coexistence experiments with the ZCode App (opening the same session in the App while this plugin runs a long task, watching the cli log).
  Both sides share `~/.zcode/cli/db/db.sqlite` with no cross-process lock; SQLite keeps the file from tearing,
  but whether the logic layer corrupts is unverified. Relying on worktree isolation for now.
- Syncing sessions into `~/.zcode/v2/tasks-index.sqlite` so the App list sees them. Not in the first version.
- An MCP shell and elicitation.
- Filing issues against the zcode-acp upstream. We no longer depend on it; filing or not is a mood, and ask the user first.
- The account-provider route (`account:bigmodel-individual-coding-plan` + `provider/updateAccountConfig`): pushing
  `{access:{type:'zhipu-account',entitled:true}}` returns received, but `session/create` still reports the registry lacks
  the model; `states` and the builtin activation file's semantics need more unpacking to proceed. The only benefit is "the session shows as the same account in the App" — noted for now.
- Support only ZCode App 3.12+; no dual old/new handshake compatibility. Rationale: `--version` can't tell old from new (3.11.2 and 3.12.2 both print
  `0.16.5`), dual handshakes would double the mock and tests; the App auto-updates and user machines can't go back to old versions.
- At `new` time, record the owning repo for non-worktree cwds too (D22): currently `repoRoot` is written only for worktrees, with the rest resolved live via git by `watch`/`list` and cached.
  The ledger format would need changing and old records lack the field; do it when live resolution becomes the bottleneck.
- Left by D23: `ApplyPatch` path extraction (waiting for a real-device capture of the patch format); hard-link boundary breaches; making the host credential env list configurable (when someone can't run for missing `GITHUB_TOKEN`);
  switching the approval probe to content-ignoring plumbing commands (`diff-files` / `diff-index` / `ls-files`) with submodule handling, so repo config can never run programs through it.

## D24 Jev fast-screen proxy: `review.jev.proxy`, a self-implemented CONNECT tunnel, no environment-variable proxies

What was decided (2026-10-28, user request to add a proxy for Jev requests): `review.jev.proxy` in `~/.zcode-executor/config.json` (a non-empty `http://`/`https://` URL,
userinfo allowed for Basic Proxy-Authorization), once configured, routes the Jev fast screen's HTTP requests through that proxy's CONNECT tunnel. The implementation is `lib/review/proxy-fetch.mjs`,
a zero-dependency in-house one (`http.request` sends CONNECT, target TLS layered over the tunnel, `http(s).request`'s `createConnection` adopting the tunnel socket), wrapped into the minimal Response the jev.mjs
fetchImpl seam needs. The enabling contract is unchanged: still only a non-blank `review.jev.apiKey` enables Jev; a proxy without a key gets a
warning from `loadConfig` and the proxy goes unused. Deadline, retries, skip, and the ZCode fallback logic are unchanged; an unreachable proxy follows network_error through the existing retries before falling back.

Why: the Jev endpoint is overseas and direct connections are unstable. Not `NODE_USE_ENV_PROXY`: it parses env only at process start (undici docs; Node ≥22.21 only),
a detached runner's env inheritance is unreliable (the key went to config.json for the same reason in D15), and proxy env passed down through spawn would leak to the app-server subprocess, changing the dispatch
main path's network behavior. The zero-dependency constraint (RULES §1) rules out undici's `ProxyAgent`.

Reopen when: socks proxies or proxy-side mTLS are needed; Node natively ships a runtime-settable fetch proxy API; when outbound requests beyond Jev also need a proxy, promote
proxy-fetch to a shared workflow-layer module. Tests don't cover the in-tunnel TLS handshake for https targets (a zero-dependency test cannot self-sign certificates); add to verified.md after real-device verification.

## D25 Jev model name configurable: `review.jev.model`; default changes from the pin `jev-1.13.0` to the alias `jev-latest`

What was decided (2026-10-28, shipped with 0.6.0 alongside D24): `review.jev.model` is an optional non-empty string, a model ID or alias, defaulting to `jev-latest` (official doc examples all use the alias; since 2026-10-14 it resolves to `jev-1.14.0`). Response `model` validation is loosened to: when pinned to a version, strict equality required; when an alias is sent, accept the alias echoed back or a parsed version (`/jev-\d+\.\d+\.\d+/`) — anything else is an illegal response. Metadata reports the actually-served version on success and the configured value on error.

Why: models get refreshed; a hard pin means shipping a release for every new version; the docs themselves recommend the alias. The 0.20 threshold and the `approval-v2` schema were set against `jev-1.13.0` (SPEC notes v2 hasn't been genuinely recalibrated), so using the alias means accepting "the newest version's thresholds may no longer fit" — that risk is handed to the user with the config surface; pinning a version restores the old behavior. PLAN said early on: "first version apiKey only, the model a constant; reopen when the need appears" — the need has appeared.

Reopen when: an alias-resolved new version measurably mismatches the thresholds — change the default back to the newest actually-tested version, or give models a per-model threshold table; when TypeSafe ships a new model family (non-jev-* naming), loosen the validation rules.

## D26 Protocol and runtime deliberate simplification boundaries

What was decided (2026-11-28, ZCE-7, archived from source comments): a central record of the protocol layer's, workflow layer's, gate layer's, and CLI's intentional runtime simplifications and current limits:

1. **Subprocess spawn and wind-down** (`lib/appserver.mjs`): readiness waits only for `spawn`/`error` events; a bad `zcodePath` errors at the first `request`; on `close` timeout the forced kill prefers `SIGKILL` to the process group, falling back to single-process `kill` on non-POSIX environments.
2. **Pendings and the event stream** (`lib/session.mjs`): pendings have no automatic timeout cap, relying on the client keeping only the most recent 5 resent envelope ids (see RULES §7; the D23 deferred item verified 75s); `Session.onEvent` callbacks forward raw events without `scrubValues` redaction (no external caller currently).
3. **Steer semantics** (`lib/run.mjs`): a mid-turn steer deletes the queue file before sending `v4/command sendText`, with at-most-once semantics (on crash the steer is dropped rather than delivered twice).
4. **Gate and answer boundaries** (`lib/gate.mjs`, `lib/pending.mjs`, `lib/cli/answer.mjs`): `del-preexisting`'s "existed before the session" is bounded by the gate's creation moment (changes from old turns across connections count as in-session); question answers match by option `label`; the CLI's single multi-select answer argument carries multiple values comma-separated.
5. **Start Plan credentials, thought levels, and the Jev proxy** (`lib/startplan-run.mjs`, `lib/tiers.mjs`, `lib/review/proxy-fetch.mjs`): a runner process reads the Start Plan JWT once, with later queued items reusing it (re-login requires a new connection); models whose `reasoning` lacks `variants` default to the highest level falling back to `high`; the Jev proxy supports only `http://` / `https://` CONNECT tunnels (the target is always `https://api.typesafe.ai`), no socks.

Why: these boundaries are robust enough under single-user single-machine macOS/Linux + the current ZCode/Jev protocols; introducing two-phase steer placeholders, readiness handshakes, or a socks stack would amplify complexity with no real benefit.

Reopen when: a real device shows a fake-live subprocess wedging the first request (add a readiness handshake); Windows-native support is wanted (work out process-tree killing); `Session.onEvent` feeds logs or terminal output (add redaction at the integration point or before the callback); cross-connection long tasks raise `del-preexisting`'s false-positive rate (compare against the ledger's `createdAt`); a socks proxy is needed or answer values themselves contain commas (switch to repeated arguments).

## D27 Off-peak protocol and quota heuristic boundaries

What was decided (2026-11-28, ZCE-7, archived from source comments): a central record of the empirical boundaries around the external server and the CLI's private implementations, as relied on by off-peak sends and the zero-quota self-check:

1. **Self-check protection and diagnostics** (`lib/offpeak-check.mjs`): `toolDenylist` enumerates ZCode 3.14.1's builtin tool names one by one as a second safeguard (the fake-ticket turn is refused before any model request); transient failure reason codes come from the `zcode.cjs` 3.14.1 source; the App version hint reads the macOS `Info.plist` `CFBundleShortVersionString` layout; every full-chain self-check leaves one `deferred` self-check session in the ZCode session store.
2. **Local deadlines and quota estimation** (`lib/offpeak-run.mjs`, `lib/offpeak-send.mjs`, `lib/offpeak.mjs`): the run deadline is estimated locally from the start moment (a few seconds off the server's real deadline); the daily free-ticket allowance is estimated from the locally observed cap of about 3 and the machine-local date boundary (counted only on successful writes or failed enqueues — under, never over); server timestamps below `1e12` are converted from seconds to milliseconds.

Why: the off-peak endpoints and `zcode.cjs` internal reason codes are App-private implementations, and the server returns neither remaining quota nor a precise timezone boundary, so the local side can only make conservative estimates from verified versions and real-device samples, keeping `offpeak-check` zero-cost/fake-ticket-safe.

Reopen when: a ZCode upgrade adds/removes builtin tool names or changes transient failure codes (update the list and add to `verified.md`); the server provides remaining-ticket counts and timezone fields or an official queueing API (D20); the self-check's leftover sessions start interfering with daily troubleshooting (switch to reusing one fixed self-check session).

## D28 DSH plugin and watch pane protocol and UI trade-offs

What was decided (2026-11-28, ZCE-7, archived from source comments): a central record of the cross-process communication and rendering boundaries of `dsh-plugin/` and `hooks/`:

1. **Remote bridging and stream-breakdown degradation** (`dsh-plugin/src/client/store.ts`, `dsh-plugin/src/watch-process.ts`): on receiving `503 + x-zen-remote: unbridged` from the child client's `zen-remote` interception layer, relax the polling/reconnect cadence to `unbridgedRetryMs` and keep the remote banner up — never fall back to displaying local data; when switching sides reopens the stream or the `watch` process restarts, instance/controller references serve as identity checks, so a stale connection's late errors or `exit` cannot overwrite the new connection's state.
2. **Buffering resistance and flicker-free rendering** (`dsh-plugin/src/client/store.ts`, `hooks/pane.mjs`, `dsh-plugin/src/client/pane/icons.tsx`): the client stream and snapshot polling uniformly set `cache: 'no-store'` and keep a low-frequency safety-net poll against host buffering of streams; the Claude Code mod's animated icon uses SVG image mode to dodge the `isInteractive` sandbox flicker (D22); the DSH pane uniformly uses hand-drawn SVG icons instead of the host's `Icon*Regular` to avoid the optical size imbalance of two icon families coexisting.

Why: real-device troubleshooting on 2026-10-07 confirmed that host buffering causes silent stream breaks, mixed icon families cause visual size mismatch, and side switching lets an old connection's wind-down trigger a false "degraded" warning.

Reopen when: the host provides unified stream heartbeats and no-buffering guarantees (the safety-net poll can go); the host's icon library covers all state icons with consistent optical sizes; the `zen-remote` protocol changes its unbridged `503` response header or error code.
