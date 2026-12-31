import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateMedicineQuantity,
  getStockSafeSuggestedQuantity,
  getSellingUnitInfo,
  suggestSellingPackageQuantity,
  getMissingPackageInfo,
  isInhalerMedicine,
  isPackageOnlyMedicine,
  isSyrupMedicine,
  requiresAdultPatientConfirmation,
  requiresPrescriptionDispensing,
  usesTabletDoseMath,
} from "./POSDispensing.js";

test("recognizes capsule abbreviations from dosage form and base unit", () => {
  const capsule = { dosage_form: "CAP", base_unit: "CAP" };
  const result = calculateMedicineQuantity(capsule, {
    dose: 1,
    frequency: "TID",
    days: 7,
  });

  assert.equal(usesTabletDoseMath(capsule), true);
  assert.equal(getSellingUnitInfo(capsule).sellingUnitLabel, "capsule");
  assert.equal(result.calculatedQty, 21);
  assert.equal(result.singleDoses, 21);
});

test("suggests the configured package count without hiding required-unit differences", () => {
  assert.deepEqual([5, 10, 20, 21, 30].map((required) =>
    suggestSellingPackageQuantity(required, 10)
  ), [1, 1, 2, 2, 3]);
});

test("uses each medicine's verified tablet and capsule strip factors", () => {
  for (const [dosage_form, base_unit, label] of [
    ["Tablet", "TABLET", "strip"],
    ["Capsule", "CAPSULE", "strip"],
  ]) {
    const medicine = {
      dosage_form,
      base_unit,
      units_per_strip: 10,
      packaging_verified: true,
      allow_open_package: false,
    };
    const units = getSellingUnitInfo(medicine);
    const calculation = calculateMedicineQuantity(medicine, {
      dose: 1,
      frequency: "BID",
      days: 5,
      sellingUnit: units.sellingUnit,
    });

    assert.equal(units.sellingUnitLabel, label);
    assert.equal(units.stockUnitsPerSellingUnit, 10);
    assert.equal(calculation.calculatedQty, 1);
    assert.equal(calculation.requiredQty, 10);
  }
});

test("shows exact strip plus loose-unit quantity when opening a package is allowed", () => {
  const capsule = {
    dosage_form: "Capsule",
    base_unit: "CAPSULE",
    units_per_strip: 10,
    allow_open_package: true,
  };
  const calculation = calculateMedicineQuantity(capsule, {
    dose: 1,
    frequency: "TID",
    days: 7,
    sellingUnit: "STRIP",
  });

  assert.equal(calculation.requiredQty, 21);
  assert.deepEqual(calculation.mixedPackagePlan, {
    packageQty: 2,
    packageLabel: "strip",
    looseQty: 1,
    looseLabel: "capsule",
    exactQty: 21,
  });

  const defaultUnitCalculation = calculateMedicineQuantity(capsule, {
    dose: 1,
    frequency: "TID",
    days: 7,
  });
  assert.deepEqual(defaultUnitCalculation.mixedPackagePlan, calculation.mixedPackagePlan);
});

test("uses dosage form when base unit is generic, without inferring form from names", () => {
  const capsule = { dosage_form: "Capsule", base_unit: "UNIT", generic_name: "Amoxicillin" };
  const unknown = { dosage_form: "", base_unit: "UNIT", generic_name: "Amoxicillin capsule" };

  assert.equal(usesTabletDoseMath(capsule), true);
  assert.equal(usesTabletDoseMath(unknown), false);
  assert.equal(calculateMedicineQuantity(unknown, {}).metadataMissing, true);
});

test("keeps prescription status separate from dosage-form detection", () => {
  assert.equal(requiresPrescriptionDispensing("PRESCRIPTION"), true);
  assert.equal(requiresPrescriptionDispensing("CONTROLLED"), true);
  assert.equal(requiresPrescriptionDispensing("OTC"), false);
  assert.equal(requiresPrescriptionDispensing(""), false);
  assert.equal(requiresAdultPatientConfirmation({
    dosage_form: "Syrup",
    base_unit: "BOTTLE",
    prescription_type: "PRESCRIPTION",
  }), true);
  assert.equal(requiresAdultPatientConfirmation({
    dosage_form: "Syrup",
    base_unit: "BOTTLE",
    prescription_type: "OTC",
  }), false);
});

