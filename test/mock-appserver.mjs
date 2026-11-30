// test/mock-appserver.mjs — a fake process that speaks the app-server protocol over stdio (the test seam for the whole project).
// Driven by a script JSON; every received message is appended to the record file (MOCK_APPSERVER_RECORD, one JSON per line).
// apiKey values (including off-peak send's requestAuth.apiKey and the two header values Authorization and X-Coding-Plan-Api-Key)
// are redacted to "[REDACTED]" before hitting disk (T1.3b item 6, RULES §8: never persisted).
// Logs go to stderr only (`mock: ` prefix). Exits 0 on stdin EOF. Envelopes carry no jsonrpc field; unknown methods get -32601.
// The goal is "a replica of real-app behavior": each default response shape notes its source (verified.md / probes / measurement dates).
// What is replicated is the app-server of ZCode App 3.12.2 (verified.md "3.12.2 direct probe measurements" and
// docs/reference/zcode-app-server-protocol.md "3.12.2 changes", 2026-09-18): the provider table is no longer pushed by the client;
// it is read at startup from the files two environment variables point to; session/create uses model, generateText uses selection.
// 2026-09-21, cross-checked against ZCode source (3.14.0 and the local 3.12.2 zcode.cjs), three additions: the app-server ignores
// any message without an id; session/stop is only handled when it carries an id (replies {}); once a stop takes effect the turn
// ends with turn.completed (payload.resultType="cancelled"); a session/send sent while a turn is running is rejected with -32010
// (3.11's queued interjection is gone); turn.completed.payload.resultType is one of
// success | cancelled | error_max_turns | error_max_budget | error_during_execution | error_max_tool_calls.
// 2026-09-21 also adds v4/command (cross-checked against ZCode source 3.14.0 + local probe on App 3.12.2): interjections go
// through its sendText command (requestedDelivery:"guide"), on the same stream as the old session/*; the ACK has six states,
// and while a turn is busy the input is queued and turn.steerQueued / turn.steerDrained are pushed — see the v4/command branch in handleRequest.
// Checkpoint 5 on a real machine (2026-09-18, verified.md "3.12.2 direct probe measurements" table row 5): model requests for api-key
// providers **never** first ask the client for provider runtime headers (interaction/requestProviderRuntimeHeaders); both turns and
// generateText use the key from the personal file directly. This reverse request is only sent when the script sets runtimeHeaders:true
// (to exercise the client's built-in answer).
// Not this mock's job: emulating the client (that side is lib/appserver.mjs), faithful performance or timing replication
// (sleeps are fake waits), or full schema validation of params (only the fields tests use are validated).
//
// Environment variables:
//   CJK data (B): wherever this header quotes the real app's messages, they are kept verbatim
//   ZCODE_BUILTIN_PROVIDER_CONFIG_FILE   path of the built-in provider config. Missing or file absent → print the real CLI's
//                                        verbatim line 「无法定位 CLI ZCode Built-in Provider Config：…」 to stderr and exit(1)
//                                        (verified.md "3.12.2 direct probe measurements" table row 1). Its content is not read
//   ZCODE_PERSONAL_PROVIDER_CONFIG_FILE  path of the personal provider file (shape in docs/reference/zcode-app-server-protocol.md "3.12.2 changes").
//                                        The model table comes from here: providerRules[*].providerId ×
//                                        config.personalModelIds; config.access.apiKey counts toward redacted values.
//                                        Missing or unreadable → empty table (no exit; the real app defaults to reading
//                                        ~/.zcode/v2/provider_config.json, and the local copy is an empty table)
//   MOCK_APPSERVER_SCRIPT  path of the script JSON (all fields optional, see below);
//                          given but unreadable/bad JSON → one stderr line + exit(1)
//   MOCK_APPSERVER_RECORD  record file path, one JSON line per received message
//   MOCK_APPSERVER_VERSION version printed by --version, default 0.16.5 (the real 3.12.2 still prints 0.16.5; the version number does not tell old from new)
//
// Script fields (all optional):
//   errors:            { methodName: {code, message, data?} }  reply to this method with the given error directly
//   exitAfter:         methodName                              process.exit(3) once this method has been handled
//   junkStdoutLine:    "…"                                     print a non-JSON line to stdout before answering the first request
//   reportEnv:         [varName]                               at startup, for each name print one line `env <name>=set|unset` to stderr
//                                                              (presence only, never values): tests that the client does not leak host proxy credentials to the child process
//   hangMethods:       [methodName]                            these methods receive no answer (tests request timeouts)
//   ignoreEof:         true                                    do not exit on stdin EOF (tests the SIGKILL path of close)
//   resendIntervalMs:  1000                                    resend interval for unanswered reverse requests
//   models:            [...]                                   wholesale override of create settings.model.available
//                                                              (same shape as real-app entries: {ref:{providerId,modelId},
//                                                              label?, reasoning?:{levels,defaultLevel}});
//                                                              model existence for create/generateText is checked against it too
//   serverRequests:    [{method, params, omitRequestId?}]      send these reverse requests proactively after startup; when omitRequestId is true
//                                                              params carry no requestId (the real app's requestRuntimePreferences
//                                                              has none, verified.md "timing" row); tests the client's fallback dedupe key
//   serverRequestsDelayMs: 0                                   how many milliseconds to wait before sending these requests (leaves time for attach)
//   strayEvents:       [{sessionId, type?, params?, method?}]  event notifications sent after a turn ends;
//                                                              method defaults to session/event, sessionId may point at another session, params pass through
//   turns:             [{ events, permission, permissions, question, questions, hang, fail }]
//                          the n-th session/send uses the n-th turn
//     events:     [{type, payload, delayMs?}]              session/event pushes in order after turn.started
//     permission: {toolName, input, reason, options?, requestId?}  sends interaction/requestPermission and waits for the answer;
//                                                         if requestId is given it is used verbatim (tests the peer reusing requestId) instead of inventing one
//     permissions: [same as permission, …]                  several suspensions in a row within one turn (T2.6 real-app shape), sent in order
//     question:   {questions, schema?, toolCallId?, input?}
//                                                         sends interaction/requestUserInput and waits for the answer;
//                                                         schema/toolCallId pass through, can build an ExitPlanMode shape.
//                                                         input is passed through as well: a plan proposal (ExitPlanMode) is
//                                                         schema {interaction:"plan_approval"} + input.plan and no questions
//     questions:  [same as question, …]                   several requestUserInput requests in one turn (for example feedback,
//                                                         then the revised plan), sent in order; turn.question is the one-item form
//     setModeError: "text"                                    session/setMode fails with this message (the runner must then fail a plan session's turn instead of sending it)
//     completeDelayMs: 800                                   how many milliseconds to sleep between the answer and completed (T2.8)
//     hang:       true                                    push no further events
//     fail:       {code, message}                         push turn.failed (payload.error). For an invalid off-peak ticket use
//                                                         {code:'3104', message:…} (invalid ticket) or {code:'3102',
//                                                         message:'off-peak-ticket-expired: …'} (expired ticket) —
//                                                         verified.md "off-peak task probe" 2026-09-27 App 3.14.1:
//                                                         code is a string, and 3102's message starts with off-peak-ticket-expired:
//     none of the above                                    push turn.completed at the end
//   generateText:      { replies: [text…] }                workspace/generateText answers with these texts in call order
//                                                         (T3.2), looping the last one once exhausted
//   runtimeHeaders:    true                                after each turn's turn.started and before each generateText answer
//                                                         first send interaction/requestProviderRuntimeHeaders and wait for the answer
//                                                         (the real app does not send this for api-key providers; account type unverified, kept to test the client)
//   generateTextErrors: { "<n-th call>": {code, message} }   that call (1-based) replies with this error directly
//   generateTextDelayMs: 0                                  how many milliseconds to wait before answering each generateText
//                                                         (paired with review.timeoutMs to test timeout cancellation)
//   completedResultType: "success"                          resultType of a normally finishing turn.completed
//                                                         (2026-09-21 cross-checked against ZCode source: non-success also goes through
//                                                         turn.completed, e.g. error_max_turns)
//   stopIgnored: true                                       session/stop still answers {} but does not stop the turn:
//                                                         simulates the real-app race where "the stop was already sent, yet a question from this step
//                                                         was already in flight" (used by the cases racing cancel against a suspension)
//   v4CommandStatus:   'rejected' | {status, reasonCode?, message?}
//                                                         force the ACK status of v4/command (object may carry
//                                                         reasonCode/message); tests that "the client throws when the ACK is rejected";
//                                                         takes effect after envelope validation, before the other branches
//   accountConfigReply: {receivedRevision?, providerCount?, status?}
//                                                         overrides fields of the provider/updateAccountConfig receipt (tests "receipt
//                                                         revision wrong"); to make it return an error use the errors field, e.g.
//                                                         {"provider/updateAccountConfig": {code:-32602, …}}.
//                                                         Default receipt {receivedRevision: params.revision, providerCount,
//                                                         status:'received'}; shape source: ZCode 3.14.1 zcode.cjs source (schema DBi);
//                                                         status also has 'unchanged'; receivedRevision always echoes the request revision.
//                                                         basedOnZCodeBuiltinRevision is validated like the real app (verified.md off-peak task probe (2026-09-27)): when it is not equal to
//                                                         zcode-builtin:<built-in file revision>:<sha256(path.resolve(built-in file path))>
//                                                         the receipt still says received, but the whole config is ignored (see "off-peak turns" below)
//   builtinRevision:   "…"                                 the revision of the built-in file as the mock sees it (by default read from the file's top-level revision).
//                                                         Simulates the CLI's built-in config and the copy the client reads not being the same version
//                                                         (e.g. an activity copy refreshed via CDN), so the revisions mismatch
//   offPeakTurnError:  {code, message, attribution?} | false  off-peak turns whose authorization matches always end turn.failed with it (error placed
//                                                         verbatim into payload.error; attribution shape below); false means even the fake ticket runs the scripted
//                                                         turns (tests a hanging turn and a normal completion); by default only the fake ticket gets 3104, other tickets run the script
//   offPeakTurnErrors: [{code, message, attribution?}, …]  cross-process counting: the n-th off-peak session/send (counted by the entries already in the record file;
//                                                         doctor reruns the whole chain in new processes) uses the n-th item, falling back to the default behavior once exhausted
//   sessionCreateResult: {…}                               session/create replies with this result directly (tests a wrong result shape)
//
// CJK data (B): the app's messages quoted in this paragraph are verbatim
// Off-peak turns (verified.md off-peak task probe (2026-09-27), App 3.14.1): when session/send's modelSelection.providerId
// is account:<family>-offpeak-idle-plan — the built-in file has no such entry, no authorization was pushed, or the pushed basedOnZCodeBuiltinRevision
// mismatches → turn.failed with payload {error:{code:'provider_not_found', message:「Provider Registry 中不存在 Provider: <id>」},
// turnPhase:'model_creation'}; when it matches and the ticket is the fake 1000000000000000000 → turn.failed with code '3104' and
// message「off-peak ticket is invalid」, plus one ProviderBusinessError line on stderr (zero quota on the real app).
// Stopgap: what the real machine recorded was turn.terminal's errorCode provider_not_found; turn.failed's payload.error.code replicates the same value,
// not verified verbatim; re-check when a real turn.failed capture is available.
// The full shape of payload.error {type, message, code?, attribution?:{source?, reason?, statusCode?, providerErrorCode?, retryable?}, retryable?}
// comes from the zcode.cjs 3.14.1 source (turn.failed schema), unverified; the script uses attribution.reason to test transient-failure classification.
//   echoSendParamsInTurnStarted: true                     put the received session/send params verbatim into turn.started.payload.intent.
//                                                         Whether real-app events echo send params is unverified; this switch is defensive,
//                                                         testing that session-layer persistence really redacts the JWT and key by value
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const version = process.env.MOCK_APPSERVER_VERSION ?? '0.16.5';

