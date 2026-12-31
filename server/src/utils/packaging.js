/**
 * packaging.js — the single source of truth for the unit / packaging system.
 *
 * CORE PRINCIPLE: inventory is ALWAYS counted in one BASE UNIT (a single
 * dose / single product). A medicine may additionally define an exact
 * optional strip conversion:
 *
 *   1 base unit ──(units_per_strip)──> 1 STRIP
 *
 * The legacy box columns remain in the database for compatibility, but box
 * conversions are no longer active selling or dispensing units.
 *
 * Both the medicine controller (writing master data) and the sales controller
 * (converting dispensing units into base units server-side, never trusting
 * the client) use these helpers, so POS, resupply and inventory can never
 * drift apart.
 */

const SELLING_UNITS = ['SINGLE_DOSE', 'STRIP'];

const BASE_UNITS = [
  'TABLET', 'CAPSULE', 'BOTTLE', 'TUBE', 'JAR', 'VIAL', 'AMPOULE',
  'INJECTION', 'SACHET', 'PIECE', 'UNIT',
];

/* Human labels used by the POS / medicine views. */
const BASE_UNIT_LABELS = {
  TABLET: 'tablet',
  CAPSULE: 'capsule',
  BOTTLE: 'bottle',
  TUBE: 'tube',
  JAR: 'jar',
  VIAL: 'vial',
  AMPOULE: 'ampoule',
  INJECTION: 'injection',
  SACHET: 'sachet',
  PIECE: 'piece',
  UNIT: 'unit',
};
const DISPENSE_FREQUENCIES = new Set([
  'QD', 'BID', 'TID', 'QID', 'QOD', 'Q4H', 'Q6H', 'Q8H',
  'Q12H', 'QW', 'BIW', 'PRN', 'STAT',
]);
const ADMINISTRATION_ROUTES = new Set([
  'PO', 'SL', 'BU', 'IV', 'IM', 'SC', 'TOP', 'OPH', 'OD', 'OS', 'OU',
  'OTIC', 'AD', 'AS', 'AU', 'PR', 'PV', 'INH',
]);

const UNIT_LABELS = {
  SINGLE_DOSE: 'Single',
  STRIP: 'Strip',
  INNER_BOX: 'Inner Box',
  OUTER_BOX: 'Outer Box',
};

/** Derive a sensible base unit from the dosage form (fallback: UNIT). */
function baseUnitFromDosageForm(dosageForm) {
  const form = String(dosageForm || '').toUpperCase();
  if (/TAB|\bTABLET/.test(form)) return 'TABLET';
  if (/CAPSULE|CAP\b/.test(form)) return 'CAPSULE';
  if (/BOTTLE|SUSPENSION|SYRUP|DROP|SOLUTION/.test(form)) return 'BOTTLE';
  if (/LOTION/.test(form)) return 'BOTTLE';
  if (/JAR/.test(form)) return 'JAR';
  if (/TUBE|CREAM|GEL|OINTMENT|PASTE/.test(form)) return 'TUBE';
  if (/VIAL/.test(form)) return 'VIAL';
  if (/AMPOULE/.test(form)) return 'AMPOULE';
  if (/INJECTION|INJECTABLE/.test(form)) return 'INJECTION';
  if (/SACHET|POWDER|STARCH/.test(form)) return 'SACHET';
  return 'UNIT';
}

/** Positive exact integer (≥1) or null/undefined → null. */
function optionalPositiveInt(value, { min = 1 } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const int = Math.floor(n);
  if (int < min || int !== n) return null;
  return int;
}

