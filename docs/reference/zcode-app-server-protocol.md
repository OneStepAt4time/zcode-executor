<!-- Source: zcode-acp-server 0.27.3 docs/PROTOCOL.md (https://github.com/william0wang/zcode-acp, Apache-2.0, author William Wang).
     Copied as the ZCode app-server protocol reference, 2026-09-07. This project's changes: added the "3.12.2 changes" section, and prefixed affected paragraphs with a marker; the rest of the original text is unchanged. -->

# ZCode JSON-RPC Protocol

This document describes the internal JSON-RPC protocol between zcode-acp-server
and the ZCode CLI.

## 3.12.2 changes (verified 2026-09-18)

> This section was added by this project; it is not part of the zcode-acp-server original. The protocol changes on ZCode App 3.12.2 are recorded here;
> where an original paragraph below describes a method affected by this change, it is prefixed with "dead since 3.12, see the top". The original text is kept for
> comparison with older versions. The full derivation is in [`decisions.md`](../decisions.md) D14 and [`verified.md`](../verified.md)
> "3.12.2 direct-connection probe findings".

**Removed methods**: `workspace/updateProviderRegistry` and `workspace/readState` both return `-32601 Method not found`.
The provider table (which providers, which models, how keys authenticate) is now assembled by app-server itself from two files: the builtin provider file
+ the personal provider file (both terms defined in [`CONTEXT.md`](../CONTEXT.md)).

**Launch**: the new CLI locates the builtin provider file itself (internal function `resolveBundledZCodeBuiltinProviderConfig`),
looking at only two places: `provider/` next to `zcode.cjs`, and `config/provider/` five levels above `zcode.cjs` — the latter is the source repo's
directory layout, which resolves to `/config/…` at the disk root once packaged into the App; if not found it errors out (the real location is
`<App>/Contents/Resources/config/provider/zcode-builtin.json`). When the App launches the CLI it tells it this
location via an environment variable; when we spawn the subprocess directly nobody tells it, so we must compute and pass two environment variables ourselves:
`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` (the builtin provider file path, derived from the `zcode.cjs` path) and
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` (the personal provider file path, a file we write ourselves). With both given, the CLI adopts them as-is,
doesn't refresh from the CDN, and doesn't touch the user's `~/.zcode/v2/provider_config.json`.

**The personal provider file's shape** (copied from the CLI's own legacy import function `importLegacyCliPersonalProviderConfig`):

```json
{"schemaVersion":1,"config":{
  "providerConfigRules":{"providerRules":[{
    "providerId":"zcode-executor","providerName":"zcode-executor",
    "config":{"group":"standard-personal",
              "access":{"type":"api-key","apiKey":"<the key from config.json>"},
              "api":{"type":"anthropic-messages","baseUrl":"<the baseURL from config.json>"},
              "personalModelIds":["GLM-5.3-Flash","GLM-5.3"],"modelOrder":["GLM-5.3-Flash","GLM-5.3"]}}]},
  "modelConfigRules":{"providerModelRules":[],"manualProviderModelRules":[]}}}
```

Without per-model rules the app invents a model's limits on its own (measured: a vLLM model serving a 262,144-token window reported
`"contextWindow":1000000`, and its auto-compaction threshold follows that wrong window). `buildPersonalProviderConfig` therefore fills
`modelConfigRules.providerModelRules` with one rule per model that declares any of `limit.context`, `limit.output` or `reasoning.variants` in
config.json — `properties.contextWindow`, `optionSpecs.maxOutputTokens.max`, and `optionSpecs.reasoningLevel.values` (the declared variants) in the
app's strict element shape; models with none of the three fields get no rule, and `manualProviderModelRules` stays `[]`.

**`session/create`'s new parameters** (strict schema — extra fields error outright):

| Field | Meaning |
| --- | --- |
| `model` | `{providerId, modelId, options?:{reasoningLevel}}`, replacing the old `runtimeModel` |
| `runtimeModel` | no longer accepted; passing it errors with `Unrecognized key: "runtimeModel"` |
| `thoughtLevel` | still required at the top level (measured: passing only `options.reasoningLevel` leaves `settings.thoughtLevel.current` empty; giving both is safest) |

For GLM-5.3-series models, `options.reasoningLevel` is required; without it: `Reasoning level is required`. In the response,
`settings.model.available` is the model table app-server currently recognizes — previously it took an extra `workspace/readState` call.
This plugin computes tier assignment locally from config.json; at handshake, `doctor` only uses this table to check that every model in the personal provider file is recognized.

**`workspace/generateText`**: the parameter `modelRef` was renamed `selection`, shaped like the `model` above
(`{providerId, modelId, options?:{reasoningLevel}}`); without `selection` it errors with
`Unrecognized key: "modelRef"`.

**New reverse request `interaction/requestProviderRuntimeHeaders`** (in zcode.cjs 3.12.2 source, the host-mode headers port
asks the client for runtime headers once before model requests; **checkpoint 5 on a real device (2026-09-18) confirmed that api-key-type providers never send it** —
the turn and generateText both use the personal file's key directly; account-type providers unverified. The client keeps the builtin answer just in case. The params
shape was read from source; never captured on a real device):

```json
{
  "id": 200,
  "method": "interaction/requestProviderRuntimeHeaders",
  "params": {
    "requestId": "<sessionId>:provider-runtime-headers:<uuid>",
    "sessionId": "sess_...",
    "turnId": "...",
    "workspace": { "workspacePath": "...", "workspaceKey": "..." },
    "modelSelection": { "providerId": "zcode-executor", "modelId": "GLM-5.3" },
    "providerId": "zcode-executor",
    "accountAccess": null,
    "reason": "model-request"
  }
}
```

Two reply shapes:

```json
{ "headersApplied": true, "requestAuth": { "apiKey": "...", "headers": { "...": "..." } } }
```

```json
{ "headersApplied": false, "errorMessage": "..." }
```

Unanswered for 180 seconds, the turn reports `-32031 Provider runtime headers were not applied before model request attempt`.

**Unchanged methods**: `session/send`, `resume`, `subscribe`, `stop`, `close`, `list`,
`requestRuntimePreferences`, `interaction/requestPermission`, `interaction/requestUserInput`, and
`session/event`'s event kinds are all unchanged — session lifecycle, turn-end detection, and the gate's three layers need no changes.

## Protocol Overview

ZCode communicates over stdio using **line-delimited JSON**. The message format
resembles JSON-RPC, but **does not include the `jsonrpc` field**.

### Message classification

Messages are classified by the presence of `id` and `method`:

| Combination        | Type         | Direction                          |
| ------------------ | ------------ | ---------------------------------- |
| `id` + no `method` | Response     | zcode -> bridge                    |
| `id` + `method`    | Request      | bridge -> zcode or zcode -> bridge |
| `method` + no `id` | Notification | bidirectional                      |

### Request format

```json
{
  "id": 1,
  "method": "session/create",
  "params": {
    "workspace": {
      "workspacePath": "/path/to/project",
      "workspaceKey": "/path/to/project"
    },
    "mode": "yolo"
  }
}
```

### Response format

```json
{
  "id": 1,
  "result": {
    "session": {
      "sessionId": "sess_abc123",
      "title": "your prompt text..."
    }
  }
}
```

### Error format

```json
{
  "id": 1,
  "error": {
    "message": "prompt is running",
    "code": 1308
  }
}
```

### Notification format

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 42,
    "type": "turn.started",
    "payload": {}
  }
}
```

## Session Lifecycle Methods

### `session/create`

Create a new session. Note: the bridge defers this call until a session's
first use — ACP `session/new` returns a local placeholder id and materializes
the backend session (this RPC) on the first prompt / config change / extension
method, so an editor startup that never sends a message leaves no session.

**Request:**

```json
{
  "id": 1,
  "method": "session/create",
  "params": {
    "workspace": {
      "workspacePath": "/path/to/project",
      "workspaceKey": "/path/to/project"
    },
    "mode": "yolo"
  }
}
```

**Response:**

```json
{
  "id": 1,
  "result": {
    "session": {
      "sessionId": "sess_abc123",
      "title": "",
      "traceId": "trace_xyz789"
    }
  }
}
```

### `session/list`

List all sessions.

**Request:**

```json
{
  "id": 2,
  "method": "session/list",
  "params": {
    "workspace": {
      "workspacePath": "/path/to/project",
      "workspaceKey": "/path/to/project"
    }
  }
}
```

### `session/resume`

Resume an existing session.

The sessionId may be a lazy `session/new` placeholder (the editor persists it
and resumes it after a bridge restart). The bridge resolves it before the
backend call: an in-memory or persisted (`acp-lazy-sessions.json`) mapping is
followed to the real backend session — resuming it, or materializing a fresh
empty one if the placeholder was never used. Real ids from `session/list` pass
through unchanged.

**Request:**

```json
{
  "id": 3,
  "method": "session/resume",
  "params": {
    "sessionId": "sess_abc123",
    "workspace": {
      "workspacePath": "/path/to/project",
      "workspaceKey": "/path/to/project"
    }
  }
}
```

### `session/send`

Send a prompt.

**Request:**

```json
{
  "id": 4,
  "method": "session/send",
  "params": {
    "sessionId": "sess_abc123",
    "content": "your prompt text"
  }
}
```

**Response:**

```json
{
  "id": 4,
  "result": {
    "accepted": true
  }
}
```

Sending another `session/send` while a turn is already running is rejected with
JSON-RPC error code `-32010`, message `A prompt is already running for this
session` (verified 2026-09-21 against the ZCode source: since 3.12.2 it is refused outright; 3.11's queued-steer behavior was removed).

### `session/stop`

Stop the current turn. This is a **request**: it must carry an `id` —
app-server ignores any message without an `id` (verified 2026-09-21 against the ZCode source:
the zcode.cjs of 3.14.0 and of local 3.12.2).

**Request:**

```json
{
  "id": 8,
  "method": "session/stop",
  "params": {
    "sessionId": "sess_abc123"
  }
}
```

**Response:** `{}` (the result shape may carry other fields; ignore them). Once the stop takes effect, the turn ends with
`turn.completed` (`payload.resultType: "cancelled"`, see below) rather than
`turn.failed`.

### `v4/command` (minimal usage)

Verified 2026-09-21 against the ZCode source (3.14.0) and by a zero-token probe on the local App 3.12.2. v4 shares the
**same NDJSON stream** as the old `session/*` methods; the method name is `v4/command`, and the request params are the command envelope itself:

```json
{
  "id": 9,
  "method": "v4/command",
  "params": {
    "commandId": "<any unique string; the client uses crypto.randomUUID()>",
    "clientId": "zcode-executor",
    "sessionId": "sess_abc123",
    "type": "sendText",
    "issuedAt": 1758412800000,
    "payload": { "text": "adjust the direction; change only A for now", "requestedDelivery": "guide" }
  }
}
```

The response result is an ACK: `{commandId, status, revisionAtDecision, reasonCode?, message?,
result?}`, with `status ∈ accepted | rejected | stale | duplicate | noop | failed`.
`accepted | noop | duplicate` count as success; everything else is treated as failure.

**`sendText`'s `requestedDelivery`**: `"guide"` means that on a busy turn it is injected after the next tool batch and
before the next model request; with no tool boundary or with attachments, the CLI itself falls back to queueing
(`fallbackReasonCode`), executing as the next input after the turn ends — both deliveries count as a successful steer.
When accepted, `result` is `{type: "inputAccepted", delivery: "startNow" | "queue", inputId}`
(read from source; never captured on a real device). **On an idle session, `sendText` starts a new turn directly**
(`delivery: "startNow"`), so steers are only sent mid-turn; dispatching to an idle session goes through `session/send`.
After a steer is accepted, the old event stream still pushes `turn.steerQueued` / `turn.steerDrained` (normal turn events).

**`stop`**: `payload: {}`; on an idle session it also replies `{status: "accepted"}` (measured locally).

**No need to subscribe to v4 topics first, no handshake needed**: the v4 gateway only checks the session exists; sessions created by the old `session/create`
work the same (no need for v4 `createSession` — it has no `toolDenylist`).

Four locally measured cases (App 3.12.2, 2026-09-21):

| Command | ACK |
| --- | --- |
| `sendText` targeting a nonexistent sessionId | `{status: "rejected", reasonCode: "proto.sessionNotFound"}` |
| `sendText` with an empty body | `{status: "failed", reasonCode: "proto.invalidPayload", message: "input must not be empty"}` |
| `type: "stop"`, `payload: {}` targeting an idle session | `{status: "accepted"}` |
| `sendText` directly on a session created by the old `session/create` | Works (no subscription, no handshake) |

### `session/read`

Read the session state and projection.

**Request:**

```json
{
  "id": 5,
  "method": "session/read",
  "params": {
    "sessionId": "sess_abc123"
  }
}
```

**Response:**

```json
{
  "id": 5,
  "result": {
    "projection": {
      "status": "idle",
      "contextUsed": 1234,
      "contextWindow": 32000,
      "totalTokenCount": 5678
    },
    "settings": {
      "mode": { "current": "yolo" },
      "model": { "current": { "modelId": "GLM-5.2" } },
      "thoughtLevel": { "current": "high" }
    },
    "todos": [{ "content": "Implement login", "status": "pending", "priority": "high" }]
  }
}
```

### `session/messages`

Fetch the session's historical messages.

**Request:**

```json
{
  "id": 6,
  "method": "session/messages",
  "params": {
    "sessionId": "sess_abc123"
  }
}
```

## Event Stream Subscription

### `session/subscribe`

Subscribe to a session's event push.

**Request:**

```json
{
  "id": 7,
  "method": "session/subscribe",
  "params": {
    "sessionId": "sess_abc123",
    "deliveryKind": "desktop-continuous",
    "includeSnapshot": true,
    "afterSeq": 0
  }
}
```

**Response:**

```json
{
  "id": 7,
  "result": {
    "eventSeq": 42,
    "snapshot": {
      "projection": { ... },
      "messages": [ ... ]
    }
  }
}
```

## Event Types

After subscribing, zcode pushes events via `session/event` notifications:

### `turn.started`

The turn has started.

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 43,
    "type": "turn.started",
    "payload": {}
  }
}
```

### `model.streaming`

Model streaming output.

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 44,
    "type": "model.streaming",
    "payload": {
      "kind": "text_delta",
      "delta": "this code..."
    }
  }
}
```