test("calculates liquid bottle quantity and flags missing capacity", () => {
  const syrup = { dosage_form: "Oral suspension", base_unit: "BOTTLE" };
  const result = calculateMedicineQuantity(syrup, {
    dose: 10,
    frequency: "TID",
    days: 5,
    bottleVolumeMl: 100,
    packageVerified: true,
  });
  const missingCapacity = calculateMedicineQuantity(syrup, {
    dose: 10,
    frequency: "TID",
    days: 5,
  });

  assert.equal(isSyrupMedicine(syrup), true);
  assert.equal(result.totalMl, 150);
  assert.equal(result.calculatedQty, 2);
  assert.equal(result.purchasedMl, 200);
  assert.equal(result.unusedMl, 50);
  assert.equal(missingCapacity.needsBottleConfig, true);
  assert.equal(missingCapacity.calculatedQty, 0);
});

test("calculates a 150 mL course as three 60 mL bottles and asks only for missing packaging facts", () => {
  const syrup = { dosage_form: "Suspension", base_unit: "BOTTLE", bottle_size_ml: 60 };
  const calculation = calculateMedicineQuantity(syrup, {
    dose: 5,
    frequency: "TID",
    days: 10,
  });

  assert.equal(calculation.totalMl, 150);
  assert.equal(calculation.bottleMl, 60);
  assert.equal(calculation.calculatedQty, 3);
  assert.equal(getMissingPackageInfo({ dosage_form: "Syrup", base_unit: "BOTTLE" }).field, "bottle_size_ml");
  assert.equal(getMissingPackageInfo({ dosage_form: "Tablet", base_unit: "TABLET" }).field, "units_per_strip");
  assert.equal(getMissingPackageInfo({ dosage_form: "Powder", base_unit: "SACHET" }), null);
});

test("corrected medicine metadata immediately enables the saved bottle conversion", () => {
  const savedSyrup = {
    dosage_form: "Syrup",
    base_unit: "BOTTLE",
    bottle_size_ml: 100,
    packaging_verified: true,
  };
  const calculation = calculateMedicineQuantity(savedSyrup, {
    dose: 5,
    frequency: "TID",
    days: 5,
  });

  assert.equal(calculation.ready, true);
  assert.equal(calculation.totalMl, 75);
  assert.equal(calculation.calculatedQty, 1);
  assert.equal(calculation.bottleMl, 100);
});

test("calculates inhaler packages when capacity is known and suggests one when unknown", () => {
  const inhaler = { dosage_form: "Metered dose inhaler", base_unit: "UNIT", packaging_verified: true };
  const withCapacity = calculateMedicineQuantity(inhaler, {
    dose: 2,
    frequency: "TID",
    days: 14,
    puffCapacity: 200,
  });
  const withoutCapacity = calculateMedicineQuantity(inhaler, {
    dose: 2,
    frequency: "TID",
    days: 14,
  });

  assert.equal(isInhalerMedicine(inhaler), true);
  assert.equal(getSellingUnitInfo(inhaler).sellingUnitLabel, "inhaler");
  assert.equal(withCapacity.totalPuffs, 84);
  assert.equal(withCapacity.calculatedQty, 1);
  assert.equal(withoutCapacity.ready, false);
  assert.equal(withoutCapacity.suggestedQty, 1);
});

test("suggests one topical package without claiming an automatic dose calculation", () => {
  const cream = { dosage_form: "Cream", base_unit: "TUBE" };
  const ointmentJar = { dosage_form: "Ointment", base_unit: "JAR" };
  const result = calculateMedicineQuantity(cream, {});

  assert.equal(isPackageOnlyMedicine(cream), true);
  assert.equal(getSellingUnitInfo(cream).sellingUnitLabel, "tube");
  assert.equal(getSellingUnitInfo(ointmentJar).sellingUnitLabel, "jar");
  assert.equal(result.suggestedQty, 1);
  assert.equal(result.calculatedQty, 0);
  assert.equal(result.manualOnly, true);
});

test("vial and ampoule injections remain package-based manual dispensing units", () => {
  for (const [dosage_form, base_unit, label] of [
    ["Vial", "VIAL", "vial"],
    ["Ampoule", "AMPOULE", "ampoule"],
  ]) {
    const medicine = { dosage_form, base_unit, packaging_verified: true };
    const result = calculateMedicineQuantity(medicine, {});

    assert.equal(isPackageOnlyMedicine(medicine), true);
    assert.equal(getSellingUnitInfo(medicine).sellingUnitLabel, label);
    assert.equal(result.manualOnly, true);
  }
});

