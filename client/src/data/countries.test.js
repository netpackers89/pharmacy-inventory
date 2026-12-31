import assert from 'node:assert/strict';
import test from 'node:test';
import { COUNTRIES } from './countries.js';

test('bundles every ISO 3166-1 alpha-2 country and territory once', () => {
  const codes = COUNTRIES.map(([code]) => code);

  assert.equal(COUNTRIES.length, 249);
  assert.equal(new Set(codes).size, 249);
  assert.ok(COUNTRIES.some(([code, name]) => code === 'ET' && name === 'Ethiopia'));
});