`kind` can be:

- `text_delta`: text delta
- `reasoning_delta`: reasoning text delta
- `tool_call`: tool call declaration (caches toolName and input)

### `tool.updated`

Tool status update.

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 45,
    "type": "tool.updated",
    "payload": {
      "kind": "scheduled",
      "toolCallId": "call_xyz",
      "toolName": "Bash",
      "input": { "command": "ls -la" }
    }
  }
}
```

`kind` can be:

- `scheduled`: tool scheduled
- `started`: tool started executing
- `progress`: progress update (stdoutTail / stderrTail)
- `result`: tool finished
- `error`: tool error
- `batch`: multiple tools finished in a batch

### `turn.completed`

The turn completed.

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 46,
    "type": "turn.completed",
    "payload": {
      "resultType": "success",
      "usage": {
        "totalTokens": 1234
      }
    }
  }
}
```

`payload.resultType` can be (verified 2026-09-21 against the ZCode source; non-success also arrives as
`turn.completed`, not `turn.failed`):

| `resultType` | Meaning |
| --- | --- |
| `success` | finished normally |
| `cancelled` | the turn was cancelled (`session/stop`) |
| `error_max_turns` | the turn-count cap was reached |
| `error_max_budget` | the budget cap was reached |
| `error_during_execution` | an error occurred while the turn was executing |
| `error_max_tool_calls` | the tool-call-count cap was reached |

