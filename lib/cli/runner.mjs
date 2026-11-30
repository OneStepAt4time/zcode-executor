// lib/cli/runner.mjs — the _runner internal subcommand (shell layer): the detached runner's entry.
// Where stdout/stderr go is decided by the parent process (redirected to runs/<id>/runner.log).
// Does not import the protocol layer: the runner's life is in lib/run.
import path from 'node:path';
import process from 'node:process';
import { ExecutorError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { runSession } from '../run.mjs';

export async function run(argv) {
  const id = argv[0];
  if (!id) throw new ExecutorError('_runner is missing the session id', 1);
  const config = loadConfig();
  try {
    await runSession({ home: config.home, config, sessionId: path.basename(id) });
  } catch (err) {
    // A runner error must exit: runSession has already written state exited and removed the lock;
    // this closes down the process — otherwise leftover handles keep the process alive and
    // send --wait would wait forever on a living pid
    console.error(`_runner: ${err?.message ?? err}`);
    process.exit(err instanceof ExecutorError ? err.exitCode ?? 1 : 1);
  }
}
