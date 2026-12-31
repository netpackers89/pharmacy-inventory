export const FREQUENCIES = [
  { code: "QD", label: "QD — Once daily", per_day: 1 },
  { code: "BID", label: "BID — Twice daily", per_day: 2 },
  { code: "TID", label: "TID — Three times daily", per_day: 3 },
  { code: "QID", label: "QID — Four times daily", per_day: 4 },
  { code: "QOD", label: "QOD — Every other day", per_day: 0.5 },
  { code: "Q4H", label: "Q4H — Every 4 hours", per_day: 6 },
  { code: "Q6H", label: "Q6H — Every 6 hours", per_day: 4 },
  { code: "Q8H", label: "Q8H — Every 8 hours", per_day: 3 },
  { code: "Q12H", label: "Q12H — Every 12 hours", per_day: 2 },
  { code: "QW", label: "QW — Once weekly", per_day: 1 / 7 },
  { code: "BIW", label: "BIW — Twice weekly", per_day: 2 / 7 },
  { code: "PRN", label: "PRN — As needed", per_day: null },
  { code: "STAT", label: "STAT — Immediately (single dose)", per_day: null },
];

const numberOr = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const token = (value) => String(value || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
const normalizeBaseUnit = (value) => ({
  TAB: "TABLET",
  TABS: "TABLET",
  TABLETS: "TABLET",
  CAP: "CAPSULE",
  CAPS: "CAPSULE",
  CAPSULES: "CAPSULE",
  SACH: "SACHET",
  SACHETS: "SACHET",
  SUPPOSITORIES: "SUPPOSITORY",
  PIECES: "PIECE",
})[token(value)] || token(value);

export const requiresPrescriptionDispensing = (value) =>
  ["PRESCRIPTION", "CONTROLLED"].includes(String(value || "").trim().toUpperCase());

export const hasCompleteRegimen = (item) => {
  const frequency = FREQUENCIES.find((entry) => entry.code === item.frequency_code);
  return numberOr(item.dose_per_admin) > 0 &&
    Boolean(frequency) &&
    (frequency.per_day === null ||
      (Number.isInteger(Number(item.duration_days)) && Number(item.duration_days) >= 1));
};

export const suggestSellingPackageQuantity = (requiredBaseUnits, unitsPerPackage = 1) => {
  const required = Number(requiredBaseUnits);
  if (!Number.isFinite(required) || required <= 0) return 0;
  const factor = Math.max(1, Math.floor(numberOr(unitsPerPackage, 1)));
  return Math.max(1, Math.floor(required / factor));
};

export const getDispensingKind = (medicine) => {
  const baseUnit = normalizeBaseUnit(medicine?.base_unit);
  const form = token(medicine?.dosage_form ?? medicine?.dosageForm);

  if (/POWDER|STARCH|SACHET/.test(form)) return "package";
  if (["TABLET", "CAPSULE", "SACHET", "SUPPOSITORY", "PIECE"].includes(baseUnit) ||
      /(^|_)(TABLET|TABS?|CAPSULES?|CAPS?|SACHETS?|SUPPOSITORIES|SUPPOSITORY)(_|$)/.test(form)) {
    return "countable";
  }
  if (["BOTTLE", "ML", "MILLILITER", "MILLILITRE"].includes(baseUnit) ||
      /(^|_)(SYRUP|SUSPENSION|SUSP|ORAL_SOLUTION|ORAL_SOLN|ORAL_LIQUID|ORAL_DROPS?|SOLUTION|DROPS?)(_|$)/.test(form)) {
    return "liquid";
  }
  if (["PUFF", "PUFFS", "DEVICE"].includes(baseUnit) ||
      /(^|_)(INHALER|METERED_DOSE|MDI|DPI|INSULIN_PEN|PEN|NASAL_SPRAY)(_|$)/.test(form)) {
    return "device";
  }
  if (["TUBE", "JAR"].includes(baseUnit) ||
      /(^|_)(CREAM|OINTMENT|GEL|LOTION|TUBE|JAR|PASTE|TOPICAL)(_|$)/.test(form)) {
    return "package";
  }
  if (["VIAL", "AMPOULE", "INJECTION"].includes(baseUnit) ||
      /(^|_)(VIAL|AMPOULE|INJECTION|INJECTABLE)(_|$)/.test(form)) {
    return "package";
  }
  if (["BOTTLE", "TUBE", "JAR", "VIAL", "AMPOULE", "INJECTION", "DEVICE", "PIECE"].includes(baseUnit)) {
    return "single";
  }
  return "unknown";
};

export const usesTabletDoseMath = (medicine) => getDispensingKind(medicine) === "countable";
export const isSyrupMedicine = (medicine) => getDispensingKind(medicine) === "liquid";
export const requiresAdultPatientConfirmation = (medicine) =>
  requiresPrescriptionDispensing(medicine?.prescription_type) && isSyrupMedicine(medicine);
export const isInhalerMedicine = (medicine) => getDispensingKind(medicine) === "device";
export const isPackageOnlyMedicine = (medicine) => getDispensingKind(medicine) === "package";
export const requiresRegimenCalculation = (medicine) =>
  ["countable", "liquid", "device"].includes(getDispensingKind(medicine));

const getCountableLabel = (medicine) => {
  const form = token(medicine?.dosage_form);
  const base = normalizeBaseUnit(medicine?.base_unit);
  if (/(^|_)(CAPSULES?|CAPS?)(_|$)/.test(form) || base === "CAPSULE") return "capsule";
  if (/(^|_)(TABLETS?|TABS?)(_|$)/.test(form) || base === "TABLET") return "tablet";
  if (/(^|_)(SACHETS?|SACH)(_|$)/.test(form) || base === "SACHET") return "sachet";
  if (/SUPPOSITORY/.test(form) || base === "SUPPOSITORY") return "suppository";
  if (base === "PIECE") return "piece";
  return "unit";
};

export const getSellingUnitInfo = (medicine) => {
  const kind = getDispensingKind(medicine);
  const baseUnit = normalizeBaseUnit(medicine?.base_unit);
  const form = token(medicine?.dosage_form ?? medicine?.dosageForm);

  if (kind === "countable") {
    const baseLabel = getCountableLabel(medicine);
    const rawUnitsPerStrip = numberOr(
      medicine?.units_per_strip ??
        (String(medicine?.packaging_unit || "").toUpperCase() === "STRIP"
          ? medicine?.strip_size
          : 0)
    );
    const formSupportsStrip = /(^|_)(TABLETS?|TABS?|CAPSULES?|CAPS?|SUPPOSITORIES|SUPPOSITORY)(_|$)/.test(form);
    const baseSupportsStrip = ["TABLET", "CAPSULE", "SUPPOSITORY"].includes(baseUnit);
    const stripRequired = formSupportsStrip || baseSupportsStrip;
    const unitsPerStrip = stripRequired ? rawUnitsPerStrip : 0;
    const packageLabel = /EFFERVESCENT/.test(form) ? "tube / pack" : "strip";
    const configured = Number.isInteger(unitsPerStrip) && unitsPerStrip > 1
      ? [["STRIP", unitsPerStrip, packageLabel]]
      : [];
    const singleUnitOption = {
      sellingUnit: "SINGLE_DOSE",
      sellingUnitLabel: baseLabel,
      stockUnitsPerSellingUnit: 1,
    };
    const configuredOptions = configured.map(([sellingUnit, factor, sellingUnitLabel]) => ({
        sellingUnit,
        sellingUnitLabel,
        stockUnitsPerSellingUnit: factor,
      }));
    const preferred = configured.find(([unit]) =>
      unit === String(medicine?.packaging_unit || "").toUpperCase()
    );
    const allowOpenPackage = medicine?.allow_open_package === true ||
      medicine?.allow_open_package === "true";
    const chosen = preferred || configured[0] || null;
    const packageOptions = allowOpenPackage
      ? [singleUnitOption, ...configuredOptions]
      : [...configuredOptions, singleUnitOption];
    const fallbackOption = {
      sellingUnit: "SINGLE_DOSE",
      sellingUnitLabel: baseLabel,
      stockUnitsPerSellingUnit: 1,
    };
    const defaultOption = chosen
      ? {
          sellingUnit: chosen[0],
          sellingUnitLabel: chosen[2],
          stockUnitsPerSellingUnit: chosen[1],
        }
      : packageOptions[0] || fallbackOption;
    return {
      ...defaultOption,
      baseUnitLabel: `${baseLabel}s`,
      doseUnitLabel: baseLabel,
      calculationKind: "countable",
      canOpenPackage: true,
      packageConfigMissing: stripRequired && configured.length === 0,
      packageOptions,
    };
  }

  const labels = {
    BOTTLE: "bottle",
    TUBE: "tube",
    JAR: "jar",
    SACHET: "sachet",
    VIAL: "vial",
    AMPOULE: "ampoule",
    INJECTION: "injection",
    DEVICE: "device",
    UNIT: "unit",
  };
  const sellingUnitLabel = /POWDER|STARCH/.test(form)
    ? "container"
    : kind === "device"
    ? (baseUnit === "UNIT" ? "inhaler" : labels[baseUnit] || "inhaler")
    : labels[baseUnit] || (kind === "liquid" ? "bottle" : "unit");
  return {
    sellingUnit: "SINGLE_DOSE",
    sellingUnitLabel,
    stockUnitsPerSellingUnit: 1,
    baseUnitLabel: `${sellingUnitLabel}s`,
    doseUnitLabel: kind === "liquid" ? "mL" : kind === "device" ? "puff" : sellingUnitLabel,
    calculationKind: kind,
    packageConfigMissing: false,
    packageOptions: [{
      sellingUnit: "SINGLE_DOSE",
      sellingUnitLabel,
      stockUnitsPerSellingUnit: 1,
    }],
    packageSizeLabel: medicine?.bottle_size_ml
      ? `${medicine.bottle_size_ml} mL`
      : medicine?.tube_capacity_g
        ? `${medicine.tube_capacity_g} g`
        : medicine?.puff_capacity
          ? `${medicine.puff_capacity} doses`
      : medicine?.mass && medicine?.mass_unit
        ? `${medicine.mass} ${medicine.mass_unit}`
        : "",
  };
};

export const calculateMedicineQuantity = (medicine, form = {}) => {
  const unitInfo = getSellingUnitInfo(medicine);
  const selectedUnit = unitInfo.packageOptions.find(
    (option) => option.sellingUnit === form.sellingUnit
  ) || unitInfo;
  const dose = Math.max(0, numberOr(form.dose));
  const frequency = FREQUENCIES.find((entry) => entry.code === form.frequency);
  const timesPerDay = frequency?.per_day ?? null;
  const duration = Math.max(0, numberOr(form.days));
  const regimenReady = dose > 0 && Boolean(frequency) &&
    (timesPerDay === null ||
      (Number.isInteger(Number(form.days)) && Number(form.days) >= 1));
  const baseResult = {
    sellingUnit: selectedUnit.sellingUnit,
    sellingUnitLabel: selectedUnit.sellingUnitLabel,
    stockUnitsPerSellingUnit: selectedUnit.stockUnitsPerSellingUnit,
    packageOptions: unitInfo.packageOptions,
    baseUnitLabel: unitInfo.baseUnitLabel,
    quantity: 0,
    calculatedQty: 0,
    requiredQty: 0,
    packageChoices: [],
    mixedPackagePlan: null,
    ready: false,
    formula: "",
  };

  if (unitInfo.calculationKind === "countable") {
    if (!regimenReady) {
      return {
        ...baseResult,
        formula: "Enter the verified prescribed dose, frequency, and duration.",
      };
    }
    const requiredQty = Math.ceil(timesPerDay === null ? dose : dose * timesPerDay * duration);
    const factor = Math.max(1, numberOr(selectedUnit.stockUnitsPerSellingUnit, 1));
    const calculatedQty = suggestSellingPackageQuantity(requiredQty, factor);
    const roundedUpQty = Math.ceil(requiredQty / factor);
    const suppliedQty = calculatedQty * factor;
    const difference = suppliedQty - requiredQty;
    const allowOpenPackage = medicine.allow_open_package === true || medicine.allow_open_package === "true";
    const stripOption = unitInfo.packageOptions.find((option) => option.sellingUnit === "STRIP");
    const mixedFactor = Math.max(1, numberOr(stripOption?.stockUnitsPerSellingUnit, 1));
    const looseQty = requiredQty % mixedFactor;
    const mixedPackagePlan = stripOption && allowOpenPackage && looseQty > 0
      ? {
          packageQty: Math.floor(requiredQty / mixedFactor),
          packageLabel: stripOption.sellingUnitLabel,
          looseQty,
          looseLabel: unitInfo.doseUnitLabel,
          exactQty: requiredQty,
        }
      : null;
    const packageChoices = selectedUnit.sellingUnit === "SINGLE_DOSE" ||
      requiredQty % factor === 0
      ? []
      : [
          ...(Math.floor(requiredQty / factor) > 0 ? [{
            quantity: Math.floor(requiredQty / factor),
            suppliedQty: Math.floor(requiredQty / factor) * factor,
            difference: Math.floor(requiredQty / factor) * factor - requiredQty,
          }] : []),
          {
            quantity: roundedUpQty,
            suppliedQty: roundedUpQty * factor,
            difference: roundedUpQty * factor - requiredQty,
          },
        ];
    const formula = timesPerDay === null
      ? `${dose} ${unitInfo.doseUnitLabel}(s) — ${frequency.code} = ${requiredQty} ${unitInfo.baseUnitLabel}`
      : `${dose} × ${timesPerDay} times/day × ${duration} days = ${requiredQty} ${unitInfo.baseUnitLabel}`;
    return {
      ...baseResult,
      ready: true,
      quantity: calculatedQty,
      calculatedQty,
      suggestedQty: calculatedQty,
      requiredQty,
      suppliedQty,
      difference,
      singleDoses: requiredQty,
      packageChoices,
      mixedPackagePlan,
      formula: selectedUnit.sellingUnit === "SINGLE_DOSE"
        ? formula
        : `${formula}; ${calculatedQty} ${selectedUnit.sellingUnitLabel}(s) supplies ${calculatedQty * factor} ${unitInfo.baseUnitLabel}`,
    };
  }

  if (unitInfo.calculationKind === "liquid") {
    const totalMl = regimenReady
      ? Math.max(0, timesPerDay === null ? dose : dose * timesPerDay * duration)
      : 0;
    const bottleMl = Math.max(0, numberOr(
      form.bottleVolumeMl,
      numberOr(medicine?.batch_bottle_size_ml ?? medicine?.bottle_size_ml)
    ));
    if (!regimenReady || bottleMl <= 0) {
      return {
        ...baseResult,
        unit: "mL",
        totalMl,
        bottleMl,
        needsBottleConfig: bottleMl <= 0,
        formula: regimenReady
          ? `${totalMl} mL required; enter and verify bottle capacity to calculate bottles.`
          : "Enter dose in mL, frequency, and duration.",
      };
    }
    const bottleCount = Math.ceil(totalMl / bottleMl);
    const purchasedMl = bottleCount * bottleMl;
    return {
      ...baseResult,
      ready: true,
      quantity: bottleCount,
      calculatedQty: bottleCount,
      requiredQty: bottleCount,
      unit: "mL",
      bottleCount,
      totalMl,
      bottleMl,
      purchasedMl,
      unusedMl: purchasedMl - totalMl,
      formula: `${dose} mL × ${timesPerDay ?? 1}${timesPerDay === null ? "" : ` × ${duration} days`} = ${totalMl} mL; ${bottleCount} × ${bottleMl} mL bottle(s), ${purchasedMl - totalMl} mL extra.`,
    };
  }

  if (unitInfo.calculationKind === "device") {
    const puffCapacity = Math.max(0, numberOr(form.puffCapacity, numberOr(medicine?.puff_capacity)));
    if (!regimenReady || puffCapacity <= 0) {
      return {
        ...baseResult,
        suggestedQty: 1,
        totalPuffs: regimenReady
          ? Math.ceil(timesPerDay === null ? dose : dose * timesPerDay * duration)
          : 0,
        needsPackageConfig: puffCapacity <= 0,
        formula: puffCapacity <= 0
          ? "Device capacity is unavailable; one device is suggested for pharmacist confirmation."
          : "Enter the verified device dose, frequency, and duration.",
      };
    }
    const totalPuffs = Math.ceil(timesPerDay === null ? dose : dose * timesPerDay * duration);
    const calculatedQty = Math.ceil(totalPuffs / puffCapacity);
    return {
      ...baseResult,
      ready: true,
      quantity: calculatedQty,
      calculatedQty,
      requiredQty: calculatedQty,
      totalPuffs,
      puffCapacity,
      formula: `${dose} puff(s) × ${timesPerDay ?? 1}${timesPerDay === null ? "" : ` × ${duration} days`} = ${totalPuffs} puffs; ${calculatedQty} device(s) at ${puffCapacity} puffs each.`,
    };
  }

  if (unitInfo.calculationKind === "package" || unitInfo.calculationKind === "single") {
    return {
      ...baseResult,
      suggestedQty: 1,
      manualOnly: true,
      formula: `One ${selectedUnit.sellingUnitLabel} is suggested. Verify the prescription and adjust quantity manually.`,
    };
  }

  return {
    ...baseResult,
    metadataMissing: true,
    formula: "Dosage form or base unit is unrecognized. Correct the medicine record and enter quantity manually.",
  };
};

export const getMissingPackageInfo = (medicine = {}) => {
  const kind = getDispensingKind(medicine);
  const form = token(medicine?.dosage_form ?? medicine?.dosageForm);
  const bottleCapacity = numberOr(medicine?.batch_bottle_size_ml ?? medicine?.bottle_size_ml);
  if (kind === "liquid" && bottleCapacity <= 0) {
    return { field: "bottle_size_ml", label: "Bottle capacity", unit: "mL", min: "0.01", step: "any" };
  }
  if (["TABLET", "CAPSULE", "SUPPOSITORY"].includes(normalizeBaseUnit(medicine?.base_unit)) ||
      /TABLET|CAPSULE|SUPPOSITORY/.test(form)) {
    if (getSellingUnitInfo(medicine).packageConfigMissing) {
      const label = /SUPPOSITORY/.test(form) ? "Suppositories per strip"
        : /EFFERVESCENT/.test(form) ? "Tablets per package" : "Units per strip";
      return { field: "units_per_strip", label, unit: "pieces", min: "2", step: "1" };
    }
  }
  return null;
};

export const getStockSafeSuggestedQuantity = (calculation, availableStock) => {
  if (!calculation?.ready) return 0;
  const quantity = Math.floor(numberOr(calculation.quantity));
  const unitsPerSellingUnit = Math.max(1, numberOr(calculation.stockUnitsPerSellingUnit, 1));
  const stock = Math.max(0, numberOr(availableStock));
  return quantity > 0 && quantity * unitsPerSellingUnit <= stock ? quantity : 0;
};
