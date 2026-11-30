// scripts/real-review.mjs — thin forwarder (ZCE-4 R1 consolidation compatibility layer): the implementation has
// been extracted to scripts/control/real-review-core.mjs.
// Arguments, output, and exit codes are identical to the original implementation (one-way import, no cycles); the
// unified entry is control-executor.
import process from 'node:process';

console.error('real-review.mjs has been merged into control-executor (implementation moved to scripts/control/real-review-core.mjs): prefer node scripts/control-executor.mjs. This forwarding layer will be removed eventually.');
await import('./control/real-review-core.mjs');