### `turn.failed`

The turn failed.

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 47,
    "type": "turn.failed",
    "payload": {
      "error": {
        "code": 1308,
        "message": "prompt is running"
      }
    }
  }
}
```

### `session.updated`

Session state update (usage, etc.).

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 48,
    "type": "session.updated",
    "payload": {
      "usage": {
        "inputTokens": 1234
      },
      "contextWindow": 32000
    }
  }
}
```

### Steer lifecycle events

When a user input is steered into (queued behind) a running turn, the backend
emits a pair of lifecycle events (app-server 0.15.2+). The bridge does
not currently translate these — they are tracked as a future enhancement (see
[`BACKLOG.md`](./BACKLOG.md)).

```json
{
  "type": "turn.steerQueued",
  "payload": {}
}
```

```json
{
  "type": "turn.steerDrained",
  "payload": {}
}
```

## Interaction Protocol (Server -> Client)

Requests that zcode actively sends to the bridge.

### `interaction/requestPermission`

Tool permission request.

```json
{
  "id": 100,
  "method": "interaction/requestPermission",
  "params": {
    "requestId": "req_xyz",
    "sessionId": "sess_abc123",
    "toolCallId": "call_xyz",
    "toolName": "Bash",
    "reason": "run command",
    "input": { "command": "rm -rf /" },
    "options": [
      { "optionId": "allow", "kind": "allow_once", "name": "Allow once" },
      { "optionId": "deny", "kind": "deny_once", "name": "Deny" }
    ]
  }
}
```

