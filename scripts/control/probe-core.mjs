// This file: the zero-token probe (AGENTS.md hard constraint: take the zero-token path first) — following the
// 3.12.2 protocol (decisions D14), it walks read registry → pickProvider → writePersonalProviderFile → spawn
// (personalProviderFile, providerAuth, secrets) → confirm the two removed methods/fields still error
// (workspace/updateProviderRegistry → -32601, create with runtimeModel → -32602) → the new-shape create
// (model + top-level thoughtLevel + a toolDenylist probe) → session/subscribe → session/list → session/resume →
// session/close → wrap up, printing one JSON line per step to stdout, accumulating real-device facts for
// docs/verified.md.
// Not responsible for: sending session/send (never sent; the probe is zero-token) or session orchestration
// (that belongs to higher layers).
// Usage: node scripts/probe.mjs. A failed step does not abort the run; steps that can continue do continue.
// The global safety net is main()'s catch.
// All stdout output passes redactSecrets first, then scrubValues (scrubs apiKey by value); the personal provider
// file is disposed in finally when done (RULES §6: the key lands only in this one temp file and is deleted at wrap-up).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { AppServerClient } from '../../lib/appserver.mjs';
import { ExecutorError } from '../../lib/errors.mjs';
import {
  EXECUTOR_PROVIDER_ID,
  buildModelSelection,
  pickProvider,
  readProviderRegistry,
  writePersonalProviderFile,
} from '../../lib/providers.mjs';
import { redactSecrets, scrubValues } from '../../lib/scrub.mjs';

// apiKey values from the registry, filled in after reading it; every output line is scrubbed by value first, then by key name, after serialization
let outSecrets = [];
const emit = (obj) => console.log(scrubValues(JSON.stringify(redactSecrets(obj)), outSecrets));
const okStep = (step, extra) => emit({ step, ok: true, ...extra });
const failStep = (step, err) => emit({ step, ok: false, error: errorOf(err) });

function errorOf(err) {
  if (err instanceof ExecutorError) return { message: err.message, ...err.details };
  return { message: String(err?.message ?? err) };
}

/**
 * Expects this request to be rejected — a method/field removed in 3.12 must report expectedCode. A different error
 * code or an unexpected success counts as ok:false (the protocol may have changed again, worth noting); reporting
 * the right code emits ok:true, meaning "confirmed removed".
 */
async function expectGone(step, request, expectedCode) {
  try {
    const result = await request();
    emit({ step, ok: false, note: 'expected an error but the request succeeded; the protocol may have changed again', result });
  } catch (err) {
    const code = err instanceof ExecutorError ? err.details?.code : undefined;
    emit({ step, ok: code === expectedCode, expectedCode, actualCode: code, message: err.message });
  }
}

/** The protocol docs do not pin down the session list's shape; defensively extract every sessionId. */
function extractSessionIds(result) {
  const list = Array.isArray(result) ? result : result?.sessions ?? result?.items;
  if (!Array.isArray(list)) return [];
  return list.map((s) => (typeof s === 'string' ? s : s?.sessionId)).filter(Boolean);
}

