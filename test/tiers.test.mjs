// Behavior tests for lib/tiers.mjs: automatic tier assignment and thought-level validation
// (SPEC "workflow layer", PRD section 5).
// Pure functions get fixed inputs and their outputs are asserted directly; the protocol layer is not
// touched and no files are read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorError } from '../lib/errors.mjs';
import { assignTiers, reasoningLevelFor, thoughtLevelFor } from '../lib/tiers.mjs';

// Build an entry shaped like settings.model.available (the same shape the registry's provider.models derives locally)
const M = (modelId, { label, disabledReason, levels } = {}) => {
  const m = { ref: { providerId: 'p', modelId } };
  if (label !== undefined) m.label = label;
  if (disabledReason !== undefined) m.disabledReason = disabledReason;
  if (levels !== undefined) m.reasoning = { enabled: true, levels: levels.map((v) => ({ value: v, label: v })) };
  return m;
};

test('assignTiers: an id or label containing flash/lite/mini/air (case-insensitive) goes to fast, everything else to strong', () => {
  const models = [
    M('GLM-5.3'),
    M('GLM-5.3-Flash'),
    M('glm-4-lite'),
    M('something', { label: 'Mini Model' }),
    M('GLM-4.6-Air'),
  ];
  const { fast, strong, all } = assignTiers(models);
  assert.equal(fast.ref.modelId, 'GLM-5.3-Flash'); // within a tier 5.3 > 4.6 > 4; the largest version number wins
  assert.equal(strong.ref.modelId, 'GLM-5.3');
  assert.deepEqual(
    all.map((m) => m.tier),
    ['strong', 'fast', 'fast', 'fast', 'fast'],
  );
});

test('assignTiers: several models in the same tier pick the largest version number; unparseable counts as 0', () => {
  const { fast } = assignTiers([M('legacy-flash'), M('GLM-1.0-Flash')]);
  assert.equal(fast.ref.modelId, 'GLM-1.0-Flash'); // legacy has no parseable version, counts as 0, loses to 1.0
  const { strong } = assignTiers([M('GLM-4.6'), M('GLM-4.11')]);
  assert.equal(strong.ref.modelId, 'GLM-4.11'); // numeric comparison, 11 > 6 (not string order)
});

test('assignTiers: entries with a disabledReason are skipped and the tier stays null', () => {
  const { fast, strong, all } = assignTiers([
    M('GLM-5.3-Flash', { disabledReason: 'deprecated' }),
    M('GLM-5.3'),
  ]);
  assert.equal(fast, null);
  assert.equal(strong.ref.modelId, 'GLM-5.3');
  const flashEntry = all.find((m) => m.ref.modelId === 'GLM-5.3-Flash');
  assert.equal(flashEntry.tier, null); // the disabled model appears in all but holds no tier
});

test('assignTiers: a config override does not yield, and both tiers may point at the same model (review T2.1b item 1)', () => {
  const models = [M('GLM-5.3'), M('GLM-5.3-Flash'), M('GLM-4.6')];
  const { fast, strong } = assignTiers(models, { tiers: { fast: 'GLM-5.3' } });
  assert.equal(fast.ref.modelId, 'GLM-5.3');
  assert.equal(strong.ref.modelId, 'GLM-5.3'); // no yielding: strong's automatic result is still GLM-5.3; both tiers on one model is allowed
  const both = assignTiers(models, { tiers: { fast: 'GLM-4.6', strong: 'GLM-5.3-Flash' } });
  assert.equal(both.fast.ref.modelId, 'GLM-4.6');
  assert.equal(both.strong.ref.modelId, 'GLM-5.3-Flash');
  // the config names a nonexistent modelId: no override, the automatic result stands
  const untouched = assignTiers(models, { tiers: { fast: 'no-such-model' } });
  assert.equal(untouched.fast.ref.modelId, 'GLM-5.3-Flash');
});

test('assignTiers: the local-machine shape — with two models under one provider, configuring fast as the flagship leaves neither tier empty', () => {
  // the motivation of review T2.1b item 1: yielding would turn the other tier null; pin that it never happens
  const { fast, strong } = assignTiers([M('GLM-5.3'), M('GLM-5.3-Flash')], { tiers: { fast: 'GLM-5.3' } });
  assert.equal(fast.ref.modelId, 'GLM-5.3');
  assert.equal(strong.ref.modelId, 'GLM-5.3');
});

test('assignTiers: with only one tier filled, the other tier is null', () => {
  const { fast, strong } = assignTiers([M('GLM-5.3-Flash')]);
  assert.equal(fast.ref.modelId, 'GLM-5.3-Flash');
  assert.equal(strong, null);
});

test('thoughtLevelFor: if the levels contain wanted, return it; otherwise return undefined', () => {
  const glm = M('GLM-5.3', { levels: ['low', 'high', 'max'] });
  assert.equal(thoughtLevelFor(glm), 'high'); // the default wanted is high
  assert.equal(thoughtLevelFor(glm, 'low'), 'low');
  assert.equal(thoughtLevelFor(glm, 'max'), 'max');
  const flash = M('GLM-5.3-Flash'); // no reasoning field
  assert.equal(thoughtLevelFor(flash), undefined);
  assert.equal(thoughtLevelFor(M('x', { levels: ['low'] }), 'high'), undefined); // high is not among the levels
});

test('thoughtLevelFor: explicit but invalid → ExecutorError(2) with the levels listed (review T2.1b item 4)', () => {
  const glm = M('GLM-5.3', { levels: ['low', 'high', 'max'] });
  assert.equal(thoughtLevelFor(glm, 'high', { explicit: true }), 'high'); // explicit and valid returns as usual
  assert.throws(() => thoughtLevelFor(glm, 'ultra', { explicit: true }), (err) => {
    assert.ok(err instanceof ExecutorError);
    assert.equal(err.exitCode, 2);
    assert.match(err.message, /ultra/);
    assert.match(err.message, /low, high, max/); // the valid levels are listed
    return true;
  });
  const flash = M('GLM-5.3-Flash'); // the model has no levels at all
  assert.throws(() => thoughtLevelFor(flash, 'high', { explicit: true }), (err) => err?.exitCode === 2);
});

test('reasoningLevelFor: a registry thoughtLevel wins; null falls back to the model defaultLevel; failing that, high (since 3.12 create always carries it)', () => {
  const glm = { modelId: 'GLM-5.3', reasoning: { levels: [{ value: 'low' }, { value: 'max' }], defaultLevel: 'max' } };
  assert.equal(reasoningLevelFor('low', glm), 'low'); // a registry value is used as is
  assert.equal(reasoningLevelFor(null, glm), 'max'); // new stored null: fall back to the model default level
  assert.equal(reasoningLevelFor(undefined, { modelId: 'GLM-5.3-Flash' }), 'high'); // the model has no reasoning: fall back to high
  assert.equal(reasoningLevelFor(null, undefined), 'high'); // not even a model found: no throw, let create reject on its own
});