/** Non-negative price or null/undefined → null. */
function optionalPrice(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Normalize a medicine record into the current POS packaging descriptor.
 */
function normalizePackaging(med) {
  const medicineUnitsPerStrip = optionalPositiveInt(med?.units_per_strip, { min: 2 });
  const batchUnitsPerStrip =
      String(med?.packaging_unit || '').toUpperCase() === 'STRIP'
    ? optionalPositiveInt(med?.units_per_package, { min: 2 })
    : null;
  const unitsPerStrip = medicineUnitsPerStrip || batchUnitsPerStrip;
  const stripsPerInner = optionalPositiveInt(med?.strips_per_inner_box, { min: 2 });
  const innerPerOuter = optionalPositiveInt(med?.inner_boxes_per_outer_box, { min: 2 });

  const baseUnit = BASE_UNITS.includes(String(med?.base_unit || '').toUpperCase())
    ? String(med.base_unit).toUpperCase()
    : baseUnitFromDosageForm(med?.dosage_form);

  const allowOpen = med?.allow_open_package === true || med?.allow_open_package === 'true';

  /* Base units per active POS selling unit (null = conversion unavailable). */
  const factors = {
    SINGLE_DOSE: 1,
    STRIP: unitsPerStrip,
  };

  return {
    base_unit: baseUnit,
    base_unit_label: BASE_UNIT_LABELS[baseUnit] || 'unit',
    units_per_strip: unitsPerStrip,
    strips_per_inner_box: unitsPerStrip ? stripsPerInner : null,
    inner_boxes_per_outer_box: stripsPerInner ? innerPerOuter : null,
    packaging_verified: med?.packaging_verified === true || med?.packaging_verified === 'true',
    allow_open_package: allowOpen,
    factors,
    selling_units: SELLING_UNITS.filter((u) => factors[u] !== null),
  };
}

/** Exact base units contained in ONE of the given selling units (or null). */
function baseUnitsFor(packaging, unit) {
  const key = String(unit || '').toUpperCase();
  if (!SELLING_UNITS.includes(key)) return null;
  const factor = packaging.factors[key];
  return factor === null || factor === undefined ? null : factor;
}

function isCountableMedicine(medicine = {}) {
  const baseUnit = String(medicine.base_unit || '').toUpperCase();
  const countableBaseUnits = ['TABLET', 'CAPSULE', 'SACHET', 'PIECE'];
  if (countableBaseUnits.includes(baseUnit)) return true;
  if (baseUnit && baseUnit !== 'UNIT' && BASE_UNITS.includes(baseUnit)) return false;
  return /\b(tablet|capsule|sachet|suppository|piece)s?\b/i.test(String(medicine.dosage_form || ''));
}

function requiresSealedPackage(medicine, dispensingUnit, packaging) {
  return String(dispensingUnit || '').toUpperCase() === 'SINGLE_DOSE' &&
    isCountableMedicine(medicine) &&
    Number.isInteger(packaging?.factors?.STRIP) &&
    packaging.factors.STRIP > 1 &&
    !packaging?.allow_open_package;
}
/**
 * Configured commercial price per selling unit (may be null → derive from
 * the batch's per-dose price and mark the result as calculated).
 */
function configuredPriceFor(med, unit) {
  const map = {
    SINGLE_DOSE: 'sell_price_unit',
    STRIP: 'sell_price_strip',
    INNER_BOX: 'sell_price_inner_box',
    OUTER_BOX: 'sell_price_outer_box',
  };
  const column = map[String(unit || '').toUpperCase()];
  if (!column) return null;
  const price = optionalPrice(med?.[column]);
  return price === null ? null : price;
}

/**
 * Validate + sanitize the packaging fields sent to the medicine API.
 * Throws a client-safe message on invalid input; returns the clean subset.
 */
function validatePackagingInput(body = {}) {
  const out = {};

  if (body.base_unit !== undefined) {
    const unit = String(body.base_unit || '').toUpperCase().trim();
    if (unit && !BASE_UNITS.includes(unit)) {
      throw new Error(`base_unit must be one of: ${BASE_UNITS.join(', ')}`);
    }
    if (unit) out.base_unit = unit; // empty → leave unchanged / use the dosage-form default
  }

  for (const [field, requires] of [
    ['units_per_strip', null],
    ['strips_per_inner_box', 'units_per_strip'],
    ['inner_boxes_per_outer_box', 'strips_per_inner_box'],
  ]) {
    if (body[field] !== undefined) {
      if (body[field] === null || body[field] === '') {
        out[field] = null;
        continue;
      }
      const n = Number(body[field]);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 2) {
        throw new Error(`${field} must be a whole number of 2 or more (exact packaging — ranges are not allowed)`);
      }
      out[field] = n;
    }
  }

  if (
    out.strips_per_inner_box !== undefined &&
    out.strips_per_inner_box !== null &&
    out.units_per_strip === null
  ) {
    throw new Error('strips_per_inner_box requires units_per_strip to be configured first');
  }
  if (
    out.inner_boxes_per_outer_box !== undefined &&
    out.inner_boxes_per_outer_box !== null &&
    out.strips_per_inner_box === null
  ) {
    throw new Error('inner_boxes_per_outer_box requires strips_per_inner_box to be configured first');
  }

  if (body.allow_open_package !== undefined) {
    out.allow_open_package = Boolean(body.allow_open_package);
  }
  if (body.packaging_verified !== undefined) {
    out.packaging_verified = body.packaging_verified === true || body.packaging_verified === 'true';
  }

  for (const field of [
    'sell_price_unit', 'sell_price_strip',
    'sell_price_inner_box', 'sell_price_outer_box',
  ]) {
    if (body[field] !== undefined) {
      if (body[field] === null || body[field] === '') {
        out[field] = null;
        continue;
      }
      const n = Number(body[field]);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`${field} must be a positive amount`);
      }
      out[field] = Math.round(n * 100) / 100;
    }
  }

  for (const field of ['dispense_dose', 'dispense_duration_days']) {
    if (body[field] !== undefined) {
      if (body[field] === null || body[field] === '') {
        out[field] = null;
        continue;
      }
      const n = Number(body[field]);
      if (!Number.isFinite(n) || n <= 0 || (field === 'dispense_duration_days' && !Number.isInteger(n))) {
        throw new Error(`${field} must be a positive ${field === 'dispense_duration_days' ? 'whole number' : 'number'}`);
      }
      out[field] = field === 'dispense_dose' ? Math.round(n * 100) / 100 : n;
    }
  }

  if (body.dispense_frequency !== undefined) {
    const code = String(body.dispense_frequency || '').toUpperCase().trim();
    if (code && !DISPENSE_FREQUENCIES.has(code)) {
      throw new Error('dispense_frequency must be a supported frequency code.');
    }
    out.dispense_frequency = code || null;
  }
  if (body.dispense_frequency_interval !== undefined) {
    if (body.dispense_frequency_interval === null || body.dispense_frequency_interval === '') {
      out.dispense_frequency_interval = null;
    } else {
      const n = Number(body.dispense_frequency_interval);
      if (!Number.isFinite(n) || n < 1) {
        throw new Error('dispense_frequency_interval must be 1 or more');
      }
      out.dispense_frequency_interval = Math.round(n * 100) / 100;
    }
  }
  if (body.dispense_route !== undefined) {
    const route = String(body.dispense_route || '').toUpperCase().trim();
    out.dispense_route = route || null;
  }

  return out;
}

