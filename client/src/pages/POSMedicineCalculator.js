import { getSellingUnitInfo, suggestSellingPackageQuantity } from "./POSDispensing.js";

const positive = (value) => value !== "" && Number.isFinite(Number(value)) && Number(value) > 0;
const numberText = (value) => Number(value).toLocaleString(undefined, { maximumFractionDigits: 3 });

const convertToMg = (value, unit) => {
  const factors = { mg: 1, mcg: 0.001, ug: 0.001, g: 1000 };
  return Number(value) * factors[unit.toLowerCase()];
};

export const parseMedicineStrength = (strength = "") => {
  const text = String(strength).trim().replace(/μg/gi, "mcg");
  if (text.includes("+")) return { source: text, isCombination: true };
  const concentration = text.match(/(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g)\s*\/\s*(?:(\d+(?:\.\d+)?)\s*)?(ml|millilit(?:er|re)s?)/i);
  if (concentration) {
    const [amount, unit, volume] = [Number(concentration[1]), concentration[2], Number(concentration[3] || 1)];
    if (volume > 0) return { mgPerMl: convertToMg(amount, unit) / volume, source: text };
  }

  const perUnit = text.match(/(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g)\s*\/\s*(?:per\s*)?(?:tablet|tab|capsule|cap|vial|ampoule|ampule|unit|dose)\b/i);
  if (perUnit) return {
    mgPerUnit: convertToMg(perUnit[1], perUnit[2]),
    unitLabel: perUnit[0].split("/")[1].trim(),
    source: text,
  };

  const amount = text.match(/^\s*(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g)\b/i);
  if (amount) return { mgPerUnit: convertToMg(amount[1], amount[2]), source: text };
  return { source: text };
};

const pickPlan = (medicine, requiredBaseUnits, option) => {
  if (!Number.isFinite(requiredBaseUnits) || requiredBaseUnits <= 0) return null;
  const unitFactor = Math.max(1, Math.floor(Number(option?.stockUnitsPerSellingUnit) || 1));
  const cartQuantity = suggestSellingPackageQuantity(requiredBaseUnits, unitFactor);
  const stockDeduction = cartQuantity * unitFactor;
  const stock = Math.max(0, Math.floor(Number(medicine.stock_on_hand) || 0));
  return {
    cartQuantity,
    stockDeduction,
    suppliedQuantity: stockDeduction,
    difference: stockDeduction - requiredBaseUnits,
    remainingStock: Math.max(0, stock - stockDeduction),
    inStock: stockDeduction <= stock,
    sellingUnitLabel: option?.sellingUnitLabel || "unit",
    baseUnitLabel: getSellingUnitInfo(medicine).baseUnitLabel,
    stockUnitsPerSellingUnit: unitFactor,
  };
};

const result = ({ title, entered, formula, calculation, dose, quantity, plan, warnings = [], error }) => ({
  title,
  entered,
  formula,
  calculation,
  dose,
  quantity,
  plan,
  warnings: [
    ...warnings,
    ...(plan && !plan.inStock ? ["The calculated stock deduction exceeds available stock."] : []),
  ],
  error,
  canApply: !error && Boolean(plan?.inStock && plan.cartQuantity > 0),
});

