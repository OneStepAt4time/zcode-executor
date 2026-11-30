// scripts/probe-credentials.mjs — thin forwarder (ZCE-4 consolidation compatibility layer): the implementation has
// moved to scripts/control/probe-credentials-core.mjs.
// The unified entry is control-executor doctor --json; this script remains usable (read-only, never prints key plaintext).
import process from 'node:process';
import { formatProbeCredentialsHuman, probeCredentials } from './control/probe-credentials-core.mjs';

console.error('probe-credentials.mjs has been merged into control-executor (ZCE-4): prefer node scripts/control-executor.mjs doctor --json. This forwarding layer will be removed eventually.');

const json = process.argv.includes('--json');
const result = probeCredentials();
if (json) {
  console.log(JSON.stringify(result));
} else {
  console.log(formatProbeCredentialsHuman(result));
}
process.exitCode = result.ok ? 0 : 1;
