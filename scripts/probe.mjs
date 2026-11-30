// scripts/probe.mjs — thin forwarder (ZCE-4 consolidation compatibility layer): the zero-token probe has been
// folded into the unified verification CLI.
// New usage: node scripts/control-executor.mjs zero-token [--json]
// This script keeps the original line-by-line JSON output semantics (a direct tail call to the core) and can be
// removed after a grace period.
import process from 'node:process';

console.error('probe.mjs has been merged into control-executor (ZCE-4): prefer node scripts/control-executor.mjs zero-token --json. This forwarding layer will be removed eventually.');
const { runZeroTokenProbe } = await import('./control/probe-core.mjs');
process.exitCode = await runZeroTokenProbe();