export const calculateMedicineMode = (medicine, mode, values, sellingOption) => {
  const parsedStrength = {
    ...parseMedicineStrength(medicine?.strength),
    ...(Number(medicine?.concentration_mg_ml) > 0
      ? { mgPerMl: Number(medicine.concentration_mg_ml) }
      : {}),
    ...(Number(medicine?.reconstituted_concentration_mg_ml) > 0
      ? { mgPerMl: Number(medicine.reconstituted_concentration_mg_ml) }
      : {}),
  };
  const warnings = [];
  const makePlan = (baseUnits, option = sellingOption) => pickPlan(medicine, baseUnits, option);
  const frequency = Number(values.frequency);
  const duration = Number(values.durationDays);
  const hasCourse = positive(values.frequency) && Number.isInteger(frequency) &&
    positive(values.durationDays) && Number.isInteger(duration);

  if (mode === "regimen") {
    if ([values.dose, values.frequency, values.durationDays].some((value) => value !== "" && !positive(value))) {
      return result({ title: "Dosage regimen", error: "Dose, administrations per day, and duration must be greater than zero." });
    }
    if (!positive(values.dose) || !hasCourse) return null;
    const exact = Number(values.dose) * frequency * duration;
    const required = Math.ceil(exact);
    const plan = makePlan(required);
    return result({
      title: "Dosage regimen",
      entered: `${values.dose} ${getSellingUnitInfo(medicine).baseUnitLabel} per administration · ${frequency} administrations/day · ${duration} days`,
      formula: "Dose per administration × administrations per day × duration",
      calculation: `${values.dose} × ${frequency} × ${duration} = ${numberText(exact)}; dispense ${required} whole ${getSellingUnitInfo(medicine).baseUnitLabel}`,
      dose: `${numberText(exact)} ${getSellingUnitInfo(medicine).baseUnitLabel} required`,
      quantity: `${plan.cartQuantity} ${plan.sellingUnitLabel}(s)`,
      plan,
    });
  }

  if (mode === "weight") {
    if ([values.weightKg, values.prescribedDose, values.frequency, values.durationDays, values.maxDoseMg, values.maxDailyMg]
      .some((value) => value !== "" && value !== undefined && value !== null && !positive(value))) {
      return result({ title: "Pediatric weight-based dose", error: "Entered values must be positive. Leave optional maximums blank when none are prescribed." });
    }
    if (!positive(values.weightKg) || !positive(values.prescribedDose) || !positive(values.frequency) ||
        !Number.isInteger(frequency) || (values.durationDays !== "" && !positive(values.durationDays))) return null;
    const weight = Number(values.weightKg);
    const prescribed = Number(values.prescribedDose);
    const doseMg = values.doseMode === "perDay" ? weight * prescribed / frequency : weight * prescribed;
    const dailyMg = values.doseMode === "perDay" ? weight * prescribed : doseMg * frequency;
    const totalMg = values.durationDays ? dailyMg * Number(values.durationDays) : null;
    const mgPerDose = parsedStrength.mgPerUnit || parsedStrength.mgPerMl;
    const doseUnit = parsedStrength.mgPerMl ? "mL" : getSellingUnitInfo(medicine).baseUnitLabel;
    const perDoseQty = mgPerDose ? doseMg / mgPerDose : null;
    const totalQty = totalMg !== null && mgPerDose ? totalMg / mgPerDose : null;
    let plan = null;
    if (totalQty !== null) {
      const baseUnits = parsedStrength.mgPerMl && /bottle/i.test(String(medicine.base_unit || ""))
        ? (Number(medicine.bottle_size_ml || medicine.batch_bottle_size_ml) > 0
          ? totalQty / Number(medicine.bottle_size_ml || medicine.batch_bottle_size_ml) : null)
        : totalQty;
      if (baseUnits !== null) plan = makePlan(Math.ceil(baseUnits));
      else warnings.push("Bottle capacity is missing, so treatment volume cannot be converted to bottle stock.");
    }
    if (!mgPerDose) warnings.push("Medicine strength is not in a supported mg-per-unit or mg/mL format; dose cannot be converted to stock quantity.");
    const configuredMaxDose = Number(
      medicine.max_single_dose_mg ?? medicine.maximum_single_dose_mg ??
      medicine.max_dose_mg ?? medicine.maximum_dose_mg
    );
    const configuredMaxDaily = Number(medicine.max_daily_dose_mg ?? medicine.maximum_daily_dose_mg);
    const maxDose = positive(values.maxDoseMg) ? Number(values.maxDoseMg) : configuredMaxDose;
    const maxDaily = positive(values.maxDailyMg) ? Number(values.maxDailyMg) : configuredMaxDaily;
    if (maxDose > 0 && doseMg > maxDose) warnings.push(`Calculated dose per administration exceeds the ${values.maxDoseMg ? "entered" : "recorded"} maximum of ${numberText(maxDose)} mg.`);
    if (maxDaily > 0 && dailyMg > maxDaily) warnings.push(`Calculated total daily dose exceeds the ${values.maxDailyMg ? "entered" : "recorded"} maximum of ${numberText(maxDaily)} mg.`);
    const exceedsLimit = warnings.some((warning) => warning.includes("exceeds the "));
    return result({
      title: "Pediatric weight-based dose",
      entered: `${weight} kg · ${prescribed} ${values.doseMode === "perDay" ? "mg/kg/day" : "mg/kg/dose"} · ${frequency} administrations/day${values.durationDays ? ` · ${values.durationDays} days` : ""}`,
      formula: values.doseMode === "perDay"
        ? "Daily dose = weight × mg/kg/day; dose per administration = daily dose / administrations per day"
        : "Dose per administration = weight × mg/kg/dose; daily dose = dose × administrations per day",
      calculation: `${numberText(doseMg)} mg per administration · ${numberText(dailyMg)} mg/day${totalMg !== null ? ` · ${numberText(totalMg)} mg total` : ""}`,
      dose: `${numberText(doseMg)} mg per administration · ${numberText(dailyMg)} mg/day${perDoseQty !== null ? ` · ${numberText(perDoseQty)} ${doseUnit} per administration` : ""}`,
      quantity: totalQty !== null ? `${numberText(totalQty)} ${doseUnit} over treatment` : null,
      plan: exceedsLimit ? null : plan,
      warnings,
    });
  }

  if (mode === "liquid") {
    const doseIsVolume = values.doseUnit === "mL" ||
      (!values.doseUnit && positive(values.doseMl));
    const enteredDose = doseIsVolume ? values.doseMl : values.doseMg;
    if ([enteredDose, values.frequency, values.durationDays]
      .some((value) => value !== "" && !positive(value))) {
      return result({ title: "Liquid medication", error: "Dose, frequency, and duration must be greater than zero." });
    }
    if (!positive(enteredDose) || !hasCourse) return null;

    const concentration = parsedStrength.mgPerMl;
    if (!doseIsVolume && !concentration) {
      return result({
        title: "Liquid medication",
        error: "The medicine record does not contain a supported mg/mL concentration. Enter the prescribed dose in mL or verify the product information.",
      });
    }

    const doseMg = doseIsVolume ? null : Number(values.doseMg);
    const volumePerDose = doseIsVolume ? Number(values.doseMl) : doseMg / concentration;
    const totalMl = volumePerDose * frequency * duration;
    const capacity = Number(medicine.bottle_size_ml || medicine.batch_bottle_size_ml);
    let plan = null;
    if (/bottle/i.test(String(medicine.base_unit || "")) && capacity > 0) {
      plan = makePlan(Math.ceil(totalMl / capacity));
    } else {
      warnings.push("Treatment volume is calculated, but verified bottle capacity is unavailable; no bottle stock quantity is suggested.");
    }
    return result({
      title: "Liquid medication",
      entered: doseIsVolume
        ? `${numberText(volumePerDose)} mL per administration · ${frequency} administrations/day · ${duration} days`
        : `${numberText(doseMg)} mg per administration · ${frequency} administrations/day · ${duration} days · ${numberText(concentration)} mg/mL`,
      formula: doseIsVolume
        ? "Total volume = prescribed volume per administration × administrations per day × duration"
        : "Volume per administration = prescribed dose / concentration; total volume = volume per administration × frequency × duration",
      calculation: doseIsVolume
        ? `${numberText(volumePerDose)} mL × ${frequency} × ${duration} = ${numberText(totalMl)} mL total`
        : `${numberText(doseMg)} mg / ${numberText(concentration)} mg/mL = ${numberText(volumePerDose)} mL per administration; total = ${numberText(totalMl)} mL`,
      dose: `${numberText(volumePerDose)} mL per administration · ${numberText(totalMl)} mL total`,
      quantity: plan
        ? `${plan.cartQuantity} ${plan.sellingUnitLabel}${plan.cartQuantity === 1 ? "" : "s"}`
        : null,
      plan,
      warnings,
    });
  }

  if (mode === "injection") {
    if ([values.doseMg, values.frequency, values.durationDays].some((value) => value !== "" && !positive(value))) {
      return result({ title: mode === "liquid" ? "Liquid medication" : "Injection dose and volume", error: "Dose, frequency, and duration must be greater than zero." });
    }
    if (!positive(values.doseMg) || !hasCourse) return null;
    if (mode === "injection" && !parsedStrength.mgPerMl && parsedStrength.mgPerUnit) {
      const doseMg = Number(values.doseMg);
      const totalMg = doseMg * frequency * duration;
      const plan = makePlan(Math.ceil(totalMg / parsedStrength.mgPerUnit));
      return result({
        title: "Injection dose and vial quantity",
        entered: `${doseMg} mg per administration · ${frequency} administrations/day · ${duration} days · ${numberText(parsedStrength.mgPerUnit)} mg per labeled ${parsedStrength.unitLabel || "unit"}`,
        formula: "Total labeled units = (dose per administration × administrations per day × duration) / mg per labeled unit; administration volume requires mg/mL concentration.",
        calculation: `${doseMg} × ${frequency} × ${duration} = ${numberText(totalMg)} mg total; ${numberText(totalMg)} / ${numberText(parsedStrength.mgPerUnit)} = ${plan.cartQuantity} whole labeled unit(s)`,
        dose: `${numberText(doseMg / parsedStrength.mgPerUnit)} labeled unit(s) per administration · ${numberText(totalMg)} mg total`,
        quantity: `${plan.cartQuantity} ${plan.sellingUnitLabel}(s)`,
        plan,
        warnings: ["No mg/mL concentration is recorded, so administration volume cannot be calculated."],
      });
    }
    if (!parsedStrength.mgPerMl) {
      return result({
        title: mode === "liquid" ? "Liquid medication" : "Injection dose and volume",
        error: "The medicine record does not contain a supported mg/mL concentration. Verify and update the product information before calculating volume.",
      });
    }
    const doseMg = Number(values.doseMg);
    const volumePerDose = doseMg / parsedStrength.mgPerMl;
    const totalMl = volumePerDose * frequency * duration;
    const capacity = Number(medicine.bottle_size_ml || medicine.batch_bottle_size_ml);
    let plan = null;
    if (mode === "injection" && parsedStrength.mgPerUnit) {
      plan = makePlan(Math.ceil(doseMg * frequency * duration / parsedStrength.mgPerUnit));
    } else if (mode === "liquid" && /bottle/i.test(String(medicine.base_unit || "")) && capacity > 0) {
      plan = makePlan(Math.ceil(totalMl / capacity));
    } else {
      warnings.push(mode === "injection"
        ? "Volume is calculated, but a labeled mg-per-vial/ampoule strength is required to estimate stock units."
        : "Treatment volume is calculated, but package capacity is unavailable; no bottle stock quantity is suggested.");
    }
    return result({
      title: mode === "liquid" ? "Liquid medication" : "Injection dose and volume",
      entered: `${doseMg} mg per administration · ${frequency} administrations/day · ${duration} days · ${numberText(parsedStrength.mgPerMl)} mg/mL`,
      formula: "Volume per administration = prescribed dose / concentration; total volume = volume per administration × frequency × duration",
      calculation: `${numberText(doseMg)} mg / ${numberText(parsedStrength.mgPerMl)} mg/mL = ${numberText(volumePerDose)} mL per administration; total = ${numberText(totalMl)} mL`,
      dose: `${numberText(volumePerDose)} mL per administration · ${numberText(totalMl)} mL total${mode === "injection" && parsedStrength.mgPerUnit ? ` · ${numberText(doseMg / parsedStrength.mgPerUnit)} labeled unit(s) per dose` : ""}`,
      quantity: plan ? `${plan.cartQuantity} ${plan.sellingUnitLabel}(s)${mode === "injection" ? ` · based on ${numberText(parsedStrength.mgPerUnit)} mg per labeled unit` : ""}` : null,
      plan,
      warnings,
    });
  }

  if (mode === "quantity") {
    if (values.requiredUnits !== "" && !positive(values.requiredUnits)) {
      return result({ title: "Quantity and package", error: "Required stock units must be a positive number." });
    }
    if (!positive(values.requiredUnits)) return null;
    const info = getSellingUnitInfo(medicine);
    const option = info.packageOptions.find((entry) => entry.sellingUnit === values.sellingUnit) || sellingOption;
    const required = Math.ceil(Number(values.requiredUnits));
    const factor = Math.max(1, Number(option?.stockUnitsPerSellingUnit) || 1);
    const plan = makePlan(required, option);
    const partialAllowed = medicine.allow_open_package === true || medicine.allow_open_package === "true";
    return result({
      title: "Quantity and package",
      entered: `${required} ${info.baseUnitLabel} required · ${factor} ${info.baseUnitLabel} per ${option?.sellingUnitLabel || "unit"}`,
      formula: "Required stock units / units per selected package; round up to a whole package",
      calculation: `${required} / ${factor} = ${numberText(required / factor)} ${option?.sellingUnitLabel || "unit"}; dispense ${plan.cartQuantity}`,
      dose: `${required} ${info.baseUnitLabel} requested`,
      quantity: `${plan.cartQuantity} ${plan.sellingUnitLabel}(s) · ${plan.stockDeduction} ${info.baseUnitLabel} stock deduction`,
      plan,
      warnings: partialAllowed ? ["Partial package dispensing is allowed by this medicine's saved configuration."] :
        factor > 1 ? ["Partial packages are not enabled; stock deduction rounds up to a full package."] : [],
    });
  }

  if (mode === "reconstitution") {
    const instructions = medicine.reconstitution_instructions || medicine.reconstitution_notes || medicine.reconstitution;
    const storedConcentration = Number(medicine.reconstituted_concentration_mg_ml);
    const concentration = storedConcentration > 0 ? storedConcentration : Number(values.finalConcentration);
    if (!instructions) warnings.push("Manufacturer reconstitution instructions are not recorded. Do not infer a diluent or reconstitution volume.");
    if (!instructions || !Number.isFinite(concentration) || concentration <= 0) {
      return result({
        title: "Reconstitution",
        entered: instructions ? String(instructions) : "No manufacturer instructions recorded",
        formula: "Use only manufacturer-provided directions and a concentration explicitly recorded or verified from those directions.",
        calculation: null,
        dose: null,
        warnings,
        error: instructions
          ? "Enter the resulting concentration from the manufacturer's instructions to calculate administration volume."
          : undefined,
      });
    }
    if (values.doseMg !== "" && !positive(values.doseMg)) return result({ title: "Reconstitution", error: "Dose must be greater than zero." });
    if (!positive(values.doseMg)) return result({ title: "Reconstitution", entered: String(instructions), formula: "Volume = prescribed dose / documented resulting concentration", warnings });
    const volume = Number(values.doseMg) / concentration;
    return result({
      title: "Reconstitution",
      entered: `${values.doseMg} mg · documented concentration ${numberText(concentration)} mg/mL · ${instructions}`,
      formula: "Administration volume (mL) = prescribed dose (mg) / documented concentration (mg/mL)",
      calculation: `${values.doseMg} / ${numberText(concentration)} = ${numberText(volume)} mL`,
      dose: `${numberText(volume)} mL per administration`,
      warnings,
    });
  }

  if (mode === "percentage") {
    if (values.solute !== "" && (!Number.isFinite(Number(values.solute)) || Number(values.solute) < 0)) {
      return result({ title: "Percentage concentration", error: "Solute must be zero or greater." });
    }
    if (values.solution !== "" && !positive(values.solution)) {
      return result({ title: "Percentage concentration", error: "Total solution amount must be greater than zero." });
    }
    if (values.solute === "" || !positive(values.solution)) return null;
    const solute = Number(values.solute);
    const solution = Number(values.solution);
    if (values.basis !== "wv" && solute > solution) return result({ title: "Percentage concentration", error: "Solute amount cannot exceed total solution amount." });
    const basis = values.basis || "wv";
    const units = { ww: ["g", "g"], vv: ["mL", "mL"], wv: ["g", "mL"] }[basis];
    const percentage = solute / solution * 100;
    return result({
      title: "Percentage concentration",
      entered: `${solute} ${units[0]} solute · ${solution} ${units[1]} total solution`,
      formula: "(solute / total solution) × 100; use matching units except for % w/v",
      calculation: `(${solute} / ${solution}) × 100 = ${numberText(percentage)}%`,
      dose: `${numberText(percentage)}% ${basis.toUpperCase()}`,
      warnings: basis === "wv" ? ["% w/v means grams per 100 mL; no density assumption is made."] : [],
    });
  }

  return null;
};
