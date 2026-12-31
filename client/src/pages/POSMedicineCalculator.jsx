import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Calculator, X } from "lucide-react";
import { MedicineImage } from "../components/MedicineImage";
import { calculateMedicineMode, parseMedicineStrength } from "./POSMedicineCalculator.js";

const MODES = [
  ["regimen", "Dosage regimen"],
  ["weight", "Weight-based"],
  ["liquid", "Liquid"],
  ["quantity", "Quantity / package"],
  ["injection", "Injection"],
  ["reconstitution", "Reconstitution"],
  ["percentage", "Concentration %"],
];

const INITIAL_VALUES = {
  dose: "",
  frequency: "",
  durationDays: "",
  weightKg: "",
  prescribedDose: "",
  doseMode: "perDose",
  maxDoseMg: "",
  maxDailyMg: "",
  doseMg: "",
  doseMl: "",
  doseUnit: "mL",
  requiredUnits: "",
  sellingUnit: "",
  finalConcentration: "",
  solute: "",
  solution: "",
  basis: "wv",
};

const FIELD_CONFIG = {
  regimen: [
    ["dose", "Dose per administration", "base"],
    ["frequency", "Administrations per day", "times/day", "1"],
    ["durationDays", "Treatment duration", "days", "1"],
  ],
  weight: [
    ["weightKg", "Patient weight", "kg"],
    ["prescribedDose", "Prescribed dose", "dose"],
    ["frequency", "Administrations per day", "times/day", "1"],
    ["durationDays", "Treatment duration", "days", "1"],
    ["maxDoseMg", "Maximum dose per administration", "mg", null, true],
    ["maxDailyMg", "Maximum total daily dose", "mg", null, true],
  ],
  liquid: [
    ["frequency", "Administrations per day", "times/day", "1"],
    ["durationDays", "Treatment duration", "days", "1"],
  ],
  quantity: [["requiredUnits", "Required quantity", "base"]],
  injection: [
    ["doseMg", "Prescribed dose per administration", "mg"],
    ["frequency", "Administrations per day", "times/day", "1"],
    ["durationDays", "Treatment duration", "days", "1"],
  ],
  reconstitution: [
    ["doseMg", "Prescribed dose", "mg", null, true],
    ["finalConcentration", "Resulting concentration from label", "mg/mL", null, true],
  ],
  percentage: [
    ["solute", "Solute amount", "basis"],
    ["solution", "Total solution amount", "basis"],
  ],
};

const administrationsPerDay = {
  QD: 1,
  BID: 2,
  TID: 3,
  QID: 4,
  Q4H: 6,
  Q6H: 4,
  Q8H: 3,
  Q12H: 2,
};

