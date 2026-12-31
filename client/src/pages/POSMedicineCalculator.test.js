import test from "node:test";
import assert from "node:assert/strict";
import { calculateMedicineMode, parseMedicineStrength } from "./POSMedicineCalculator.js";
import { getSellingUnitInfo } from "./POSDispensing.js";

const medicine = (overrides = {}) => ({
  medicine_id: 1,
  generic_name: "Example medicine",
  strength: "250 mg",
  dosage_form: "Capsule",
  base_unit: "CAPSULE",
  stock_on_hand: 100,
  packaging_verified: true,
  units_per_strip: 10,
  allow_open_package: true,
  ...overrides,
});

const selectedOption = (record) => {
  const info = getSellingUnitInfo(record);
  return info.packageOptions.find((option) => option.sellingUnit === "SINGLE_DOSE") || info.packageOptions[0];
};

test("parses supported mass units and solution concentration without guessing", () => {
  assert.equal(parseMedicineStrength("125 mg/5 mL").mgPerMl, 25);
  assert.equal(parseMedicineStrength("500 mcg").mgPerUnit, 0.5);
  assert.equal(parseMedicineStrength("500 mg/vial").mgPerUnit, 500);
  assert.equal(parseMedicineStrength("500 mg per 5 kg").mgPerMl, undefined);
  assert.equal(parseMedicineStrength("20 mg/mL").mgPerMl, 20);
  assert.equal(parseMedicineStrength("200 mg + 57 mg").mgPerUnit, undefined);
  assert.equal(parseMedicineStrength("200 mg + 57 mg").isCombination, true);
  assert.equal(parseMedicineStrength("400 mg + 57 mg/5 mL").mgPerMl, undefined);
});

test("regimen example calculates 21 capsules and configured package conversion", () => {
  const record = medicine({
    allow_open_package: false,
    stock_on_hand: 50,
    packaging_unit: "STRIP",
  });
  const strip = getSellingUnitInfo(record).packageOptions.find((option) => option.sellingUnit === "STRIP");
  const calculation = calculateMedicineMode(record, "regimen", {
    dose: "1",
    frequency: "3",
    durationDays: "7",
  }, strip);

  assert.equal(calculation.dose, "21 capsules required");
  assert.equal(calculation.plan.cartQuantity, 2);
  assert.equal(calculation.plan.stockDeduction, 20);
  assert.equal(calculation.plan.difference, -1);
  assert.equal(calculation.canApply, true);
});

test("weight-based modes distinguish mg/kg/dose and mg/kg/day and enforce entered maximums", () => {
  const record = medicine();
  const perDose = calculateMedicineMode(record, "weight", {
    weightKg: "20",
    prescribedDose: "10",
    doseMode: "perDose",
    frequency: "3",
    durationDays: "5",
    maxDoseMg: "",
    maxDailyMg: "",
  }, selectedOption(record));
  assert.equal(perDose.dose, "200 mg per administration · 600 mg/day · 0.8 capsules per administration");
  assert.match(perDose.calculation, /3,000 mg total/);
  assert.equal(perDose.quantity, "12 capsules over treatment");
  assert.equal(perDose.plan.cartQuantity, 12);

  const perDay = calculateMedicineMode(record, "weight", {
    weightKg: "20",
    prescribedDose: "40",
    doseMode: "perDay",
    frequency: "2",
    durationDays: "3",
    maxDoseMg: "",
    maxDailyMg: "",
  }, selectedOption(record));
  assert.equal(perDay.dose, "400 mg per administration · 800 mg/day · 1.6 capsules per administration");
  assert.match(perDay.calculation, /2,400 mg total/);
  assert.equal(perDay.quantity, "9.6 capsules over treatment");
  assert.equal(perDay.plan.cartQuantity, 10);

  const limit = calculateMedicineMode(record, "weight", {
    weightKg: "20",
    prescribedDose: "10",
    doseMode: "perDose",
    frequency: "3",
    durationDays: "5",
    maxDoseMg: "100",
    maxDailyMg: "",
  }, selectedOption(record));
  assert.equal(limit.canApply, false);
  assert.match(limit.warnings[0], /maximum/);

  const recordedLimit = calculateMedicineMode(medicine({ max_single_dose_mg: 150 }), "weight", {
    weightKg: "20",
    prescribedDose: "10",
    doseMode: "perDose",
    frequency: "3",
    durationDays: "5",
    maxDoseMg: "",
    maxDailyMg: "",
  }, selectedOption(record));
  assert.equal(recordedLimit.canApply, false);
  assert.match(recordedLimit.warnings[0], /recorded maximum/);
});

test("liquid calculation converts documented concentration and verified bottle capacity", () => {
  const record = medicine({
    strength: "125 mg/5 mL",
    dosage_form: "Suspension",
    base_unit: "BOTTLE",
    bottle_size_ml: 100,
    stock_on_hand: 8,
  });
  const calculation = calculateMedicineMode(record, "liquid", {
    doseMg: "125",
    frequency: "3",
    durationDays: "7",
  }, selectedOption(record));

  assert.equal(calculation.dose, "5 mL per administration · 105 mL total");
  assert.equal(calculation.plan.cartQuantity, 2);
  assert.equal(calculation.plan.stockDeduction, 2);
  assert.equal(calculation.canApply, true);
});