if (process.argv.includes('--version')) {
  console.log(version);
  process.exit(0);
}

// verified.md "3.12.2 direct probe measurements" table row 1 (2026-09-18): on startup the new CLI locates the built-in provider config
// itself, looking only at the provider/ directory next to zcode.cjs and config/provider/ five levels up
// (after packaging that resolves to the root /config/…); if not found it prints this line and exits.
// When the environment variable is given it is adopted verbatim. The stderr line is copied verbatim from the real app (the client adds the zcode: prefix when forwarding).
const builtinFile = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
if (!builtinFile || !existsSync(builtinFile)) {
  const beside = path.join(path.dirname(process.argv[1]), 'provider', 'zcode-builtin.json');
  process.stderr.write(`无法定位 CLI ZCode Built-in Provider Config：${beside}, /config/provider/zcode-builtin.json\n`); // CJK data (B): the real app's line, verbatim
  process.exit(1);
}

const log = (msg) => process.stderr.write(`mock: ${msg}\n`);

// The revision for off-peak authorization is computed the way the real app does it (verified.md off-peak task probe (2026-09-27)):
// the CLI hashes the built-in file path string as it sees it, not the file content. lib/offpeak-provider.mjs is deliberately not
// imported here — keeping a separate copy in the mock is what lets it catch a wrong client-side algorithm.
const OFFPEAK_PROVIDER_RE = /^account:[^:]+-offpeak-idle-plan$/;
// start plan entries (decisions D21, cross-checked against the real built-in file on 2026-09-29): when a turn's model uses one,
// the host must answer requestProviderRuntimeHeaders (the CLI only uses the requestAuth from send params for off-peak mode)
const START_PLAN_PROVIDER_RE = /^account:[^:]+-start-plan$/;
const OFFPEAK_FAKE_TICKET = '1000000000000000000';
const builtinOffPeak = { revision: undefined, providerIds: new Set() };
const builtinStartPlan = { providerIds: new Set() };
try {
  const builtin = JSON.parse(readFileSync(builtinFile, 'utf8'));
  builtinOffPeak.revision = builtin?.revision;
  for (const rule of builtin?.config?.providerConfigRules?.providerRules ?? []) {
    if (OFFPEAK_PROVIDER_RE.test(rule?.providerId ?? '')) builtinOffPeak.providerIds.add(rule.providerId);
    if (START_PLAN_PROVIDER_RE.test(rule?.providerId ?? '')) builtinStartPlan.providerIds.add(rule.providerId);
  }
} catch {
  // Built-in file content broken: not a single off-peak entry, so all off-peak turns go the provider_not_found way
}
// T1.3b item 6: redact every apiKey value seen to "[REDACTED]" before writing the record (on by default, RULES §8: never persisted).
// Values come from the personal file's access.apiKey (read at startup) and from the requestAuth.apiKey the client supplies
// when answering requestProviderRuntimeHeaders; the replacement is done over the whole quoted JSON string so record lines stay JSON.parse-able.
// An off-peak turn's session/send carries modelExecution.requestAuth itself (verified.md "off-peak task probe" 2026-09-27):
// the apiKey (JWT) and the two header values Authorization and X-Coding-Plan-Api-Key get redacted (header names case-insensitive);
// the ticket id X-Off-Peak-Ticket-ID is not a secret and stays verbatim in the record for assertions
const SECRET_HEADERS = new Set(['authorization', 'x-coding-plan-api-key']);
const secretValues = new Set();
function collectSecrets(msg) {
  const v = msg?.result?.requestAuth?.apiKey;
  if (v) secretValues.add(v);
  const auth = msg?.params?.modelExecution?.requestAuth;
  if (auth?.apiKey) secretValues.add(auth.apiKey);
  for (const [name, value] of Object.entries(auth?.headers ?? {})) {
    if (value && SECRET_HEADERS.has(name.toLowerCase())) secretValues.add(value);
  }
}