test("offers only the configured strip conversion and ignores legacy box hierarchy", () => {
  const medicine = {
    dosage_form: "Capsule",
    base_unit: "CAPSULE",
    allow_open_package: false,
    packaging_verified: true,
    units_per_strip: 10,
    strips_per_inner_box: 10,
    inner_boxes_per_outer_box: 10,
    packaging_unit: "STRIP",
  };
  const unitInfo = getSellingUnitInfo(medicine);
  const result = calculateMedicineQuantity(medicine, {
    dose: 1,
    frequency: "TID",
    days: 7,
    sellingUnit: unitInfo.sellingUnit,
  });

  assert.equal(unitInfo.sellingUnit, "STRIP");
  assert.deepEqual(unitInfo.packageOptions.map(({ sellingUnit, stockUnitsPerSellingUnit }) => ({
    sellingUnit,
    stockUnitsPerSellingUnit,
  })), [
    { sellingUnit: "STRIP", stockUnitsPerSellingUnit: 10 },
    { sellingUnit: "SINGLE_DOSE", stockUnitsPerSellingUnit: 1 },
  ]);
  assert.deepEqual(result.packageChoices.map(({ quantity, suppliedQty, difference }) => ({
    quantity,
    suppliedQty,
    difference,
  })), [
    { quantity: 2, suppliedQty: 20, difference: -1 },
    { quantity: 3, suppliedQty: 30, difference: 9 },
  ]);
  assert.equal(result.calculatedQty, 2);
  assert.equal(result.suppliedQty, 20);
  assert.equal(result.difference, -1);
});

test("uses one configured strip for suppositories and one stock unit for sachets", () => {
  const suppository = getSellingUnitInfo({
    dosage_form: "Suppository",
    base_unit: "PIECE",
    units_per_strip: 5,
    packaging_verified: true,
  });
  const sachet = getSellingUnitInfo({
    dosage_form: "Sachet",
    base_unit: "SACHET",
    units_per_strip: 10,
    strips_per_inner_box: 10,
    packaging_verified: true,
  });

  assert.equal(suppository.sellingUnit, "STRIP");
  assert.equal(suppository.sellingUnitLabel, "strip");
  assert.equal(suppository.stockUnitsPerSellingUnit, 5);
  assert.equal(sachet.sellingUnit, "SINGLE_DOSE");
  assert.equal(sachet.sellingUnitLabel, "sachet");
  assert.equal(sachet.stockUnitsPerSellingUnit, 1);
  assert.equal(sachet.packageConfigMissing, false);
});

test("keeps recommendations within available base-unit stock", () => {
  const medicine = {
    dosage_form: "Capsule",
    base_unit: "CAPSULE",
    allow_open_package: false,
    packaging_verified: true,
    units_per_strip: 10,
    packaging_unit: "STRIP",
  };
  const unit = getSellingUnitInfo(medicine);
  const sealed = calculateMedicineQuantity(medicine, {
    dose: 1,
    frequency: "TID",
    days: 7,
    sellingUnit: unit.sellingUnit,
  });
  const partialMedicine = { ...medicine, allow_open_package: true };
  const partial = calculateMedicineQuantity(partialMedicine, {
    dose: 1,
    frequency: "TID",
    days: 7,
    sellingUnit: "SINGLE_DOSE",
  });

  assert.equal(getStockSafeSuggestedQuantity(sealed, 29), 2);
  assert.equal(getStockSafeSuggestedQuantity(sealed, 20), 2);
  assert.equal(getStockSafeSuggestedQuantity(sealed, 19), 0);
  assert.equal(getStockSafeSuggestedQuantity(partial, 21), 21);
});

test("allows individual-unit sales when strip conversion is missing", () => {
  const medicine = {
    dosage_form: "Tablet",
    base_unit: "TABLET",
    allow_open_package: false,
  };
  const unitInfo = getSellingUnitInfo(medicine);

  assert.equal(unitInfo.packageConfigMissing, true);
  assert.equal(unitInfo.sellingUnit, "SINGLE_DOSE");
  assert.deepEqual(unitInfo.packageOptions.map(({ sellingUnit, stockUnitsPerSellingUnit }) => ({
    sellingUnit,
    stockUnitsPerSellingUnit,
  })), [{ sellingUnit: "SINGLE_DOSE", stockUnitsPerSellingUnit: 1 }]);
});

test("uses saved batch strip conversion without requiring a verification flag", () => {
  const saved = getSellingUnitInfo({
    dosage_form: "Tablet",
    base_unit: "TABLET",
    packaging_unit: "STRIP",
    strip_size: 10,
  });

  assert.equal(saved.stockUnitsPerSellingUnit, 10);
  assert.equal(saved.packageOptions.some(({ sellingUnit }) => sellingUnit === "STRIP"), true);
});
