const hasValue = (value) => value !== null && value !== undefined && String(value).trim() !== "";
const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;
const wholeAtLeastTwo = (value) => Number.isInteger(Number(value)) && Number(value) >= 2;
const isVerified = (value) => value === true || value === "true";
const isSinglePackageTopical = (form) => /cream|ointment|gel|lotion|paste|topical/i.test(String(form || ""));
const FREQUENCIES = new Set([
  "QD", "BID", "TID", "QID", "QOD", "Q4H", "Q6H", "Q8H",
  "Q12H", "QW", "BIW", "PRN", "STAT",
]);
const BASE_UNITS = [
  "TABLET", "CAPSULE", "BOTTLE", "TUBE", "JAR", "VIAL", "AMPOULE",
  "INJECTION", "SACHET", "PIECE", "UNIT",
];

export const defaultUnitsPerPackageForForm = (dosageForm) => {
  const form = String(dosageForm || "").toLowerCase();
  if (/effervescent/.test(form)) return 20;
  if (/suppository/.test(form)) return 5;
  if (/tablet|capsule/.test(form)) return 10;
  return 1;
};

export const defaultAdministrationRouteForForm = (dosageForm) => {
  const form = String(dosageForm || "").toLowerCase();
  if (/eye\s*drops?|ophthalmic/.test(form)) return "OPH";
  if (/ear\s*drops?|otic/.test(form)) return "OTIC";
  if (/cream|ointment|gel|lotion|paste|topical/.test(form)) return "TOP";
  if (/inhaler|metered dose|\bmdi\b|\bdpi\b/.test(form)) return "INH";
  if (/suppository/.test(form)) return "PR";
  if (/vaginal pessary|pessary/.test(form)) return "PV";
  if (/injection|injectable|vial|ampoule/.test(form)) return "";
  if (/tablet|capsule|syrup|suspension|oral|solution/.test(form)) return "PO";
  return "";
};

export const administrationRoutesForForm = (dosageForm) => {
  const form = String(dosageForm || "").toLowerCase();
  if (/vaginal pessary|pessary|suppository/.test(form)) return ["PR", "PV"];
  if (/eye\s*drops?|ophthalmic/.test(form)) return ["OPH", "OD", "OS", "OU"];
  if (/ear\s*drops?|otic/.test(form)) return ["OTIC", "AD", "AS", "AU"];
  if (/cream|ointment|gel|lotion|paste|topical/.test(form)) return ["TOP"];
  if (/inhaler|metered dose|\bmdi\b|\bdpi\b/.test(form)) return ["INH"];
  if (/injection|injectable|vial|ampoule/.test(form)) return ["IV", "IM", "SC"];
  if (/tablet|capsule|syrup|suspension|oral|solution/.test(form)) return ["PO", "SL", "BU"];
  return null;
};

export const expectedBaseUnitForForm = (dosageForm) => {
  const form = String(dosageForm || "").toUpperCase().replace(/[\s-]+/g, "_");
  if (/CAPSULE|(^|_)CAP($|_)/.test(form)) return ["CAPSULE"];
  if (/TABLET|(^|_)TAB($|_)/.test(form)) return ["TABLET"];
  if (/SYRUP|SUSP(?:ENSION)?|ORAL_SOLUTION|ORAL_DROPS?|SOLUTION|ORAL_LIQUID/.test(form)) return ["BOTTLE"];
  if (/CREAM|OINTMENT|GEL|LOTION|PASTE|TOPICAL/.test(form)) return ["TUBE", "JAR"];
  if (/INHALER|METERED_DOSE|MDI|DPI|PEN|NASAL_SPRAY/.test(form)) return ["UNIT", "PIECE"];
  if (/VIAL/.test(form)) return ["VIAL"];
  if (/AMPOULE/.test(form)) return ["AMPOULE"];
  if (/INJECTION|INJECTABLE/.test(form)) return ["INJECTION", "VIAL", "AMPOULE"];
  if (/SACHET|POWDER/.test(form)) return ["SACHET"];
  if (/SUPPOSITORY/.test(form)) return ["PIECE", "UNIT"];
  return null;
};

export const packageTypeForMedicine = (medicine = {}) => {
  const form = String(medicine.dosage_form || "").toLowerCase();
  const baseUnit = String(medicine.base_unit || "").toUpperCase();
  if (/effervescent/.test(form)) return "Tube / pack";
  if (/tablet|capsule/.test(form)) return "Strip / box";
  if (/sachet|powder/.test(form)) return "Sachet pack / box";
  if (/suppository/.test(form)) return "Strip / box";
  if (/syrup|susp(?:ension)?|solution|oral liquid|drops?/.test(form)) return "Bottle";
  if (/cream|ointment|gel|lotion|paste|topical/.test(form)) return baseUnit === "JAR" ? "Jar" : "Tube";
  if (/inhaler|metered dose|mdi|dpi|nasal spray|pen/.test(form)) return "Inhaler / device";
  if (/ampoule/.test(form) || baseUnit === "AMPOULE") return "Ampoule";
  if (/vial/.test(form) || baseUnit === "VIAL") return "Vial";
  if (/injection|injectable/.test(form)) return baseUnit === "AMPOULE" ? "Ampoule" : "Vial";
  return baseUnit ? baseUnit.toLowerCase().replace(/^\w/, (letter) => letter.toUpperCase()) : "Select dosage form";
};

