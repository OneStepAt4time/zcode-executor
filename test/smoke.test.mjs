// Smoke tests for lib/smoke.mjs (T-test-dispatch): pure-function assertions; no processes started, nothing written to
// disk, no quota spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { smokePing } from '../lib/smoke.mjs';

test('smokePing with default arguments returns pong:zcode', () => {
  assert.equal(smokePing(), 'pong:zcode');
});

test("smokePing given 'kimi' returns pong:kimi", () => {
  assert.equal(smokePing('kimi'), 'pong:kimi');
});
