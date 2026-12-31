const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizePackaging,
  baseUnitsFor,
  validatePackagingInput,
  validateMedicineSetupCompatibility,
  validateVerifiedPackaging,
  isCountableMedicine,
  requiresSealedPackage,
  validateAdministrationRoute,
} = require('./packaging');

test('accepts routes compatible with the dosage form and rejects mismatches', () => {
  assert.equal(validateAdministrationRoute('Capsule', 'PO'), true);
  assert.equal(validateAdministrationRoute('Cream', 'TOP'), true);
  assert.equal(validateAdministrationRoute('Eye drops', 'OU'), true);
  assert.equal(validateAdministrationRoute('Suppository', 'PV'), true);
  assert.equal(validateAdministrationRoute('Injection', 'SC'), true);
  assert.throws(() => validateAdministrationRoute('Eye drops', 'PO'), /not compatible/i);
  assert.throws(() => validateAdministrationRoute('Injection', 'PO'), /not compatible/i);
  assert.throws(() => validateAdministrationRoute('Capsule', 'UNKNOWN'), /not supported/i);
});

test('saved medicine package factors work without a separate verification flag', () => {
  const result = normalizePackaging({
    base_unit: 'CAPSULE',
    units_per_strip: 10,
    allow_open_package: true,
    packaging_verified: false,
  });
  assert.equal(result.factors.STRIP, 10);
  assert.equal(result.allow_open_package, true);
  assert.equal(baseUnitsFor(result, 'SINGLE_DOSE'), 1);
  assert.equal(baseUnitsFor(result, 'STRIP'), 10);
});

test('verified batch strip conversion is used when medicine packaging is missing', () => {
  const packaging = normalizePackaging({
    base_unit: 'TABLET',
    packaging_verified: false,
    batch_packaging_verified: true,
    packaging_unit: 'STRIP',
    units_per_package: 10,
  });

  assert.equal(baseUnitsFor(packaging, 'SINGLE_DOSE'), 1);
  assert.equal(baseUnitsFor(packaging, 'STRIP'), 10);
});

test('saved batch strip conversion is used without a separate verification flag', () => {
  const packaging = normalizePackaging({
    base_unit: 'TABLET',
    packaging_verified: false,
    batch_packaging_verified: false,
    packaging_unit: 'STRIP',
    units_per_package: 10,
  });

  assert.equal(baseUnitsFor(packaging, 'SINGLE_DOSE'), 1);
  assert.equal(baseUnitsFor(packaging, 'STRIP'), 10);
});

test('explicit inventory units take precedence over a conflicting dosage-form label at checkout', () => {
  const sealedPackaging = {
    allow_open_package: false,
    packaging_verified: true,
    factors: { STRIP: 10 },
  };
  assert.equal(isCountableMedicine({ base_unit: 'BOTTLE', dosage_form: 'Tablet' }), false);
  assert.equal(requiresSealedPackage(
    { base_unit: 'BOTTLE', dosage_form: 'Tablet' },
    'SINGLE_DOSE',
    sealedPackaging,
  ), false);
  assert.equal(requiresSealedPackage(
    { base_unit: 'TABLET', dosage_form: 'Tablet' },
    'SINGLE_DOSE',
    sealedPackaging,
  ), true);
  assert.equal(requiresSealedPackage(
    { base_unit: 'TABLET', dosage_form: 'Tablet' },
    'STRIP',
    sealedPackaging,
  ), false);
  assert.equal(isCountableMedicine({ dosage_form: 'Capsule', base_unit: 'UNIT' }), true);
  assert.equal(requiresSealedPackage(
    { base_unit: 'TABLET', dosage_form: 'Tablet' },
    'SINGLE_DOSE',
    { allow_open_package: false, packaging_verified: false, factors: { STRIP: null } },
  ), false);
  assert.equal(requiresSealedPackage(
    { base_unit: 'TABLET', dosage_form: 'Tablet' },
    'SINGLE_DOSE',
    { allow_open_package: false, packaging_verified: true, factors: { STRIP: null } },
  ), false);
});

test('verified package factors require explicit partial-opening permission', () => {
  const result = normalizePackaging({
    base_unit: 'CAPSULE',
    units_per_strip: 10,
    strips_per_inner_box: 10,
    inner_boxes_per_outer_box: 10,
    allow_open_package: true,
    packaging_verified: true,
  });

  assert.equal(result.factors.STRIP, 10);
  assert.equal(result.factors.INNER_BOX, undefined);
  assert.equal(result.factors.OUTER_BOX, undefined);
  assert.deepEqual(result.selling_units, ['SINGLE_DOSE', 'STRIP']);
  assert.equal(result.allow_open_package, true);
});