### `interaction/requestUserInput`

User input request (ExitPlanMode / AskUserQuestion).

**ExitPlanMode:**

```json
{
  "id": 101,
  "method": "interaction/requestUserInput",
  "params": {
    "requestId": "req_xyz",
    "sessionId": "sess_abc123",
    "toolCallId": "call_xyz",
    "schema": { "interaction": "plan_approval" },
    "input": { "plan": "1. Implement login\n2. Implement signup" }
  }
}
```

**AskUserQuestion:**

```json
{
  "id": 102,
  "method": "interaction/requestUserInput",
  "params": {
    "requestId": "req_xyz",
    "sessionId": "sess_abc123",
    "toolCallId": "call_xyz",
    "questions": [
      {
        "question": "Select the files to test",
        "multiSelect": true,
        "options": [
          { "label": "auth.test.ts", "value": "auth" },
          { "label": "user.test.ts", "value": "user" }
        ]
      }
    ]
  }
}
```

### Bridge routing (protocol negotiation)

ZCode `interaction/*` requests are routed to different ACP interaction
mechanisms based on client capabilities:

| Request type                                                  |      Client supports elicitation.form      |              Client does not              |
| ------------------------------------------------------------- | :----------------------------------------: | :---------------------------------------: |
| Tool auth (`interaction/requestPermission`)                   |        `session/request_permission`        |       `session/request_permission`        |
| ExitPlanMode (`interaction/requestUserInput` + plan_approval) | `elicitation/create` (approve/reject form) |       `session/request_permission`        |
| AskUserQuestion (`interaction/requestUserInput`)              |     `elicitation/create` (single form)     | per-question `session/request_permission` |