async function main() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-probe-'));
  try {
    // A git repo as the workspace is closer to reality; an init failure only warns and does not block the probe
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
    } catch (err) {
      console.error(`probe: git init failed (${err.message}); continuing with a plain directory`);
    }
    await runProbe(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runProbe(dir) {
  // Read registry → pickProvider: on failure the personal file and spawn cannot proceed, so report the error and wrap up
  let provider;
  try {
    const registry = readProviderRegistry();
    outSecrets = registry.providers.map((p) => p.apiKey?.value).filter(Boolean);
    provider = pickProvider(registry);
    okStep('pickProvider', { providerId: provider.providerId, models: provider.models.map((m) => m.modelId) });
  } catch (err) {
    failStep('pickProvider', err);
    process.exitCode = err.exitCode ?? 1;
    return;
  }

  // Personal provider file (D14): its apiKey holds the same value as the registry's; adding it again is harmless (outSecrets dedupes)
  let personalFile;
  try {
    personalFile = writePersonalProviderFile(provider);
    outSecrets = [...new Set([...outSecrets, provider.apiKey?.value].filter(Boolean))];
    okStep('writePersonalProviderFile', { path: personalFile.path });
  } catch (err) {
    failStep('writePersonalProviderFile', err);
    process.exitCode = err.exitCode ?? 1;
    return;
  }

  try {
    await runWithClient(dir, provider, personalFile);
  } finally {
    personalFile.dispose();
    const existsAfter = existsSync(personalFile.path); // should be false: confirm the key file is really gone
    emit({ step: 'dispose', ok: !existsAfter, existsAfter });
  }
}

async function runWithClient(dir, provider, personalFile) {
  let client;
  try {
    client = await AppServerClient.spawn({
      cwd: dir,
      secrets: outSecrets,
      personalProviderFile: personalFile.path,
      providerAuth: (providerId) => (providerId === EXECUTOR_PROVIDER_ID ? provider.apiKey?.value : undefined),
    });
  } catch (err) {
    failStep('spawn', err);
    process.exitCode = err.exitCode ?? 1;
    return;
  }
  okStep('spawn', { result: { pid: client.pid } });

  const workspace = { workspacePath: dir, workspaceKey: dir };

  // The two methods/fields removed in 3.12: confirm they are gone (rows 2 and 3 of the "3.12.2 direct-probe field
  // results" table in verified.md; decisions D10, D11)
  await expectGone(
    'updateProviderRegistry-gone',
    () =>
      client.request(
        'workspace/updateProviderRegistry',
        { workspace, registry: { providers: [], generatedAt: 1, revision: 'x' } },
        { timeoutMs: 20_000 },
      ),
    -32601,
  );
  await expectGone(
    'create-runtimeModel-gone',
    () =>
      client.request(
        'session/create',
        {
          workspace,
          mode: 'build',
          persistence: 'deferred',
          titleGenerationEnabled: false,
          runtimeModel: { model: { providerId: provider.providerId, modelId: provider.models[0]?.modelId } },
        },
        { timeoutMs: 20_000 },
      ),
    -32602,
  );

  // Model selection shared by the new-shape create (both the deferred and immediate chains use it)
  const modelId = provider.models[0]?.modelId;
  const model = buildModelSelection(provider, modelId, 'high');

  // Spec zero-credit chain (R1-7): deferred create → list asserting [absent] → close.
  // Real-device facts (verified.md line 198): a deferred session's create succeeds and close returns {closed:true},
  // while session/list before and after never lists it — the deferred chain's list contract is "not present",
  // the opposite of immediate.
  let deferredId = null;
  try {
    const dc = await client.request(
      'session/create',
      { workspace, mode: 'build', persistence: 'deferred', titleGenerationEnabled: false, thoughtLevel: 'high', model },
      { timeoutMs: 20_000 },
    );
    deferredId = dc?.session?.sessionId;
    okStep('create-deferred', { sessionId: deferredId });
  } catch (err) {
    failStep('create-deferred', err);
  }
  if (deferredId !== undefined && deferredId !== null) {
    try {
      const lr = await client.request('session/list', { workspace }, { timeoutMs: 20_000 });
      const ids = extractSessionIds(lr);
      emit({ step: 'list-excludes-deferred', ok: !ids.includes(deferredId) });
    } catch (err) {
      failStep('list-excludes-deferred', err);
    }
    try {
      await client.request('session/close', { sessionId: deferredId }, { timeoutMs: 20_000 });
      okStep('close-deferred', {});
    } catch (err) {
      failStep('close-deferred', err);
    }
  } else {
    emit({ step: 'list-excludes-deferred', ok: false, error: 'deferred create did not succeed; cannot assert the list contract' });
    emit({ step: 'close-deferred', ok: false, error: 'deferred create did not succeed' });
  }

  // New-shape create: model + top-level thoughtLevel + a toolDenylist probe ("3.12.2 changes" in docs/reference/zcode-app-server-protocol.md)
  const createParams = {
    workspace,
    mode: 'build',
    persistence: 'immediate',
    titleGenerationEnabled: false,
    thoughtLevel: 'high',
    model,
    toolDenylist: ['WebSearch'],
  };
  let created = null;
  try {
    created = await client.request('session/create', createParams, { timeoutMs: 20_000 });
    okStep('create', { result: created });
  } catch (err) {
    failStep('create', err);
    // toolDenylist may not be accepted; drop it and create once more to see the result
    const { toolDenylist: _dropped, ...withoutDenylist } = createParams;
    try {
      created = await client.request('session/create', withoutDenylist, { timeoutMs: 20_000 });
      okStep('create-retry-without-denylist', { result: created });
    } catch (err2) {
      failStep('create-retry-without-denylist', err2);
    }
  }

  const sessionId = created?.session?.sessionId;

  if (sessionId !== undefined) {
    try {
      const result = await client.request(
        'session/subscribe',
        { sessionId, deliveryKind: 'desktop-continuous', includeSnapshot: false, afterSeq: 0 },
        { timeoutMs: 20_000 },
      );
      okStep('subscribe', { result });
    } catch (err) {
      failStep('subscribe', err);
    }
  } else {
    console.error('probe: no sessionId, skipping session/subscribe');
  }

  try {
    const result = await client.request('session/list', { workspace }, { timeoutMs: 20_000 });
    const ids = extractSessionIds(result);
    okStep('list', { result: ids });
    emit({ step: 'list-contains-created', ok: sessionId !== undefined && ids.includes(sessionId) });
  } catch (err) {
    failStep('list', err);
    emit({ step: 'list-contains-created', ok: false });
  }

  if (sessionId !== undefined) {
    try {
      const result = await client.request('session/resume', { sessionId, workspace }, { timeoutMs: 20_000 });
      okStep('resume', { result });
    } catch (err) {
      failStep('resume', err);
    }
  } else {
    console.error('probe: no sessionId, skipping session/resume');
  }

  if (sessionId !== undefined) {
    try {
      const result = await client.request('session/close', { sessionId }, { timeoutMs: 20_000 });
      okStep('close', { result });
    } catch (err) {
      failStep('close', err);
    }
  } else {
    console.error('probe: no sessionId, skipping session/close');
  }

  const exitInfo = await client.close();
  emit({ step: 'exit', code: exitInfo.code, signal: exitInfo.signal });
  process.exitCode = exitInfo.code ?? 1;
}

/** Programmable entry: runs the full probe and returns the exit code (0 = all green); called as a subprocess by the control zero-token command. */
export async function runZeroTokenProbe() {
  try {
    await main();
  } catch (err) {
    console.error(`probe: ${err?.message ?? err}`);
    process.exitCode = err?.exitCode ?? 1;
  }
  return process.exitCode ?? 0;
}

// Runs automatically when executed directly (node scripts/control/probe-core.mjs)
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runZeroTokenProbe();
}
