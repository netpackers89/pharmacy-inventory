const ExcelJS = require('exceljs');
const { normalizeMedicineStrength } = require('../utils/medicineStrength');
const {
  validatePackagingInput,
  validateVerifiedPackaging,
  validateMedicineSetupCompatibility,
} = require('../utils/packaging');

const EDITABLE_FIELDS = [
  'generic_name',
  'brand_name',
  'strength',
  'dosage_form',
  'base_unit',
  'units_per_strip',
  'strips_per_inner_box',
  'inner_boxes_per_outer_box',
  'allow_open_package',
  'bottle_size_ml',
  'dispense_dose',
  'dispense_frequency',
  'dispense_duration_days',
  'tube_capacity_g',
  'puff_capacity',
  'packaging_verified',
];
const HEADERS = ['medicine_id', 'medicine_name', ...EDITABLE_FIELDS];
const FREQUENCIES = new Set([
  'QD', 'BID', 'TID', 'QID', 'QOD', 'Q4H', 'Q6H', 'Q8H',
  'Q12H', 'QW', 'BIW', 'PRN', 'STAT',
]);
const CLEAR = 'CLEAR';
const hasValue = (value) => value !== null && value !== undefined && String(value).trim() !== '';
const isTrue = (value) => value === true || String(value).toUpperCase() === 'TRUE';
const isLiquid = (form) => /syrup|susp(?:ension)?|solution|oral liquid|drops?/i.test(String(form || ''));
const isSinglePackageTopical = (form) => /cream|ointment|gel|lotion|paste|topical/i.test(String(form || ''));
const isCountable = (medicine) => /tablet|capsule|sachet|powder|suppository/i.test(String(medicine.dosage_form || '')) ||
  ['TABLET', 'CAPSULE', 'SACHET', 'PIECE'].includes(String(medicine.base_unit || '').toUpperCase());

const setupIssues = (medicine) => {
  const issues = [];
  if (!hasValue(medicine.generic_name)) issues.push('Generic name');
  if (!hasValue(medicine.dosage_form)) issues.push('Dosage form');
  if (!hasValue(medicine.base_unit)) issues.push('Stock base unit');
  if (isCountable(medicine) &&
      (!Number.isInteger(Number(medicine.units_per_strip)) || Number(medicine.units_per_strip) < 2)) {
    issues.push('Units per package');
  }
  if (isLiquid(medicine.dosage_form)) {
    if (!(Number(medicine.bottle_size_ml) > 0)) issues.push('Bottle capacity');
    if (!(Number(medicine.dispense_dose) > 0)) issues.push('Adult dose');
    if (!FREQUENCIES.has(String(medicine.dispense_frequency || '').toUpperCase())) issues.push('Adult frequency');
    if (!Number.isInteger(Number(medicine.dispense_duration_days)) || Number(medicine.dispense_duration_days) < 1) {
      issues.push('Adult duration');
    }
  }
  if (/inhaler|metered dose|mdi|dpi|nasal spray|pen/i.test(String(medicine.dosage_form || '')) &&
      (!Number.isInteger(Number(medicine.puff_capacity)) || Number(medicine.puff_capacity) < 1)) {
    issues.push('Device capacity');
  }
  if (hasValue(medicine.tube_capacity_g) && !(Number(medicine.tube_capacity_g) > 0)) {
    issues.push('Tube / jar capacity is invalid');
  }
  try {
    validateMedicineSetupCompatibility(medicine);
  } catch (error) {
    issues.push(error.message);
  }
  if (medicine.packaging_verified !== true && medicine.packaging_verified !== 'true' &&
      !isSinglePackageTopical(medicine.dosage_form)) {
    issues.push('Verification required');
  }
  return [...new Set(issues)];
};

const cellValue = (cell, rowNumber) => {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  throw new Error(`Row ${rowNumber} contains an unsupported cell value.`);
};

const readSetupWorkbook = async (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Upload an Excel .xlsx file.');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('The spreadsheet has no worksheet.');

  const headers = [];
  sheet.getRow(1).eachCell({ includeEmpty: true }, (cell, column) => {
    headers[column] = String(cell.value || '').trim().toLowerCase().replaceAll(' ', '_');
  });
  if (headers[1] !== 'medicine_id') throw new Error('The first column must be medicine_id from the downloaded template.');
  const unknown = headers.slice(1).filter((header) => header && !HEADERS.includes(header));
  if (unknown.length) throw new Error(`Unsupported spreadsheet column: ${unknown[0]}.`);
  const duplicates = headers.slice(1).filter((header, index, list) => header && list.indexOf(header) !== index);
  if (duplicates.length) throw new Error(`Duplicate spreadsheet column: ${duplicates[0]}.`);

  const rows = [];
  const ids = new Set();
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const values = {};
    for (let column = 1; column < headers.length; column += 1) {
      const field = headers[column];
      if (field) values[field] = cellValue(row.getCell(column), rowNumber);
    }
    if (Object.entries(values).every(([field, value]) => field === 'medicine_id' || field === 'medicine_name' || !hasValue(value))) {
      continue;
    }
    const idValue = values.medicine_id;
    const medicineId = Number(idValue);
    if (!Number.isInteger(medicineId) || medicineId <= 0) throw new Error(`Row ${rowNumber} needs a valid medicine_id.`);
    if (ids.has(medicineId)) throw new Error(`Medicine ID ${medicineId} appears more than once.`);
    ids.add(medicineId);
    rows.push({ rowNumber, medicine_id: medicineId, values });
  }
  if (rows.length === 0) throw new Error('The spreadsheet contains no medicine corrections.');
  if (rows.length > 2000) throw new Error('Upload no more than 2,000 medicine rows at a time.');
  return rows;
};

