const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeMedicineStrength } = require('./medicineStrength');

test('normalizes units and preserves decimal and concentration strengths', () => {
  assert.equal(normalizeMedicineStrength('500mg'), '500 mg');
  assert.equal(normalizeMedicineStrength('250mg/5ml'), '250 mg/5 mL');
  assert.equal(normalizeMedicineStrength('0.5 g'), '0.5 g');
  assert.equal(normalizeMedicineStrength('500 μg'), '500 mcg');
  assert.equal(normalizeMedicineStrength('100 iu'), '100 IU');
  assert.equal(normalizeMedicineStrength('10%'), '10%');
});

test('preserves each active ingredient in combination strengths', () => {
  assert.equal(normalizeMedicineStrength('200mg+57mg'), '200 mg + 57 mg');
  assert.equal(normalizeMedicineStrength('400mg + 57mg/5ml'), '400 mg + 57 mg/5 mL');
  assert.equal(normalizeMedicineStrength('5 mg + 10 mg + 20 mg'), '5 mg + 10 mg + 20 mg');
});

test('rejects malformed or unsupported strength text', () => {
  assert.throws(() => normalizeMedicineStrength('not a strength'), /Strength must match/);
  assert.throws(() => normalizeMedicineStrength('500 mg +'), /Strength must match/);
  assert.throws(() => normalizeMedicineStrength(''), /Strength is required/);
});