test('verified liquid setup needs capacity and adult regimen; topical package weight is optional', () => {
  assert.throws(
    () => validateVerifiedPackaging({ dosage_form: 'Oral suspension', base_unit: 'BOTTLE' }),
    /bottle capacity/i,
  );
  assert.throws(
    () => validateVerifiedPackaging({ dosage_form: 'Syrup', base_unit: 'BOTTLE', bottle_size_ml: 100 }),
    /adult dose/i,
  );
  assert.equal(validateVerifiedPackaging({
    dosage_form: 'Syrup',
    base_unit: 'BOTTLE',
    bottle_size_ml: 100,
    dispense_dose: 5,
    dispense_frequency: 'TID',
    dispense_duration_days: 5,
  }), true);
  assert.equal(validateVerifiedPackaging({ dosage_form: 'Cream', base_unit: 'TUBE', tube_capacity_g: 15 }), true);
  assert.equal(validateVerifiedPackaging({ dosage_form: 'Ointment', base_unit: 'JAR' }), true);
});

test('allows fractional mL doses and requires whole-day durations', () => {
  assert.deepEqual(validatePackagingInput({
    dispense_dose: 0.5,
    dispense_duration_days: 3,
    dispense_frequency: 'BID',
  }), {
    dispense_dose: 0.5,
    dispense_duration_days: 3,
    dispense_frequency: 'BID',
  });
  assert.throws(() => validatePackagingInput({ dispense_duration_days: 1.5 }), /whole number/i);
});

test('verified package sizes are dosage-form compatible and device capacities are whole numbers', () => {
  assert.throws(
    () => validateMedicineSetupCompatibility({
      dosage_form: 'Tablet',
      base_unit: 'CAPSULE',
    }),
    /does not match dosage form/i,
  );
  assert.throws(
    () => validateMedicineSetupCompatibility({
      dosage_form: 'Syrup',
      base_unit: 'BOTTLE',
      units_per_strip: 10,
    }),
    /only valid for countable dosage forms/i,
  );
  assert.throws(
    () => validateVerifiedPackaging({
      dosage_form: 'Inhaler',
      base_unit: 'UNIT',
      puff_capacity: 200.5,
    }),
    /whole-number puff capacity/i,
  );
  assert.equal(validateVerifiedPackaging({
    dosage_form: 'Inhaler',
    base_unit: 'UNIT',
    puff_capacity: 200,
  }), true);
});

test('injection presentations preserve vial and ampoule stock base units', () => {
  assert.equal(validateVerifiedPackaging({
    dosage_form: 'Vial',
    base_unit: 'VIAL',
  }), true);
  assert.equal(validateVerifiedPackaging({
    dosage_form: 'Ampoule',
    base_unit: 'AMPOULE',
  }), true);
});

test('lotion products default to bottles while existing topical units remain compatible', () => {
  const { baseUnitFromDosageForm } = require('./packaging');
  assert.equal(baseUnitFromDosageForm('Lotion'), 'BOTTLE');
  assert.doesNotThrow(() => validateMedicineSetupCompatibility({ dosage_form: 'Lotion', base_unit: 'BOTTLE' }));
  assert.doesNotThrow(() => validateMedicineSetupCompatibility({ dosage_form: 'Lotion', base_unit: 'TUBE' }));
});

test('tablet, capsule, powder, and suppository package factors are exact positive integers', () => {
  for (const [dosage_form, base_unit] of [
    ['Tablet', 'TABLET'],
    ['Capsule', 'CAPSULE'],
    ['Powder', 'SACHET'],
    ['Suppository', 'PIECE'],
  ]) {
    assert.equal(validateVerifiedPackaging({
      dosage_form,
      base_unit,
      units_per_strip: 10,
    }), true);
  }
  assert.throws(
    () => validateVerifiedPackaging({
      dosage_form: 'Tablet',
      base_unit: 'TABLET',
      units_per_strip: 1,
    }),
    /whole number/i,
  );
  assert.throws(
    () => validateMedicineSetupCompatibility({
      dosage_form: 'Tablet',
      base_unit: 'TABLET',
      units_per_strip: 1,
    }),
    /whole number/i,
  );
});