export function POSMedicineCalculator({ medicine, unitInfo, onClose, onApply }) {
  const [mode, setMode] = useState("regimen");
  const [valuesByMode, setValuesByMode] = useState(() => ({
    regimen: {
      dose: medicine.dose_per_admin ?? "",
      frequency: administrationsPerDay[medicine.frequency_code] || "",
      durationDays: medicine.duration_days ?? "",
    },
  }));
  const values = { ...INITIAL_VALUES, ...(valuesByMode[mode] || {}) };
  const parsedStrength = useMemo(() => parseMedicineStrength(medicine?.strength), [medicine?.strength]);
  const selectedSellingUnit = mode === "quantity" && values.sellingUnit
    ? values.sellingUnit
    : medicine.selling_unit;
  const sellingOption = unitInfo.packageOptions.find((option) => option.sellingUnit === selectedSellingUnit) ||
    {
      sellingUnit: medicine.selling_unit,
      sellingUnitLabel: medicine.selling_unit_label,
      stockUnitsPerSellingUnit: medicine.stock_units_per_selling_unit,
    };
  const calculation = useMemo(
    () => calculateMedicineMode(medicine, mode, values, sellingOption),
    [medicine, mode, values, sellingOption]
  );
  const calculationFields = mode === "liquid"
    ? [
        values.doseUnit === "mg"
          ? ["doseMg", "Prescribed dose per administration", "mg"]
          : ["doseMl", "Prescribed volume per administration", "mL"],
          ...FIELD_CONFIG.liquid,
        ]
    : FIELD_CONFIG[mode];
  const baseUnitLabel = unitInfo.baseUnitLabel || medicine.base_unit || "stock unit";
  const instructions = medicine.reconstitution_instructions || medicine.reconstitution_notes || medicine.reconstitution;
  const bottleCapacity = medicine.bottle_size_ml || medicine.batch_bottle_size_ml;
  const unitPrice = Number(medicine.current_price) /
    Math.max(1, Number(medicine.strip_size) || 1) *
    Math.max(1, Number(sellingOption?.stockUnitsPerSellingUnit) || 1);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const updateValue = (field, value) =>
    setValuesByMode((current) => ({ ...current, [mode]: { ...(current[mode] || {}), [field]: value } }));

  const fieldLabel = (label, unitKey) => {
    if (unitKey === "base") return `${label} (${baseUnitLabel})`;
    if (unitKey === "dose") return values.doseMode === "perDay" ? "mg/kg/day" : "mg/kg/dose";
    if (unitKey === "basis") {
      if (mode === "percentage" && values.basis === "vv") return label === "Solute amount" ? "mL" : "mL";
      if (mode === "percentage" && values.basis === "ww") return "g";
      return label === "Solute amount" ? "g" : "mL";
    }
    return unitKey;
  };

  const renderField = ([name, label, unitKey, step = "any", optional = false]) => (
    <label className="pos-mcalc-field" key={name}>
      <span>{label}{optional ? " · optional" : ""} <small>{fieldLabel(label, unitKey)}</small></span>
      <input
        type="number"
        min="0"
        step={step}
        inputMode="decimal"
        value={values[name]}
        onChange={(event) => updateValue(name, event.target.value)}
      />
    </label>
  );

  const apply = () => {
    if (!calculation?.canApply || !calculation.plan) return;
    onApply(calculation.plan.cartQuantity, sellingOption);
  };

  return (
    <div className="modal-overlay pos-mcalc-overlay" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="modal-card pos-mcalc-modal" role="dialog" aria-modal="true" aria-labelledby="pos-mcalc-title">
        <header className="pos-mcalc-header">
          <div className="pos-mcalc-medicine">
            <MedicineImage className="medicine-image" src={medicine.image_url} alt="" />
            <div>
              <span className="pos-modal-eyebrow">Selected cart medicine</span>
              <h2 id="pos-mcalc-title">{medicine.brand_name || medicine.generic_name}</h2>
              <p>{[medicine.generic_name, medicine.strength, medicine.dosage_form].filter(Boolean).join(" · ") || "Medicine details incomplete"}</p>
              <span className="pos-mcalc-stock">Available: {medicine.stock_on_hand} {baseUnitLabel}</span>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close calculator"><X size={19} /></button>
        </header>

        <nav className="pos-mcalc-tabs" aria-label="Calculation mode">
          {MODES.map(([id, label]) => (
            <button type="button" key={id} className={mode === id ? "active" : ""}
              aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>
          ))}
        </nav>

        <div className="pos-mcalc-body">
          {mode === "weight" && (
            <>
              <label className="pos-mcalc-field">
                <span>Dose basis</span>
                <select value={values.doseMode} onChange={(event) => updateValue("doseMode", event.target.value)}>
                  <option value="perDose">mg/kg/dose</option>
                  <option value="perDay">mg/kg/day</option>
                </select>
              </label>
              {(medicine.max_single_dose_mg || medicine.maximum_single_dose_mg || medicine.max_dose_mg ||
                medicine.maximum_dose_mg || medicine.max_daily_dose_mg || medicine.maximum_daily_dose_mg) && (
                <p className="pos-mcalc-record">
                  Recorded limits: {medicine.max_single_dose_mg || medicine.maximum_single_dose_mg ||
                    medicine.max_dose_mg || medicine.maximum_dose_mg
                    ? `${medicine.max_single_dose_mg || medicine.maximum_single_dose_mg || medicine.max_dose_mg || medicine.maximum_dose_mg} mg per administration`
                    : ""}
                  {medicine.max_daily_dose_mg || medicine.maximum_daily_dose_mg
                    ? ` · ${medicine.max_daily_dose_mg || medicine.maximum_daily_dose_mg} mg/day`
                    : ""}
                </p>
              )}
            </>
          )}
          {mode === "percentage" && (
            <label className="pos-mcalc-field">
              <span>Concentration basis</span>
              <select value={values.basis} onChange={(event) => updateValue("basis", event.target.value)}>
                <option value="wv">% w/v · g per 100 mL</option>
                <option value="ww">% w/w · g per 100 g</option>
                <option value="vv">% v/v · mL per 100 mL</option>
              </select>
            </label>
          )}
          {mode === "quantity" && (
            <label className="pos-mcalc-field">
              <span>Package used for dispensing</span>
              <select value={selectedSellingUnit} onChange={(event) => updateValue("sellingUnit", event.target.value)}>
                {unitInfo.packageOptions.map((option) => (
                  <option key={option.sellingUnit} value={option.sellingUnit}>
                    {option.sellingUnitLabel} · {option.stockUnitsPerSellingUnit} {baseUnitLabel} each
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === "reconstitution" && (
            <div className="pos-mcalc-record">
              <strong>Manufacturer instructions</strong>
              <p>{instructions || "Not recorded. Do not infer a diluent, reconstitution volume, or final concentration."}</p>
              {parsedStrength.mgPerMl && <small>Recorded medicine concentration: {parsedStrength.mgPerMl} mg/mL</small>}
            </div>
          )}
          {mode === "liquid" && (
            <>
              <label className="pos-mcalc-field">
                <span>Dose entered as</span>
                <select value={values.doseUnit} onChange={(event) => updateValue("doseUnit", event.target.value)}>
                  <option value="mL">Volume (mL)</option>
                  <option value="mg">Medicine amount (mg)</option>
                </select>
              </label>
              <p className="pos-mcalc-record">
                {values.doseUnit === "mg"
                  ? `Product strength: ${parsedStrength.mgPerMl || Number(medicine.concentration_mg_ml)
                    ? `${parsedStrength.mgPerMl || Number(medicine.concentration_mg_ml)} mg/mL from ${medicine.strength || "recorded concentration"}`
                    : "No supported mg/mL concentration is recorded."}`
                  : "Enter the prescribed liquid volume directly; a concentration is not needed for bottle-quantity calculation."}
                {bottleCapacity ? ` · Package capacity: ${bottleCapacity} mL` : " · Package capacity not recorded"}
              </p>
            </>
          )}
          {mode === "injection" && (
            <p className="pos-mcalc-record">
              Strength: {medicine.strength || "not recorded"}{parsedStrength.mgPerMl ? ` · ${parsedStrength.mgPerMl} mg/mL` : ""}
              {parsedStrength.mgPerUnit ? ` · ${parsedStrength.mgPerUnit} mg per labeled unit` : ""}
            </p>
          )}
          {mode === "regimen" && (
            <p className="pos-mcalc-record">Enter the prescribed amount in the medicine's inventory unit. This calculator does not select or recommend a prescription.</p>
          )}

          <div className="pos-mcalc-fields">
            {calculationFields.map(renderField)}
          </div>

          {calculation && (
            <section className={`pos-mcalc-result${calculation.error ? " has-error" : ""}`} aria-live="polite">
              {calculation.error ? (
                <p role="alert">{calculation.error}</p>
              ) : (
                <>
                  <span className="pos-modal-eyebrow">{calculation.title}</span>
                  {calculation.dose && <strong className="pos-mcalc-result-main">{calculation.dose}</strong>}
                  {calculation.quantity && <strong className="pos-mcalc-result-quantity">{calculation.quantity}</strong>}
                  {calculation.entered && <p><b>Entered values:</b> {calculation.entered}</p>}
                  {calculation.formula && <p><b>Formula:</b> {calculation.formula}</p>}
                  {calculation.calculation && <p><b>Calculation:</b> {calculation.calculation}</p>}
                  {calculation.plan && (
                    <p className="pos-mcalc-stock-impact">
                      Cart will contain {calculation.plan.cartQuantity} {calculation.plan.sellingUnitLabel}(s); supplies {calculation.plan.suppliedQuantity} of {calculation.quantity} {calculation.plan.baseUnitLabel}{calculation.plan.difference < 0 ? `, ${Math.abs(calculation.plan.difference)} short` : calculation.plan.difference > 0 ? `, ${calculation.plan.difference} extra` : ""}; deduct {calculation.plan.stockDeduction} {calculation.plan.baseUnitLabel}.
                      {" "}Stock: {medicine.stock_on_hand} → {calculation.plan.remainingStock}.
                      {unitPrice > 0 && (
                        <> Price per {calculation.plan.sellingUnitLabel}: ETB {unitPrice.toFixed(2)} · Line total: ETB {(unitPrice * calculation.plan.cartQuantity).toFixed(2)}.</>
                      )}
                    </p>
                  )}
                  {calculation.warnings?.map((warning) => (
                    <p className="pos-mcalc-warning" key={warning}><AlertTriangle size={15} />{warning}</p>
                  ))}
                </>
              )}
            </section>
          )}
          {!calculation && (
            <p className="pos-mcalc-prompt">Enter the prescribed values to calculate. Verify units and the source of every value.</p>
          )}

          <p className="pos-mcalc-safety">
            Calculation support only—not a prescribing recommendation. Check the prescription, product label, reliable medicine references, patient factors, and applicable dose limits before dispensing.
          </p>
        </div>

        <footer className="pos-mcalc-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={apply} disabled={!calculation?.canApply}>
            <Calculator size={16} /> Apply to Cart
          </button>
        </footer>
      </section>
    </div>
  );
}
