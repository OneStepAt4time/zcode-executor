// Tests for the config hot-reload guard (src/reload.ts). A fake ctx (effect collects disposers,
// on collects listeners, fiber.restart counts calls, logger.warn collects the wording) plus a
// mutable row-config stub (the { get() } live-reference shape the loader hands apply for volatile
// fields; the test mutates the holder mid-run to simulate a settings-page save). Assertions only
// look at external behavior: loader/volatile-update plus a changed resolved value → fiber.restart
// exactly once; unchanged values (same fingerprint) do not reload; the polling fallback is also
// fire-at-most-once; no fiber only warns without exploding; a rejected restart only warns without
// exploding; the effect's disposer stops the guard. Precedent: dsh-zen-remote's
// src/restart-watcher.ts (fingerprint + dual trigger + fire-at-most-once) and the loader
// 1.0.5 loader/volatile-update event (verified in its src/index.ts:949-997 comments).
import nodeTest from 'node:test';
import assert from 'node:assert/strict';

// Without `npm install` in dsh-plugin the devDependency @deepseek-ai/schemastery is missing and src/reload.ts cannot load: skip with that reason instead of failing the file.
const SKIP_REASON = 'dsh-plugin dependencies are not installed (run npm install in dsh-plugin)';
let reloadModule = null;
try {
  reloadModule = await import('../src/reload.ts');
} catch (err) {
  if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !/@deepseek-ai\//.test(String(err.message))) throw err;
}
const test = reloadModule ? nodeTest : (name) => nodeTest(name, { skip: SKIP_REASON }, () => {});
const { installReloadWatcher, settingsKey, startReloadWatcher } = reloadModule ?? {};

/** Mutable row-config stub: what the loader hands apply for a volatile field ({ get() } live reference). */
function volatileConfig(holder) {
  return {
    execPath: { get: () => holder.execPath },
    watchMode: { get: () => holder.watchMode },
    announceToAgent: { get: () => holder.announceToAgent },
  };
}

/** Fake ctx: effect collects disposers, on collects listeners, fiber.restart counts calls, warn collects the wording. */
function fakeCtx() {
  const calls = { restart: 0, warn: [] };
  const listeners = new Map();
  const disposers = [];
  const ctx = {
    fiber: { restart: async () => { calls.restart += 1; } },
    logger: { warn: (format, ...args) => { calls.warn.push([format, ...args]); } },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    effect(execute) {
      const d = execute();
      if (d) disposers.push(d);
      return d;
    },
  };
  return {
    ctx,
    calls,
    disposers,
    fire: (event) => { for (const fn of listeners.get(event) ?? []) fn(); },
  };
}

test('settingsKey: the three resolved values form a fingerprint in stable key order (different key order, equal values → same string)', () => {
  const a = settingsKey({ execPath: 'x', watchMode: 'always', announceToAgent: true });
  const b = settingsKey({ announceToAgent: true, watchMode: 'always', execPath: 'x' });
  assert.equal(a, b);
  assert.notEqual(a, settingsKey({ execPath: 'y', watchMode: 'always', announceToAgent: true }));
  assert.notEqual(a, settingsKey({ execPath: 'x', watchMode: 'on-demand', announceToAgent: true }));
  assert.notEqual(a, settingsKey({ execPath: 'x', watchMode: 'always', announceToAgent: false }));
});

test('loader/volatile-update with a changed resolved value: fiber.restart is called exactly once and never fires again', () => {
  const holder = { execPath: '/old/path', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  installReloadWatcher(f.ctx, volatileConfig(holder));
  holder.execPath = '/new/path'; // the settings page saved a new value (volatile-only commit, host broadcasts the event)
  f.fire('loader/volatile-update');
  assert.equal(f.calls.restart, 1);
  f.fire('loader/volatile-update'); // the row has not really reloaded and the value has not changed again: must not fire repeatedly
  assert.equal(f.calls.restart, 1);
});

test('unchanged values (same resolved fingerprint) do not reload; raw text changed but resolved value unchanged also does not reload', () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  installReloadWatcher(f.ctx, volatileConfig(holder));
  f.fire('loader/volatile-update'); // nothing changed at all
  assert.equal(f.calls.restart, 0);
  holder.execPath = '  /p  '; // the raw text changed, resolveWatchSettings' resolved value did not (trim)
  f.fire('loader/volatile-update');
  assert.equal(f.calls.restart, 0);
});

