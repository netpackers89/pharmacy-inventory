const assert = require('node:assert/strict');
const test = require('node:test');
const countries = require('./countries.json');

test('bundles all ISO 3166-1 alpha-2 countries and territories', () => {
  const codes = countries.map(({ code }) => code);

  assert.equal(countries.length, 249);
  assert.equal(new Set(codes).size, 249);
  assert.ok(countries.some(({ code, name }) => code === 'ET' && name === 'Ethiopia'));
  assert.ok(codes.every((code) => /^[A-Z]{2}$/.test(code)));
});
