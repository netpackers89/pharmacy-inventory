const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeIsoDate } = require('./date');

test('accepts valid ISO dates without local timezone conversion', () => {
  assert.equal(normalizeIsoDate('2029-03-07'), '2029-03-07');
  assert.equal(normalizeIsoDate('2029-03-07T00:00:00.000Z'), '2029-03-07');
});

test('normalizes common slash-formatted dates from date inputs', () => {
  assert.equal(normalizeIsoDate('02/15/2027'), '2027-02-15');
  assert.equal(normalizeIsoDate('15/02/2027'), '2027-02-15');
});

test('rejects invalid dates and non-ISO formats', () => {
  assert.equal(normalizeIsoDate('2029-02-29'), null);
  assert.equal(normalizeIsoDate('2029-13-07'), null);
  assert.equal(normalizeIsoDate('02/30/2027'), null);
});