// docs/reference/zcode-app-server-protocol.md "3.12.2 changes": the model table = each providerRules entry's providerId × personalModelIds from the personal file.
// Unreadable counts as an empty table (the real app's default personal file ~/.zcode/v2/provider_config.json is exactly providerRules: [])
const personalProviders = [];
try {
  const personal = JSON.parse(readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8'));
  for (const rule of personal?.config?.providerConfigRules?.providerRules ?? []) {
    personalProviders.push({ providerId: rule.providerId, modelIds: rule.config?.personalModelIds ?? [] });
    if (rule.config?.access?.apiKey) secretValues.add(rule.config.access.apiKey);
  }
} catch {
  // CJK data (B): the message below is the app's own, quoted verbatim
  // Missing or unreadable = empty table; by create time the request is rejected with 「Provider Registry 中不存在 Model」 (no such Model in the Provider Registry)
}
function redactSecretValues(text) {
  let out = text;
  for (const s of secretValues) out = out.split(JSON.stringify(s)).join('"[REDACTED]"');
  return out;
}
const record = (msg) => {
  const file = process.env.MOCK_APPSERVER_RECORD;
  if (!file) return;
  try {
    appendFileSync(file, `${redactSecretValues(JSON.stringify(msg))}\n`);
  } catch {
    // A failing record file does not affect protocol behavior; just note it once on stderr
    log(`record write failed: ${file}`);
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// T0.3c item 3: when a script path is given but unreadable, silently falling back to all defaults is no longer allowed —
// that would make tests exercise the default behavior while believing they test the script
let script = {};
if (process.env.MOCK_APPSERVER_SCRIPT) {
  try {
    script = JSON.parse(readFileSync(process.env.MOCK_APPSERVER_SCRIPT, 'utf8'));
  } catch (err) {
    log(`script unreadable ${process.env.MOCK_APPSERVER_SCRIPT}: ${err.message}`);
    process.exit(1);
  }
}

const RESEND_MS = script.resendIntervalMs ?? 1000;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const respond = (id, result) => send({ id, result });
const respondError = (id, code, message, data) => {
  const error = data === undefined ? { code, message } : { code, message, data };
  send({ id, error });
};

// ---------- state ----------
let nextId = 1;
let junkSent = false;
const state = {
  workspace: undefined, // most recently seen workspace
  sessions: [],
  deferredIds: new Set(), // sessions created with persistence:'deferred': the real app's session/list omits them (probe 2026-09-18)
  seq: 0, // monotonic session/event sequence number
  sendCount: 0, // the n-th turn-running session/send uses the n-th turn (steers don't count)
  activeTurn: false, // while a turn is running: a further session/send is rejected outright with -32010 (2026-09-21 cross-checked against ZCode source, since 3.12.2)
  // session/stop arriving mid-turn: runTurn's next checkpoint finishes with resultType=cancelled.
  // Stopgap: single-session assumption (same as activeTurn); switch to per-session when multi-session cases appear
  stopRequested: false,
  generateTextCount: 0, // the n-th workspace/generateText (T3.2: the script answers in order, errors interleave in order)
  entitledAccount: new Set(), // account-type providerIds whose updateAccountConfig push succeeded (revision matched; shared by off-peak and start plan)
};
const pendingAnswers = new Map(); // envelope id → reverse-request entry (stores the reference, see askServer)

// ---------- reverse requests (unanswered ones resend every RESEND_MS, same requestId, new envelope id) ----------
// verified.md "app-server protocol" table, "reverse requests" row (measured via zcode-acp + server-requests.js):
// unanswered reverse requests resend once a second, same requestId, envelope id different each time
function askServer(method, params, { omitRequestId = false } = {}) {
  return new Promise((resolve) => {
    // Use the scripted requestId when given (T1.2's queueing case must recognize requests by requestId), otherwise invent one
    const requestId = omitRequestId ? undefined : params.requestId ?? `mock_${nextId}`;
    // T0.3c item 1: pendingAnswers must store the reference of one and the same entry. Previously every fire spread a snapshot,
    // and the snapshot's timer was stale, so after the answer clearTimeout could not clear the real resend timer, causing endless resends.
    const entry = { method, timer: null, done: false, validateAndResolve: null };
    const fire = () => {
      if (entry.done) return;
      const envelopeId = nextId++;
      pendingAnswers.set(envelopeId, entry);
      // Outgoing reverse requests do not go into the record file (that only records received messages); print to stderr for test counting
      log(`server-request ${method} envelope=${envelopeId} requestId=${requestId ?? '(none)'}`);
      send({ id: envelopeId, method, params: omitRequestId ? params : { ...params, requestId } });
      entry.timer = setTimeout(fire, RESEND_MS);
    };
    entry.validateAndResolve = (result) => {
      entry.done = true;
      clearTimeout(entry.timer);
      validateAnswer(method, result);
      resolve(result);
    };
    fire();
  });
}

function onAnswerMessage(msg) {
  const entry = pendingAnswers.get(msg.id);
  if (!entry || entry.done) return; // a late duplicate answer nobody is waiting for
  pendingAnswers.delete(msg.id);
  entry.validateAndResolve(msg.result);
}

// T0.3c item 13, source verified.md "app-server protocol" table "approvals" row. A wrong shape only warns, never rejects:
// the mock's job is to replicate the real app's waiting behavior; the validity of answer content is the caller's test assertion
function validateAnswer(method, result) {
  const json = JSON.stringify(result ?? null);
  let ok = true;
  if (method === 'interaction/requestPermission') {
    ok = !!result && (result.decision === 'allow' || result.decision === 'deny');
  } else if (method === 'interaction/requestUserInput') {
    const accept = result?.action === 'accept' && result?.content != null && 'answers' in result.content;
    const decline = result?.action === 'decline' && typeof result.reason === 'string';
    ok = accept || decline;
  } else if (method === RUNTIME_HEADERS_METHOD) {
    ok = typeof result?.headersApplied === 'boolean';
  }
  if (!ok) log(`unexpected answer shape ${method}: ${json}`);
}

// ---------- default shapes ----------
const RUNTIME_HEADERS_METHOD = 'interaction/requestProviderRuntimeHeaders';
const HEADERS_NOT_APPLIED = 'Provider runtime headers were not applied before model request attempt.';

// Real-app 3.12.2 probe 2026-09-18: each model from the personal file looks like this inside settings.model.available —
// label is just modelId, providerLabel is just providerId, contextWindow 1000000, maxOutputTokens 128000,
// reasoning.levels fixed to low/high/max with defaultLevel max (GLM 5.3 family), plus properties (input/output capabilities,
// omitted here, nobody uses them). A scripted models overrides the whole thing
function availableModels() {
  if (script.models) return script.models;
  const out = [];
  for (const p of personalProviders) {
    for (const modelId of p.modelIds) {
      out.push({
        ref: { providerId: p.providerId, modelId },
        label: modelId,
        providerLabel: p.providerId,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        reasoning: {
          levels: [
            { value: 'low', label: 'low' },
            { value: 'high', label: 'high' },
            { value: 'max', label: 'max' },
          ],
          defaultLevel: 'max',
        },
      });
    }
  }
  return out;
}

const findModel = (ref) =>
  availableModels().find((m) => m.ref.providerId === ref?.providerId && m.ref.modelId === ref?.modelId);

function modelLevels(models) {
  const levels = [];
  for (const m of models ?? []) {
    for (const l of m.reasoning?.levels ?? []) {
      if (!levels.some((x) => x.value === l.value)) levels.push({ value: l.value, label: l.label ?? l.value });
    }
  }
  return levels;
}

// Real-app 3.12.2 probe 2026-09-18: the shape of create's settings.
// - With model: model.current echoes {providerId, modelId}; options.reasoningLevel is only attached when a top-level thoughtLevel
//   was also given (levels inside model.options are not echoed); thoughtLevel.current likewise only honors the top-level param;
//   without it the key is absent.
// - Without model: use the table's first model; the level comes from top-level thoughtLevel, else defaultLevel (max); both places carry a value.
// - thoughtLevel has only the keys available / current / enabled (3.11's defaultLevel is gone).
// - Empty table and no model given: current is absent (verified.md "3.12.2 direct probe measurements", "mock replication basis", "current empty")
function buildSettings(requestedThoughtLevel, requestedModel) {
  const available = availableModels();
  const levels = modelLevels(available);
  const defaultLevel = available[0]?.reasoning?.defaultLevel ?? levels[0]?.value;
  const chosen = requestedModel ? { providerId: requestedModel.providerId, modelId: requestedModel.modelId } : available[0]?.ref;
  const level = requestedThoughtLevel ?? (requestedModel ? undefined : defaultLevel);
  const current = chosen ? { ...chosen, ...(level ? { options: { reasoningLevel: level } } : {}) } : undefined;
  const settings = {
    mode: { current: 'build' },
    model: {
      available,
      current,
      lastUsed: chosen ? { ...chosen } : undefined,
    },
    permission: { mode: 'build' },
    thoughtLevel: {
      available: levels,
      current: level,
      enabled: levels.length > 0,
    },
  };
  if (current === undefined) delete settings.model.current;
  if (settings.model.lastUsed === undefined) delete settings.model.lastUsed;
  if (level === undefined) delete settings.thoughtLevel.current;
  return settings;
}

// Only sent when the script sets runtimeHeaders:true (checkpoint 5 on the real app: neither turns nor generateText for api-key
// providers ever produced this request, verified.md "3.12.2 direct probe measurements" table row 5). When sent, asks the client
// once for provider runtime headers and awaits {headersApplied, requestAuth?, errorMessage?}
// (answer schema in zcode.cjs: headersApplied:true always carries requestAuth:{apiKey?, headers?}, false may carry an errorMessage).
// Unanswered requests resend every RESEND_MS (through askServer like the other reverse requests); the real app times out after 180
// seconds, which is not replicated here.
// params shape follows docs/reference/zcode-app-server-protocol.md "3.12.2 changes" (read out of the zcode.cjs 3.12.2 source;
// no real instance was ever captured). The client only depends on providerId and requestId (the dedupe key); the remaining
// fields are replication, not contract.
// Returns null when headers were applied; otherwise returns the failure reason — zcode.cjs uses errorMessage ?? that fixed verbatim line
async function requestRuntimeHeaders({ sessionId, modelSelection, accountAccess, force = false }) {
  if (!force && script.runtimeHeaders !== true) return null;
  const params = {
    requestId: `${sessionId ?? 'workspace'}:provider-runtime-headers:${randomUUID()}`,
    workspace: state.workspace,
    modelSelection,
    providerId: modelSelection.providerId,
    reason: 'model-request',
    ...(accountAccess ? { accountAccess } : {}),
  };
  if (sessionId !== undefined) params.sessionId = sessionId;
  const answer = await askServer(RUNTIME_HEADERS_METHOD, params);
  // Only record headersApplied; never dump the whole answer to stderr: requestAuth.apiKey must not appear in any log
  log(`runtimeHeaders answered: headersApplied=${answer?.headersApplied}`);
  // The answer itself does not go into the record file (that only records received messages). Synthesize an entry carrying only
  // the key length so tests can assert "which providerId the host asked for, whether it answered, how long the key was" — values never hit disk
  record({
    recorded: 'runtimeHeaders',
    providerId: modelSelection.providerId,
    reason: params.reason,
    hasAccountAccess: accountAccess !== undefined,
    headersApplied: answer?.headersApplied === true,
    apiKeyLength: typeof answer?.requestAuth?.apiKey === 'string' ? answer.requestAuth.apiKey.length : null,
  });
  if (answer?.headersApplied === true) return null;
  return typeof answer?.errorMessage === 'string' ? answer.errorMessage : HEADERS_NOT_APPLIED;
}

// ---------- turns (scripted turns) ----------

// Unified outlet for session/event notifications: runTurn and v4/command (queued interjections) both push through here; seq monotonic
const pushEvent = (sessionId, type, payload) => {
  state.seq += 1;
  // docs/reference/zcode-app-server-protocol.md "Event Types": session/event notification shape
  send({ method: 'session/event', params: { sessionId, seq: state.seq, type, payload: payload ?? {} } });
};

// Interjections queued within the current turn (v4/command sendText accepted with delivery:queue): drained one by one before the
// turn ends (2026-09-21 cross-checked against ZCode source: steerDrained is pushed at turn wrap-up). Cleared when a turn starts —
// leftovers from a previous turn that ended via hang / fail must not queue into the next one (stopgap: the mock assumes a single
// session, same as activeTurn)
const pendingSteers = [];

// ExitPlanMode is announced as requestUserInput with schema.interaction "plan_approval". zcode.cjs compares this
// one answer by exact value: the key is the fixed "Review this implementation plan." and the value must be
// `approve` (docs/verified.md, section on handling AskUserQuestion answers, source read 2026-09-08); anything else, including an
// empty answers object, leaves the plan unapproved. On approve the session switches to build and the same turn
// goes on building. That switch was not observed on a real machine (only the AskUserQuestion answer path was,
// verified.md 2026-09-08): it follows the source rule and the app's plan-then-build flow. What the mock made of
// the answer goes to the record file, so a test can tell an approval the app-server would accept from one it would not.
const PLAN_APPROVAL_QUESTION = 'Review this implementation plan.';
function settlePlanApproval(sessionId, question, answer) {
  if (question.schema?.interaction !== 'plan_approval') return;
  const approved = answer?.action === 'accept' && answer.content?.answers?.[PLAN_APPROVAL_QUESTION] === 'approve';
  const session = state.sessions.find((s) => s.sessionId === sessionId); // a resumed session was never created here
  const modeBefore = session?.mode ?? 'unknown';
  if (approved && session) session.mode = 'build';
  record({ recorded: 'planApproval', sessionId, approved, modeBefore, modeAfter: approved ? 'build' : modeBefore });
}

async function runTurn(sessionId, sendParams) {
  const turn = script.turns?.[state.sendCount] ?? {};
  state.sendCount += 1;
  state.stopRequested = false; // reset for the new turn: the previous turn's stop must not spill into this one
  pendingSteers.splice(0); // reset for the new turn: clear leftovers the previous turn never drained
  const ev = (type, payload) => pushEvent(sessionId, type, payload);
  // 2026-09-21 cross-checked against ZCode source: once a stop takes effect the turn ends with turn.completed
  // (payload.resultType="cancelled"). runTurn checks stopRequested before pushing each next step and, if seen, finishes early as cancelled
  const stopped = () => {
    if (!state.stopRequested) return false;
    ev('turn.completed', { resultType: 'cancelled', usage: { totalTokens: 0 } });
    return true;
  };
  // Scripted echoSendParamsInTurnStarted: send params go verbatim into intent (turns started by v4 sendText have no send params, so nothing is attached)
  ev('turn.started', script.echoSendParamsInTurnStarted && sendParams ? { intent: sendParams } : {});
  const offPeakError = offPeakTurnError(sendParams);
  if (offPeakError) {
    if (offPeakError.code === '3104') {
      // verified.md off-peak task probe (2026-09-27): a fake-ticket turn makes the CLI print ProviderBusinessError on stderr (providerCode 3104, HTTP 400)
      log('ProviderBusinessError: off-peak ticket is invalid (providerCode: 3104, statusCode: 400)');
    }
    ev('turn.failed', { error: offPeakError, ...(offPeakError.code === 'provider_not_found' ? { turnPhase: 'model_creation' } : {}) });
    return;
  }
  const startPlanError = startPlanTurnError(sendParams);
  if (startPlanError) {
    ev('turn.failed', { error: startPlanError, ...(startPlanError.code === 'provider_not_found' ? { turnPhase: 'model_creation' } : {}) });
    return;
  }
  // The turn's model: use modelSelection from the send params when present (off-peak and start plan both rely on it to reroute
  // per turn, mirroring zcode.cjs's model request assembly); otherwise the model noted at session create; for a resumed session
  // the mock never built one, so fall back to the table's first (stopgap: resume does not verify session existence)
  const model = sendParams?.modelSelection ?? state.sessions.find((s) => s.sessionId === sessionId)?.model ?? availableModels()[0]?.ref
    ?? { providerId: 'zcode-unconfigured', modelId: 'missing-model' };
  // The auth source splits by provider (zcode.cjs model request assembly, cross-checked 2026-09-29): start plan (zhipu-account,
  // non off-peak) sends a reverse request for runtime headers before every model request; off-peak uses the requestAuth from the
  // send params and never sends this request; api-key types never send it (real-app probe 2026-09-18) — only a scripted runtimeHeaders sends it
  const isStartPlan = START_PLAN_PROVIDER_RE.test(model?.providerId ?? '');
  const headersError = isStartPlan
    ? await requestRuntimeHeaders({
        sessionId,
        modelSelection: model,
        force: true,
        accountAccess: { type: 'zhipu-account', accountType: model.providerId.startsWith('account:zai-') ? 'zai' : 'bigmodel', mode: 'start-plan', entitled: true },
      })
    : OFFPEAK_PROVIDER_RE.test(model?.providerId ?? '')
      ? null
      : await requestRuntimeHeaders({ sessionId, modelSelection: model });
  if (headersError !== null) {
    // The client supplied no usable headers, the model request cannot go out. payload.error.message follows the generateText path
    // (errorMessage ?? the fixed verbatim line); this turn path was never captured on a real machine (it costs quota), there is no
    // code either, so for now only the message is attached
    ev('turn.failed', { error: { message: headersError } });
    return;
  }
  if (stopped()) return;
  for (const e of turn.events ?? []) {
    if (e.delayMs) await sleep(e.delayMs);
    if (stopped()) return;
    ev(e.type, e.payload);
  }
  // T2.6 item 3: on a real machine in build mode a turn can suspend twice in a row (Write followed by Bash/git); the permissions
  // array sends them in order; the legacy script field permission is equivalent to a one-item array
  for (const permission of turn.permissions ?? (turn.permission ? [turn.permission] : [])) {
    if (stopped()) return;
    const answer = await askServer('interaction/requestPermission', {
      ...(permission.requestId !== undefined ? { requestId: permission.requestId } : {}),
      sessionId,
      toolCallId: `tool_${randomUUID().slice(0, 8)}`,
      toolName: permission.toolName,
      input: permission.input,
      reason: permission.reason,
      // The three options and their responses follow the real-app verbatim capture (verified.md "first real delivery" 2026-09-07):
      // allow_project's rules[].ruleContent takes input.file_path or input.command depending on the tool.
      // The name field's real-app wording was not recorded; invented here (T0.3c optional field)
      options: permission.options ?? [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once', response: { decision: 'allow', reason: 'Approved once' } },
        {
          optionId: 'allow_project',
          name: 'Always allow in this project',
          kind: 'allow_always',
          response: {
            decision: 'allow',
            permissionUpdates: [
              {
                behavior: 'allow',
                rules: [
                  { toolName: permission.toolName, ruleContent: permission.input?.file_path ?? permission.input?.command },
                ],
                type: 'addRules',
              },
            ],
            reason: 'Approved for this project',
          },
        },
        { optionId: 'deny', name: 'Deny', kind: 'deny', response: { decision: 'deny', reason: 'Denied' } },
      ],
    });
    log(`permission answered: ${JSON.stringify(answer)}`);
  }
  // Several user-input requests in one turn go out in order, like permissions; turn.question is the one-item form
  for (const question of turn.questions ?? (turn.question ? [turn.question] : [])) {
    if (stopped()) return;
    const params = { sessionId, questions: question.questions };
    if (question.schema !== undefined) params.schema = question.schema; // T0.3c item 12: passes through, can build an ExitPlanMode shape
    if (question.toolCallId !== undefined) params.toolCallId = question.toolCallId;
    if (question.input !== undefined) params.input = question.input; // a plan proposal carries its plan here
    const answer = await askServer('interaction/requestUserInput', params);
    log(`question answered: ${JSON.stringify(answer)}`);
    settlePlanApproval(sessionId, question, answer);
  }
  // T2.8: keep a time window between the answer and completed so tests can start a follow while "the suspension is consumed but the turn is not over"
  if (turn.completeDelayMs) await sleep(turn.completeDelayMs);
  if (stopped()) return;
  if (turn.hang) {
    log('turn hang: no further events');
    return;
  }
  if (turn.fail) {
    // docs/reference/zcode-app-server-protocol.md "turn.failed": payload.error
    ev('turn.failed', { error: turn.fail });
    return;
  }
  // Before the turn ends, drain queued interjections (v4 sendText guide: with no tool boundary they are queued until after the turn
  // ends, and steerDrained is pushed at exactly that boundary)
  for (const s of pendingSteers.splice(0)) ev('turn.steerDrained', { queryId: s.queryId });
  // resultType can be scripted (completedResultType); the real app defaults to success (verified.md has a resultType:"success" capture)
  ev('turn.completed', { resultType: script.completedResultType ?? 'success', usage: { totalTokens: 0 } });
  for (const stray of script.strayEvents ?? []) {
    state.seq += 1;
    const params = { sessionId: stray.sessionId, seq: state.seq, ...(stray.params ?? {}) };
    if (stray.type) params.type = stray.type;
    send({ method: stray.method ?? 'session/event', params });
  }
}

// How an off-peak turn ends (see "off-peak turns" in the file header); returns null for non-off-peak providers, which then run the script
function offPeakTurnError(sendParams) {
  const providerId = sendParams?.modelSelection?.providerId;
  if (!OFFPEAK_PROVIDER_RE.test(providerId ?? '')) return null;
  if (!builtinOffPeak.providerIds.has(providerId) || !state.entitledAccount.has(providerId)) {
    return { code: 'provider_not_found', message: `Provider Registry 中不存在 Provider: ${providerId}` }; // CJK data (B): the app's own message, verbatim
  }
  if (script.offPeakTurnErrors) {
    // The record file already contains this very entry before handling, so the counted entries include the current one
    const n = readRecordedOffPeakSends();
    if (n >= 1 && n <= script.offPeakTurnErrors.length) return script.offPeakTurnErrors[n - 1];
  }
  if (script.offPeakTurnError === false) return null;
  if (script.offPeakTurnError) return script.offPeakTurnError;
  const headers = sendParams?.modelExecution?.requestAuth?.headers ?? {};
  const ticket = Object.entries(headers).find(([name]) => name.toLowerCase() === 'x-off-peak-ticket-id')?.[1];
  if (ticket === OFFPEAK_FAKE_TICKET) return { code: '3104', message: 'off-peak ticket is invalid' };
  return null;
}

// How a start plan turn ends (decisions D21): returns null for non-start-plan providers. No entry in the built-in file, no pushed
// authorization (or a revision mismatch) → provider_not_found, same as off-peak (provider_not_found is the CLI's real wording for a
// provider missing from the registry). requestAuth must not appear in the send params (start plan's auth goes through the reverse
// request); its presence means the client mixed up the two channels, and it is likewise rejected as provider_not_found — the real
// CLI's strict schema would already reject it during param validation (see the session/send branch); this covers the turn path.
function startPlanTurnError(sendParams) {
  const providerId = sendParams?.modelSelection?.providerId;
  if (!START_PLAN_PROVIDER_RE.test(providerId ?? '')) return null;
  if (sendParams?.modelExecution?.requestAuth) {
    return { code: 'provider_not_found', message: `Provider Registry 中不存在 Provider: ${providerId}` }; // CJK data (B): the app's own message, verbatim
  }
  if (!builtinStartPlan.providerIds.has(providerId) || !state.entitledAccount.has(providerId)) {
    return { code: 'provider_not_found', message: `Provider Registry 中不存在 Provider: ${providerId}` }; // CJK data (B): the app's own message, verbatim
  }
  return null;
}

// Number of off-peak session/send entries in the record file (mock processes share the same record file)
function readRecordedOffPeakSends() {
  let raw = '';
  try {
    raw = readFileSync(process.env.MOCK_APPSERVER_RECORD, 'utf8');
  } catch {
    return 0; // no record file configured: count as 0
  }
  return raw.split('\n').filter((line) => {
    if (!line.includes('"session/send"')) return false;
    try {
      const msg = JSON.parse(line);
      return msg.method === 'session/send' && OFFPEAK_PROVIDER_RE.test(msg.params?.modelSelection?.providerId ?? '');
    } catch {
      return false; // a torn line
    }
  }).length;
}

// ---------- method dispatch ----------
function afterHandled(method) {
  if (script.exitAfter === method) {
    log(`exitAfter ${method}: process.exit(3)`);
    process.exit(3);
  }
}

function handleRequest(msg) {
  const { id, method } = msg;
  const params = msg.params ?? {};
  state.workspace = params.workspace ?? state.workspace;
  if (script.junkStdoutLine && !junkSent) {
    junkSent = true;
    process.stdout.write(`${script.junkStdoutLine}\n`);
  }
  const scriptedError = script.errors?.[method];
  if (scriptedError) {
    respondError(id, scriptedError.code, scriptedError.message, scriptedError.data);
    afterHandled(method);
    return;
  }
  if (script.hangMethods?.includes(method)) {
    log(`hang ${method}: no response`);
    return;
  }

  switch (method) {
    case 'session/create': {
      // verified.md "3.12.2 direct probe measurements" table row 3 (2026-09-18): strict schema, runtimeModel is gone; error line copied verbatim
      if ('runtimeModel' in params) {
        respondError(id, -32602, 'Invalid params — (root): Unrecognized key: "runtimeModel"', { name: 'ZodError' });
        break;
      }
      const wanted = params.model;
      if (wanted) {
        const found = findModel(wanted);
        if (!found) {
          respondError(id, -32603, `Provider Registry 中不存在 Model: ${wanted.providerId}/${wanted.modelId}`, { name: 'ModelProtocolError' }); // CJK data (B): the app's own message, verbatim
          break;
        }
        if (!wanted.options?.reasoningLevel) {
          respondError(id, -32603, `Reasoning level is required for ${wanted.providerId}/${wanted.modelId}`, { name: 'ModelProtocolError' });
          break;
        }
      }
      const settings = buildSettings(params.thoughtLevel, wanted);
      const sessionId = `sess_${randomUUID()}`;
      const now = Date.now();
      const session = {
        // Real-app 3.12.2 probe 2026-09-18: these are exactly the session object's keys; model is {providerId, modelId} (no options).
        // The response also has messages/projection/protocol/runtime/slashCommands/todos/todoGroups — unused, not replicated
        createdAt: now,
        mode: params.mode ?? 'build',
        model: settings.model.current
          ? { providerId: settings.model.current.providerId, modelId: settings.model.current.modelId }
          : { modelId: 'missing-model', providerId: 'zcode-unconfigured' },
        traceId: randomUUID(),
        sessionId,
        sessionKind: 'interactive',
        status: 'idle',
        target: null,
        title: '',
        updatedAt: now,
        workspace: params.workspace,
      };
      state.sessions.push(session);
      if (params.persistence === 'deferred') state.deferredIds.add(sessionId);
      if (script.sessionCreateResult) {
        respond(id, script.sessionCreateResult);
        break;
      }
      // verified.md "requestRuntimePreferences timing" row: sent only after the answer, params carry sessionId and scope
      respond(id, { session, settings });
      void askServer('session/requestRuntimePreferences', { sessionId, scope: 'runtime-materialization' }).then((answer) => {
        log(`runtimePreferences answered: ${JSON.stringify(answer)}`);
      });
      break;
    }
    case 'workspace/generateText': {
      // verified.md "3.12.2 direct probe measurements" table row 4 (2026-09-18): modelRef renamed to selection, strict schema; error lines copied verbatim
      if ('modelRef' in params) {
        respondError(id, -32602, 'Invalid params — selection: Invalid input: expected object, received undefined; (root): Unrecognized key: "modelRef"', { name: 'ZodError' });
        break;
      }
      if (!params.selection || typeof params.selection !== 'object') {
        respondError(id, -32602, 'Invalid params — selection: Invalid input: expected object, received undefined', { name: 'ZodError' });
        break;
      }
      if (!findModel(params.selection)) {
        respondError(id, -32603, `Provider Registry 中不存在 Model: ${params.selection.providerId}/${params.selection.modelId}`, { name: 'ModelProtocolError' }); // CJK data (B): the app's own message, verbatim
        break;
      }
      // T3.2: answer with the scripted replies in call order (loop the last one once exhausted); the result carries text and the
      // echoed selection; finishReason/usage invented. The received request itself is already in the record file (messages / selection / querySource included)
      state.generateTextCount += 1;
      const callNo = state.generateTextCount;
      const scriptedError = script.generateTextErrors?.[String(callNo)];
      if (scriptedError) {
        respondError(id, scriptedError.code ?? -32000, scriptedError.message ?? 'generateText failed');
        break;
      }
      void (async () => {
        const selection = params.selection;
        const headersError = await requestRuntimeHeaders({ modelSelection: { providerId: selection.providerId, modelId: selection.modelId } });
        if (headersError !== null) {
          // verified.md "3.12.2 direct probe measurements" table row 5: headers not applied, the model request fails with -32031,
          // the message is the client's errorMessage, and only without one does the fixed verbatim line apply (code, wording and the
          // preference order all come from zcode.cjs)
          respondError(id, -32031, headersError);
          return;
        }
        if (script.generateTextDelayMs) await sleep(script.generateTextDelayMs);
        const replies = script.generateText?.replies ?? [];
        const text = replies.length === 0 ? 'Y' : replies[Math.min(callNo - 1, replies.length - 1)];
        respond(id, {
          text,
          selection,
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
        });
      })();
      break;
    }
    case 'workspace/cancelGenerateText': {
      // Source verified.md: cancelGenerateText params {operationId}. Answer shape invented (no real capture)
      respond(id, { operationId: params.operationId ?? null, cancelled: true });
      break;
    }
    case 'session/resume': {
      // Stopgap: the response shape of resume is unverified (the protocol doc only records the request); tests only need it to
      // succeed and echo sessionId
      respond(id, { session: { sessionId: params.sessionId } });
      break;
    }
    case 'session/setMode': {
      // Protocol doc "session/setMode": params {sessionId, mode}. The response shape is unverified on a real machine
      // (the doc records only the request), so it answers {} and a test reads the record file for the call.
      // script.setModeError makes it fail, to show what the runner does with a mode it could not set
      if (script.setModeError) {
        respondError(id, -32603, script.setModeError);
        break;
      }
      const session = state.sessions.find((s) => s.sessionId === params.sessionId); // a resumed session was never created here
      if (session) session.mode = params.mode;
      respond(id, {});
      break;
    }
    case 'session/stop': {
      // 2026-09-21 cross-checked against ZCode source (3.14.0 and the local 3.12.2 zcode.cjs): the app-server ignores any
      // message without an id (logging one debug line); session/stop is only handled when it carries an id, and replies {};
      // once a stop takes effect the turn ends with turn.completed (payload.resultType="cancelled")
      if (id === undefined) {
        log('notification ignored: session/stop');
        break;
      }
      log(`session/stop received (sessionId=${params.sessionId ?? 'none'})`);
      respond(id, {});
      // With script stopIgnored:true, only answer without stopping: the cancel-vs-suspension race cases need the question to still appear
      if (state.activeTurn && script.stopIgnored !== true) state.stopRequested = true;
      break;
    }
    case 'session/list': {
      // verified.md "response shape (T0.3 capture)" row: {sessions: [session objects]}, not a bare array.
      // Sessions created deferred are not listed (real-app probe 2026-09-18: after create(deferred) the list is empty)
      respond(id, { sessions: state.sessions.filter((s) => !state.deferredIds.has(s.sessionId)) });
      break;
    }
    case 'session/close': {
      state.sessions = state.sessions.filter((s) => s.sessionId !== params.sessionId);
      state.deferredIds.delete(params.sessionId);
      // verified.md "direct probe measurements", row after the push table (T0.2b): close answers {closed:true}
      respond(id, { closed: true });
      break;
    }
    case 'session/subscribe': {
      // verified.md "response shape (T0.3 capture)" row: deliveryKind is required. Error wording invented (no real capture)
      const kinds = ['desktop-continuous', 'web-remote-replayable'];
      if (!kinds.includes(params.deliveryKind)) {
        respondError(id, -32602, `Invalid params — deliveryKind: expected one of ${kinds.map((k) => `"${k}"`).join('|')}`);
        break;
      }
      respond(id, { eventSeq: state.seq, snapshot: {} }); // the real snapshot is not an empty object; simplified here
      break;
    }
    case 'session/send': {
      // start plan turn send-param schema (zcode.cjs strict schema, 2026-09-29): when modelExecution
      // is given it must carry selectionScope:"execution" — without it the client would turn start plan into the session's current model
      if (START_PLAN_PROVIDER_RE.test(params.modelSelection?.providerId ?? '') && params.modelExecution?.selectionScope !== 'execution') {
        respondError(id, -32602, 'Invalid params — (modelExecution): selectionScope must be "execution"', { name: 'ZodError' });
        break;
      }
      if (state.activeTurn) {
        // 2026-09-21 cross-checked against ZCode source: since 3.12.2 a session/send sent while a turn is running is rejected
        // outright (3.11's queued interjection is gone); code and message are the real app's verbatim wording
        respondError(id, -32010, 'A prompt is already running for this session');
        break;
      }
      // Stopgap: the {accepted:true} shape is unverified; re-check after the real app has run a first turn
      respond(id, { accepted: true });
      if (script.exitAfter === method) {
        // "handled" = after replying. Exit before running the turn: the turn pushes events synchronously, so a later exit would
        // never beat the exited watcher
        log(`exitAfter ${method}: process.exit(3)`);
        process.exit(3);
      }
      state.activeTurn = true;
      void runTurn(params.sessionId, params).then(() => {
        state.activeTurn = false;
      });
      break;
    }
    case 'provider/updateAccountConfig': {
      // Receipt shape {receivedRevision, providerCount, status:'received'|'unchanged'} source: ZCode 3.14.1 zcode.cjs
      // source (schema DBi); the push itself was exercised on a real machine in verified.md "off-peak task probe" 2026-09-27.
      // script accountConfigReply can override fields.
      // Revision mismatch: the CLI ignores the whole config (verified.md off-peak task probe (2026-09-27)), the receipt still says
      // received (zcode.cjs 3.14.1 source, unverified)
      const revision = script.builtinRevision ?? builtinOffPeak.revision;
      const expected = `zcode-builtin:${revision}:${createHash('sha256').update(path.resolve(builtinFile)).digest('hex')}`;
      if (params.basedOnZCodeBuiltinRevision === expected) {
        state.entitledAccount = new Set(
          Object.entries(params.providers ?? {}).filter(([, p]) => p?.access?.entitled === true).map(([providerId]) => providerId),
        );
      } else {
        log(`updateAccountConfig revision mismatch, ignoring the whole config (expected ${expected})`);
      }
      respond(id, {
        receivedRevision: params.revision,
        providerCount: Object.keys(params.providers ?? {}).length,
        status: 'received',
        ...script.accountConfigReply,
      });
      break;
    }
    case 'v4/command': {
      // 2026-09-21 cross-checked against ZCode source (3.14.0) + local probe (App 3.12.2): v4 uses the same NDJSON
      // stream as the old session/*, the request params are the command envelope, and the response result is the ACK
      // {commandId, status, revisionAtDecision, reasonCode?, message?, result?},
      // status ∈ accepted | rejected | stale | duplicate | noop | failed.
      // No need to subscribe to a v4 topic first, no handshake: the gateway only checks that the session exists; sessions created
      // by the old session/create work the same
      const missing = ['commandId', 'clientId', 'sessionId', 'type', 'issuedAt'].some((k) => params[k] === undefined);
      if (missing) {
        respondError(id, -32602, 'Invalid params');
        break;
      }
      const { commandId, sessionId, type } = params;
      // Script key v4CommandStatus: force the ACK's status/reasonCode (a string is the status, an object may carry
      // reasonCode/message); used to test that "the client throws when the ACK is rejected"; takes effect after envelope
      // validation, before the other branches
      if (script.v4CommandStatus) {
        const forced = typeof script.v4CommandStatus === 'string' ? { status: script.v4CommandStatus } : script.v4CommandStatus;
        respond(id, {
          commandId,
          status: forced.status,
          ...(forced.reasonCode !== undefined ? { reasonCode: forced.reasonCode } : {}),
          ...(forced.message !== undefined ? { message: forced.message } : {}),
          revisionAtDecision: 0,
        });
        break;
      }
      if (!state.sessions.some((s) => s.sessionId === sessionId)) {
        // Local probe: pointing at a nonexistent sessionId → {status:"rejected", reasonCode:"proto.sessionNotFound"}
        respond(id, { commandId, status: 'rejected', reasonCode: 'proto.sessionNotFound', revisionAtDecision: 0 });
        break;
      }
      if (type === 'sendText') {
        const text = params.payload?.text;
        if (typeof text !== 'string' || text === '') {
          // Local probe: empty body → {status:"failed", reasonCode:"proto.invalidPayload",
          // message:"input must not be empty"} (verbatim)
          respond(id, { commandId, status: 'failed', reasonCode: 'proto.invalidPayload', message: 'input must not be empty', revisionAtDecision: 0 });
          break;
        }
        if (state.activeTurn) {
          // Turn busy: guide is injected after the next tool batch; the mock accepts it as queued (delivery:"queue"),
          // pushes steerQueued on the old event stream, and pushes steerDrained before the turn ends (drained at runTurn wrap-up)
          respond(id, { commandId, status: 'accepted', revisionAtDecision: 0, result: { type: 'inputAccepted', delivery: 'queue', inputId: commandId } });
          pushEvent(sessionId, 'turn.steerQueued', { queryId: commandId, input: text });
          pendingSteers.push({ queryId: commandId });
          break;
        }
        // Idle: sendText starts a new turn directly (delivery:"startNow", 2026-09-21 cross-checked against ZCode source —
        // which is why the client only steers while a turn is running; idle-time interjections go through normal delivery)
        respond(id, { commandId, status: 'accepted', revisionAtDecision: 0, result: { type: 'inputAccepted', delivery: 'startNow', inputId: commandId } });
        state.activeTurn = true;
        void runTurn(sessionId).then(() => {
          state.activeTurn = false;
        });
        break;
      }
      if (type === 'stop') {
        // Local probe: type:"stop" with payload:{} pointing at an idle session → {status:"accepted"}; stop logic same as session/stop
        log(`v4 stop received (sessionId=${sessionId})`);
        respond(id, { commandId, status: 'accepted', revisionAtDecision: 0 });
        if (state.activeTurn && script.stopIgnored !== true) state.stopRequested = true;
        break;
      }
      if (type === 'renameSession') {
        // zcode.cjs 3.14.1 source: renameSession {title} calls runtime.setCustomSessionTitle, ACK accepted. Unverified
        if (typeof params.payload?.title !== 'string') {
          respond(id, { commandId, status: 'failed', reasonCode: 'proto.invalidPayload', revisionAtDecision: 0 });
          break;
        }
        respond(id, { commandId, status: 'accepted', revisionAtDecision: 0 });
        break;
      }
      respond(id, { commandId, status: 'rejected', reasonCode: 'proto.unsupportedCommand', revisionAtDecision: 0 });
      break;
    }
    default: {
      // Real-app 3.12.2 verbatim (2026-09-18): the removed workspace/updateProviderRegistry and workspace/readState
      // also get this line, same as unknown methods
      respondError(id, -32601, `Method not found: ${method}`);
    }
  }
  afterHandled(method);
}

// ---------- main loop ----------
if (script.serverRequests?.length) {
  setTimeout(() => {
    for (const r of script.serverRequests) {
      void askServer(r.method, r.params ?? {}, { omitRequestId: r.omitRequestId === true })
        .then((answer) => log(`serverRequest ${r.method} answered: ${JSON.stringify(answer)}`));
    }
  }, script.serverRequestsDelayMs ?? 0);
}

log(`started version=${version} pid=${process.pid}`);
for (const name of script.reportEnv ?? []) log(`env ${name}=${process.env[name] === undefined ? 'unset' : 'set'}`);

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    log('non-JSON line received, ignored');
    return;
  }
  collectSecrets(msg); // must be collected before writing the record, so keys in this very message get redacted
  record(msg); // every received message (request, notification, answer) goes into the record file
  if (msg.id !== undefined && msg.method === undefined) {
    onAnswerMessage(msg);
    return;
  }
  if (msg.method !== undefined) {
    handleRequest(msg);
  }
});
rl.on('close', () => {
  if (script.ignoreEof) {
    log('ignoreEof: stdin EOF received, not exiting');
    return; // the keep-alive handle below is attached; the process waits for SIGKILL
  }
  process.exit(0);
});
// T0.3c item 8: attach the keep-alive handle only when ignoreEof is set — used for not exiting after EOF and waiting for SIGKILL;
// the normal path exits directly on EOF and must not be held back by a timer
if (script.ignoreEof) {
  setInterval(() => {}, 60_000);
}
