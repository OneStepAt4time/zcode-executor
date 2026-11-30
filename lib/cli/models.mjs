// lib/cli/models.mjs — the models subcommand (shell layer): lay out the model list grouped by provider.
// Does not import the protocol layer; the model list goes through lib/models's resolveModels, and
// since 3.12 it is computed locally from config.json without a handshake
// (the handshake belongs to doctor), so this command starts no child processes at all.
import { loadConfig } from '../config.mjs';
import { resolveModels } from '../models.mjs';
import { assignTiers } from '../tiers.mjs';
import { parseFlags, sayConfigWarnings } from './common.mjs';

export async function run(argv) {
  const { json } = parseFlags(argv, { boolean: ['--json'] });
  const config = loadConfig();
  sayConfigWarnings('models', config);
  const resolved = await resolveModels({ config, handshake: false });
  for (const w of resolved.warnings) console.error(`models: warning: ${w}`);
  if (resolved.available.length === 0) console.error('models: the provider selected from config.json has no models');

  // Group by providerId, keeping config.json's appearance order; tier assignment only looks at this provider's entries
  const groups = [];
  for (const m of resolved.all) {
    const providerId = m?.ref?.providerId;
    let group = groups.find((g) => g.providerId === providerId);
    if (!group) groups.push((group = { providerId, models: [] }));
    group.models.push(m);
  }
  const providers = groups.map((g) => {
    const { all } = assignTiers(g.models, { tiers: config.tiers });
    return {
      providerId: g.providerId,
      selected: g.providerId === resolved.provider.providerId,
      models: all.map((m) => ({
        providerId: m.ref.providerId,
        modelId: m.ref.modelId,
        label: m.label ?? m.ref.modelId,
        thoughtLevels: (m.reasoning?.levels ?? []).map((l) => l?.value ?? l),
        disabledReason: m.disabledReason ?? null,
        tier: m.tier,
      })),
    };
  });

  if (json) {
    console.log(JSON.stringify({ selectedProvider: resolved.provider.providerId, providers }));
    return;
  }
  for (const p of providers) {
    console.log(`${p.providerId}${p.selected ? ' ✓' : ''}`);
    for (const m of p.models) {
      const bits = [
        m.tier ? `★${m.tier}` : '·',
        m.modelId,
        m.label === m.modelId ? null : m.label,
        m.thoughtLevels.length > 0 ? `thinking levels: ${m.thoughtLevels.join('/')}` : null,
        m.disabledReason ? `disabled: ${m.disabledReason}` : null,
      ].filter(Boolean);
      console.log(`  ${bits.join('  ')}`);
    }
  }
}
