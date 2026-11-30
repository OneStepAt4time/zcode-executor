// This file: the live-device dispatch script (spends credit; run by Claude) — reads the provider registry, writes
// the personal provider file, spawns the app-server, creates or resumes, attaches the session, dispatches one body
// of text, waits for the turn to settle, and prints the result.
// Not responsible for: the gate's red-lines and model approval (the manual y/n here is only a channel), batch
// tasks, or persisting anything besides pending.
// Usage:
//   node scripts/real-send.mjs --yes [--cwd <dir>] [--text "<dispatch body>"] [--resume <sess_>]
//        [--provider <providerId>] [--model <modelId>]
//        [--on-permission allow|deny] [--on-question "<text>"]
//        [--steer-after <sec> [--steer-text "<interjection>"]] [--stop-after <sec>]
// --steer-after: injects an interjection N seconds after dispatch, mid-turn (v4/command sendText guide, T6-B checkpoint);
// --stop-after: sends a session/stop request N seconds after dispatch, verifying that the turn ends with
// resultType=cancelled (T6-A checkpoint).
// create carries model + top-level thoughtLevel by default (D14: since 3.12 create no longer accepts runtimeModel
// and the registry is no longer pushed; the app-server reads the provider table from the personal provider file
// itself): the provider is chosen by the D6 priority (--provider must hit if given), and the model is the first one
// in that provider whose id contains flash/lite/mini/air, or the first one otherwise (--model must exist if given);
// --resume carries no model (verified). The --provider/--model validation happens before mkdtemp, writing the
// personal file, and spawn: a bad value exits 2 immediately, leaving no temp directory and spawning no subprocess.
// RULES §9: prompt that it will spend credit before running; without --yes exit with code 2 right away, spawning nothing.
// Answering order for approvals/questions: use the arguments when --on-permission / --on-question are given; when
// they are not and stdin is a terminal, ask interactively (an empty approval answer counts as deny, a question
// answer throws); with neither → keep pending.json, print {"outcome":"blocked",…}, exit code 5 (T1.2b item 2).
// stdout prints one JSON line per step, all passing through redactSecrets + scrubValues (the apiKey never appears
// in any output); the personal provider file is disposed in finally (RULES §6: the key lands only in this one temp
// file and is deleted at wrap-up).
import { mkdtemp } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { AppServerClient } from '../../lib/appserver.mjs';
import { attachSession } from '../../lib/session.mjs';
import { createPendingGate } from '../../lib/pending.mjs';
import {
  EXECUTOR_PROVIDER_ID,
  buildModelSelection,
  pickProvider,
  readProviderRegistry,
  writePersonalProviderFile,
} from '../../lib/providers.mjs';
import { ExecutorError } from '../../lib/errors.mjs';
import { redactSecrets, scrubValues } from '../../lib/scrub.mjs';

const EXIT_USAGE = 2;
const EXIT_BLOCKED = 5;
const VALUE_FLAGS = ['--cwd', '--text', '--resume', '--on-permission', '--on-question', '--provider', '--model', '--steer-after', '--steer-text', '--stop-after'];
// The "model tier" fast-tier keywords from the SPEC, case-insensitive; real-send's default model is picked from these (task order T1.3)
const FAST_MODEL_WORDS = ['flash', 'lite', 'mini', 'air'];

// A given --provider must hit (an explicit choice must not silently fall back to the priority rules); without it, pick by the D6 priority
function selectProvider(registry, wanted) {
  if (wanted === undefined) return pickProvider(registry);
  const hit = registry.providers.find((p) => p.providerId === wanted);
  if (!hit) {
    console.error(
      `real-send: no provider ${wanted} in the registry. Available: ${registry.providers.map((p) => p.providerId).join(', ') || '(empty)'}`,
    );
    process.exit(EXIT_USAGE);
  }
  return hit;
}

// Default model: the first whose id contains flash/lite/mini/air, otherwise the first (models is never empty after the registry filter)
function defaultModelId(provider) {
  const hit = provider.models.find((m) => FAST_MODEL_WORDS.some((w) => m.modelId.toLowerCase().includes(w)));
  return hit?.modelId ?? provider.models[0]?.modelId;
}