export const getMedicineSetupStatus = (medicine = {}) => {
  const form = String(medicine.dosage_form || "").trim();
  const baseUnit = String(medicine.base_unit || "").trim().toUpperCase();
  const countableBase = ["TABLET", "CAPSULE", "SACHET", "PIECE"].includes(baseUnit);
  const compatibleUnits = expectedBaseUnitForForm(form);
  const invalid = [];
  const missing = [];

  if (baseUnit && !BASE_UNITS.includes(baseUnit)) {
    invalid.push("Stock base unit is not supported");
  }
  if (baseUnit === "UNIT" &&
      !/tablet|capsule|sachet|powder|suppository|syrup|susp(?:ension)?|solution|oral liquid|drops?|cream|ointment|gel|lotion|paste|topical|inhaler|metered dose|mdi|dpi|nasal spray|pen|vial|ampoule|injection|injectable/i.test(form)) {
    invalid.push("Select a dosage form supported by POS dispensing");
  }
  if (compatibleUnits && baseUnit && !compatibleUnits.includes(baseUnit)) {
    invalid.push("Base unit does not match dosage form");
  }
  if (medicine.units_per_strip !== null && medicine.units_per_strip !== undefined && medicine.units_per_strip !== "" &&
      !wholeAtLeastTwo(medicine.units_per_strip)) {
    invalid.push("Units per package must be a whole number of at least two");
  }
  if (medicine.strips_per_inner_box !== null && medicine.strips_per_inner_box !== undefined && medicine.strips_per_inner_box !== "" &&
      (!wholeAtLeastTwo(medicine.strips_per_inner_box) || !wholeAtLeastTwo(medicine.units_per_strip))) {
    invalid.push("Inner box size requires a valid strip size");
  }
  if (medicine.inner_boxes_per_outer_box !== null && medicine.inner_boxes_per_outer_box !== undefined && medicine.inner_boxes_per_outer_box !== "" &&
      (!wholeAtLeastTwo(medicine.inner_boxes_per_outer_box) || !wholeAtLeastTwo(medicine.strips_per_inner_box))) {
    invalid.push("Outer box size requires a valid inner box size");
  }

  if (!hasValue(medicine.generic_name)) missing.push("Generic name");
  if (!form) missing.push("Dosage form");
  if (!baseUnit) missing.push("Stock base unit");
  if ((form && /tablet|capsule|sachet|powder|suppository/i.test(form) || countableBase) &&
      !wholeAtLeastTwo(medicine.units_per_strip)) {
    if (!hasValue(medicine.units_per_strip)) missing.push("Units per package");
  }
  if (form && /syrup|susp(?:ension)?|solution|oral liquid|drops?/i.test(form)) {
    if (!hasValue(medicine.bottle_size_ml)) missing.push("Bottle capacity");
    else if (!positive(medicine.bottle_size_ml)) invalid.push("Bottle capacity must be greater than zero");
    if (!hasValue(medicine.dispense_dose)) missing.push("Adult dose");
    else if (!positive(medicine.dispense_dose)) invalid.push("Adult dose must be greater than zero");
    if (!hasValue(medicine.dispense_frequency)) missing.push("Adult frequency");
    else if (!FREQUENCIES.has(String(medicine.dispense_frequency).toUpperCase())) invalid.push("Adult frequency is not supported");
    if (!hasValue(medicine.dispense_duration_days)) missing.push("Adult duration");
    else if (!Number.isInteger(Number(medicine.dispense_duration_days)) || Number(medicine.dispense_duration_days) < 1) {
      invalid.push("Adult duration must be a whole number of days");
    }
  }
  if (form && /inhaler|metered dose|mdi|dpi|nasal spray|pen/i.test(form)) {
    if (!hasValue(medicine.puff_capacity)) missing.push("Device capacity");
    else if (!Number.isInteger(Number(medicine.puff_capacity)) || Number(medicine.puff_capacity) <= 0) {
      invalid.push("Device capacity must be a whole number greater than zero");
    }
  }
  if (hasValue(medicine.tube_capacity_g) && !positive(medicine.tube_capacity_g)) {
    invalid.push("Tube or jar capacity must be greater than zero");
  }

  if (invalid.length) return { status: "INVALID", label: "Invalid packaging", details: invalid };
  if (missing.length) return { status: "INCOMPLETE", label: "Incomplete", details: missing };
  if (!isVerified(medicine.packaging_verified) && !isSinglePackageTopical(form)) {
    return { status: "UNVERIFIED", label: "Verification required", details: ["Confirm medicine and package details"] };
  }
  return { status: "COMPLETE", label: "Complete", details: [] };
};
