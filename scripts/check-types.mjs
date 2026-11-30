// This file: runs tsc -p tsconfig.checkjs.json and narrows the verdict to the ZCE-2 target files —
// the 6 high-risk state files (gate/pending/run/snapshot/tool-summary/credentials) must have zero type errors.
// Why the filtering: tsc also reports transitive dependencies (files written before checkJs, such as appserver/models/offpeak-*),
// and pre-existing issues in those files count against those files alone; if they truly affected type inference in
// the target files, the errors would surface at the call sites in the target files — which get blocked all the same.
// Tightening the dependency layer file by file is a follow-up ticket, outside ZCE-2 scope.
// Exit code: 1 if a target file has errors or tsc cannot run at all; otherwise 0. Error counts for non-target files
// are printed as-is, for reference in follow-up tickets.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['lib/gate.mjs', 'lib/pending.mjs', 'lib/run.mjs', 'lib/snapshot.mjs', 'lib/tool-summary.mjs', 'lib/credentials.mjs', 'lib/proof.mjs'];

let output;
let tscFailed = false;
try {
  output = execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.checkjs.json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (err) {
  if (err.status === undefined) {
    console.error(`check-types: tsc failed to run (${err.message}). Run npm install first (typescript is a devDependency, not shipped at runtime)`);
    process.exit(1);
  }
  tscFailed = true;
  output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
}

// R1-6: the compiler output must be recognizable as tsc diagnostics — when the tsc binary is missing/corrupted,
// execFileSync still "runs" but the output is a node module error instead of `error TS` lines, so empty lines
// would falsely report zero errors as green. If the compiler produced no diagnostics and exited non-zero, or
// the output contains node internal-error text, keep the failed state.
const looksLikeCompilerFailure = tscFailed && !/error TS\d+/.test(output);
if (looksLikeCompilerFailure) {
  const tail = output.trim().split('\n').slice(-5).join('\n');
  console.error(`check-types: tsc exited non-zero without a single TS diagnostic — the compiler itself did not work (typescript may be missing or corrupted). Run npm install, then rerun. Output tail:\n${tail}`);
  process.exit(1);
}

const lines = output.split('\n').filter((l) => /error TS/.test(l));
// R2-4: only diagnostics "located at a concrete source file" participate in the target/non-target classification —
// lines look like `lib/xxx.mjs(12,3): error TSxxxx`. Global/project config errors (TS5023 misconfigured option),
// missing files (TS6053 pointing at a nonexistent file), etc. lack the `file(line,col)` prefix; anything
// unclassifiable stays failed —
// a config-layer error must never be counted as "transitive-dependency legacy" and waved through.
// Only diagnostics located at source files (.ts/.tsx/.js/.jsx/.mts/.cts/.mjs/.cjs) count as file diagnostics —
// config files (a TS5023 in tsconfig.checkjs.json is reported as `tsconfig.checkjs.json(1,904): error…`,
// which also carries a location prefix) are not source files; treat them as unclassifiable so they cannot be
// counted as transitive-dependency legacy and waved through.
const FILE_DIAG_RE = /^\S+\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|d\.ts)\(\d+,\d+\): error TS\d+/;
const fileDiags = lines.filter((l) => FILE_DIAG_RE.test(l));
const unclassified = lines.filter((l) => !FILE_DIAG_RE.test(l));
if (unclassified.length > 0) {
  console.error(`check-types: ${unclassified.length} TS diagnostics could not be attributed to a source file (config/global/missing-file kind); treating all of them as failures\n`);
  for (const line of unclassified.slice(0, 10)) console.error(`  ${line}`);
  console.error('\nFix guide: fix tsconfig.checkjs.json itself first (config errors/missing files), then rerun verify');
  process.exit(1);
}
const targetErrors = fileDiags.filter((l) => TARGETS.some((t) => l.startsWith(`${t}(`)));
const otherCount = fileDiags.length - targetErrors.length;

if (targetErrors.length > 0) {
  console.error(`check-types: ${targetErrors.length} type errors in target files (blocked by the checkJs guardrail)\n`);
  for (const line of targetErrors) console.error(`  ${line}`);
  console.error('\nFix guide: first make the JSDoc precise (the real shapes of @param/@returns); for Node-style values you know are correct but the type system cannot express (e.g. err.code), use a narrowing assertion like @type {Error & { code?: string }}; do not paper over whole files with @ts-nocheck.');
  process.exit(1);
}
if (!tscFailed && lines.length === 0) {
  console.log(`check-types: target files (${TARGETS.length}) pass checkJs with zero errors`);
} else {
  console.log(`check-types: target files (${TARGETS.length}) pass checkJs with zero errors; transitive dependency files carry ${otherCount} pre-existing errors (non-blocking; tightening them file by file is a follow-up ticket)`);
}
