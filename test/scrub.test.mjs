// Behavior tests for lib/scrub.mjs: key-name replacement and by-value replacement, all pure functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, scrubValues } from '../lib/scrub.mjs';

test('redactSecrets: apiKey/token/secret inside nested objects and arrays are all replaced, case-insensitively', () => {
  const input = {
    apiKey: 'sk-1',
    nested: { TOKEN: 't-1', keep: 'v', list: [{ secret: 's-1' }, 'plain'] },
    ApiKey: 'sk-2',
  };
  const out = redactSecrets(input);
  assert.equal(out.apiKey, '<redacted>');
  assert.equal(out.nested.TOKEN, '<redacted>');
  assert.equal(out.nested.list[0].secret, '<redacted>');
  assert.equal(out.nested.keep, 'v');
  assert.equal(out.nested.list[1], 'plain');
  assert.equal(out.ApiKey, '<redacted>');
});

test('redactSecrets: the original object is not modified; the return value is a deep copy', () => {
  const input = { apiKey: 'sk-1', nested: { secret: 's-1', arr: [{ token: 't-1' }] } };
  const out = redactSecrets(input);
  assert.equal(input.apiKey, 'sk-1');
  assert.equal(input.nested.secret, 's-1');
  assert.equal(input.nested.arr[0].token, 't-1');
  assert.notEqual(out.nested, input.nested);
  assert.notEqual(out.nested.arr, input.nested.arr);
  assert.notEqual(out.nested.arr[0], input.nested.arr[0]);
});

test('redactSecrets: ordinary values pass through untouched (strings, numbers, null)', () => {
  assert.equal(redactSecrets('hello'), 'hello');
  assert.equal(redactSecrets(42), 42);
  assert.equal(redactSecrets(null), null);
});

test('scrubValues: secret values appearing in text are replaced with <redacted>', () => {
  const secrets = ['sk-live-1', 'sk-live-2'];
  assert.equal(scrubValues('connect with sk-live-1 please', secrets), 'connect with <redacted> please');
  assert.equal(scrubValues('a sk-live-1 and sk-live-2', secrets), 'a <redacted> and <redacted>');
  assert.equal(scrubValues('nothing here', secrets), 'nothing here');
  // Regex metacharacters are treated as literals (the sample is 8+ chars, past the length gate)
  assert.equal(scrubValues('key key.*(123', ['key.*(123']), 'key <redacted>');
  // Empty strings and empty lists leave the text alone
  assert.equal(scrubValues('same', []), 'same');
  assert.equal(scrubValues('same', ['']), 'same');
});

test('scrubValues: secrets shorter than 8 characters are ignored and do not mangle normal output', () => {
  // T0.3b re-check C: a tiny secret like 'x' would replace every x
  assert.equal(scrubValues('example text', ['x']), 'example text');
  assert.equal(scrubValues('abc has abc', ['abc']), 'abc has abc');
  assert.equal(scrubValues('7chars! ok', ['7chars!']), '7chars! ok'); // exactly 7 characters, ignored
  assert.equal(scrubValues('8chars12 ok', ['8chars12']), '<redacted> ok'); // exactly 8 characters, replaced
});
