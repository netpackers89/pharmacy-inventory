import assert from "node:assert/strict";
import test from "node:test";
import {
  administrationRoutesForForm,
  defaultAdministrationRouteForForm,
  defaultUnitsPerPackageForForm,
  getMedicineSetupStatus,
} from "./medicineSetup.js";

const verified = { generic_name: "Medicine", packaging_verified: true };

test("provides editable packaging defaults by dosage form", () => {
  assert.equal(defaultUnitsPerPackageForForm("Tablet"), 10);
  assert.equal(defaultUnitsPerPackageForForm("Capsule"), 10);
  assert.equal(defaultUnitsPerPackageForForm("Suppository"), 5);
  assert.equal(defaultUnitsPerPackageForForm("Effervescent tablet"), 20);
  assert.equal(defaultUnitsPerPackageForForm("Bottle"), 1);
});

test("suggests administration routes without guessing injection route", () => {
  assert.equal(defaultAdministrationRouteForForm("Capsule"), "PO");
  assert.equal(defaultAdministrationRouteForForm("Eye drops"), "OPH");
  assert.equal(defaultAdministrationRouteForForm("Ear drops"), "OTIC");
  assert.equal(defaultAdministrationRouteForForm("Cream"), "TOP");
  assert.equal(defaultAdministrationRouteForForm("Inhaler"), "INH");
  assert.equal(defaultAdministrationRouteForForm("Rectal suppository"), "PR");
  assert.equal(defaultAdministrationRouteForForm("Vaginal pessary"), "PV");
  assert.equal(defaultAdministrationRouteForForm("Injection"), "");
  assert.deepEqual(administrationRoutesForForm("Tablet"), ["PO", "SL", "BU"]);
  assert.deepEqual(administrationRoutesForForm("Injection"), ["IV", "IM", "SC"]);
});

test("reports missing dosage form and stock base unit as incomplete", () => {
  assert.equal(getMedicineSetupStatus({ ...verified, base_unit: "TABLET" }).status, "INCOMPLETE");
  assert.equal(getMedicineSetupStatus({ ...verified, dosage_form: "Tablet" }).status, "INCOMPLETE");
});

test("reports contradictory base units and package factors as invalid", () => {
  assert.equal(getMedicineSetupStatus({
    ...verified,
    dosage_form: "Tablet",
    base_unit: "CAPSULE",
    units_per_strip: 10,
  }).status, "INVALID");
  assert.equal(getMedicineSetupStatus({
    ...verified,
    dosage_form: "Capsule",
    base_unit: "CAPSULE",
    units_per_strip: 10,
    strips_per_inner_box: 5,
    inner_boxes_per_outer_box: 4,
  }).status, "COMPLETE");
  assert.equal(getMedicineSetupStatus({
    ...verified,
    dosage_form: "Capsule",
    base_unit: "CAPSULE",
    strips_per_inner_box: 5,
  }).status, "INVALID");
  assert.equal(getMedicineSetupStatus({
    ...verified,
    dosage_form: "Tablet",
    base_unit: "TABLET",
    units_per_strip: 1,
  }).status, "INVALID");
});

test("requires liquid capacity and adult defaults, but keeps topical capacity optional", () => {
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Syrup", base_unit: "BOTTLE",
  }).status, "INCOMPLETE");
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Syrup", base_unit: "BOTTLE", bottle_size_ml: 0,
  }).status, "INVALID");
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Syrup", base_unit: "BOTTLE", bottle_size_ml: 100,
    dispense_dose: 5, dispense_frequency: "TID", dispense_duration_days: 5,
  }).status, "COMPLETE");
  for (const form of ["Cream", "Ointment"]) {
    assert.equal(getMedicineSetupStatus({
      ...verified, packaging_verified: false, dosage_form: form, base_unit: "TUBE",
    }).status, "COMPLETE");
  }
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Cream", base_unit: "TUBE", tube_capacity_g: 0,
  }).status, "INVALID");
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Inhaler", base_unit: "UNIT", puff_capacity: 200,
  }).status, "COMPLETE");
});

test("supports vial and ampoule packaging and does not require optional brand or strength", () => {
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Vial", base_unit: "VIAL",
  }).status, "COMPLETE");
  assert.equal(getMedicineSetupStatus({
    ...verified, dosage_form: "Ampoule", base_unit: "AMPOULE",
  }).status, "COMPLETE");
  assert.equal(getMedicineSetupStatus({
    ...verified,
    packaging_verified: false,
    dosage_form: "Tablet",
    base_unit: "TABLET",
    units_per_strip: 10,
  }).status, "UNVERIFIED");
});