test("liquid volume regimen calculates and applies whole bottle quantity", () => {
  const record = medicine({
    strength: "",
    dosage_form: "Syrup",
    base_unit: "BOTTLE",
    bottle_size_ml: 30,
    stock_on_hand: 4,
  });
  const calculation = calculateMedicineMode(record, "liquid", {
    doseMl: "5",
    doseUnit: "mL",
    frequency: "1",
    durationDays: "6",
  }, selectedOption(record));

  assert.equal(calculation.dose, "5 mL per administration · 30 mL total");
  assert.equal(calculation.quantity, "1 bottle");
  assert.equal(calculation.plan.cartQuantity, 1);
  assert.equal(calculation.plan.stockDeduction, 1);
  assert.equal(calculation.canApply, true);
});

test("liquid calculation refuses undocumented concentration but uses saved capacity directly", () => {
  const missing = medicine({ strength: "", base_unit: "BOTTLE" });
  const invalid = calculateMedicineMode(missing, "liquid", {
    doseMg: "100",
    frequency: "2",
    durationDays: "3",
  }, selectedOption(missing));
  assert.match(invalid.error, /mg\/mL concentration/);

  const savedCapacity = medicine({
    strength: "125 mg/5 mL",
    base_unit: "BOTTLE",
    bottle_size_ml: 100,
    packaging_verified: false,
  });
  const calculation = calculateMedicineMode(savedCapacity, "liquid", {
    doseMg: "125",
    frequency: "3",
    durationDays: "7",
  }, selectedOption(savedCapacity));
  assert.equal(calculation.plan.cartQuantity, 2);
  assert.equal(calculation.canApply, true);
});

test("quantity mode rounds to configured packages and checks available stock", () => {
  const record = medicine({ allow_open_package: false, stock_on_hand: 35, packaging_unit: "STRIP" });
  const strip = getSellingUnitInfo(record).packageOptions[0];
  const calculation = calculateMedicineMode(record, "quantity", {
    requiredUnits: "25",
    sellingUnit: strip.sellingUnit,
  }, strip);
  assert.equal(calculation.plan.cartQuantity, 2);
  assert.equal(calculation.plan.stockDeduction, 20);
  assert.equal(calculation.plan.difference, -5);
  assert.equal(calculation.canApply, true);

  const shortStock = medicine({ allow_open_package: false, stock_on_hand: 19, packaging_unit: "STRIP" });
  const shortStrip = getSellingUnitInfo(shortStock).packageOptions[0];
  const overStock = calculateMedicineMode(shortStock, "quantity", {
    requiredUnits: "25",
    sellingUnit: shortStrip.sellingUnit,
  }, shortStrip);
  assert.equal(overStock.canApply, false);
  assert.ok(overStock.warnings.some((warning) => /exceeds available stock/.test(warning)));
});

test("injection mode distinguishes vial quantity from volume when only vial strength exists", () => {
  const record = medicine({
    strength: "500 mg/vial",
    dosage_form: "Injection",
    base_unit: "VIAL",
    allow_open_package: false,
    stock_on_hand: 5,
  });
  const calculation = calculateMedicineMode(record, "injection", {
    doseMg: "100",
    frequency: "2",
    durationDays: "3",
  }, selectedOption(record));
  assert.equal(calculation.plan.cartQuantity, 2);
  assert.match(calculation.dose, /labeled unit/);
  assert.match(calculation.warnings[0], /volume cannot be calculated/);
  assert.equal(calculation.canApply, true);
});

test("injection volume uses concentration but does not infer vial count", () => {
  const record = medicine({ strength: "100 mg/5 mL", dosage_form: "Injection", base_unit: "VIAL" });
  const calculation = calculateMedicineMode(record, "injection", {
    doseMg: "100",
    frequency: "2",
    durationDays: "3",
  }, selectedOption(record));
  assert.equal(calculation.dose, "5 mL per administration · 30 mL total");
  assert.equal(calculation.plan, null);
  assert.equal(calculation.canApply, false);
});

test("reconstitution never supplies missing manufacturer instructions or values", () => {
  const missing = calculateMedicineMode(medicine(), "reconstitution", { doseMg: "100" }, selectedOption(medicine()));
  assert.equal(missing.canApply, false);
  assert.match(missing.warnings[0], /not recorded/);

  const documented = medicine({
    reconstitution_instructions: "Follow the manufacturer label for diluent and final concentration.",
  });
  const calculation = calculateMedicineMode(documented, "reconstitution", {
    doseMg: "100",
    finalConcentration: "50",
  }, selectedOption(documented));
  assert.equal(calculation.dose, "2 mL per administration");
});

test("percentage concentration uses the explicit basis and rejects invalid amounts", () => {
  const record = medicine();
  const calculation = calculateMedicineMode(record, "percentage", {
    solute: "5",
    solution: "100",
    basis: "wv",
  }, selectedOption(record));
  assert.equal(calculation.dose, "5% WV");
  assert.match(calculation.warnings[0], /no density assumption/);

  const invalid = calculateMedicineMode(record, "percentage", {
    solute: "6",
    solution: "5",
    basis: "ww",
  }, selectedOption(record));
  assert.match(invalid.error, /cannot exceed/);
});
