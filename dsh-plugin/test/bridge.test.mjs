// Tests for src/bridge.ts (the PB-6 plugin bridge declaration): a fake ctx collects the
// inject/effect calls and assertions only look at external behavior — what declaration was
// registered, whether the dispose went into the effect, and whether service absence / wrong shape
// / rejected declaration degrade without exploding. The protocol authority lives in the zen-remote
// repo (its tests fully cover normalizeDeclaration); this file only guards our side: what we hand
// over is correctly shaped, and failure does not hurt the plugin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bridgeDeclaration, PACKAGE_VERSION, registerBridgeDeclaration } from '../src/bridge.ts';
import { REPO_ROUTE, SNAPSHOT_ROUTE, STREAM_ROUTE } from '../src/routes.ts';

/** Fake zenRemote service: records the declarations received, with a countable dispose. */
function fakeZenRemote({ throwOnBridge } = {}) {
  const declarations = [];
  let disposes = 0;
  return {
    service: {
      bridge(decl) {
        if (throwOnBridge) throw new Error('invalid bridge declaration, routes[0].path: must start with "/"');
        declarations.push(decl);
        return () => {
          disposes += 1;
        };
      },
    },
    declarations,
    disposed: () => disposes,
  };
}

/**
 * Fake plugin row ctx: inject(['zenRemote'], fn) runs the callback only when the service exists
 * (cordis optional-service semantics: without zen-remote the callback never fires). effect
 * collects the registered disposers.
 */
function fakeCtx({ hasService, service } = {}) {
  const effects = [];
  const injectCalls = [];
  const ctx = {
    inject(services, fn) {
      injectCalls.push([...services]);
      if (!hasService) return; // cordis semantics: service absent, the callback does not even run
      fn({
        zenRemote: service,
        effect(dispose, name) {
          effects.push({ name, dispose: dispose() });
          return {};
        },
      });
    },
  };
  return { ctx, effects, injectCalls };
}

test('declaration contents: three routes, stream/snapshot are server-scoped (stream flagged), repo is session-scoped', () => {
  const decl = bridgeDeclaration('9.9.9');
  assert.equal(decl.plugin, 'dsh-zcode-executor');
  assert.equal(decl.version, '9.9.9');
  assert.deepEqual(decl.routes, [
    { path: STREAM_ROUTE, scope: 'server', stream: true },
    { path: SNAPSHOT_ROUTE, scope: 'server' },
    { path: REPO_ROUTE, scope: 'session' },
  ]);
});

test('version comes from the package-root package.json (the npm package ships only dsh-plugin/lib, so hop two levels up): PACKAGE_VERSION matches the package root and the declaration defaults to it', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(PACKAGE_VERSION, pkg.version);
  assert.equal(bridgeDeclaration().version, pkg.version);
});

test('registration: inject waits for the zenRemote service, bridge receives the declaration, the dispose goes into the effect and is withdrawn with the fiber', () => {
  const zen = fakeZenRemote();
  const { ctx, effects, injectCalls } = fakeCtx({ hasService: true, service: zen.service });
  const logger = { info: () => {}, warn: () => {} };
  registerBridgeDeclaration(ctx, logger);
  assert.deepEqual(injectCalls, [['zenRemote']]);
  assert.equal(zen.declarations.length, 1);
  assert.equal(zen.declarations[0].plugin, 'dsh-zcode-executor');
  assert.equal(effects.length, 1);
  assert.match(effects[0].name, /zenRemote bridge declaration/);
  effects[0].dispose(); // running the effect disposer = undoing the registration
  assert.equal(zen.disposed(), 1);
});

test('zen-remote not installed: the inject callback never fires and the registration call has no side effects at all', () => {
  const { ctx, effects, injectCalls } = fakeCtx({ hasService: false });
  registerBridgeDeclaration(ctx, undefined); // no logger either (the barest host shape)
  assert.deepEqual(injectCalls, [['zenRemote']]);
  assert.deepEqual(effects, []);
});

test('zenRemote service exists but has no bridge method (zen-remote too old): warn and degrade, no explosion', () => {
  const warns = [];
  const { ctx, effects } = fakeCtx({ hasService: true, service: {} });
  registerBridgeDeclaration(ctx, { warn: (fmt, ...args) => warns.push(`${fmt} ${args.join(' ')}`) });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /bridge method/);
  assert.deepEqual(effects, []);
});

test('declaration rejected (bridge throws): warn and degrade, the plugin row is unaffected', () => {
  const warns = [];
  const zen = fakeZenRemote({ throwOnBridge: true });
  const { ctx, effects } = fakeCtx({ hasService: true, service: zen.service });
  registerBridgeDeclaration(ctx, { warn: (fmt, ...args) => warns.push(`${fmt} ${args.join(' ')}`) });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /rejected/);
  assert.deepEqual(effects, []); // no effect attached: no registration ever succeeded
});