function validateVerifiedPackaging(medicine = {}) {
  const form = String(medicine.dosage_form || '').toLowerCase();
  const baseUnit = String(medicine.base_unit || '').toUpperCase();
  if (!form) throw new Error('Verified medicine setup requires a dosage form.');
  if (!baseUnit) throw new Error('Verified medicine setup requires a stock base unit.');
  validateMedicineSetupCompatibility(medicine, { requireRecognizedBaseUnit: true });
  if (/tablet|capsule|sachet|powder|suppository/.test(form) ||
      ['TABLET', 'CAPSULE', 'SACHET', 'PIECE'].includes(baseUnit)) {
    if (
      optionalPositiveInt(medicine.units_per_strip, { min: 2 }) === null) {
      throw new Error('Verified countable dosage forms require an exact units-per-package value.');
    }
  }
  if (/syrup|susp(?:ension)?|solution|oral liquid|drops?/.test(form) &&
      !(Number(medicine.bottle_size_ml) > 0)) {
    throw new Error('Verified liquid packaging requires a confirmed bottle capacity in mL.');
  }
  if (/syrup|susp(?:ension)?|solution|oral liquid|drops?/.test(form)) {
    const supportedFrequencies = new Set([
      'QD', 'BID', 'TID', 'QID', 'QOD', 'Q4H', 'Q6H', 'Q8H',
      'Q12H', 'QW', 'BIW', 'PRN', 'STAT',
    ]);
    if (!(Number(medicine.dispense_dose) > 0)) {
      throw new Error('Verified liquid setup requires a positive adult dose in mL.');
    }
    if (!supportedFrequencies.has(String(medicine.dispense_frequency || '').toUpperCase())) {
      throw new Error('Verified liquid setup requires a supported adult frequency.');
    }
    if (!Number.isInteger(Number(medicine.dispense_duration_days)) || Number(medicine.dispense_duration_days) < 1) {
      throw new Error('Verified liquid setup requires a positive adult duration in whole days.');
    }
  }
  if (/inhaler|metered dose|mdi|dpi|nasal spray|pen/.test(form) &&
      optionalPositiveInt(medicine.puff_capacity) === null) {
    throw new Error('Verified inhaler and device packaging requires a confirmed whole-number puff capacity.');
  }
  return true;
}

