// lib/cli/quota.mjs — the quota subcommand (shell layer, SPEC-offpeak G): today's off-peak take
// situation, at zero quota.
// The data gathering is offPeakQuota in lib/offpeak-send.mjs; this file only lays out one line and
// decides the exit code: changed → 1, everything else 0
// (this is information for the dispatcher; a used-up quota is not an error). No app-server is
// started and no ticket is taken.
import { resolveHome } from '../config.mjs';
import { offPeakQuota } from '../offpeak-send.mjs';
import { formatLocalTime } from '../offpeak.mjs';
import { parseFlags } from './common.mjs';

const STATE_TEXT = { unavailable: 'temporarily unavailable', 'not-applicable': 'not applicable', changed: 'API changed' };

function serverText(q) {
  if (q.state !== 'ok') return `${STATE_TEXT[q.state]} (${q.reason})`;
  if (q.canTakeNumber) return 'a ticket can be taken right now';
  return q.nextTakeAt ? `today's quota is used up, the next take is possible after ${formatLocalTime(Date.parse(q.nextTakeAt))}` : 'no take right now';
}

export async function run(argv) {
  const { json } = parseFlags(argv, { boolean: ['--json'] });
  const q = await offPeakQuota({ home: resolveHome(), warn: (line) => console.error(`quota: ${line}`) });
  if (json) console.log(JSON.stringify(q));
  else console.log(`quota: off-peak takes by this tool today: ${q.usedToday} (about ${q.estimatedDailyLimit} per day; takes made in the App do not count); server: ${serverText(q)}`);
  if (q.state === 'changed') process.exitCode = 1;
}
