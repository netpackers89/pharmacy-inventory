const AMOUNT = String.raw`\d+(?:\.\d+)?`;
const UNIT = String.raw`(?:mcg|mg|kg|g|ml|l|iu|units?|meq|mmol|dose|tablets?|capsules?|vials?|ampoules?|%)`;
const COMPONENT = String.raw`${AMOUNT}\s*${UNIT}`;
const STRENGTH_PATTERN = new RegExp(
  String.raw`^(?:${COMPONENT}(?:\s*\+\s*${COMPONENT})*(?:\s*\/\s*(?:${AMOUNT}\s*)?${UNIT})?|${AMOUNT}:${AMOUNT})$`,
  'i'
);

const canonicalUnit = (unit) => ({
  ug: 'mcg',
  'μg': 'mcg',
  'µg': 'mcg',
  ml: 'mL',
  l: 'L',
  iu: 'IU',
  meq: 'mEq',
})[unit.toLowerCase()] || unit.toLowerCase();

function normalizeMedicineStrength(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('Strength is required.');

  let strength = raw
    .replace(/(μg|µg|ug)/gi, 'mcg')
    .replace(/(\d+(?:\.\d+)?)\s*(mcg|mg|kg|g|ml|l|iu|units?|meq|mmol|dose|tablets?|capsules?|vials?|ampoules?)\b/gi,
      (_match, amount, unit) => `${amount} ${canonicalUnit(unit)}`)
    .replace(/(\d+(?:\.\d+)?)\s*%/g, '$1%')
    .replace(/\s*\+\s*/g, ' + ')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s+/g, ' ')
    .trim();

  if (strength.length > 50 || !STRENGTH_PATTERN.test(strength)) {
    throw new Error('Strength must match a supported pharmaceutical format, such as 500 mg, 250 mg/5 mL, 200 mg + 57 mg, 100 IU, or 10%.');
  }
  return strength;
}

module.exports = { normalizeMedicineStrength };