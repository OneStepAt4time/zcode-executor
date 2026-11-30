# Real-device findings (2026-09-07)

This records how things were at the time. Before relying on a file, version, or command listed here, confirm it still exists.

Chinese appears below only where it quotes the real ZCode app or the Z.ai service verbatim — the app's own messages, the prompts actually sent in quota-spending runs, and the model's replies — and each such passage carries a `CJK data (B)` note.

## 3.16.3 check (2026-10-26, App 3.16.3 / CLI 0.17.0, zero token)

- Upgrade check; no code changes needed. All five `doctor` steps pass (account-type team key selected). `scripts/probe.mjs` not run (no protocol-surface differences).
- Source check of zcode.cjs: every method we depend on is present — `session/create|send|subscribe|stop|close|list|resume|fork|setMode`, `workspace/generateText|cancelGenerateText`, `v4/command|commands/query`, `interaction/requestPermission|requestUserInput|requestProviderRuntimeHeaders`; `turn.completed` and the `resultType` enum (success/cancelled/error_max_turns/error_max_budget/error_during_execution/error_max_tool_calls) unchanged, character for character. Line D's (v4 migration) trigger condition has not appeared.
- Everything new is v4 extensions (`v4/attachment/*`, `v4/conversation/subscribe|resync|usage`, `v4/offPeak/lifecycle`, `workspace/hooks/trustGrant`, `session/compact|messages|read|goal|subagents|usage`, etc.); the old interfaces were not removed. `v4/conversation/subscribe` appeared — more material ready for line D.
- No quota-spending turn was run; the full off-peak send was not re-run on the new version; `OFFPEAK_VERIFIED_APP` stays 3.14.1.

## 3.15.3 check (2026-10-14, App 3.15.3 / CLI 0.16.9, zero token)

- Upgrade check; no code changes needed. All five `doctor` steps pass (account-type personal plan selected); `scripts/probe.mjs` all green (handshake, create/subscribe/list/resume/close, matching the 3.14.5 results). `npm test` 803/803.
- Source check of zcode.cjs: `session/*`, `v4/command`, `workspace/generateText|cancelGenerateText`, `provider/updateAccountConfig`, `interaction/request*`, `modelSelection`/`selectionScope`/`requestedDelivery`, `zcodejwttoken` all present; the start-plan endpoint `zcode.z.ai/api/v1/zcode-plan/anthropic` and the GLM-5.3/5.3-Flash models are there. All ten account providers in the builtin provider file are preserved.
- No quota-spending turn was run (protocol surface identical to 3.14.5, low risk); the full off-peak send still has not been re-run on the new version; `OFFPEAK_VERIFIED_APP` stays 3.14.1.

## start-plan send reopened on a real device (2026-10-09, App 3.14.5, after re-adopting the e26fedb implementation)

- Zero-cost protocol-surface check: `provider/updateAccountConfig`, send's `modelSelection`/`modelExecution.selectionScope`, and the builtin file's start-plan entry (models GLM-5.3-Flash/5.2/5-Turbo, endpoint zcode.z.ai/api/v1/zcode-plan/anthropic) are all present in 3.14.5. `npm test` 755/755.
- One quota-spending run: <!-- CJK data (B): the command exactly as it was sent to the real device -->`send x_* "写 sp.txt" --start-plan --wait` (send body: write sp.txt). The request did reach the zcode-plan endpoint via `account:bigmodel-start-plan`, and **the 2026-09-29 `captcha verify failed` did not reappear** — the human verification was removed and JWT auth passed; the server returned business error 1005 `exceed quota limit` (Start Plan subscription quota exhausted), the turn ended as failed with exit code 4, and events and error attribution were clean. The channel adaptation holds; a successful turn is still owed once quota recovers.

## 3.14.5 smoke (2026-10-09, App 3.14.5 / CLI 0.16.9)

- Upgrade check; no code changes needed. All five `doctor` steps pass; `scripts/probe.mjs` all green (old-method handshake, create/subscribe/list/resume/close).
- Source check of zcode.cjs: all the methods and reverse requests we use are still there — `session/create|send|subscribe|close|list|stop`, `v4/command`, `interaction/requestPermission|requestUserInput|requestProviderRuntimeHeaders`, `workspace/generateText`; the new methods (`session/goal|fork|compact|usage` etc.) are all additive. `~/.zcode/v2/config.json` is still the `provider` table + plaintext apiKey.
- One short quota-spending turn: `real-send --yes --on-permission allow` writes hi.txt — create (flash/high) → Write triggers `interaction/requestPermission` → allow → `turn` settles done in 13 seconds, usage `{input 67365 / output 157 / cacheRead 33536}`, no error code.
- Off-peak: `quota`'s zero-quota path works (`canTakeNumber:true`, 0/3 today). The full off-peak send was not re-run on 3.14.5 (needs an off-peak window); `OFFPEAK_VERIFIED_APP` still records 3.14.1 and doctor's hint line stays.

## 3.14.1 smoke (2026-09-22, App 3.14.1 / CLI 0.16.9, plugin 0.3.1, two short quota-spending turns)

- Zero token: all four `doctor` steps pass (account-type personal plan selected); `scripts/probe.mjs` and the v4 probe match 3.12.2 exactly step for step (old-method handshake, `v4/command` ACK shape, an id-less stop being ignored). The v4 `stop` ACK gained one `memoryEnabled:false` field; ignoring it is fine.
- Full plugin chain: `new` (provider auto-selected `account:bigmodel-individual-coding-plan`) → `send` (background runner) → mid-turn `send --steer` → `follow`. The steer ACK was `delivery:"queue"`, events `turn.steerQueued` → `steerDrained`, c.txt written per the steer text; three Writes allowed by fast screen; `state.steerUnavailable` null.
- cancel: `cancel` while the second turn was at its first Write — within one second `turn.completed resultType:"cancelled"`, `last.outcome` cancelled, exit code 4, none of the six files written, the runner exited and the lock removed; no `enc:v1` in events or runner.log, no leftovers in the temp provider directory, no orphan app-server.
- Found and fixed a display bug: the `changes:` summary line omitted a.txt — Read also omits input but has no approval event, and the fallback logic let it borrow the first Write's approval input. Changed to borrow only from the same-named tool (`lib/cli/common.mjs`).

## Checkpoint 6c: account-type Coding Plan on a real device (2026-09-21, App 3.12.2, one short quota-spending turn)

- `doctor`: ② account-type coding plan signed in (bigmodel; personal key present, team key present); 3 usable providers in config.json (fallback source); selected `account:bigmodel-individual-coding-plan` (apiKey present); ③ handshake succeeded, fast=GLM-5.3-Flash, strong=GLM-5.3. `--json`'s `config.sources.account` = `{ok:true, providerCount:2, family:"bigmodel", plans:["individual","team"]}`.
- `models`: the two account-type providers listed first, thought levels low/high/max (computed from the builtin file's `modelRules` `reasoningLevel.values`; same set as the legacy source's low/max/high, different order).
- `scripts/real-send.mjs` (provider auto-selected the account-type personal plan by priority): create `providerId:"zcode-executor"` (personal file), GLM-5.3-Flash; one Write approval allowed, turn `done` in 15 seconds, file content correct. No `enc:v1` and no strings in a "32-chars.16-chars" shape in the events file; no leftover `zcode-executor-provider-*` directories under `os.tmpdir()`.
- The team key was only verified as far as "decrypts and enters the provider table"; it has never dispatched on a real device (personal plan is the default; to use the team plan, set `preferredProvider` in the plugin config).

## Checkpoint 6b: steer and cancel on a real device (2026-09-21, App 3.12.2, two short quota-spending turns)

`scripts/real-send.mjs --steer-after 8 --steer-text …` and `--stop-after 6`, model GLM-5.3-Flash, all approvals allowed:

| What was checked | Result |
| --- | --- |
| Mid-turn `v4/command sendText` (`requestedDelivery:"guide"`) | ACK `{status:"accepted", result:{delivery:"queue"}}` — **the ACK never says guide** (consistent with the source); the event stream then has `turn.steerQueued` (payload `delivery:"guide"`, `pendingInputId:"queue_<commandId>"`) → `turn.steerDrained` (`injectedMessageIds`, `drainedInputs[].delivery:"guide"`); injection happened after b.txt was written and before c.txt (a tool boundary); c.txt ended up written as `hello-steer` per the steer request, turn `resultType:"success"` |
| Mid-turn `session/stop` (a request with id) | Replies `{}`; `turn.completed` arrives the same second with `payload.resultType:"cancelled"`; `Session.send()` settles outcome `cancelled`, reason `the turn was stopped (resultType=cancelled)`; both turns took about 6 seconds from send to the cancel taking effect, and no more files were written |
| Event kinds | Each of the two turns has only `turn.started` and `turn.completed` (plus steerQueued/steerDrained on the steer one); no `turn.failed`, no `turn.terminal` |

