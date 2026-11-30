// Aggregation entry for the test directory. Node 22's `node --test <directory>` spawns the
// directory as a single module entry (`node test` → CJS loader's directory resolution:
// package.json main → index.js) instead of recursively discovering the *.test.mjs inside —
// without this file the runner dies with MODULE_NOT_FOUND right away (measured on 22.22.3,
// 2026-10-07). It dynamically imports every *.test.mjs in this directory: new test files need no
// edit here.
// It aggregates only in its "directory entry" role (spawn's argv[1] is the test directory itself);
// under a runner scan with no arguments every JS file under test/ runs once each, and index.js
// then runs as an ordinary test file with zero cases, avoiding double execution of the two
// *.test.mjs files (measured: without this guard the count is 36 = 18×2).
// The glob form (node --test 'test/*.test.mjs') never goes through this file and is unaffected.
import { readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = new URL('.', import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(here))) {
  for (const f of readdirSync(fileURLToPath(here)).filter((name) => name.endsWith('.test.mjs'))) {
    await import(new URL(f, here).href);
  }
}
