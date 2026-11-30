# T-XXX task title

> This document is the contract handed from Claude (planning) to zcode (execution). zcode does what it says here,
> and Claude checks against the acceptance criteria here. Anything written unclearly, zcode will improvise on —
> that is the root cause of rework.
>
> Always include this file's path when dispatching:
> `zcode-executor send <id> "run tasks/T-XXX.md" --task "$WT/tasks/T-XXX.md" --wait` (`--task` takes an absolute
> path: it is resolved against Claude's current directory, while the task file lives inside the execution copy `$WT`)
> Model approval treats this document as the authorization basis: operations not written in the acceptance
> criteria will not be auto-approved.

## What to do

State the goal in one sentence. Not "optimize X a bit", but "change X from state A to state B".

## Background (what Claude has already found out — do not re-explore)

- Relevant files: `path/to/a.mjs:120` (this handles ...), `path/to/b.mjs` (...)
- Known constraints: ...
- Approaches already ruled out: ... (write clearly why that path is a non-starter, so it doesn't try again)

## Which files to change

- [ ] `path/to/a.mjs` — what to change
- [ ] `path/to/a.test.mjs` — what tests to add

## Acceptance criteria (must be machine-checkable)

- [ ] `<test command>` fully green (e.g. `npm test`)
- [ ] New tests cover ... (down to the test-case name)
- [ ] `<build or check command>` runs without errors (e.g. `node --check`)
- [ ] `git diff` touches only the files listed above

## Off-limits

- Do not change `...` (reason)
- Do not introduce new dependencies
- Do not run git commands: no commit, no rebase, no amend. Leave the changes in the working tree; the commit is made after Claude's acceptance

## When done

Leave the changes uncommitted in the working tree and briefly say which files changed and whether you deviated
from this document. No long report needed — Claude will review the diff and tests itself.

## Proof block (Proof Manifest, required at wrap-up)

Before wrapping up, write `.executor-proof.json` at the working-tree root (not committed to git) and fill it
in honestly:

```json
{
  "commands": [{ "cmd": "npm test", "exitCode": 0, "summary": "847 passed, 0 failed" }],
  "artifacts": ["paths to artifacts/screenshots/logs, relative to the working tree"],
  "unverified": ["honestly list what was not verified, e.g. \"not verified on a real device emulator\""],
  "prematureStop": false
}
```

- `exitCode` must be a real exit code from an actual run; writing just the words "tests pass" is not allowed;
- If you have to stop early, set `prematureStop` to `true` and say clearly where you stopped — hiding it is far
  worse than not finishing;
- If you cannot write the file, putting the same JSON inside a ```` ```executor-proof ```` fenced block in your
  final reply also counts;
- Turns without evidence get bounced back; evidence is the ticket to acceptance, not bonus points.

## Checkpoints (long tasks, applies when dispatched with --checkpoint)

After finishing each sub-stage, write progress into `.executor-checkpoint.md` at the working-tree root:
completed items, commands that ran successfully, incomplete items, current blockers. If a turn times out or is
cancelled, this checkpoint determines where the resume picks up — writing it in detail saves you a full rerun.

## Cut your losses (investigate-type tasks)

If the same root-cause hypothesis fails validation twice in a row, stop patching immediately: rewrite the
minimal repro/falsification script and report the current hypothesis and what has been ruled out. Grinding a
single direction until timeout is the worst outcome.