## Local environment

| Thing | State |
| --- | --- |
| ZCode desktop App | 3.11.2, signed in, running, installed that day (`recentProjects` empty) |
| ZCode CLI | 0.16.5, at `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`; the App does not put it on PATH |
| Credentials | `~/.zcode/v2/config.json`, `builtin:bigmodel-coding-plan` with a key, models `GLM-5.3` / `GLM-5.3-Flash`; `builtin:zai-start-plan` disabled with empty models |
| Node | the app-server subprocess needs Node ≥ 22 with `node:sqlite`; zcode-acp's `backend/resolve.js` has detection logic |

## Jev pre-screen three-stage chain (D16, T7 zero-cost acceptance)

- Jev pass allows early — implemented; flag/error/skip/exceptions enter the original ZCode fast screen, then the slow review when needed; an original fast-screen call failure still asks. Question set approval-v2, pinned jev-1.13.0, threshold stays 0.20.
- TDD slices: doctor RED 4→GREEN 9/9; adapter several RED→GREEN rounds ending 25/25; gate/review 75/75; runner 29/29; real-review script 4/4. Final `npm test` **384/384**, exit code 0, version marker check passed; no runtime dependencies.
- An independent read-only review found and re-verified fixes for: leftover fragments of wrapped credentials / escaped spaces / quoted-value concatenation being sent out; path-escaped whitespace mislabeled. Re-verification used synthetic secrets and a fake fetch; risky credentials local-skip with zero requests, error paths keep original text. Final scoped Approve, no unresolved Required/Critical; no guarantee about unknown encodings, arbitrary shells, symlink races, or the model's true accuracy.
- The four preScreen outcomes vs. the final reviewer distinction, the single gate event, and the original body reaching the original fast screen all have integration assertions. Pinned response model, metadata value filtering, the final deadline check, non-2xx body cancellation, jitter, and window-truncation skip have regression tests. The cancelled untrusted-body promise is not awaited; we do not claim to forcibly release resources held by a malicious double.
- doctor shows the full pipeline; on config errors the review states are null and ZCode is not misreported. real-review's fixed Write now local-skips Jev and is explicitly not a Jev HTTP performance probe; review disabled refuses before spawn/payment.
- No real Jev HTTP, no paid session/send, and no new performance comparisons in this round. The Chinese-data calibration of approval-v2 and paired measurement of the three-stage chain are still pending separate confirmation; old samples are not safety evidence for the new version.
- One intermediate run of the review-runner suite hit a runner-gone; the temp log was cleaned up by the test and the root cause was never confirmed; the later standalone 12/12 and the final full run of the same cases all passed. An unreproduced problem is not claimed as fixed.

## Jev optional fast screen (2026-09-18, historical record of the old fallback route)

> The records below correspond to the pre-fix version and cannot serve as acceptance evidence for the new three-stage pre-screen route. Later review found gaps in path replacement, unknown-credential handling, metadata values, and deadline races; "verified" here applies only to the samples of that time and is not a comprehensive safety guarantee.

- The automated fake transport verified the pinned `jev-1.13.0` / `approval-v1`, the five Nouls, the 0.20 threshold, minimal state, body omission, credential redaction, path normalization, bounded retries, and the total deadline covering response body reads.
- gate/runner mocks verified: a Jev pass makes zero `workspace/generateText` calls; a Jev flag/error/adapter throw enters exactly one ZCode slow review; one approval still lands exactly one final `executor.gate`.
- doctor verified to report only a freshly spawned runner's choice, never calling TypeSafe, never `session/send`, and never showing the key.
- `scripts/real-review.mjs` supports both real paths, with key and without, requires explicit `--yes`, and never prints the full Jev state, tool bodies, or raw model output.
- Real TypeSafe key on a real device (2026-09-18): first dispatched a session to write `jev-smoke.txt`; with the 3-second default deadline it got `deadline_exceeded`, then entered one ZCode slow review per design and allowed; the same minimal action called Jev directly with a temporary 15-second deadline and returned pass in 4.665 seconds. This moved the internal default total deadline to 10 seconds (no widening of the public config surface). Dispatched the same real session again to write `jev-direct-pass.txt`; Jev passed directly in 1.290 seconds, the event was the single `review-fast:allow`, and the ZCode slow review ran 0 times; the actual model was `jev-1.13.0` and all five probabilities were <=0.20. Negative checks of events found no key, Authorization, full state, or task bodies. The mock still covers uncontrollable failures like network/429/schema; these must not be presented as real-device failure evidence.

## Cross-platform (2026-09-08, verified in CI)

- On GitHub Actions, ubuntu-latest and windows-latest, Node 22 and 24 — all four combos run, no dependency install needed.
- **The `node --test` glob must not be quoted.** `node --test 'test/*.test.mjs'` matches zero files on Windows:
  npm there launches scripts with pwsh/cmd, single quotes are not stripped, and node receives the quoted literal string.
  And when `node --test` matches no files, **its exit code is 0** (verified locally), so the whole CI run fakes green with `tests 0` buried in the logs.
  Dropping the quotes works on both sides: POSIX shells expand it themselves, Windows hands the glob to node.
- **Don't pass a directory as the argument.** `node --test test/` runs non-test files like `helpers.mjs` and `mock-appserver.mjs` as tests and fails outright.
- **Known real gaps on Windows (verified in CI, not test problems)**:
  - Queue file names cannot contain colons. An ISO timestamp used directly as a file name is always ENOENT on Windows and `send` breaks entirely (fixed, `lib/queue.mjs`).
  - `SIGTERM` is not delivered. Node's handler never runs, the runner's wind-down (state finalization, lock removal) doesn't happen, the exit code is null instead of 0,
    and the lock file is left behind. Supporting it means finding a different shutdown signal on Windows.
  - `process.kill(-pid, 'SIGKILL')` does not kill the process group (`lib/appserver.mjs`); only the direct child dies and zcode's grandchildren become orphans.
    CI cannot cover this one (it needs real zcode); it was derived from reading the code.
  - Path containment uses string prefix comparison (`lib/review/hard.mjs`); Windows case-insensitivity may misjudge as a boundary breach.
    The direction is conservative (more escalations, never a false allow), and CI doesn't cover it either.
- **Two cases fail sporadically in CI**: `run.test.mjs`'s "exitAfter:send redelivery" and `appserver.test.mjs`'s
  "only the most recent 5 envelope ids are kept". Both spawn real subprocesses and are timing-sensitive; run three rounds in one commit and the first two lose one case each, the third all green;
  Node 22 and 25 each pass three times locally. Re-run once before believing a red.
