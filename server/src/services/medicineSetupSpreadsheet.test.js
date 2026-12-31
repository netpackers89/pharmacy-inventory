const assert = require('node:assert/strict');
const test = require('node:test');
const ExcelJS = require('exceljs');
const {
  buildSetupWorkbook,
  readSetupWorkbook,
  setupIssues,
  validateChanges,
} = require('./medicineSetupSpreadsheet');

test('medicine correction workbook uses existing IDs and excludes stock and batch fields', async () => {
  const buffer = await buildSetupWorkbook([{
    medicine_id: 17,
    generic_name: 'Example',
    strength: '500 mg',
    dosage_form: 'Tablet',
    base_unit: 'TABLET',
    units_per_strip: null,
    packaging_verified: false,
  }]);
  const rows = await readSetupWorkbook(Buffer.from(buffer));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].medicine_id, 17);
  assert.equal(rows[0].values.generic_name, 'Example');
  assert.equal('stock_quantity' in rows[0].values, false);
  assert.equal('batch_id' in rows[0].values, false);
});

test('spreadsheet parser rejects duplicate medicine IDs and unsupported columns', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Corrections');
  sheet.addRow(['medicine_id', 'generic_name']);
  sheet.addRow([12, 'Example']);
  sheet.addRow([12, 'Another']);
  await assert.rejects(readSetupWorkbook(Buffer.from(await workbook.xlsx.writeBuffer())), /appears more than once/);

  const unsupported = new ExcelJS.Workbook();
  const unsupportedSheet = unsupported.addWorksheet('Corrections');
  unsupportedSheet.addRow(['medicine_id', 'stock_quantity']);
  unsupportedSheet.addRow([12, 100]);
  await assert.rejects(readSetupWorkbook(Buffer.from(await unsupported.xlsx.writeBuffer())), /Unsupported spreadsheet column/);
});

test('liquid completeness uses capacity and saved adult regimen while topical size stays optional', () => {
  assert.deepEqual(setupIssues({
    generic_name: 'Syrup',
    dosage_form: 'Syrup',
    base_unit: 'BOTTLE',
    bottle_size_ml: 100,
    dispense_dose: 5,
    dispense_frequency: 'TID',
    dispense_duration_days: 5,
    packaging_verified: true,
  }), []);
  assert.deepEqual(setupIssues({
    generic_name: 'Cream',
    dosage_form: 'Cream',
    base_unit: 'TUBE',
    packaging_verified: false,
  }), []);
});

test('bulk corrections update only supplied medicine metadata and invalidate prior verification', () => {
  const current = {
    medicine_id: 22,
    generic_name: 'Tablet',
    dosage_form: 'Tablet',
    base_unit: 'TABLET',
    units_per_strip: null,
    packaging_verified: true,
    stock_quantity: 80,
  };
  const { changes, merged } = validateChanges(current, { units_per_strip: 10 });

  assert.equal(changes.units_per_strip, 10);
  assert.equal(changes.packaging_verified, false);
  assert.equal(merged.stock_quantity, 80);
  assert.equal('stock_quantity' in changes, false);
});

test('spreadsheet verification requires a complete adult liquid regimen', () => {
  const current = {
    generic_name: 'Liquid',
    dosage_form: 'Syrup',
    base_unit: 'BOTTLE',
    bottle_size_ml: null,
    dispense_dose: null,
    dispense_frequency: null,
    dispense_duration_days: null,
    packaging_verified: false,
  };
  assert.throws(() => validateChanges(current, {
    bottle_size_ml: 100,
    packaging_verified: true,
  }), /adult dose/i);
  const { merged } = validateChanges(current, {
    bottle_size_ml: 100,
    dispense_dose: 0.5,
    dispense_frequency: 'BID',
    dispense_duration_days: 5,
    packaging_verified: true,
  });
  assert.equal(merged.packaging_verified, true);
});