**Capability detection**: at `initialize` time the client declares support via
`clientCapabilities.elicitation.form`. The server detects it with
`server.supportsElicitationForm()`.

**Reconnect resend**: interaction requests are one-shot and raced across the
clients connected when they fire (first response wins). A client that was
offline at that moment never sees them — so when a client completes
`session/load` / `session/resume` (the reconnect catch-up), the bridge re-sends
that session's still-unanswered interaction requests to it (after a short
delay, so the replay renders first). The re-send joins the existing race: if
another client answers first, the reconnected client receives `$/cancel_request`
and should drop the dialog.

**elicitation form example** (AskUserQuestion):

```json
{
  "method": "elicitation/create",
  "params": {
    "mode": "form",
    "sessionId": "sess_abc123",
    "message": "Please answer 2 questions.",
    "requestedSchema": {
      "type": "object",
      "properties": {
        "q_0": {
          "type": "string",
          "title": "Select the files to test",
          "oneOf": [
            { "const": "auth.test.ts", "title": "auth.test.ts" },
            { "const": "user.test.ts", "title": "user.test.ts" },
            { "const": "__skip__", "title": "Skip this question" }
          ]
        },
        "q_0_other": {
          "type": "string",
          "title": "↳    or type a custom value (overrides the selection)"
        }
      },
      "required": []
    }
  }
}
```

