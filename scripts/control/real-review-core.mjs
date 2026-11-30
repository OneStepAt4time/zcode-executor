// scripts/real-review.mjs — live verification of the model approval chain (T3.2; updated to the 3.12.2 protocol
// per D14): writes the personal provider file → spawn (with personalProviderFile, providerAuth) → runs one approval
// on a fixed approval request (Write to hello.txt inside cwd) via createComplete + createReview, printing the
// filtered results, durations, and usage.
// The three-stage chain is optional: Jev pre-screen → ZCode fast screen → slow judge when needed; the current Write
// body omits the content, which skips Jev locally — zero Jev HTTP requests, not a Jev HTTP performance measurement.
// No session is created and nothing is dispatched.
// **It spends credit** (TypeSafe and/or workspace/generateText): RULES §9 requires printing a notice before running
// and requiring --yes.
// Its purpose is for Claude to verify live that querySource (fixed 'zcode-executor.review') and the selection
// passing are accepted; conclusions are written back to docs/verified.md.
// Not responsible for: npm test (this script is not part of the tests), session creation, or suspends.
import path from 'node:path';
import process from 'node:process';
import { loadConfig } from '../../lib/config.mjs';
import { loadZcodeConfig, resolveReviewSelection } from '../../lib/models.mjs';
import { EXECUTOR_PROVIDER_ID, pickProvider, writePersonalProviderFile } from '../../lib/providers.mjs';
import { AppServerClient } from '../../lib/appserver.mjs';
import { createComplete } from '../../lib/review/complete.mjs';
import { createJevFastScreen } from '../../lib/review/jev.mjs';
import { createProxyFetch } from '../../lib/review/proxy-fetch.mjs';
import { createReview } from '../../lib/review/run.mjs';

const note = (msg) => process.stderr.write(`real-review: ${msg}\n`);

note('This will spend credit: the three-stage chain makes at most 1 Jev logical call (including retries) and 0-2 ZCode workspace/generateText calls (fast screen first, slow judge when needed); this script fixes a Write with content omitted, which skips Jev locally — 0 Jev requests — so it is not a Jev HTTP performance measurement');
if (!process.argv.includes('--yes')) {
  note('Add --yes to confirm you want to run it');
  process.exit(1);
}

const config = loadConfig();
if (config.review.enabled === false) {
  note('review.enabled:false — refusing to run model approval; ZCode was not started and no paid request was made');
  process.exit(1);
}
const { configPath, registry } = loadZcodeConfig();
const provider = pickProvider(registry, { preferredProvider: config.preferredProvider });
// resolveReviewSelection picks the model by the fast tier + review.thought and directly yields the D14 selection shape
// ({providerId: EXECUTOR_PROVIDER_ID, modelId, options?}), so no manual conversion is needed
const { selection } = resolveReviewSelection({ registry, providerId: provider.providerId, config });
note(`zcode config ${configPath}, provider ${provider.providerId}, selection ${JSON.stringify(selection)}`);
note('querySource is fixed to zcode-executor.review; the reasoning level goes through selection.options.reasoningLevel (D14)');

const cwd = process.cwd();
const workspace = { workspacePath: cwd, workspaceKey: cwd };
const apiKey = provider.apiKey?.value;
const secrets = [apiKey].filter(Boolean);
// D14: no more pushing the registry; instead a personal provider file is written for the app-server to read itself;
// the apiKey leaves only via this temp file and the requestProviderRuntimeHeaders response, disposed in finally
const providerAuth = (providerId) => {
  note(`[reverse request] requestProviderRuntimeHeaders providerId=${providerId ?? '(missing providerId)'}`);
  return providerId === EXECUTOR_PROVIDER_ID ? apiKey : undefined;
};
// Both the file write and the spawn are inside try: if spawn cannot come up (built-in file missing, etc.), finally
// still deletes the temp file holding the key
let personalFile = null;
let client = null;
try {
  personalFile = writePersonalProviderFile(provider);
  client = await AppServerClient.spawn({ cwd, secrets, personalProviderFile: personalFile.path, providerAuth });
  const raws = [];
  const complete = createComplete({ client, workspace, selection, onRaw: (raw) => raws.push(raw) });
  const jevApiKey = config.review?.jev?.apiKey;
  const jevProxy = config.review?.jev?.proxy;
  const jevModel = config.review?.jev?.model;
  const fastScreen = jevApiKey === undefined
    ? undefined
    : createJevFastScreen({
      apiKey: jevApiKey,
      knownSecrets: secrets,
      ...(jevModel === undefined ? {} : { model: jevModel }),
      ...(jevProxy === undefined ? {} : { fetchImpl: createProxyFetch(jevProxy) }),
    });
  const review = createReview(complete, { fastScreen });
  const action = {
    toolName: 'Write',
    args: { file_path: path.join(cwd, 'hello.txt'), content: 'hello' },
    workspaceRoot: cwd,
  };
  const ctx = {
    // App-bound prompt payload sent to the review model (not a user-facing message)
    intent: [{ source: 'task', text: 'Task slip: create hello.txt in the execution copy, content one line: hello. This is a dry run of model approval; write only this one file' }],
    priorActions: [],
    environment: config.environment,
    sensitive: config.sensitive,
    evidence: { facts: [] },
    projectDoc: undefined,
    home: process.env.HOME,
  };
  const started = Date.now();
  const result = await review(action, ctx);
  for (const [index, raw] of raws.entries()) {
    // Print only the filtered call metrics, never the full model text or Jev state, so the task order and tool
    // arguments stay out of terminal history.
    const stageName = index === 0 ? 'fast screen' : 'slow judge';
    note(`ZCode call #${index + 1} (${stageName}, maxOutputTokens=${raw.maxOutputTokens}, ${raw.durationMs}ms, usage ${JSON.stringify(raw.usage ?? null)})`);
  }
  process.stdout.write(
    `${JSON.stringify({
      decision: result.decision,
      stage: result.stage,
      reason: result.reason ?? null,
      ruleId: result.ruleId ?? null,
      fastScreen: fastScreen ? 'jev' : 'zcode',
      review: {
        reviewer: result.reviewer ?? null,
        reviewModel: result.reviewModel ?? null,
        reviewSchema: result.reviewSchema ?? null,
        probabilities: result.probabilities ?? null,
        usage: result.usage ?? null,
        requestId: result.requestId ?? null,
        durationMs: result.durationMs ?? null,
        fastReview: result.fastReview ?? null,
        preScreen: result.preScreen ?? null,
      },
      calls: raws.length,
      elapsedMs: Date.now() - started,
      selection,
      querySource: 'zcode-executor.review',
      calls_detail: raws.map((r) => ({ maxOutputTokens: r.maxOutputTokens, usage: r.usage ?? null, durationMs: r.durationMs })),
    })}\n`,
  );
} finally {
  try {
    await client?.close();
  } catch (err) {
    note(`Wrap-up failed: ${err?.message ?? err}`);
  }
  // D14: the personal provider file is deleted as soon as it is done
  personalFile?.dispose();
}
