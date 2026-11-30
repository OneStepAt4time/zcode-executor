// Single-source-of-truth check for skills: dsh-plugin's SKILL.md must be a symlink pointing at the root skills/,
// so there is only one physical copy of the two paths — a skill is edited only in the root copy, preventing a
// second diverging copy from being forked off again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const link = path.join(root, 'dsh-plugin', 'skills', 'zcode-executor', 'SKILL.md');
const canonical = path.join(root, 'skills', 'zcode-executor', 'SKILL.md');

// A checkout able to hold symlinks (POSIX, or Windows with the privilege and core.symlinks=true) has a real link at
// linkPath; one that cannot (git core.symlinks=false) has a plain file holding the link target instead. Both refer
// to the canonical file; a copy does not — its content is the skill text, not a path.
function refersTo(linkPath) {
  if (lstatSync(linkPath).isSymbolicLink()) return linkPath;
  return path.resolve(path.dirname(linkPath), readFileSync(linkPath, 'utf8').trim());
}

test('dsh-plugin\'s SKILL.md is a symlink pointing at the canonical file under the root skills/', () => {
  const isLink = lstatSync(link).isSymbolicLink();
  assert.ok(
    isLink || !readFileSync(link, 'utf8').includes('name: zcode-executor'),
    'dsh-plugin/skills/zcode-executor/SKILL.md must be a symlink, not a copy',
  );
  assert.equal(realpathSync(refersTo(link)), realpathSync(canonical));
});

test('the symlink target is readable and is the zcode-executor skill', () => {
  const content = readFileSync(refersTo(link), 'utf8');
  assert.ok(content.includes('name: zcode-executor'), 'the front matter should contain name: zcode-executor');
  // After the ZCE-11 refinement SKILL.md is about 9.1k characters (227→194 lines), so the threshold came down
  // from 10000 to 8000 — this red line guards against "the symlink target truncated to empty", not a word count;
  // content integrity is review's job
  assert.ok(content.length > 8000, 'the skill content must not be truncated');
});