function parseArgs(argv) {
  const args = { yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes') {
      args.yes = true;
      continue;
    }
    if (VALUE_FLAGS.includes(a)) {
      const value = argv[++i];
      if (value === undefined) {
        console.error(`real-send: ${a} is missing a value`);
        process.exit(EXIT_USAGE);
      }
      // --on-permission → onPermission (camelCase key)
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = value;
      continue;
    }
    console.error(`real-send: unknown argument ${a}`);
    process.exit(EXIT_USAGE);
  }
  // --resume locates the session's owner via the directory; without cwd we cannot know which workspace's session to attach
  if (args.resume && !args.cwd) {
    console.error('real-send: --resume requires --cwd as well');
    process.exit(EXIT_USAGE);
  }
  if (args.onPermission !== undefined && !['allow', 'deny'].includes(args.onPermission)) {
    console.error('real-send: --on-permission only accepts allow or deny');
    process.exit(EXIT_USAGE);
  }
  for (const key of ['steerAfter', 'stopAfter']) {
    if (args[key] === undefined) continue;
    const n = Number(args[key]);
    if (!Number.isFinite(n) || n < 0) {
      console.error(`real-send: --${key === 'steerAfter' ? 'steer-after' : 'stop-after'} expects a non-negative number of seconds, got: ${args[key]}`);
      process.exit(EXIT_USAGE);
    }
    args[key] = n;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.yes) {
    // RULES §9: a script that spends money; without --yes, read no config and spawn nothing, just refuse
    console.error('real-send: this will spend credit (a real dispatch to zcode, consuming the coding plan). Add --yes to confirm you want to run it.');
    process.exit(EXIT_USAGE);
  }

  let secrets = []; // apiKey values from the registry: used to scrub stderr forwarding and output
  const emit = (obj) => console.log(scrubValues(JSON.stringify(redactSecrets(obj)), secrets));
  let client = null;
  let gate = null;
  let sessionId = null;
  let pendingPath = null;
  let exitCodeSet = false;
  let personalFile = null; // D14 personal provider file: disposed in finally
  // When an approval/question cannot be answered or answering fails, interrupt send's wait so main wraps up uniformly (T1.2b item 1)
  let abortTrigger = null;
  const aborted = new Promise((resolve) => {
    abortTrigger = (kind, error) => resolve({ kind, error });
  });

  try {
    const registry = readProviderRegistry(process.env.ZCODE_CONFIG_PATH);
    secrets = registry.providers.map((p) => p.apiKey?.value).filter(Boolean);

    // Model selection (D14) is settled before any mkdtemp / spawn: a bad --provider/--model exits 2 immediately,
    // leaving no temp directory, spawning no subprocess, and writing no personal provider file
    const provider = selectProvider(registry, args.provider);
    const thoughtLevel = 'high';
    const model = buildModelSelection(provider, args.model ?? defaultModelId(provider), thoughtLevel);

    let cwd = args.cwd;
    if (!cwd) {
      cwd = await mkdtemp(path.join(os.tmpdir(), 'zcode-real-send-'));
      try {
        execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });
      } catch (err) {
        console.error(`real-send: git init failed (${err.message}); continuing with a plain directory`);
      }
    }
    cwd = path.resolve(cwd);
    const workspace = { workspacePath: cwd, workspaceKey: cwd };
    const eventsPath = path.join(cwd, '.zcode-executor-events.jsonl');
    pendingPath = path.join(cwd, '.zcode-executor-pending.json');

    // D14: the app-server no longer accepts a pushed registry; instead give it a personal file containing only this
    // one provider; the apiKey leaves only via this one temp file and the requestProviderRuntimeHeaders response,
    // never into stdout
    personalFile = writePersonalProviderFile(provider);
    const apiKey = provider.apiKey?.value;
    const providerAuth = (providerId) => {
      // Checkpoint 5 (2026-09-18): api-key providers have never sent this reverse request; keep one stderr line so it is visible the day one does
      console.error(`real-send: [reverse request] requestProviderRuntimeHeaders providerId=${providerId ?? '(missing providerId)'}`);
      return providerId === EXECUTOR_PROVIDER_ID ? apiKey : undefined;
    };
    client = await AppServerClient.spawn({ cwd, secrets, personalProviderFile: personalFile.path, providerAuth });
    emit({ step: 'spawn', ok: true, result: { pid: client.pid } });

    // Review T1.3b item 2: the outer sessionId must be used here; the previously shadowed inner let left the blocked line's sessionId always null
    sessionId = args.resume;
    if (sessionId) {
      emit({ step: 'resume', ok: true, result: { sessionId } });
    } else {
      const created = await client.request(
        'session/create',
        // D14: create carries model (no longer runtimeModel), and the top-level thoughtLevel is required too (the GLM-5.3 family mandates reasoningLevel)
        { workspace, mode: 'build', persistence: 'immediate', titleGenerationEnabled: false, thoughtLevel, model },
        { timeoutMs: 20_000 },
      );
      sessionId = created.session.sessionId;
      emit({ step: 'create', ok: true, result: { sessionId, model: created.settings?.model?.current } });
    }

    gate = createPendingGate({ pendingPath, onPending: (pending) => handlePending(pending) });
    const session = await attachSession({ client, sessionId, cwd, eventsPath, handlers: gate.handlers });
    emit({ step: 'attach', ok: true, result: { sessionId, eventsPath } });

    // Default dispatch body — a prompt sent to the zcode app
    const text = args.text ?? 'Create hello.txt in the current directory, content one line: hello, then finish';
    // Timed actions for the checkpoints: interject (v4 sendText guide) and stop (session/stop request); errors only log one line and do not interrupt send
    const timers = [];
    if (args.steerAfter !== undefined) {
      timers.push(setTimeout(async () => {
        try {
          // Steer text — a prompt sent to the zcode app
          const ack = await session.steer(args.steerText ?? 'Addition: append one more line at the end of the file: steered');
          emit({ step: 'steer', ok: true, ...ack });
        } catch (err) {
          emit({ step: 'steer', ok: false, error: scrubValues(String(err?.message ?? err), secrets), details: err?.details ?? null });
        }
      }, args.steerAfter * 1000));
    }
    if (args.stopAfter !== undefined) {
      timers.push(setTimeout(async () => {
        try {
          const result = await session.stop();
          emit({ step: 'stop', ok: true, result });
        } catch (err) {
          emit({ step: 'stop', ok: false, error: scrubValues(String(err?.message ?? err), secrets) });
        }
      }, args.stopAfter * 1000));
    }
    let settled;
    try {
      settled = await Promise.race([
        session.send(text).then((outcome) => ({ kind: 'outcome', outcome })),
        aborted.then(({ kind }) => ({ kind })),
      ]);
    } finally {
      for (const t of timers) clearTimeout(t);
    }

    if (settled.kind === 'blocked') {
      // The suspend cannot be answered: keep pending.json as-is for a human, and end the process as blocked (closing the subprocess)
      emit({ outcome: 'blocked', pendingPath, sessionId });
      process.exitCode = EXIT_BLOCKED;
      exitCodeSet = true;
    } else {
      const outcome = settled.outcome;
      emit({ step: 'outcome', ok: true, sessionId, eventsPath, ...outcome });
      // RULES exit-code table: done 0; cannot start 1; timeout 3; failed 4; blocked 5
      process.exitCode = { done: 0, timeout: 3, failed: 4, cancelled: 4, exited: 1, blocked: EXIT_BLOCKED }[outcome.outcome] ?? 1;
      exitCodeSet = true;
      await session.close();
    }
  } catch (err) {
    // T1.2b item 6: error messages may carry secrets, so scrub them
    console.error(`real-send: ${scrubValues(String(err?.message ?? err), secrets)}`);
    if (!exitCodeSet) process.exitCode = err?.exitCode ?? 1;
  } finally {
    // T1.2b item 3: the error path must also wrap up, leaving no orphan app-server; a close exception must not override an already-set exit code
    try {
      await client?.close({ timeoutMs: 5000 });
    } catch (err) {
      console.error(`real-send: wrap-up failed: ${scrubValues(String(err?.message ?? err), secrets)}`);
    }
    // D14: the personal provider file is deleted as soon as it is done, whether the above succeeded or failed
    personalFile?.dispose();
  }

  // ---------- answering suspends ----------

  async function handlePending(pending) {
    try {
      if (pending.kind === 'permission') {
        // T1.2b item 6: input may echo sensitive content, scrub before printing
        const input = scrubValues(JSON.stringify(pending.input ?? {}), secrets);
        console.error(`real-send: [pending·approval] ${pending.toolName} ${input} -- ${pending.reason ?? 'no reason given'}`);
        const response = await decidePermission();
        if (response === null) return; // already exited as blocked
        gate.answer(response);
        return;
      }
      console.error('real-send: [pending·question]');
      const values = await decideQuestionValues(pending);
      if (values === null) return;
      gate.answer({ values });
    } catch (err) {
      abortTrigger('error', err); // answering failed: interrupt send and let main's catch print and wrap up
    }
  }

  async function decidePermission() {
    if (args.onPermission !== undefined) {
      return { decision: args.onPermission }; // a pre-supplied answer wins (non-terminal environments)
    }
    if (process.stdin.isTTY) {
      const line = (await ask('real-send: allow this operation? (y=allow / n=deny) > ')).trim();
      if (!line) return { decision: 'deny' }; // an empty answer counts as deny
      return line.toLowerCase() === 'y' ? { decision: 'allow' } : { decision: 'deny' };
    }
    blockedExit(); // no argument and not a terminal: cannot answer, keep the pending for a human
    return null;
  }

  async function decideQuestionValues(pending) {
    if (args.onQuestion !== undefined) {
      // Pre-supplied answer: the same text is applied to each question in order
      return (pending.questions ?? []).map(() => args.onQuestion);
    }
    if (process.stdin.isTTY) {
      const values = [];
      for (const q of pending.questions ?? []) {
        const choices = (q.options ?? []).map((o, i) => `${i + 1}=${o.label ?? o.value}`).join(' ');
        const hint = choices ? ` (${choices}${q.multiSelect ? '; multi-select, comma-separated' : ''})` : ' (enter free text)';
        const line = (await ask(`real-send: ${q.question}${hint} > `)).trim();
        if (!line) throw new ExecutorError(`The answer to question "${q.question ?? ''}" is empty; refusing to answer`);
        values.push(q.multiSelect && line.includes(',') ? line.split(',').map((x) => x.trim()) : line);
      }
      return values;
    }
    blockedExit();
    return null;
  }

  function blockedExit() {
    process.exitCode = EXIT_BLOCKED;
    exitCodeSet = true;
    emit({ outcome: 'blocked', pendingPath, sessionId });
    abortTrigger('blocked');
  }

  function ask(prompt) {
    return new Promise((resolve, reject) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, prompt });
      rl.on('close', () => resolve('')); // EOF fallback: treat as an empty answer
      rl.on('error', reject);
      rl.question(prompt, (line) => {
        rl.close();
        resolve(line);
      });
    });
  }
}

await main();