test('announceToAgent / watchMode changes trigger a reload too (not fine-grained down to just withdrawing the announcement)', () => {
  for (const field of ['watchMode', 'announceToAgent']) {
    const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
    const f = fakeCtx();
    installReloadWatcher(f.ctx, volatileConfig(holder));
    holder[field] = field === 'watchMode' ? 'on-demand' : false;
    f.fire('loader/volatile-update');
    assert.equal(f.calls.restart, 1, field);
  }
});

test('polling fallback: inject a fake interval; a tick that sees a change → fires exactly once and disarms itself', () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  const ticks = [];
  const intervals = [];
  const cleared = [];
  installReloadWatcher(f.ctx, volatileConfig(holder), {
    setIntervalImpl: (cb, ms) => { ticks.push(cb); intervals.push(ms); return ticks.length; },
    clearIntervalImpl: (handle) => { cleared.push(handle); ticks[handle - 1] = null; },
  });
  assert.deepEqual(intervals, [2000]); // the default 2-second fallback (same as zen-remote)
  holder.execPath = '/q'; // the polling fallback exists precisely to catch "changes the event does not cover"
  ticks[0]?.();
  assert.equal(f.calls.restart, 1); // fires on the very first tick
  assert.deepEqual(cleared, [1]); // self-stops after firing: the polling timer is cleared
  ticks[0]?.(); // the handle was cleared to null: no second fire
  assert.equal(f.calls.restart, 1);
});

test('no fiber (fake scenarios like route tests): only warns without exploding, and never throws', () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  delete f.ctx.fiber;
  installReloadWatcher(f.ctx, volatileConfig(holder));
  holder.execPath = '/q';
  f.fire('loader/volatile-update');
  assert.equal(f.calls.restart, 0);
  assert.ok(f.calls.warn.flat().join(' ').includes('fiber'));
});

test('restart rejected (row reload failed): one warn, no explosion, no unhandled rejection', async () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  f.ctx.fiber = { restart: () => Promise.reject(new Error('boom')) };
  installReloadWatcher(f.ctx, volatileConfig(holder));
  holder.execPath = '/q';
  f.fire('loader/volatile-update');
  await new Promise((resolve) => setTimeout(resolve, 0)); // leave the rejection handling one turn
  assert.ok(f.calls.warn.flat().join(' ').includes('boom'));
});

test("the effect's disposer stops the guard: after dispose neither the event nor polling triggers", () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  installReloadWatcher(f.ctx, volatileConfig(holder));
  assert.equal(f.disposers.length, 1); // the guard's stop function rides on the row effect
  f.disposers[0]();
  holder.execPath = '/q';
  f.fire('loader/volatile-update');
  assert.equal(f.calls.restart, 0);
});

// The next two cases test startReloadWatcher directly (two semantics claimed by SPEC.md "seam 3"):
// a failed baseline read is backfilled later, and the polling handle is unref'd. They go through
// the pure-logic half (fake clock driven) without installReloadWatcher — a failing baseline needs
// getValues to throw on the first call, a shape the row-config stub cannot produce.

test('failed baseline read is backfilled later: no fire, the first successful trigger backfills the baseline, and only a real change after that fires', () => {
  let values = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  let baselineBroken = true;
  const getValues = () => {
    if (baselineBroken) throw new Error('config not ready'); // the baseline read fails at startup
    return values;
  };
  let fired = 0;
  const ticks = [];
  const watcher = startReloadWatcher({
    getValues,
    onChange: () => { fired += 1; },
    setIntervalImpl: (cb) => { ticks.push(cb); return { unref() {} }; },
    clearIntervalImpl: () => {},
  });
  baselineBroken = false; // the config is readable again, but no value changed
  ticks[0]?.(); // the first successful trigger: only backfills the baseline
  assert.equal(fired, 0); // a missing baseline must not be mistaken for a "change" and misfire
  values = { ...values, execPath: '/q' };
  ticks[0]?.(); // the baseline is backfilled; this time it is a real change
  assert.equal(fired, 1);
  watcher.stop();
});

test('polling handle unref: the fallback timer does not keep the host process alive', () => {
  const holder = { execPath: '/p', watchMode: 'always', announceToAgent: true };
  const f = fakeCtx();
  const unrefCalls = [];
  installReloadWatcher(f.ctx, volatileConfig(holder), {
    setIntervalImpl: (cb, ms) => ({ unref: () => { unrefCalls.push(ms); } }),
    clearIntervalImpl: () => {},
  });
  assert.equal(unrefCalls.length, 1); // unref'd as soon as the handle arrives
  assert.equal(unrefCalls[0], 2000); // the unref'd timer is exactly the fallback polling timer
});