function validateMedicineSetupCompatibility(medicine = {}, { requireRecognizedBaseUnit = false } = {}) {
  const form = String(medicine.dosage_form || '').toLowerCase();
  const baseUnit = String(medicine.base_unit || '').toUpperCase().trim();
  if (baseUnit && !BASE_UNITS.includes(baseUnit)) {
    throw new Error(`Stock base unit ${baseUnit} is not supported by inventory packaging.`);
  }
  if (requireRecognizedBaseUnit && baseUnit === 'UNIT' &&
      !/tablet|capsule|sachet|powder|suppository|syrup|susp(?:ension)?|solution|oral liquid|drops?|cream|ointment|gel|lotion|paste|topical|inhaler|metered dose|mdi|dpi|nasal spray|pen|vial|ampoule|injection|injectable/i.test(form)) {
    throw new Error('Stock base unit UNIT requires a recognized dosage form for POS dispensing.');
  }
  const expectedUnits = /capsule/.test(form) ? ['CAPSULE']
    : /tablet/.test(form) ? ['TABLET']
      : /syrup|susp(?:ension)?|solution|oral liquid|drops?/.test(form) ? ['BOTTLE']
        : /lotion/.test(form) ? ['BOTTLE', 'TUBE', 'JAR']
          : /cream|ointment|gel|paste|topical/.test(form) ? ['TUBE', 'JAR']
          : /inhaler|metered dose|mdi|dpi|nasal spray|pen/.test(form) ? ['UNIT', 'PIECE']
            : /vial/.test(form) ? ['VIAL']
              : /ampoule/.test(form) ? ['AMPOULE']
                : /injection|injectable/.test(form) ? ['INJECTION', 'VIAL', 'AMPOULE']
                  : /sachet|powder/.test(form) ? ['SACHET']
                    : /suppository/.test(form) ? ['PIECE', 'UNIT'] : null;

  if (expectedUnits && !baseUnit) {
    throw new Error('Stock base unit is required for this dosage form.');
  }
  if (expectedUnits && !expectedUnits.includes(baseUnit)) {
    throw new Error(`Stock base unit ${baseUnit} does not match dosage form ${medicine.dosage_form}.`);
  }

  const hasSolidConversion = /solid|tablet|capsule|sachet|powder|suppository/.test(form) ||
    ['TABLET', 'CAPSULE', 'SACHET', 'PIECE'].includes(baseUnit);
  for (const field of [
    'units_per_strip',
    'strips_per_inner_box',
    'inner_boxes_per_outer_box',
  ]) {
    const value = medicine[field];
    if (value !== null && value !== undefined && value !== '' &&
        optionalPositiveInt(value, { min: 2 }) === null) {
      throw new Error(`${field} must be a whole number of 2 or more.`);
    }
  }
  const hasUnitsPerStrip = optionalPositiveInt(medicine.units_per_strip, { min: 2 }) !== null;
  const hasStripsPerInnerBox = optionalPositiveInt(medicine.strips_per_inner_box, { min: 2 }) !== null;
  const hasInnerBoxesPerOuterBox = optionalPositiveInt(medicine.inner_boxes_per_outer_box, { min: 2 }) !== null;
  if (hasStripsPerInnerBox && !hasUnitsPerStrip) {
    throw new Error('Inner box conversion requires a valid units-per-strip value.');
  }
  if (hasInnerBoxesPerOuterBox && !hasStripsPerInnerBox) {
    throw new Error('Outer box conversion requires a valid strips-per-inner-box value.');
  }
  if (!hasSolidConversion && [
    medicine.units_per_strip,
    medicine.strips_per_inner_box,
    medicine.inner_boxes_per_outer_box,
  ].some((value) => value !== null && value !== undefined && value !== '')) {
    throw new Error('Package strip and box conversions are only valid for countable dosage forms.');
  }
  return true;
}

function validateAdministrationRoute(dosageForm, route) {
  if (route === null || route === undefined || route === '') return true;
  const normalizedRoute = String(route).toUpperCase().trim();
  if (!ADMINISTRATION_ROUTES.has(normalizedRoute)) {
    throw new Error(`Administration route ${normalizedRoute} is not supported.`);
  }
  const form = String(dosageForm || '').toLowerCase();
  const allowedRoutes = /eye\s*drops?|ophthalmic/.test(form) ? ['OPH', 'OD', 'OS', 'OU']
    : /ear\s*drops?|otic/.test(form) ? ['OTIC', 'AD', 'AS', 'AU']
      : /vaginal pessary|pessary/.test(form) ? ['PV']
        : /suppository/.test(form) ? ['PR', 'PV']
          : /cream|ointment|gel|lotion|paste|topical/.test(form) ? ['TOP']
            : /inhaler|metered dose|\bmdi\b|\bdpi\b/.test(form) ? ['INH']
              : /injection|injectable|vial|ampoule/.test(form) ? ['IV', 'IM', 'SC']
                : /tablet|capsule|syrup|suspension|oral|solution/.test(form) ? ['PO', 'SL', 'BU']
                  : null;
  if (allowedRoutes && !allowedRoutes.includes(normalizedRoute)) {
    throw new Error(`Administration route ${normalizedRoute} is not compatible with dosage form ${dosageForm}.`);
  }
  return true;
}

module.exports = {
  SELLING_UNITS,
  BASE_UNITS,
  BASE_UNIT_LABELS,
  UNIT_LABELS,
  baseUnitFromDosageForm,
  normalizePackaging,
  baseUnitsFor,
  isCountableMedicine,
  requiresSealedPackage,
  configuredPriceFor,
  validatePackagingInput,
  validateVerifiedPackaging,
  validateMedicineSetupCompatibility,
  validateAdministrationRoute,
};