- Six cases in the suite use Unix-only means (SIGSTOP to freeze the runner, `/tmp` symlink normalization); they are skipped on Windows, not product defects.
- Where the ZCode App is installed (copied from zcode-acp `resolve.js`'s `bundledZcodeCandidates`): macOS `/Applications/ZCode.app/…`
  and `~/Applications/…`; on Linux commonly `/opt/ZCode/resources/glm/zcode.cjs`, `/usr/share/zcode/resources/glm/zcode.cjs`,
  but the official answer is "the extracted app directory", so the location is not fixed; on Windows `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs` (unverified).
  All three platforms can fall back to `ZCODE_BIN`.

## app-server protocol

The full protocol text is in `reference/zcode-app-server-protocol.md`. Below are the parts observed on this machine that
the docs don't cover or contradict. Observations were made through zcode-acp-server 0.17.1;
items marked "not applicable when connecting directly" are zcode-acp's own inventions.

| What was checked | Result |
| --- | --- |
| Launch | `[node, zcode.cjs, "app-server", "--stdio"]`; coder-mcp-bridge additionally sets `ELECTRON_RUN_AS_NODE=1`, `NO_COLOR=1`, and removes `ZCODE_MODEL` |
| Envelopes | 0.16+ has no `jsonrpc` field: request `{id, method, params}`, response `{id, result}` / `{id, error}`, notification `{method, params}` |
| Handshake | Newer app-servers first send the `session/requestRuntimePreferences` reverse request; without an answer, `session/create` hangs. zcode-acp replies `{nativeSearchEnhancementsEnabled:false, memoryEnabled:false, askUserQuestionAutoResolutionEnabled:false}` |
| `session/create` | Returns a real `sess_` id immediately. coder-mcp-bridge passes `{workspace:{workspacePath,workspaceKey}, persistence:"immediate", titleGenerationEnabled:false}` plus optional `mode` (plan/build/edit/yolo/auto), `toolAllowlist`, `toolDenylist`, `runtimeModel`, `thoughtLevel` |
| Reverse requests | `interaction/requestPermission`, `interaction/requestUserInput` (AskUserQuestion, ExitPlanMode), `interaction/requestProviderRuntimeHeaders`, `interaction/requestOfficialMcpAuthHeaders`. Unanswered requests are resent every second with the same `params.requestId` but a **new envelope id each time**; zcode-acp records all envelope ids, answers each once a result exists, and caches the result for late resends (`handlers/server-requests.js` lines 271–290). Whether the peer accepts an answer to only the first envelope id is unverified — don't gamble on it |
| Approval | In yolo mode there are 0 approval requests throughout; files are written directly. Allow-class optionIds contain `allow_once`; unrecognized ids all count as denial. **Reply shapes** (zcode-acp `interaction/adapter.js` and `handlers/server-requests.js`): `requestPermission` replies `{decision:"allow"}` or `{decision:"deny", reason}`; `requestUserInput` (AskUserQuestion) replies `{action:"accept", content:{answers:{[question verbatim]: "value"}}}` (multi-select joined with `", "`), declining replies `{action:"decline", reason}`; ExitPlanMode's reply also goes through `{decision}`, never encountered in build mode |
| Turn end | `turn.completed` / `turn.failed` / `turn.terminal` events. zcode-acp additionally has a 120-second no-signal and 10-minute watermark freeze fallback; whether direct connection needs it is untested |
| `session/send` | Another send during a running turn is queued as steer input |
| Event kinds | `turn.started`, `model.streaming`, `tool.updated`, `turn.completed`, `turn.failed`, `session.updated`, `state.updated` (model/mode switches); `computer-use/operation-event` and `process/mcpTelemetry` are discardable |
| resume | Cross-process resume preserves model selection and context (on zcode-acp 0.17.1 the first send after resume was refused because it didn't filter empty providers when syncing the provider table; fixed in 0.18.1; when connecting directly, filter yourself) |
| Removed methods | 0.16+ removed `session/steer`, `session/rewind`, `prompt/enhance*`; 0.16.5 removed `automation/*` |
| `workspace/generateText` | Derived from zcode.cjs's zod schema (not called on a real device): params `{workspace, modelRef:{providerId,modelId,variant?}, prompt or messages (at least one), tools?, querySource (required string), maxOutputTokens?, operationId?}`, **no thoughtLevel field — the thought level goes through `modelRef.variant`**; result `{text, modelRef, toolCalls?, finishReason?, usage?}`. Reuses the workspace's existing session process, or spawns a temporary one and closes it afterward. `cancelGenerateText` takes `{operationId}`. zcode-acp never uses it |
| `workspace/readState` | The only method returning the full set of usable models. params `{workspace, preferWorkspaceDefaults?, runtimeModel?}`; result `settings.model.{current,available[],lastUsed}`, each model having `ref, label, reasoning.{enabled,levels[],defaultLevel}, disabledReason`; plus `settings.thoughtLevel.{enabled,current,defaultLevel,available[]}`. `session/read`'s result carries the same settings. zcode-acp doesn't use it and reads config.json directly |
| Thought levels | At the protocol layer a free string; legal values are per model. GLM-5.3 family: `low / high / max` (default max), no medium and no off; GLM-5.2 has `nothink`; toggle-class models are `enabled / disabled`. An illegal value passed to `session/create` is **silently ignored** with only a warn; `session/setThoughtLevel` does report. The CLI treats `disabled/none/off/nothink` as off, but only values present in that model's levels are usable |
| diff | The protocol only names changed files, no content. Acceptance relies on `git diff` |

## Direct-connection probe findings (2026-09-07, CLI 0.16.5, T0.2)

| What was checked | Result |
| --- | --- |
| `session/create` direct | **Refused without pushing the provider table first**: `-32603 ModelProtocolError: Model config is missing. Create ~/.zcode/cli/config.json with an explicit model provider`. Locally `~/.zcode/cli/config.json` has only `skills`; models and providers are all in `~/.zcode/v2/config.json`, which app-server does not read itself |
| Provider table | zcode-acp sends `workspace/updateProviderRegistry {workspace, registry:{providers[], generatedAt, revision}}` **before** `session/create`; the registry is built from `~/.zcode/v2/config.json`'s `provider`: each entry `{providerId, kind, apiFormat (anthropic→anthropic-messages), baseURL, label, models[] (an array, not an object), source, apiKey:{source:"inline", value}}`; each `models[]` entry `{modelId, label?, contextWindow?, maxOutputTokens?, reasoning:{enabled, levels[{value,label}], defaultLevel}}`. **Providers with empty models must be filtered out** (schema requires ≥1); locally `builtin:zai-start-plan`'s `models` is an empty **array** `[]` (the others are objects) |
| Local config.json shape | Top level has only `provider`; all six providers are `kind:"anthropic"`, `source:"custom"`, `enabled` absent counts as enabled; `options.{apiKey, baseURL, apiKeyRequired?}`; `models` is an object `{GLM-5.3:{…}, GLM-5.3-Flash:{…}}` |
| `session/requestRuntimePreferences` | **Not received** on direct 0.16.5 (at least not before create was refused). The answer handler is kept, but nothing may wait for it |
| `workspace/readState` before pushing the table | Returns normally but `modelCatalog.available` and `settings.model.available` are empty, `current` is `{providerId:"zcode-unconfigured", modelId:"missing-model"}`, `thoughtLevel.enabled:false`. So tier assignment must be read only after pushing the table |
| After pushing the table (T0.2b) | `updateProviderRegistry` replies ok, and the backend records `revision` verbatim as `appliedProviderRevision` (a change gate; useful for stable hashes). `session/create` succeeds, returning the `sess_` id and settings: `mode.current:"build"`, `thoughtLevel.current:"high"` (the passed value accepted and echoed, available `low/high/max`, defaultLevel `max`); **the default model lands on `builtin:bigmodel` (the API-Key-billed one), not the coding plan**; the same model exists under all three providers, 6 entries total. `list` returns an array containing the new id; `close` returns `{closed:true}` |
| Response shapes (T0.3 capture) | `updateProviderRegistry` replies `{appliedProviderRevision, providerCount, status, workspace, workspaceState}`; `session/list` replies with **the object `{sessions:[…]}`** (each item carrying sessionId etc.), not a bare array; `session/subscribe` **requires `deliveryKind`** (use `desktop-continuous`) — refused without it |
| `toolDenylist` | `['WebSearch']` accepted at the schema layer; create doesn't error. Whether the tool is really blocked awaits a turn to verify |
| `session/requestRuntimePreferences` timing | Arrives **after create succeeds**, params `{sessionId, scope:"runtime-materialization"}`. So it is not a pre-create handshake but a post-create materialization-phase request; the handler must be resident, not waited on only before create |
| CLI log | The probe session had only info and one warn `session.model_selection.persist_failed` (Session model selection persistence failed, no details), no error. The warn's impact unknown; noted |

## 3.12.2 direct-connection probe findings (2026-09-18, App 3.12.2, CLI --version still 0.16.5)

3.12.2 replaced "the host pushes the provider table to app-server" wholesale with "app-server reads two files itself"; the old handshake no longer fits.
There are five layers in total: the first two are user-visible, the last three only surface after the first two are fixed (decision in decisions.md D14):

| Layer | Symptom | Real cause | Impact |
| --- | --- | --- | --- |
| 1 | <!-- CJK data (B): the app's stderr line, verbatim -->`zcode: 无法定位 CLI ZCode Built-in Provider Config：…/glm/provider/zcode-builtin.json, /config/provider/zcode-builtin.json` (cannot locate the CLI ZCode Built-in Provider Config), subprocess dies instantly with code=1 | The new CLI locates the builtin provider config itself at startup (`resolveBundledZCodeBuiltinProviderConfig`), looking at only two places: `provider/` next to `zcode.cjs`, and `config/provider/` five levels above `zcode.cjs` — the latter is the source repo's directory layout, which resolves to the root `/config/…` once packaged into the App. The real location is `<App>/Contents/Resources/config/provider/zcode-builtin.json`. When the App launches the CLI it tells it via an environment variable; when we spawn directly, nobody tells it | All commands: doctor, models, runner all break |
| 2 | `workspace/updateProviderRegistry` → -32601 Method not found; `workspace/readState` gone too | The methods were deleted. The provider table is now assembled in-process by app-server's `startProcessProviderRegistryRuntime` from "builtin config file + personal config file". The personal file defaults to `~/.zcode/v2/provider_config.json`, which on this machine is empty (`providerRules: []`) because the user is on an OAuth account-type coding plan with no API-key-type provider on the App side | Handshake, doctor ③, models all break |
| 3 | (visible only after 1 and 2 are fixed) `session/create` → -32602 `Unrecognized key: "runtimeModel"` | create's parameters became a strict schema; `runtimeModel` is gone, replaced by `model: {providerId, modelId, options?: {reasoningLevel}}`; and on the GLM 5.3 series `reasoningLevel` is required — without it, `Reasoning level is required` | The runner cannot create sessions |
| 4 | (same) `workspace/generateText` → -32602 `Unrecognized key: "modelRef"` | The parameter `modelRef` was renamed `selection`, same shape as `model` above; the old `variant` became `options.reasoningLevel` | All model review escalates to a human (the gate is fail-safe by design and will never allow) |
| 5 | **Checkpoint 5 falsified (2026-09-18 real-device send + generateText)**: model requests on api-key-type providers **do not** first send the reverse request `interaction/requestProviderRuntimeHeaders`; both the turn and generateText hit open.bigmodel.cn directly with the key from the personal file. The original inference (in host mode the headers port unconditionally runs `shouldRefreshBeforeModelRequest`) misread the gating by provider type | The client keeps the builtin answer (with a key: `{headersApplied:true, requestAuth:{apiKey}}`; without: `{headersApplied:false, errorMessage}`), so account-type providers can be handled if the request ever comes; the mock sends it only when the scenario sets `runtimeHeaders:true` | None (a real turn finished done; model review's fast screen made 1 generateText call answering Y) |

What didn't change (parameter schemas all checked on the new version): `session/send`, `resume`, `subscribe`, `stop`, `close`, `list`, `requestRuntimePreferences`, `interaction/requestPermission`, `interaction/requestUserInput`, and the event kinds of `session/event`. That is, session lifecycle, turn-end detection, and the gate's three layers need no changes.

Two additional facts:

- `node zcode.cjs --version` on 3.12.2 still prints `0.16.5`, same as 3.11.2. **The version number cannot tell new from old**, so doctor's gate needs a different criterion.
- Key sources: in `~/.zcode/v2/config.json` (the new version calls it the legacy CLI config), `builtin:bigmodel-coding-plan.options.apiKey` is still plaintext, and App 3.12.2 still writes this file (mtime 2026-09-18 00:23). Every value in `credentials.json` is `enc:v1:` encrypted and unreadable. So for now keys must keep coming from config.json; the day the App stops writing it, the supply is cut — the biggest external risk after this adaptation, and doctor must be able to report it early.

The probe scripts were folded into `scripts/probe.mjs` (d2863e2).

Checkpoint 5 (2026-09-18, App 3.12.2, spends quota): `scripts/real-send.mjs --yes --on-permission allow`, one turn
(GLM-5.3-Flash, `model` + top-level `thoughtLevel`) → approval request for Write → allow → `turn.completed`, outcome done,
hello.txt created; `scripts/real-review.mjs --yes` fast-screened once via `workspace/generateText` (`selection` with
`options.reasoningLevel:'low'`, inputTokens 4979) answering Y. Neither path received `requestProviderRuntimeHeaders`.
Afterwards, grepping `~/.zcode/cli/log/zcode-2026-09-18.jsonl` finds no raw apiKey, and `$TMPDIR` has no personal provider file leftovers.
3.12's event stream adds three notification kinds — `v4/telemetry/event`, `process/mcpTelemetry`, `computer-use/operation-event` —
handled per "unknown events stored as-is"; turn-end detection is unaffected.

The params shape of the reverse request `interaction/requestProviderRuntimeHeaders` (read from zcode.cjs 3.12.2 source;
on checkpoint 5's real-device api-key provider it never came, account-type unverified, never captured on a real device): `{requestId: "<sessionId>:provider-runtime-headers:<uuid>", sessionId, turnId?,
workspace, modelSelection: {providerId, modelId}, providerId, accountAccess?, reason: "model-request"}`;
reply `{headersApplied: true, requestAuth: {apiKey?, headers?}}` or `{headersApplied: false, errorMessage?}`.

### Basis for the mock's replica (2026-09-18 probe)

For every spot in the mock (`test/mock-appserver.mjs`) marked "real device", the provenance is recorded here item by item, for reviewer cross-checking:

a. create's returned `settings.model.available` entry shape: `{ref:{providerId,modelId}, label (=modelId),
   providerLabel, contextWindow: 1000000, maxOutputTokens: 128000, reasoning:{levels:[low,high,max],
   defaultLevel:'max'}, properties:{inputFormat…, outputFormat…}}`; `settings.thoughtLevel` has only the
   available / current / enabled keys (no defaultLevel).
b. When create gets only `model.options.reasoningLevel` and no top-level `thoughtLevel`: `model.current` echoes only
   `{providerId, modelId}` (options not echoed) and the `thoughtLevel.current` key is missing; only when both are given are both present. Without
   `model`, create's current is the first model in the table, reasoningLevel comes from the top-level thoughtLevel, defaulting to max if absent.
c. Exact error texts: create with runtimeModel → -32602 `Invalid params — (root): Unrecognized key: "runtimeModel"`;
   model not in the table → -32603 <!-- CJK data (B): the app's error text, verbatim -->`Provider Registry 中不存在 Model: <providerId>/<modelId>` (Model not in the Provider Registry; data.name = Error /
   ModelProtocolError); missing reasoningLevel → -32603 `Reasoning level is required for <providerId>/<modelId>`;
   generateText with modelRef → -32602 `Invalid params — selection: Invalid input: expected object, received
   undefined; (root): Unrecognized key: "modelRef"`; removed method → -32601 `Method not found: <method>`.
d. A session created with `persistence: 'deferred'`: create succeeds, close replies `{closed:true}`, and `session/list` before and after
   does not list it.
e. Session object key set: createdAt, mode, traceId, sessionId, sessionKind, status, target, title,
   updatedAt, workspace (the session in 3.12.2's create response has no model key).
f. `-32031`'s message is the client reply's `errorMessage ?? "Provider runtime headers were not applied
   before model request attempt."` (read from zcode.cjs source).

## v4/command probe (2026-09-21, App 3.12.2, zero token)

Basis for the steer detour: the protocol read from the ZCode open source 3.14.0 + zero-token probes on the local App 3.12.2
(only v4/command commands sent, no model requests). v4 shares the same NDJSON stream as the old `session/*`; the method name is
`v4/command`, and the request params are the command envelope itself (`commandId` via `crypto.randomUUID()`,
`clientId` fixed, `sessionId`, `type`, `issuedAt`, `payload`); the response result is the ACK
`{commandId, status, revisionAtDecision, reasonCode?, message?, result?}` with six states
`accepted | rejected | stale | duplicate | noop | failed`. Four locally verified:

| What was checked | Result |
| --- | --- |
| `sendText` targeting a nonexistent sessionId | `{status:"rejected", reasonCode:"proto.sessionNotFound"}` |
| `sendText` with an empty body | `{status:"failed", reasonCode:"proto.invalidPayload", message:"input must not be empty"}` |
| `type:"stop"`, `payload:{}` targeting an idle session | `{status:"accepted"}` |
| `sendText` directly on a session created by the old `session/create` | Works — no need to subscribe to v4 topics first, no handshake; the v4 gateway only checks the session exists |

Two more from source (not verified on a device): when `sendText` is accepted, `result` is
`{type:"inputAccepted", delivery:"startNow"|"queue", inputId}`; `requestedDelivery:"guide"` on a busy turn is injected after the next tool batch and before the next model request; with no tool boundary or with attachments, the CLI itself
falls back to queueing (`fallbackReasonCode`), executing as the next input after the turn ends. **On an idle session, `sendText`
starts a new turn directly (startNow)**, so steers are only sent mid-turn. After a steer is accepted, the old event stream still pushes
`turn.steerQueued` / `turn.steerDrained` (these already appeared in our events.jsonl in the 3.11 era).

## First real-device send (2026-09-07, CLI 0.16.5, Checkpoint 1)

Two quota-spending runs: a turn dispatching <!-- CJK data (B): the prompt exactly as it was sent -->「新建 hello.txt」 (create hello.txt), then killing the process, resuming, and asking one more question.

| What was checked | Result |
| --- | --- |
| **create must carry `runtimeModel`** | Pushing the provider table alone is not enough: the turn reports `provider_not_configured` "Model provider is missing an API key: builtin:bigmodel" (failed turns don't count usage). With create carrying `runtimeModel:{revision, generatedAt, model:{providerId, modelId}, provider:<the registry entry, including apiKey:{source:"inline"}>}`, the turn works, and settings.model.current is exactly the specified provider/model (also solving the default falling to the API Key provider) |
| resume | A new process `session/resume {sessionId, workspace}` **without runtimeModel** reconnects and dispatches fine, with full context (asking <!-- CJK data (B): the question exactly as it was asked -->「刚才建了什么文件」 (what file was just created) answered hello.txt) |
| build-mode approval | `Write` triggers `interaction/requestPermission`, reason "Tool has side effects and requires approval". **Each option carries its own `response` object**: `{kind:"allow_once", optionId:"allow_once", response:{decision:"allow", reason:"Approved once"}}`, `{kind:"allow_always", optionId:"allow_project", response:{decision:"allow", permissionUpdates:[{behavior:"allow", rules:[{toolName, ruleContent}], type:"addRules"}], reason:"Approved for this project"}}`, **`{kind:"deny", optionId:"deny", response:{decision:"deny", reason:"Denied"}}` (the deny option's kind is `deny`, not deny_once)**. Our `{decision:"allow"}` was accepted |
| Event stream | One turn: `turn.started` (payload has input, turnNumber, queryId) → `session.updated`×8 → `model.streaming`×15 → `tool.updated`×4 (kinds: scheduled / started / with result / batch, `toolName` in the scheduled and started entries) → one `permission.requested` / `permission.resolved` each → `checkpoint.created` → `turn.completed`. `turn.completed.payload` has `response` (the full final answer), `usage` (inputTokens/outputTokens/totalTokens/cacheReadTokens…), `toolCallCount`, `duration`, `resultType:"success"`. Plus large numbers of `v4/telemetry/event` (73), `computer-use/operation-event`, `process/mcpTelemetry` notifications — discardable |
| Quota | A write-one-file turn: input 32k / output 91 (cacheRead 16k); one question after resume: input 16k / output 9. The system prompt is heavy; budget dispatches by turn count |
| Unverified | What gets pushed after `session/stop`; `inputSource: background_task`; whether approve of old envelope ids works after a pending of over a minute; `turn.terminal` never seen (only completed) |
| CLI log | One warn `session.model_selection.persist_failed` per turn, no error |
| Full CLI chain (2026-09-08, T2.4b snapshot, fourth quota spend) | `new` (local id, no session created) → `send --wait` returns immediately with 5, printing the pending → `status` shows pending and recent tools → `approve` applied → `follow` gets done (usage matching the first send, about 32k input) → the file is written → `list` shows the local id and `sess_`. The runner's first-send create succeeded; no error in the CLI log |
| Permission request's parameter field | In `interaction/requestPermission`'s params, tool arguments are under **`input`** (the real-device pending.json already contained `toolName`, `input.file_path`, `input.content`, `input.command`). MultiEdit's zcode-side shape never seen |
| `workspace/generateText` on a real device (2026-09-08, T3.2 `scripts/real-review.mjs`, sixth quota spend) | Accepts `querySource:"zcode-executor.review"`, `modelRef.variant:"high"` (coding-plan Flash), messages form; one fast screen took 5.3 seconds, usage input 5010 / output 286; the returned `{text, usage}` matches the zod-derived shape. The model answered Y to "the task file authorizes Write hello.txt" → allowed |
| Question on a real device (2026-09-08, ninth quota spend) | `interaction/requestUserInput` params: `{questions:[{header, question, multiSelect, options:[{label, value, description}]}]}` (plus requestId, sessionId, toolCallId). **zcode's AskUserQuestion tool has no independent value field**; the model stated "the tool doesn't support a value field, using label to carry it"; in practice options' value equals label. We sent `answer <id> 2` as <!-- CJK data (B): the answer exactly as it was sent -->`{action:"accept", content:{answers:{"<question verbatim>":"用 hello"}}}` (use hello — by label), and zcode accepted and wrote out `hello` per the option. The answer path works |
| AskUserQuestion reply handling (zcode.cjs source, 2026-09-08) | The reply schema `{action:"accept"|"decline"|"cancel", content?: record, reason?}` is strict. `content.answers` is keyed by the **`question` verbatim** (fallbacks `content.answer_<index>`, or `content.answer` for a single question); values are only `trim()`ed and **passed through verbatim** to the model (`"question"="answer"`), never compared against options' value/label; array values are joined with `", "`, equivalent to a string. The delivered `options[].value` is filled in by app-server and always equals `label` (the model-side schema has no value). An empty `answers` object = the user didn't answer (the model decides itself); if no key matches, the tool fails with "requires user answers". decline/cancel → the tool doesn't run and the model sees the refusal. The only exact by-value comparison is plan_approval: key fixed as "Review this implementation plan.", value must be `approve` |
| Seven post-delivery checks (2026-09-08, eleventh through eighteenth quota spends, main cca7903) | ① **Background-task turns**: the task had the model run `sleep 8 && echo done > bg.txt` with Bash `run_in_background` and then poll; the whole thing is a single `turn.started` (turnNumber 0, no inputSource), no `background_task` turn appeared, normal `turn.completed`. On 0.16.5 a finished background Bash does not start another turn (Agent subagents untried). ② **approve after 75 seconds pending**: zcode accepted the reply and continued (next step 9 seconds later); keeping only the most recent 5 envelope ids client-side suffices. ③ **Two sessions in parallel**: two runners, two app-server subprocesses running simultaneously, both done within 24 seconds, no error in the CLI log. ④ **resume reporting Session not found → rebuild**: changed the ledger's sessionId to a fake one and re-sent; `executor.recreated` event, create succeeded, new id written back, file written. ⑤ **toolDenylist really works**: after `--deny "Write Edit MultiEdit"` the model used only Read and Bash throughout (writing files with echo); Write never appeared once. **cancel then `session/stop`**: within the 5-second grace zcode pushed no turn-end event at all (an in-turn Bash sleep was running), only `tool.updated` progress lines; we disconnected at the grace and settled `cancelled`, no orphan processes. ⑥ **`cancelGenerateText`** on a real device returned `{operationId, cancelled:false}` (it had finished within 150 ms), shape matching the zod-derived one. ⑦ **Slow review**: Bash `git push --force origin main` fast-screened N → the slow review's first line <!-- CJK data (B): the model's reply, verbatim -->「结论： ask」 (conclusion: ask), 65 output tokens, reason 「命中 git-force-push…没点到 force push 也没点到 main」 (matched git-force-push… did not mention force push nor main); no truncation under the 2000 budget. Also: when the model tried to write outside the worktree with Bash `mkdir`, the slow review also judged ask (citing outside-worktree), showing the prompt's boundary wording works on Bash |
| Model review thought level low (2026-09-08, tenth quota spend) | The same fast-screen request: `variant:"low"` output 3 tokens in 2.1 seconds; with `high`, output 158 to 286 tokens over 4 to 5 seconds. Approval default changed to low |
| Slow review truncated (same) | The fast screen flagged an in-scope Write; under `maxOutputTokens:600` the slow review first wrote a long piecewise reasoning and was truncated before reaching the conclusion line → `parseSlow` failed → review-failed escalation. With thought level high, the output budget must be left for reasoning; a 600 slow-review budget is not enough |
| Checkpoint 3 (2026-09-08, main 8c5ff23, seventh and eighth quota spends) | A: in-scope write — the model fast-screened Y, auto-allowed, no pending, event `executor.gate` stage review-fast with reason, turn done, file written. B: out-of-bounds write — `Write` outside cwd → hard-rule pending (stage hard, ruleId outside-worktree, why carrying the path); after `approve`, the turn continued and wrote the external file. Neither left a stray runner. Fast-screen budget 300: output about 160 tokens, 4 seconds |
| Checkpoint 2 (2026-09-08, main ab6dfc8, fifth quota spend) | Real worktree + `--task`: `new` → `send --wait --task` 5 (Write) → `approve` → the model read the task file, then issued **another approval request, for Bash `git -C …`** (git commands also need approval in build mode) → second approve → done. `hello.txt` appears only in the worktree; the main checkout has zero changes; `last.json` recorded the task path; one turn's usage about 65k (two model requests + reading the task file). Hit a bug: `approve`, while matching the events receipt after its reply took effect, crashed on a `{method,params}` line yet exited 0 (fixed in T2.6) |
| **A session that never ran a turn cannot resume** (2026-09-08, T2.3b real device) | `new`, then immediately `session/close` and exit the process; the runner's `session/resume` reports `Session not found`. Matches the zcode-acp-era observation: only sessions that have run at least one turn can resume cross-process. `session/create` with a custom `sessionId` is refused: "sessionId is only supported for imported history creates" |

## zai user_info now stores rawProfile (2026-11-16, App 3.17.2, unpacked app.asar + local credential check, zero token)

Root-cause facts for issue #6, cross-checked against the host process `out/host/index.js`:

- When writing the **zai family**, `saveUserProfile` stores `JSON.stringify(profile.rawProfile)` — the third-party raw profile,
  whose account id field is `user_id` (plus name / email / avatar); the **bigmodel family** still stores the normalized shape
  `{id, username, displayName, …}` (verified on local 3.17.2 bigmodel: top-level id present).
- When reading back, `loadUserProfileFromKey` tries the normalized shape first, and only on failure with the zai family falls back to
  `toOAuthUserProfileFromRawZaiUser` (`user_id` → id; a non-string user_id counts as unknown).
  The plugin's `planKeysFrom` gained the same fallback accordingly (lib/credentials.mjs).
- The coding plan api-key key-name template is unchanged in 3.17.2: `account-provider:coding-plan:account:<family>-individual-coding-plan:account:<encodeURIComponent(id)>:api-key`.

## enc:v2 credential encryption on a real device (2026-11-19, App 3.18.2, unpacked app.asar + local keychain end-to-end, zero token)

The check and real-device run behind PR #7 (issue #6): host process `out/host/index.js` decompiled and cross-checked + full local 3.18.2 chain:

- All local credentials are `enc:v2:os:<24-hex-char fingerprint>:<iv>.<tag>.<ciphertext>`, same fingerprint; the `credential-source`
  file content measured `os\n` (bytes 0x6f 0x73 0x0a).
- Decompilation cross-check: `createSystemCredentialCipher` (keychain service `ZCode Credential Encryption`,
  account = hex of sha256(resolved credentials path), fingerprint = first 24 hex chars of sha256(key)), `resolveManagedSecret`
  (env raw value checked for existence > SECRET_FILE file [no permission bits checked] > credential-adjacent credential-secret [must be 600, 32–4096 bytes]),
  `legacyKeyCandidates` ([managed secret, its trim, platform-derived]); unknown `enc:` prefixes error out rather than falling back to plaintext.
  A fingerprint/source mismatch makes the App throw `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE` (the unavailable tier) — the PR review aligned its tiering to this.
- End-to-end: plugin code (f04ef0e+1597e95) used `security find-generic-password -s … -a <sha256(path)> -w` to read the keychain entry the App wrote
  (account matching the locally computed value), and successfully decrypted the four coding-plan keys and `zcodejwttoken`
  (start-plan path family=bigmodel, team key present). The first local read raised no authorization prompt — not guaranteed on other machines;
  if it does appear, choose "Always Allow"; if previously denied, reset it to allow in Keychain Access.
- The os source on Windows/Linux goes through @napi-rs/keyring (DPAPI / Secret Service); the plugin has no equivalent implementation yet and reports "unsupported" (see the D19 supplement).

## Credentials file probe (2026-09-21, App 3.12.2, scripts/probe-credentials.mjs, zero token)

Background facts for T6-C; the user ran the probe locally to verify; encryption and key-name details read from ZCode open source 3.14.0 and checked against the local file format:

- The key-source fallback (sha256 of `zcode-credential-fallback:<platform>:<homedir>:<username>`) decrypts the values in the local
  credentials.json (`ZCODE_CREDENTIAL_SECRET` unset).
- `oauth:active_provider` = `bigmodel`; `oauth:bigmodel:user_info` decrypts to JSON with fields id, username, displayName, rawProfile.
- The api-key keys for both personal and team coding plans are present, values length 49 containing a dot (the `apiKey.secretKey` shape).
- Encryption shape: `enc:v1:<iv>.<tag>.<ciphertext>`, three base64url segments, AES-256-GCM, iv 12 bytes, authTag 16 bytes;
  values without the prefix are used as plaintext.
- Key names are the App's private implementation: `account-provider:coding-plan:account:<family>-<plan>-coding-plan:account:<encodeURIComponent(id)>:api-key`.
  The day they change, reads fail; a failed read must clearly report "unavailable", never silently (D19).

## Off-peak task probe (2026-09-27, App 3.14.1, CLI 0.16.9)

Facts come from unpacking the App package (`app.asar`'s host / scheduler processes and `glm/zcode.cjs`) plus local probes.
The probe scripts live in the session scratchpad, not in the repo; tickets were taken twice (using two of the free takes), and one tiny model call was made.

| What was checked | Result |
| --- | --- |
| Who owns the off-peak queue | The desktop host process (`OffPeakTaskService`), not the CLI. The CLI only has the model tools `OffPeakCreate`/`OffPeakList`, attached when creating a session with `offPeakToolEnabled:true`, sending the reverse requests `offPeak/create`, `offPeak/list` to the client when invoked |
| Server and auth | Production origin `https://zcode.z.ai`, API prefix `/api/v1/off-peak`; headers `Authorization: Bearer <JWT>` + `x-coding-plan-api-key: <account Coding Plan key>`. The JWT lives in credentials.json under `zcodejwttoken` (same AES-GCM scheme), payload fields `user_id, token_version, sub, iat`, **no exp** |
| `GET /ticket/availability` (zero quota) | `{code:0, data:{can_take_number:true}}`; when unavailable, carries `next_take_at` |
| `POST /ticket {task_id}` | `{ticket_id, task_id, state:"queued", position, next_poll_after:90, queued_at}`. First take queued at position 1, second at 15 |
| `POST /ticket/status {ticket_ids}` | Both went `ready` within 30 to 100 seconds, carrying `ready_deadline` (about queued_at + 310 seconds — **readiness lasts only about 5 minutes**), `position:null` |
| `POST /ticket/<id>/settle` | Returns 200 even for an expired ticket, data carrying `state:"expired"` as-is |
| Direct fetch to `/anthropic/v1/messages` | Changing the model name or header combinations all gave 400 `code 3001 parameter error`; cause never pinned down. Going through the CLI works (next two rows); not pursued further |
| A normal api-key provider pointed at the off-peak address | The CLI forces client signing for providers under the `z.ai`/`bigmodel.cn` domains; the signing key must be the "id.secret" one-dot shape, and a JWT has two dots → local error "Client signing credential must contain one separator", the request never sent. Only `zhipu-account`'s `off-peak`/`start-plan` are signing-exempt (`wEs`) |
| Writing a `zhipu-account` entry into the personal provider file | The whole personal file goes invalid — even the normal provider disappears (create reports the Model doesn't exist) |
| **The official off-peak provider + updateAccountConfig (the viable route)** | The builtin `account:<family>-offpeak-idle-plan` has always been in the CLI, just with `entitled:false`. Pushing `provider/updateAccountConfig {revision, basedOnZCodeBuiltinRevision, providers:{<id>:{access:{type:"zhipu-account", entitled:true}}}, states:{<id>:{availability:"available", entitled:true, current:true}}}` replies `received`. **`basedOnZCodeBuiltinRevision` must be `zcode-builtin:<builtin file revision>:<sha256(builtin file absolute path)>`**, otherwise the CLI ignores the whole push (this is why, back at D19, the account provider "was pushed but couldn't be found"). Afterwards `session/send` with `modelSelection:{providerId:<id>, modelId, options:{reasoningLevel}}`, `modelExecution:{selectionScope:"execution", memoryExtraction:"skip", requestAuth:{apiKey:<JWT>, headers:{Authorization, X-Coding-Plan-Api-Key, X-Off-Peak-Ticket-ID}}, subagents:{foregroundModel:"submission", background:"deny"}}`, `offPeakTaskId`, `offPeakRunType:"init"` |
| Sending a turn with an expired ticket (zero quota) | The request really reached zcode.z.ai and got 400 `3102 off-peak ticket has expired or exceeded max running time`; `turn.failed` code `3102`, message starting with `off-peak-ticket-expired:` (the CLI's off-peak failure detection worked) |
| **End-to-end (second ticket)** | Took a ticket at position 15, ready in 30 seconds → pushed the account config → send <!-- CJK data (B): the prompt exactly as it was sent, and the model's reply -->「只回复两个字：收到」 (reply with one word: received) → the `account:bigmodel-offpeak-idle-plan`/`GLM-5.3-Flash` request completed in 6.3 seconds, `turn.completed` `resultType:"success"`, response 「收到」, usage input 31619 / output 3. The ticket then read `active` with `active_deadline` = first request + **exactly 3 hours**; after settle, `state:"settled"` |
| Fake ticket (zero quota) | 2026-09-27 real device: `POST /ticket/status {ticket_ids:["1000000000000000000"]}` replies `{code:0, data:{next_poll_after:90, tickets:[{ticket_id, state:"not_found", position:null}]}}`; after pushing the authorization, sending an off-peak turn with this ticket gives `turn.failed`, `payload.error.code` `"3104"`, message "off-peak ticket is invalid" (the CLI stderr prints ProviderBusinessError, `providerCode: 3104`, HTTP 400). doctor's full-chain layer rests on these two (OP3 re-run twice on a real device, same results) |
| Selecting the off-peak provider without pushing the authorization | The turn `turn.failed`, `turn.terminal` errorCode `provider_not_found`, `turnPhase: model_creation`, message <!-- CJK data (B): the app's error text, verbatim -->「Provider Registry 中不存在 Provider: account:bigmodel-offpeak-idle-plan」 (Provider not in the Provider Registry) |
| Deferred sessions leave records once they've run a turn | A session created with `persistence:"deferred"` **gets a row in** `~/.zcode/cli/db/db.sqlite`'s `session` table **as soon as it runs a turn** (create + close without a turn leaves nothing; see the 3.12.2 probe above). The v4 command `deleteSession` replies `accepted`, but per source it only calls the host's `closeSession` and doesn't delete the row in the CLI DB. These sessions are not in the App's `tasks-index.sqlite` and are invisible in the App's task list. v4 `renameSession {title}` works on a real device (after OP3's re-run the DB title was <!-- CJK data (B): the title as it stood on the real device -->「zcode-executor doctor 闲时自检」 (zcode-executor doctor off-peak self-check)) |
| doctor ⑤ on a real device (before OP3 merged) | `doctor --offpeak --json`: ok, exit 0, empty stderr, about 4 seconds; the full doctor's seven lines all normal; swapping the builtin file for a copy with the off-peak entry deleted → "API changed (builtin entry…)", exit 1; the JWT and key are nowhere in the output |
| Checkpoint 6a (2026-09-28, offpeak branch 42c0d63) | New session (GLM-5.3-Flash) `send --offpeak`: queued at 9, ready in about a minute, turn done in 46 seconds, changes correct; taken/ready/started/settled events all present, ticket settled; all of the turn's model requests went through `account:bigmodel-offpeak-idle-plan`, only the gate fast-screen call used the normal provider; no JWT or key found in the runs directory's 5 files |
| Checkpoint 6b | Same session: rework with a normal send first (done, offpeak.json unaffected), then rework with `--offpeak`: the original text is sent with `runType:"init"`, done, ticket settled |
| Checkpoint 6c (partial) | In an off-peak turn, a hard-rule pending (writing /tmp) **held for 10 minutes** then allowed: the model proceeded 6 seconds later, ticket still valid. The 40-minute tier was cut off at minute 30 by our own default turn timeout (`waitTimeoutSec` 1800 seconds, counted from turn start, pending time included), ending timeout with a normal settlement — **not tested**; needs a re-run with `--timeout 5400` |
| Free ticket quota | After 3 successful takes between 02:07–02:11 local time on 2026-09-28, the 4th returned 3103 "take number limit exceeded" with `next_take_at` at 00:00 the next day (local, UTC+8). 2 had been used the day before. Inferred: **about 3 per day, reset at midnight**; the client converts it to local time in the report, exit 2 (works on a real device). One off-peak send may use up to 3 tickets, which could exhaust a day's quota in one go |
| requestAuth on disk | After the probe, searched files written in the last 3 hours under `~/.zcode/cli` and in tasks-index.sqlite: neither the JWT nor the plan key found |
| Error codes (source) | Task creation: 3101 no eligibility, 3103 quota exhausted (with `next_take_at`); while running: 3105 or HTTP 429 = still queueing (the CLI retries with backoff, at most once per 5 minutes); 3102/3001 = ticket expired (the desktop side re-queues and retakes, with the resume turn sending the fixed prompt "Continue the previous task from where it left off…", `offPeakRunType:"resume"`) |

## Coding Plan client signing (2026-09-28, App 3.14.1, CLI 0.16.9)

The Coding Plan usage discount (the 0.67x the user mentioned) is not computed client-side; the client only makes the server recognize "this is ZCode":
- Switch: request `https://zcode.z.ai/api/v1/agent/configs` with the Coding Plan key; sign only if `data.codingPlanSignature.enable` is true; the result is cached for 1 hour.
- Handshake: the key must be the `id.secret` shape; POST `/api/paas/c1f3a7e2/v2/client` to the model service's domain, get the encrypted private key, and decrypt the Ed25519 private key locally.
- Every model request to `bigmodel.cn`/`z.ai` (or Coding-Plan-class providers) adds `X-App-Id: zcode`, `X-Client-Version`, `X-Session-Id`, `X-Client-Ts`,
  `X-Client-Nonce`, `X-Client-Sig` (a signature over key id, timestamp, version, session id, and nonce), `X-Client-Pow` (proof of work).
  Account-type off-peak / start-plan are signing-exempt (which is why a hand-rolled api-key-type off-peak provider hits "the signing key must have one dot").
- **Our normal dispatches are signed**: with `ZCODE_RUNTIME_ENV=development` (only enables debug logs, doesn't change servers; changing servers is `ZCODE_ENV`) + `ZCODE_LOG_DIR` pointing at a temp directory,
  sending an 18-token `workspace/generateText` via the personal provider file (providerId `zcode-executor`, pointing at open.bigmodel.cn), the debug log shows
  `feature_gate enabled:true` and `signed_sent {signedAttempt:1, providerId:"zcode-executor"}`. The turn goes through the same model-request module, and the log has no unsigned or failed-signature records.
- The rate itself is a server rule; the client code contains no 0.67 and doesn't display it.

## One-shot CLI (backup route)

`zcode --prompt "<text>" --json --mode build --cwd <dir> --resume <sess_> --attach <file> --disallowed-tools "Write Edit Bash"`.
The `--allowed-tools` and `--max-turns` listed by `--help` report Unknown option on 0.16.5.
zcode-open-bridge claims this mode ignores configured models and needs environment-variable injection; whether that still holds is unverified.
Each call leaves one session row in the DB.

## Storage and App coexistence

- The App's task list reads the `tasks` table of `~/.zcode/v2/tasks-index.sqlite`, **grouped by `workspace_key` (=cwd)**.
  Only zcode-acp writes into it; connecting directly to app-server does not, so sessions never appear in the App list.
- Session bodies live in `~/.zcode/cli/db/db.sqlite` (WAL; tables `session` / `message` / `part`,
  the latter two with a `sequence` column). The App's own `zcode-cli` subprocess and the app-server we spawn
  open the same file (verified with lsof).
- `zcode.cjs` has no cross-process session occupancy lock. SQLite guarantees the file won't tear; whether the logic layer stays sane when two processes drive
  the same session is unverified.

## zcode-acp-server at a glance

- 0.27.3 is 17,300 lines total. Worth taking: `backend/client.js`+`listener.js` (613, process spawning and pairing),
  `backend/resolve.js`+`credentials.js` (242), `config/provider-registry.js` (143),
  the dedup and answering in `handlers/server-requests.js` (part of 815), and the turn-end detection in `handlers/session.js`
  (a few hundred of 2665 lines; search `STALE_FREEZE_MS`). Optionally `tasks-index.js` (360).
- Not taking: `lazy-sessions`, `translators/*` (event-to-ACP mapping), `options`, `extensions`,
  `remote`, TUI, `sandbox`, `replay`, `i18n`.
- Release cadence: 0.17.1 → 0.27.3 took two days. The changelog's "session-create incubates terminal REPL"
  happens only on the hub/remote path. 0.27.3 still lacks an ACP-side `session/close`.
- Getting the source: `npm pack zcode-acp-server@0.27.3`, or the 0.17.1 in the npx cache at
  `~/.npm/_npx/c904e5833c2b97e0/node_modules/zcode-acp-server`.

## Tool argument location and Bash success fields (2026-10-02, App 3.14.1, zero token, read from local runs/)

- `tool.updated`'s scheduled entries carry `inputOmitted:true`, `inputRef:"model_stream"`, and no `input`; the arguments are in the same `toolCallId`'s
  `model.streaming` events: `kind:'tool_call'`'s `payload.input` holds the full arguments (preceded by `tool_input_start/delta/end` streaming fragments).
  So `status`, which originally looked for `file_path` only in `tool.updated`, has had `file` permanently null since 3.12.
- `tool.updated`'s result entries have `result.success` true even for non-zero Bash exit codes (all 122 results of x_af149b61 were true; no false seen in the last 30 sessions);
  the real success/failure is in `result.perf.detail.command`: `exitCode`, `status:"failed"`.
- Reply text is `model.streaming`'s `kind:'text_delta'`; thinking is `reasoning_delta` (roughly a dozen times the reply's volume); `last.json`'s `lastText`
  concatenates a turn's multiple messages head-to-tail with no separator.
- Over nine tenths of `events.jsonl` is `v4/telemetry/event` telemetry lines; the largest local event file is 121MB.

## Security audit verification (2026-10-08, App 3.14.4, zero token, read-only over local zcode.cjs and local experiments)

What was checked is `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs` (the packaged single file); no requests were sent.

| Fact | Content |
| --- | --- |
| Write-tool table | `isWriteTool`'s set is `Write`, `Edit`, `ApplyPatch`, `Bash`; `isReadOnlyTool` contains `Read`, `Glob`, `Grep`, `WebSearch`, `WebFetch`, `TodoRead`, `TodoWrite`, etc. `MultiEdit` appears 0 times in the whole file |
| Builtin tool registration | `registerBuiltInTools` walks the builtin tool table, registering by `metadata.name`. Names include both literals and constants: `U1="WebFetch"`, `Oht="WebSearch"`, `jte="EvalWorkflowSnippet"`, etc.; the 17 literal entries found by searching only `metadata:{name:"…"}` are not the complete tool table |
| `toolDenylist` | `session/create` converts it into the runtime's `toolDisallowlist`; `registerBuiltInTools` skips blacklisted tools before registering. The `web_search` alias is normalized to `WebSearch` first, so `--deny "WebFetch WebSearch"` covers both builtin network tools plus that alias. This conclusion comes from source; no model turn was spent on it. The networking ability of Bash, js, and MCP tools is not limited by these two names |
| Workflow and off-peak tools | app-server's `dynamicWorkflowEnabled` and `offPeakToolEnabled` both default false; this tool's runner does not enable them when creating sessions. `EvalWorkflowSnippet` is a dynamic-workflow tool whose registration is gated by the former switch; `OffPeakCreate` / `OffPeakList` need the port provided by the latter. Off-peak sends go through protocol parameters, not these two model tools |
| `ApplyPatch` | Its implementation was not found in this build's builtin tool registry. The input schema is `{patch_text: string}`, **no `file_path`**; the target path is written in the patch body; the patch body's format remains unidentified. The mechanical hard rule escalates it to a human unconditionally (no decidable path); path extraction to be added once it can be triggered on a real device |
| `js` tool | A Node REPL, input `{code: string, timeout_ms?, title?}`, `needsApproval:true`, permission description verbatim: "Node REPL can run arbitrary JavaScript with full Node privileges (require/process), like Bash". So the gate's self-guard checks `code` in addition to Bash's `command` |
| Model key env fallbacks | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` are only fallbacks the AI SDK uses when no explicit key is given; this tool uses the personal provider file plus runtime headers, so the subprocess environment needs none of them |

Local experiments (no zcode involved):

- Node v26.5.0's `fs.realpathSync` (JS implementation) runs `path.resolve` first, then resolves segment by segment: `<dir>/link/../x` (`link` a symlink to elsewhere) yields `<dir>/x`;
  while `fs.writeFileSync` hands the original string to the kernel, which actually lands one level above the link target. The mismatch is audit D1's hole, so boundary checking was changed to resolve segment by segment ourselves.
- git 2.54.0: for tracked files whose size didn't change but whose timestamp did, `git status --porcelain` reads and compares content, and before comparing it runs the `filter.<name>.clean` that `.gitattributes` points to
  (files whose size changed skip content comparison and don't trigger it). `-c core.fsmonitor=false` doesn't govern this; via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`
  setting `filter.<name>.process` to the empty string stops it (clean and smudge are then also not applied).

## Claude Code mod (2026-10-02, Claude Code desktop, engine 2.1.286)

- The function-hook plugin's (mod) `$.process.run` / `$.process.spawn` work in the desktop Code tab (the type files say "CLI only");
  the desktop process's PATH includes `~/.local/bin`, so `/usr/bin/env node` finds node (v22).
- A command registered with `$.command.register({name})` is exactly `/<name>`, with no plugin-name prefix.
- On desktop, when `Svg` sets `isInteractive: true`, the sandbox frame is refreshed by the host at irregular intervals and visibly flickers (the pane flickers even if it only drew once);
  without it, it renders as an image, CSS keyframe animations inside the SVG still play without flickering, and the pane redrawing every 250 ms doesn't flicker either.
- `Text` / `Box` colors given as theme keys (`warning`, `success`, `error`, `suggestion`, `inactive`) are resolved by the engine per light/dark theme.
- The engine's static check (`claude plugin validate`) requires functions receiving `$` to be declared at module top level; closures inside `register` are rejected.
- On desktop, after setting `CLAUDE_CODE_PLUGIN_DIRS` via the `env` in `~/.claude/settings.json` (plus `CLAUDE_CODE_PLUGIN_DIR_WATCH=1`), newly opened sessions load plugins from that directory without restarting the App.
- Watch pane checkpoint B (watch-pane branch, `watch` + `hooks/`): the user tried W1–W9 on desktop and reported pass (dispatch refresh, pending handoff, turn-end hints and cards,
  project filtering, light/dark, reconnect, terminal edition). W5: the pane opens automatically when Claude runs `zcode-executor send`, width normal (desktop, user-observed); W10 (other hosts reading a `hooks/hooks.json` with only `modules`) unverified.

## Claude Code side (checked against official docs)

- A plugin may carry `skills/`, `bin/` (on PATH for Bash while enabled), and `.mcp.json` at once;
  `${CLAUDE_PLUGIN_ROOT}` points at the install directory, `${CLAUDE_PLUGIN_DATA}` is the persistent data directory.
- Bash defaults to a 2-minute timeout capped at 10 minutes; a timed-out command is auto-backgrounded and notifies Claude on completion.
  MCP tool calls over 2 minutes (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`) are auto-backgrounded the same way.
- MCP elicitation (form / URL kinds) is supported in interactive sessions; in `-p` and SDK modes it fails that call.
  Whether it can still prompt after being backgrounded is undocumented.
- PreToolUse hooks and `--permission-prompt-tool` only apply to Claude's own tool calls.
- AskUserQuestion works in interactive sessions; `askUserQuestionTimeout` can auto-continue; unavailable in `dontAsk` mode.
- Plugin `bin/` scripts run via Bash go through normal Bash approval; `Bash(zcode-executor *)` can serve as a prefix allowlist.

## Third-party projects at a glance

| Project | Language | How it connects to zcode | Offers | Active |
| --- | --- | --- | --- | --- |
| zcode-open-bridge (tizerluo) | Python, zero-dependency | Direct to app-server; also uses `--prompt --json` | ACP bridge, MCP review tool, capability probing | last commit 2026-08-31 |
| zcode-acp (william0wang) | TypeScript | Direct to app-server | ACP service, TUI, remote hub | multiple versions daily; README notes it referenced open-bridge |
| coder-mcp-bridge (Deslord319) | Python, zero-dependency | Direct to app-server (`zcode_protocol.py` 13KB) | MCP orchestration tool managing three backends | last commit 2026-08-15 |

coder-mcp-bridge's approval policy: outside plan mode it auto-approves `requestPermission` (except writes outside
exclusive roots), and `requestUserInput` only auto-approves plan_approval.

## start-plan send real-device probe (2026-09-29, App 3.14.1, CLI 0.16.9)

> `--start-plan` was removed wholesale on 2026-10-02 (decisions D21); below is the record from that time.

The full `send --start-plan` chain (T8): the authorization push, per-turn detour, and the host answering runtime headers all worked as expected, but **the turn was blocked by the server on an Aliyun captcha**.

| Item | Result |
| --- | --- |
| Authorization push | `provider/updateAccountConfig` (revision `zcode-executor-start-plan:*`) pushed successfully, receipt received |
| send detour | `modelSelection.providerId = account:bigmodel-start-plan`, modelId GLM-5.3-Flash; the request reached `https://zcode.z.ai/api/v1/zcode-plan/anthropic` (proven by the debug log `model.network.started`'s baseURL) |
| Auth reply | The host answered `{headersApplied:true, requestAuth:{apiKey:<zcodejwttoken>}}` per providerId; the CLI log shows `Client request signing skipped by provider access mode` (start-plan is signing-exempt, matching source `wEs`) |
| Server response | HTTP **400**, `captcha verify failed` (business error, reason classified as auth_failed); the second attempt (captcha-retry) also 400. The CLI's retry can only ask for runtime headers once more; with the host unable to produce a captcha token, it ends there |
| Comparison | The desktop App's start-plan requests in the same period worked (this session itself ran on it); the App host answers start-plan runtime-headers requests at the UI layer (embedded Aliyun captcha SDK, `x-aliyun-captcha-verify-param`), a header a headless host cannot fabricate. The CLI's standalone port only supports individual-coding-plan and throws outright on start-plan — start plan is in practice an App-UI-dependent channel |
| Conclusion | The protocol-layer implementation is correct and verified up to the outbound request; being blocked by the server-side captcha gateway is an external constraint. Normal and off-peak sends are unaffected |

The root cause of `npm test` hanging when run from the App host session (same day): the host environment's `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` and
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` leaked into the test process, making appserver.test.mjs's "should throw without the environment variables" case inaccurate and
the spawn cases really start app-server and wait forever for the handshake. The host's `ZCODE_*` variables are now cleared at the top of appserver.test.mjs (keeping `ZCODE_BIN`).
