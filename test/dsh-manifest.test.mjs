// DSH plugin definition guard: the root package.json is itself the DSH plugin (the dsh field + cordis.patch.yml),
// installable directly under the npm package name. What is watched here: "the definition exists exactly once and every
// referenced artifact exists", preventing the root definition from drifting or missing builds while dsh-plugin/ changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

test('the root package.json carries the DSH plugin definition and the patch file sits at the package root', () => {
  assert.ok(pkg.dsh?.bundle?.patch, 'missing dsh.bundle.patch');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(existsSync(path.join(root, pkg.dsh.bundle.patch)), 'cordis.patch.yml must exist at the package root');
  assert.ok(!existsSync(path.join(root, 'dsh-plugin', 'cordis.patch.yml')), 'dsh-plugin/ must not carry a second patch (the definition lives only at the root)');
});

test('the patch insert name is an importable npm package name (the loader imports by it)', () => {
  const patch = readFileSync(path.join(root, pkg.dsh.bundle.patch), 'utf8');
  const names = [...patch.matchAll(/^\s*name:\s*(\S+)\s*$/gm)].map(m => m[1]);
  assert.ok(names.length > 0, 'insert entries lack a name');
  for (const name of names) {
    assert.equal(name, pkg.name, `the insert name must equal the package name ${pkg.name} (a leftover old package name makes the plugin row fail to load, status "not running")`);
  }
});

test('the bundle entry and client entry point at built artifacts', () => {
  assert.equal(pkg.main, 'dsh-plugin/lib/index.js');
  for (const key of ['.', './client']) {
    const target = pkg.exports?.[key]?.default;
    assert.ok(target, `exports["${key}"] lacks a default`);
    assert.ok(existsSync(path.join(root, target)), `${target} does not exist — run cd dsh-plugin && npm run build first`);
  }
});

function clientRegistration(source) {
  const registrations = [];
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: registration => registrations.push(registration) } },
  }, { timeout: 1000 });
  assert.equal(registrations.length, 1, 'the client must register exactly one module factory');
  assert.equal(typeof registrations[0].factory, 'function');
  return registrations[0];
}

test('the published client factory registers under the root package name, matching the module imported by the patch', () => {
  const source = readFileSync(path.join(root, pkg.exports['./client'].default), 'utf8');
  assert.equal(clientRegistration(source).id, pkg.name);
});

test('the client build reads the root package name, not the subpackage name or the current working directory', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-client-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = path.join(dir, 'dsh-plugin');
  mkdirSync(path.join(plugin, 'scripts'), { recursive: true });
  mkdirSync(path.join(plugin, '.client-build', 'client'), { recursive: true });
  copyFileSync(path.join(root, 'dsh-plugin/scripts/build-client.mjs'), path.join(plugin, 'scripts/build-client.mjs'));
  const name = '@test/renamed-executor';
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: 'dsh-zcode-executor' }));
  writeFileSync(path.join(plugin, '.client-build/client/index.js'), 'exports.loaded = true;');
  execFileSync(process.execPath, [path.join(plugin, 'scripts/build-client.mjs')], {
    cwd: tmpdir(), timeout: 10_000,
  });
  const registration = clientRegistration(readFileSync(path.join(plugin, 'lib/client.js'), 'utf8'));
  assert.equal(registration.id, name);
  assert.equal(registration.factory(() => assert.fail('the fixture has no external dependencies')).loaded, true);
});

test('every artifact DSH needs is in npm files (only then does direct install by package name carry them all)', () => {
  // dsh-plugin/skills stays out of files: npm packaging skips symlinks, and the npm install path falls back to the root skills/ via skill-link
  for (const entry of ['cordis.patch.yml', 'dsh-plugin/lib', 'skills']) {
    assert.ok(pkg.files.includes(entry), `files lacks ${entry}`);
  }
});

test('peer dependencies are all optional: a global CLI install stays dependency-free; the DSH side is supplied by the host', () => {
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    assert.equal(pkg.peerDependenciesMeta?.[name]?.optional, true, `${name} must be an optional peer`);
  }
});

test('dsh-plugin/package.json no longer carries a second plugin definition', () => {
  const sub = JSON.parse(readFileSync(path.join(root, 'dsh-plugin', 'package.json'), 'utf8'));
  assert.equal(sub.dsh, undefined, 'the dsh field should live only in the root package.json');
  assert.equal(sub.exports?.['./cordis.patch.yml'], undefined);
});

test('the React 19 and DSH 0.2.3-alpha.3 compatibility declarations are complete and identical in both manifests', () => {
  const sub = JSON.parse(readFileSync(path.join(root, 'dsh-plugin', 'package.json'), 'utf8'));
  assert.equal(pkg.peerDependencies.react, sub.peerDependencies.react);
  assert.match(pkg.peerDependencies.react, /\^18\.2\.0/);
  assert.match(pkg.peerDependencies.react, /\^19\.3\.1/);
  assert.match(pkg.engines?.dsh ?? '', />=0\.2\.1-alpha\.2 <0\.3\.0-0/);
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      assert.match(range, /\^0\.2\.3-alpha\.1/, `the peerDependencies of ${name} should cover 0.2.3-alpha.3`);
      assert.equal(sub.peerDependencies?.[name], range, `the ${name} range should match between dsh-plugin and the root package.json`);
    }
  }
});
