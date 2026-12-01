// Static tests for the seven-agent adaptation manifests: they only read files in the repo, never touch the protocol
// layer, and spend no tokens.
// Three things are covered — every version number follows package.json, the files array does not miss a new manifest,
// and the README install commands are in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));

const VERSIONED_JSON = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.grok-plugin/plugin.json',
  '.antigravity-plugin/plugin.json',
  '.github/plugin/plugin.json',
  'gemini-extension.json',
];

test('the versioned manifests are all valid JSON, with version equal to the package.json version', () => {
  for (const file of VERSIONED_JSON) {
    const manifest = JSON.parse(read(file));
    assert.equal(manifest.version, pkg.version, `${file}'s version should match package.json`);
  }
});

test('the version: line of plugin.yaml equals the package.json version', () => {
  const match = read('plugin.yaml').match(/^version: (.+)$/m);
  assert.ok(match, 'plugin.yaml should have a version: line');
  assert.equal(match[1].trim(), pkg.version);
});

test('package.json files covers every added adaptation file or its directory', () => {
  for (const entry of ['gemini-extension.json', '.grok-plugin', '.antigravity-plugin', '.github/plugin', 'plugin.yaml', '__init__.py', 'hooks', 'types']) {
    assert.ok(pkg.files.includes(entry), `the files array should include ${entry}; without it the npm package cannot ship it`);
  }
  assert.deepEqual(pkg.pi, { skills: ['./skills'] });
  assert.ok(pkg.keywords.includes('pi-package'));
});

test('the new manifests copy their key fields from .claude-plugin/plugin.json', () => {
  const base = JSON.parse(read('.claude-plugin/plugin.json'));
  for (const file of ['.github/plugin/plugin.json', '.grok-plugin/plugin.json', '.antigravity-plugin/plugin.json']) {
    const manifest = JSON.parse(read(file));
    for (const key of ['name', 'description', 'author', 'repository', 'homepage', 'license', 'keywords']) {
      assert.deepEqual(manifest[key], base[key], `${file}'s ${key} should be copied from .claude-plugin/plugin.json`);
    }
  }
  assert.equal(JSON.parse(read('.github/plugin/plugin.json')).skills, 'skills/');
  assert.match(read('plugin.yaml'), /^provides_skills:\r?\n  - zcode-executor$/m); // a Windows checkout has CRLF
});

test('the README has install sections for the seven agents and the skill link commands', () => {
  const snippets = [
    'copilot plugin marketplace add OneStepAt4time/zcode-executor',
    'gemini extensions install https://github.com/OneStepAt4time/zcode-executor',
    'agy plugin install https://github.com/OneStepAt4time/zcode-executor',
    'pi install npm:zcode-executor',
    '~/.openclaw/skills/zcode-executor',
    'hermes plugins install OneStepAt4time/zcode-executor',
    'hermes plugins enable zcode-executor',
    '~/.grok/skills/zcode-executor',
    'mkdir -p ~/.claude/skills && ln -s "$SKILL" ~/.claude/skills/zcode-executor',
    'ln -s "$PWD/skills/zcode-executor" ~/.claude/skills/zcode-executor',
    '~/.config/opencode/skills',
    '~/.agents/skills',
  ];
  for (const readme of ['README.md']) {
    const text = read(readme);
    for (const snippet of snippets) {
      assert.ok(text.includes(snippet), `${readme} should contain ${snippet}`);
    }
  }
});

test('the watch-pane mod manifests: hooks.json points at register.mjs and plugin.json carries types and nodePath config (decisions D22)', () => {
  const hooks = JSON.parse(read('hooks/hooks.json'));
  assert.deepEqual(hooks, { modules: ['./register.mjs'] });
  const base = JSON.parse(read('.claude-plugin/plugin.json'));
  assert.equal(base.types, './types/index.d.ts');
  assert.equal(base.userConfig?.nodePath?.type, 'string');
  assert.match(read('types/index.d.ts'), /'zcode-executor': \{ panel: ZcodeExecutorPanel; frame: number; expanded: Record<string, boolean> \}/);
});
