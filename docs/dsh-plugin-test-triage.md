# dsh-plugin test failure triage

> Resolution (2026-12-01, wave 3): all groups are handled. D (12 `watch-process`): product fix, `src/watch-launch.ts` plus `WatchProcess` spawning through it; the three kill tests also needed the stub's death observed by pid because `child.kill()` is a hard terminate on Windows. A (5) and C (the `reload` file): skipped with a stated reason (EPERM symlinks; "dsh-plugin dependencies are not installed"); with `npm install` the `reload` tests run and pass. B (1): the test follows the git symlink checked out as a text file. E (the unidentified 20th failure): it was the `client-store` test "snapshot replay replaces the whole table", a sampling race in the test (the store replaces the table within 20 ms and the stub re-sent row `a` on every reconnect); fixed with a store subscription and a stub that stops replaying. Numbers: before 103 tests / 84 pass / 14 fail / 5 skipped; after 119 / 114 / 0 / 5 (deps installed) or 119 / 104 / 0 / 15 (no `node_modules`). The text below is the original triage, kept as written.

Investigation only (T3). Baseline: `cd dsh-plugin; node --test --test-reporter=tap test/*.test.mjs`
(Node v24.22.3, Windows 10.0.26300). This run: 103 tests, 84 pass, 19 fail.
The brief's upstream baseline reported 83/20; the extra 20th failure did not reproduce here
(see group E). No product bug was found in the examined failures: all are environment,
checkout, or Windows spawn-semantics issues in the tests.

## Summary

| Group | Cause | Tests | Verdict |
|-------|-------|-------|---------|
| A | `fs.symlink` → EPERM (no symlink privilege / Developer Mode on this Windows) | 5 | Environment limit; fixable in test (skip on EPERM) |
| B | Git symlink (mode 120000) checked out as a plain text file holding the target path | 1 | Environment/checkout limit; fixable in test |
| C | Missing npm deps: no `node_modules` in `dsh-plugin` | 1 | Environment limit (`npm install` fixes) |
| D | Stub `.mjs` spawned directly as executable → `spawn EFTYPE` on Windows | 12 | Windows spawn semantics; fixable in test |
| E | Not reproduced in this run (brief's 20th failure) | 1 | Not examined (likely timing flake) |

## Test table

| # | File | Test | Group | Verdict | One-line fix idea |
|---|------|------|-------|---------|-------------------|
| 1 | skill-link | dispatch teaching and announcement: original-session closed loop, non-blocking dispatch, authorization triage and safety boundaries | B | Env/checkout | Read through the link (or fall back to the target path) instead of asserting `readFile` content on a possibly-materialized symlink |
| 2 | skill-link | link creation under a temp HOME: ~/.dsh/skills/zcode-executor is a symlink to the in-package skill directory | A | Env limit | `t.skip` when a probe `fs.symlink` in tmpdir fails with EPERM |
| 3 | skill-link | repeated calls are idempotent: the second call leaves the existing link alone and reports outcome existing | A | Env limit | same skip guard as #2 |
| 4 | skill-link | when the name points elsewhere: no overwrite, no throw, console.warn explains it, outcome reports foreign | A | Env limit | same skip guard; its own fixture `fs.symlink` also hits EPERM |
| 5 | skill-link | dispose removes it: a link still pointing at this package is gone after the disposer | A | Env limit | same skip guard |
| 6 | skill-link | dispose leaves foreign links alone: a foreign link survives the disposer as-is | A | Env limit | same skip guard |
| 7 | reload | (whole file fails at load) registers the three exact routes / admit refusal / method check / stream replay … | C | Env limit | Run `npm install` in `dsh-plugin` (or add it to the CI/pretest step) so `src/config.ts` can import `@deepseek-ai/schemastery` |
| 8 | watch-process | stub lines are forwarded verbatim to subscribers and enter the snapshot table; link=live after synced | D | Windows spawn | Launch the stub as `node <stub.mjs>` (e.g. a tiny `.cmd` shim, or pass node's execPath + script) instead of executing the `.mjs` directly |
| 9 | watch-process | exit after synced: down with a reconnect note, restart after the short interval; the old table is kept until the restart syncs and new lines only form the new baseline | D | Windows spawn | same |
| 10 | watch-process | exit before synced: failed with the start-failure reason and the stderr tail, no retry | D | Windows spawn | same; currently fails because the reason is `spawn EFTYPE`, not the stderr tail |
| 11 | watch-process | exiting with no output at all is still reported as failed (the reason falls back to the exit code) | D | Windows spawn | same; currently fails because the reason is `spawn EFTYPE`, not `exit code 1` |
| 12 | watch-process | dispose kills the child; a later exit is not treated as a disconnection and does not restart | D | Windows spawn | same |
| 13 | watch-process | on-demand: no process until the first connection; first connection starts it; count reaching zero kills it without restart; reconnecting starts it again | D | Windows spawn | same |
| 14 | watch-process | always: subscribe-count changes do not affect the process lifecycle | D | Windows spawn | same |
| 15 | watch-process | removed line: deletes from the table and is forwarded verbatim (server and client reducers are two implementations; each needs this case) | D | Windows spawn | same |
| 16 | watch-process | removed during the unsynced phase: deletes a session already seen from the baseline (absent from the table after synced); an unseen id is a harmless no-op | D | Windows spawn | same |
| 17 | watch-process | non-JSON line: skipped, kept out of the stream, later lines unaffected | D | Windows spawn | same |
| 18 | watch-process | a Chinese line split mid-UTF-8-byte across two chunks: multi-byte characters survive the chunk boundary | D | Windows spawn | same |
| 19 | watch-process | on-demand: reconnecting in the same tick after count reaches zero, the old process's late exit does not clear the new process (no orphan, no double spawn, kills cleanly) | D | Windows spawn | same |
| 20 | (unknown) | the 20th failure of the brief's 83/20 baseline run; passed in this 84/19 run | E | Not examined | Re-run a few times to catch it; if it flakes, raise that test's `waitFor` timeout or make its wait deterministic |

## Evidence

- A: errors like `EPERM: operation not permitted, symlink 'E:\\...\\dsh-plugin\\skills\\zcode-executor' -> 'C:\\Users\\...\\Temp\\zexec-skill-link-...\\skills\\zcode-executor'`; follow-on tests then get `ENOENT` on `lstat`/`readlink`.
- B: `git ls-files -s skills/` shows mode `120000`; on this checkout `skills/zcode-executor/SKILL.md` is a regular file of 39 bytes whose content is exactly `../../../skills/zcode-executor/SKILL.md`; the test asserts the content matches `/original execution session/`.
- C: `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery' imported from dsh-plugin\src\config.ts`; `dsh-plugin` lists it in `devDependencies` but has no `node_modules`.
- D: `Failed to start watch: spawn EFTYPE` (EFTYPE = exec format error; a `.mjs` with a shebang is not directly executable on Windows), then `waitFor timed out (3000ms)` everywhere the stub output is expected.
- E: full-suite run gave 19 failures (84 pass); the brief's baseline gave 20 (83 pass). The non-reproducing test name was not captured in this run.
