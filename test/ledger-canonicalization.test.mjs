import assert from 'node:assert/strict';
import test from 'node:test';
import { stableStringify } from '../dist/index.js';

test('ledger canonical JSON orders nested keys by UTF-16 code unit', () => {
  const input = { 'é': true, z: { a: 2, A: 1 }, a: 3, Z: 4, 'e\u0301': false };
  assert.equal(stableStringify(input), '{"Z":4,"a":3,"é":false,"z":{"A":1,"a":2},"é":true}');
});
