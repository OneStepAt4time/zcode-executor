// This file: syncs the version from package.json to every place that carries a version —
// the version badges in the two READMEs, and the version fields of the per-agent plugin manifests
// (plugin.json in .claude-plugin, .codex-plugin, .github/plugin, .grok-plugin,
// plus gemini-extension.json and plugin.yaml).
// Hooked into npm's version lifecycle: runs after `npm version patch` has updated package.json and before the
// commit is created, so the updated files are swept into the same release commit. `--check` only reports drift
// without writing files; wired into npm test for CI.
// Every marker is required: a missing marker exits non-zero instead of passing silently — a silent no-op is
// exactly what this script guards against.
// Not responsible for: changing the version itself (that is npm version's job), tagging, or publishing.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const checkOnly = process.argv.includes('--check');

const targets = [
  ...['README.md', 'README.zh-CN.md'].flatMap((file) => [
    { file, label: 'version badge', pattern: /badge\/version-v\d+\.\d+\.\d+[^"'\s]*-/, replace: `badge/version-v${version}-` },
    { file, label: 'badge alt', pattern: /alt="v\d+\.\d+\.\d+[^"]*"/, replace: `alt="v${version}"` },
  ]),
  ...['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.github/plugin/plugin.json', '.grok-plugin/plugin.json', '.antigravity-plugin/plugin.json', 'gemini-extension.json'].map((file) => ({
    file, label: 'version field', pattern: /"version": "[^"]+"/, replace: `"version": "${version}"`,
  })),
  { file: 'plugin.yaml', label: 'version field', pattern: /^version: .+$/m, replace: `version: ${version}` },
];

const edits = new Map();
const missing = [];
const drifted = [];
for (const t of targets) {
  const before = edits.get(t.file) ?? readFileSync(join(root, t.file), 'utf8');
  if (!t.pattern.test(before)) { missing.push(`${t.file}: ${t.label} (${t.pattern})`); continue; }
  const after = before.replace(t.pattern, t.replace);
  if (after !== before) drifted.push(`${t.file}: ${t.label} -> ${t.replace}`);
  edits.set(t.file, after);
}

if (missing.length) {
  console.error(`sync-doc-version: marker not found — if the docs moved, this script must be updated:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
if (checkOnly) {
  if (!drifted.length) { console.log(`sync-doc-version: docs already at ${version}`); process.exit(0); }
  console.error(`sync-doc-version: doc versions lag behind package.json (${version}):\n  ${drifted.join('\n  ')}`);
  process.exit(1);
}
for (const [file, content] of edits) writeFileSync(join(root, file), content);
console.log(drifted.length ? `sync-doc-version: synced to ${version}\n  ${drifted.join('\n  ')}` : `sync-doc-version: docs already at ${version}`);
