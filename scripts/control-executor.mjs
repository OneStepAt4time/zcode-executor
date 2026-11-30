#!/usr/bin/env node
// scripts/control-executor.mjs — unified verification CLI for zcode-executor (ZCE-4).
// Consolidates the verification capabilities of probe.mjs / probe-credentials.mjs / real-send.mjs / real-review.mjs
// into a single entry point (the old scripts remain as thin forwarding shims). Zero runtime dependencies; Node built-ins only.
//
// Subcommands (all support --json and wayfinding errors — every error says what to do next):
//   doctor         self-check of environment and version thresholds (zero token)
//   zero-token     zero-credit protocol path: handshake + create(deferred) + list + close
//   mock-matrix    matrix of six mock scenarios (normal turn / approval pass / approval hold / steer / cancel / credential decryption)
//   orphan-check   scan for leftover processes and temp key directories (--cleanup deletes only provably orphaned temp key directories; processes are always report-only; --dry-run reports only)
//   live-smoke     live smoke test (--confirm-spend required, otherwise refused; --dry-run only prints the scenario)
//   flake-swarm    concurrent-repeat stress subset (--runs N --concurrency C, default 30/4)
import process from 'node:process';
import { parseArgs, emitResult, UsageError } from './control/lib.mjs';

const SUBCOMMANDS = ['doctor', 'zero-token', 'mock-matrix', 'orphan-check', 'live-smoke', 'flake-swarm'];

const USAGE = `Usage: node scripts/control-executor.mjs <subcommand> [flags]
Subcommands: ${SUBCOMMANDS.join(', ')}
Common flags: --json (structured output)
Per-subcommand flags:
  doctor        --json
  zero-token    --json
  mock-matrix   --json
  orphan-check  --json [--cleanup] [--dry-run]
  live-smoke    --json --confirm-spend (required, otherwise refused) [--dry-run] [--timeout seconds]
  flake-swarm   --json [--runs N] [--concurrency C]`;

function parseSubcommandArgs(cmd, rest, spec) {
  const parsed = parseArgs(rest, spec);
  if (parsed.positionals.length > 0) {
    throw new UsageError(
      `${cmd} does not accept positional arguments: ${parsed.positionals.join(' ')}. For boolean switches, write the flag name directly (do not pass true/false)`,
    );
  }
  return parsed.flags;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    process.exitCode = cmd ? 0 : 1;
    return;
  }
  if (!SUBCOMMANDS.includes(cmd)) {
    console.error(`Unknown subcommand ${cmd}. Available: ${SUBCOMMANDS.join(', ')} — check the usage above and rerun`);
    process.exitCode = 1;
    return;
  }
  let result;
  let json = false;
  switch (cmd) {
    case 'doctor': {
      const flags = parseSubcommandArgs(cmd, rest, { booleans: ['json'] });
      json = !!flags.json;
      const { doctor } = await import('./control/doctor.mjs');
      result = await doctor();
      break;
    }
    case 'zero-token': {
      const flags = parseSubcommandArgs(cmd, rest, { booleans: ['json'] });
      json = !!flags.json;
      const { zeroToken } = await import('./control/zero-token.mjs');
      result = await zeroToken();
      break;
    }
    case 'mock-matrix': {
      const flags = parseSubcommandArgs(cmd, rest, { booleans: ['json'] });
      json = !!flags.json;
      const { mockMatrix } = await import('./control/mock-matrix.mjs');
      result = await mockMatrix({ json });
      break;
    }
    case 'orphan-check': {
      const flags = parseSubcommandArgs(cmd, rest, { booleans: ['json', 'cleanup', 'dry-run'] });
      json = !!flags.json;
      const { orphanCheck } = await import('./control/orphan-check.mjs');
      result = await orphanCheck({ cleanup: !!flags.cleanup, dryRun: !!flags['dry-run'] });
      break;
    }
    case 'live-smoke': {
      const flags = parseSubcommandArgs(cmd, rest, { values: ['timeout'], booleans: ['json', 'confirm-spend', 'dry-run'] });
      json = !!flags.json;
      const { liveSmoke } = await import('./control/live-smoke.mjs');
      result = await liveSmoke({
        confirmSpend: !!flags['confirm-spend'],
        dryRun: !!flags['dry-run'],
        timeoutSec: flags.timeout === undefined ? 600 : Number(flags.timeout),
      });
      break;
    }
    case 'flake-swarm': {
      const flags = parseSubcommandArgs(cmd, rest, { values: ['runs', 'concurrency'], booleans: ['json'] });
      json = !!flags.json;
      const { flakeSwarm } = await import('./control/flake-swarm.mjs');
      const runsN = flags.runs === undefined ? 30 : Number(flags.runs);
      const concN = flags.concurrency === undefined ? 4 : Number(flags.concurrency);
      result = await flakeSwarm({ runs: runsN, concurrency: concN });
      break;
    }
    default:
      throw new UsageError(`Subcommand ${cmd} is not implemented`);
  }
  const exitCode = emitResult({ json, result });
  process.exitCode = exitCode;
}

try {
  await main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exitCode = 2;
  } else {
    console.error(`control-executor internal error: ${err?.message ?? err} — run doctor --json first to diagnose the environment; if it keeps reproducing, report it with this error message`);
    process.exitCode = 1;
  }
}