ACP/MCP elicitation string fields are EITHER an enum (restricted dropdown) OR
free text — the spec forbids a single field that is both. So each question is
rendered as TWO fields: `q_<i>` (a `oneOf`/`anyOf` enum dropdown of the model's
suggested answers, with a trailing "Skip this question" option whose `const` is
the `__skip__` sentinel and whose `title` is the readable label) and
`q_<i>_other` (a free-text companion). On submit, a non-empty `q_<i>_other`
overrides the dropdown (single-select) or is appended to the picked values
(multi-select); selecting "Skip this question" or leaving both blank skips just
that question without cancelling the form.

**elicitation response** (accept/decline/cancel):

```json
{
  "action": "accept",
  "content": { "q_0": "auth.test.ts" }
}
```

**ExitPlanMode elicitation form** — single `feedback` text field; no
approve/reject dropdown. The client's own submit button is the approve action;
typing into the field is the reject action. Submitting with the field empty
approves the plan; submitting with text rejects it and returns the text to
zcode as the decline `reason` (so the agent sees the redirection when it
re-plans). The cancel/decline button is a plain reject with no reason.

```json
{
  "method": "elicitation/create",
  "params": {
    "mode": "form",
    "sessionId": "sess_abc123",
    "message": "Ready to code?\n\n1. Implement login\n2. Implement signup\n\nLeave the box empty and submit to approve; type feedback to reject and redirect.",
    "requestedSchema": {
      "type": "object",
      "properties": {
        "feedback": {
          "type": "string",
          "title": "Feedback",
          "description": "Empty = approve the plan. Anything typed = reject and use this text as the redirection."
        }
      },
      "required": []
    }
  }
}
```

## Extension Methods (0.14.8+)

### `session/fork`

Fork a new session from a checkpoint.

**Request:**

```json
{
  "id": 8,
  "method": "session/fork",
  "params": {
    "sessionId": "sess_abc123",
    "target": { "kind": "latestCheckpoint" }
  }
}
```

### `session/rewind` — removed in 0.16+

`session/rewind` (and `session/rewindCascade`) existed up to app-server
0.15.x. The 0.16 app-server removed them from its RPC dispatch (verified
against 0.16.3: `-32601 Method not found`) — rewind moved to the v4
conversation API (`v4/conversation/fileRewindPreview` and friends), which the
bridge does not speak. The bridge's `session/rewind` /
`session/rewindCascade` ACP extensions and the `/rewind` slash command were
removed accordingly. `session/fork` (branch from checkpoint) remains the
bridge-side alternative.

### `session/goal`

Read / set / replace / clear the goal.

**Request:**

```json
{
  "id": 10,
  "method": "session/goal",
  "params": {
    "sessionId": "sess_abc123",
    "action": "set",
    "objective": "Refactor the auth module"
  }
}
```

`action` can be: `show`, `set`, `replace`, `clear`, `pause`, `resume`

### `session/compact`

Compact the conversation history.

**Request:**

```json
{
  "id": 11,
  "method": "session/compact",
  "params": {
    "sessionId": "sess_abc123"
  }
}
```

### `session/steer` — removed in 0.16+

`session/steer` existed up to app-server 0.15.x. The 0.16 app-server removed
it from its RPC dispatch (verified against 0.16.3: `-32601 Method not found`);
steering moved to the v4 command/conversation API. The bridge's
`session/steer` ACP extension and the `/steer` slash command were removed
accordingly. Queued inputs still surface as `turn.steerQueued` /
`turn.steerDrained` events (see above).

### `session/setMode`

Switch the session mode.

**Request:**

```json
{
  "id": 13,
  "method": "session/setMode",
  "params": {
    "sessionId": "sess_abc123",
    "mode": "build"
  }
}
```

### `session/setThoughtLevel`

Set the thought level.

**Request:**

```json
{
  "id": 14,
  "method": "session/setThoughtLevel",
  "params": {
    "sessionId": "sess_abc123",
    "thoughtLevel": "max"
  }
}
```

## Background Tasks & Sub-Agents

When the model dispatches a sub-agent via the `Agent` (or `Task`) tool, the
backend keeps producing events on the **same session stream** — both while the
sub-agent runs and after the main turn ends. The bridge forwards a curated
subset to the ACP client:

### Synchronous sub-agent (blocking)

The `Agent` tool blocks until the sub-agent finishes. Its internal tool calls
(`Read`, `Bash`, …) arrive as ordinary `tool.updated` events on the main stream
and are forwarded as regular `tool_call` cards. The `Agent` card itself carries
structured metadata in `_meta.subagent` (parsed from the result content):

```json
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_xxx",
  "status": "completed",
  "_meta": {
    "claudeCode": { "toolName": "Agent" },
    "subagent": {
      "agentId": "agent_73c7c63d-...",
      "tokens": 40904,
      "toolUses": 1,
      "durationMs": 10559
    }
  }
}
```

### Background sub-agent (`run_in_background: true`)

The `Agent` tool returns immediately with a launch acknowledgement (result
content contains `agentId` + `output_file` + "working in the background"). The
main turn then completes, but the backend continues to push the task's
lifecycle on the same stream:

**1. Status changes** — `session.updated` carries a `taskId` and `status`:

```json
{
  "method": "session/event",
  "params": {
    "sessionId": "sess_abc123",
    "seq": 16,
    "type": "session.updated",
    "payload": {
      "taskId": "agent_88a44529-...",
      "toolCallId": "call_orig",
      "toolName": "Agent",
      "status": "running",
      "description": "Read README first heading",
      "outputPath": "/.../output.txt",
      "terminalId": "agent_88a44529-...",
      "startedAt": "2026-07-18T09:06:45.929Z"
    }
  }
}
```

The bridge's session-scoped `BackgroundTaskListener` turns these into a
dedicated ACP tool card (`[background] <description>`) plus status updates:

| Backend event                              | ACP notification                                               |
| ------------------------------------------ | -------------------------------------------------------------- |
| first `session.updated` (status `running`) | `tool_call` (new card, `kind:"other"`, `status:"in_progress"`) |
| `session.updated` (status `completed`)     | `tool_call_update` (`status:"completed"`)                      |

`session.updated` events WITHOUT a `taskId` (e.g. usage updates) are ignored by
the background listener — they remain owned by the turn loop.

**2. Completion notification turn** — when the background task finishes, the
backend auto-triggers a new turn whose `turn.started` carries
`inputSource:"background_task"`:

```json
{
  "type": "turn.started",
  "payload": {
    "inputSource": "background_task",
    "inputVisibility": "model-only",
    "input": "<task-notification>\n  <task-id>agent_...</task-id>\n  <status>completed</status-status>\n  ...\n</task-notification>",
    "turnId": "turn_95197b25-..."
  }
}
```

The background listener forwards that turn's `model.streaming text_delta` as
`agent_message_chunk` so the user sees the background result. The per-prompt
turn loop **defers** this entire turn (drops its events) to avoid double-
forwarding and to keep it from prematurely ending the user's real turn.

### Background Bash (`run_in_background: true`)