const buildSetupWorkbook = async (medicines) => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Medicine corrections');
  sheet.columns = HEADERS.map((header) => ({ header, key: header, width: Math.max(18, header.length + 3) }));
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF245A73' } };
  for (const medicine of medicines) {
    const row = {
      medicine_id: medicine.medicine_id,
      medicine_name: `${medicine.generic_name || 'Unnamed'} ${medicine.strength || ''}`.trim(),
    };
    for (const field of EDITABLE_FIELDS) {
      const value = medicine[field];
      row[field] = value === null || value === undefined ? '' : value;
    }
    sheet.addRow(row);
  }
  const instructions = workbook.addWorksheet('Instructions');
  instructions.addRows([
    ['Medicine setup correction template'],
    ['Update the existing medicine rows only. Do not add rows or change medicine_id.'],
    ['Blank cells keep the current value. Enter CLEAR only to clear an optional package field.'],
    ['Set packaging_verified to TRUE only after checking the product label.'],
    ['Adult liquid dose is in mL per dose; frequency must use a supported code such as BID or TID; duration is in days.'],
    ['Infant and pediatric automatic dosing is not supported.'],
    ['This file cannot create medicines or change stock, batches, purchases, or sales.'],
  ]);
  instructions.getColumn(1).width = 110;
  return workbook.xlsx.writeBuffer();
};

const normalizeRowFields = (row) => {
  const changes = {};
  for (const field of EDITABLE_FIELDS) {
    if (!(field in row.values) || row.values[field] === '') continue;
    let value = row.values[field];
    if (typeof value === 'string') {
      value = value.trim();
      if (!value) continue;
    }
    if (typeof value === 'string' && value.toUpperCase() === CLEAR) {
      if (['generic_name', 'dosage_form', 'base_unit'].includes(field)) {
        throw new Error(`${field} cannot be cleared.`);
      }
      changes[field] = null;
      continue;
    }
    if (['generic_name', 'brand_name', 'strength', 'dosage_form', 'base_unit', 'dispense_frequency'].includes(field)) {
      changes[field] = String(value).trim();
      if (field === 'dispense_frequency' || field === 'base_unit') changes[field] = changes[field].toUpperCase();
      if (field === 'strength') changes[field] = normalizeMedicineStrength(changes[field]);
    } else if (['allow_open_package', 'packaging_verified'].includes(field)) {
      if (value !== true && value !== false && !['TRUE', 'FALSE'].includes(String(value).toUpperCase())) {
        throw new Error(`${field} must be TRUE or FALSE.`);
      }
      changes[field] = isTrue(value);
    } else {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(`${field} must be a number.`);
      changes[field] = number;
    }
  }
  if (Object.keys(changes).length === 0) throw new Error('Enter at least one correction.');
  return changes;
};

const validateChanges = (current, rawChanges) => {
  let changes = normalizeRowFields({ values: rawChanges });
  if (changes.generic_name !== undefined && !changes.generic_name) throw new Error('Generic name cannot be blank.');
  if (changes.dosage_form !== undefined && !changes.dosage_form) throw new Error('Dosage form cannot be blank.');
  if (changes.base_unit !== undefined && !changes.base_unit) throw new Error('Stock base unit cannot be blank.');
  if (changes.dispense_frequency && !FREQUENCIES.has(changes.dispense_frequency)) {
    throw new Error('Adult frequency must be one of QD, BID, TID, QID, QOD, Q4H, Q6H, Q8H, Q12H, QW, BIW, PRN, or STAT.');
  }
  if (changes.strength) {
    changes.strength = normalizeMedicineStrength(changes.strength);
  }
  const packaging = validatePackagingInput(changes);
  changes = { ...changes, ...packaging };
  const merged = { ...current, ...changes };
  for (const field of ['bottle_size_ml', 'tube_capacity_g']) {
    if (merged[field] !== null && merged[field] !== undefined && merged[field] !== '' &&
        (!Number.isFinite(Number(merged[field])) || Number(merged[field]) <= 0)) {
      throw new Error(`${field} must be greater than zero.`);
    }
  }
  if (merged.puff_capacity !== null && merged.puff_capacity !== undefined && merged.puff_capacity !== '' &&
      (!Number.isInteger(Number(merged.puff_capacity)) || Number(merged.puff_capacity) < 1)) {
    throw new Error('Device capacity must be a whole number greater than zero.');
  }
  validateMedicineSetupCompatibility(merged);
  const setupChanged = Object.keys(changes).some((field) => EDITABLE_FIELDS.includes(field) && field !== 'packaging_verified');
  if (setupChanged && changes.packaging_verified !== true) changes.packaging_verified = false;
  merged.packaging_verified = changes.packaging_verified === undefined
    ? current.packaging_verified
    : changes.packaging_verified;
  if (merged.packaging_verified === true || merged.packaging_verified === 'true') {
    if (!hasValue(merged.generic_name) || !hasValue(merged.dosage_form) || !hasValue(merged.base_unit)) {
      throw new Error('Generic name, dosage form, and stock base unit are required before verification.');
    }
    validateVerifiedPackaging(merged);
  }
  return { changes, merged };
};

module.exports = {
  EDITABLE_FIELDS,
  buildSetupWorkbook,
  readSetupWorkbook,
  setupIssues,
  validateChanges,
};