The `Bash` tool launched with `run_in_background: true` returns immediately
with a launch acknowledgement (result content: "Command running in background
with ID: exec_…"). Like the Agent sub-agent, the backend keeps pushing the
task's lifecycle on the same stream via `session.updated` events that carry
the originating `toolCallId`:

```json
{
  "type": "session.updated",
  "payload": {
    "taskId": "exec_ac3a5053-...",
    "toolCallId": "call_e282b4ec...",
    "toolName": "Bash",
    "status": "running",
    "pid": 22410,
    "outputPath": "/.../call_...-stdout.log",
    "outputTail": "done\n"
  }
}
```

**Card reuse, not duplication.** Unlike an Agent sub-agent (which mints a fresh
`bg_*` card), a background Bash task **reuses the launch card** — the very
terminal card the dispatcher created when `Bash` was scheduled. This keeps the
lifecycle on a single card instead of producing a duplicate `[background]` card
that the editor would show alongside the closed launch card.

The mechanism:

1. **Launch turn** — the dispatcher tags the `ToolCallNew`/`ToolCallUpdate`
   with `background: true` (threaded from the cached `input.run_in_background`
   flag) and, on the launch `result`, **skips `terminal_exit`** so the launch
   card stays `in_progress`. It seeds an empty marker in `terminalSentData`
   for the `toolCallId` — this is the signal the background listener uses to
   recognise "this is a tracked launch card".
2. **Lifecycle (`session.updated`)** — the `BackgroundTaskListener` resolves
   the `toolCallId`, sees it in `terminalSentData`, and routes status updates
   back to the launch card. On `status:"completed"`, it emits the final
   `outputTail` via `terminal_output` (iff launch text wasn't already streamed)
   and closes the terminal UI with `terminal_exit` (exit code 0, or 1 on
   `failed`), then clears the `terminalSentData` entry.
3. **Fallback** — if the `session.updated` lacks a `toolCallId`, or the
   `toolCallId` is unknown to `terminalSentData` (sub-agent case), the listener
   falls back to minting a fresh `bg_*` card — the Agent sub-agent path above.

| Backend event                                             | ACP notification (background Bash)                                                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| first `session.updated` (status `running`)                | `tool_call_update` on the launch card (`status:"in_progress"`)                                                             |
| `session.updated` (status `completed`, with `outputTail`) | `terminal_output` (final output, if not already streamed) + `tool_call_update` with `terminal_exit` (`status:"completed"`) |
| `session.updated` (status `failed`)                       | `tool_call_update` with `terminal_exit` (`status:"failed"`, exit_code 1)                                                   |

`session/cancelBackgroundTask` for a background Bash task additionally emits
`terminal_exit` with `_meta.backgroundTask.cancelled = true` so the terminal
UI closes on cancellation.

### `session/cancelBackgroundTask`

Cancels a background task. The bridge additionally marks the corresponding ACP
tool card as `failed` with `_meta.backgroundTask.cancelled = true`.

| ZCode CLI version | session/subscribe | Extension methods       | Notes                                                                                                                                                        |
| ----------------- | ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| >= 0.16.0         | Supported         | All except steer/rewind | `session/steer`, `session/rewind`, `session/rewindCascade` removed upstream (v4 API); bridge dropped its passthroughs and `/steer`, `/rewind` slash commands |
| >= 0.15.0         | Supported         | All supported           | Full functionality                                                                                                                                           |
| >= 0.14.8         | Supported         | Partially supported     | workspace/* unavailable                                                                                                                                      |
| 0.14.5 ~ 0.14.7   | Not supported     | Not supported           | Incompatible with this project                                                                                                                               |

## Additional backend methods (not wired into the bridge)

The backend exposes more RPC methods than the bridge uses (sub-agent listing,
event pull, session usage/close, automation, workspace config, MCP/plugins).
These have no ACP-side counterpart yet. See [`BACKLOG.md`](./BACKLOG.md) for
the full list and which are candidates for future support.

## Multi-client semantics (remote access)

When `ZCODE_ACP_REMOTE=1` is enabled, the bridge accepts additional ACP clients
over WebSocket (via the machine-level hub) alongside the stdio editor. All
clients share the same backend sessions; the rules below define how one agent
serves many clients.

| Aspect                                             | Behaviour                                                                                                                                                                                |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session/update` notifications                     | Broadcast to every connected client. A client that never saw a session (e.g. an editor receiving a phone-created session) simply ignores the update.                                     |
| `session/request_permission`, `elicitation/create` | Sent to every client; the **first response wins**. Losing requests are aborted, which emits `$/cancel_request` so the losing client dismisses its dialog and replies `RequestCancelled`. |
| Capabilities                                       | OR-merged across clients at each `initialize` (booleans union, `_meta` shallow-merged). A capability any client declares is enabled for interaction routing.                             |
| Concurrent `session/prompt` on one session         | Serialized by the per-session preempt lock — identical to the single-client case; a second client's prompt preempts or queues the same way.                                              |
| `session/cancel`                                   | Affects the shared turn regardless of which client sent it.                                                                                                                              |
| Process lifetime                                   | Follows the stdio client: when the editor disconnects, the bridge (and every remote attachment) exits. Remote clients never extend the lifetime.                                         |

Transport details (hub discovery API, token auth, tunnel notes) live in the
[Remote Access](../README.md#remote-access) section of the README.
