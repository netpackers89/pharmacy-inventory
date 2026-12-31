import React, { useEffect, useState } from "react";
import { Save, ShieldCheck } from "lucide-react";
import { getMedicineSetupStatus, packageTypeForMedicine } from "../utils/medicineSetup";
import { FREQUENCIES } from "../pages/POSDispensing";
import "./MedicineSetupVerification.css";

const DOSAGE_FORMS = [
  "TABLET", "CAPSULE", "SYRUP", "SUSPENSION", "ORAL SOLUTION", "ORAL DROPS",
  "CREAM", "OINTMENT", "GEL", "LOTION", "INHALER", "NASAL SPRAY",
  "VIAL", "AMPOULE", "INJECTION", "SACHET", "SUPPOSITORY", "POWDER",
];
const BASE_UNITS = [
  "TABLET", "CAPSULE", "BOTTLE", "TUBE", "JAR", "VIAL", "AMPOULE",
  "INJECTION", "SACHET", "PIECE", "UNIT",
];
const numericOrNull = (value) => value === "" || value === null || value === undefined ? null : Number(value);
const identity = (medicine) => medicine.medicine_name || medicine.name || medicine.generic_name || "Medicine record";

export const MedicineSetupVerification = ({ medicine, onSave, saving = false, missingOnly = false }) => {
  const [draft, setDraft] = useState(medicine || {});
  const [verify, setVerify] = useState(medicine?.packaging_verified === true || medicine?.packaging_verified === "true");
  const [formError, setFormError] = useState("");

  useEffect(() => {
    setDraft(medicine || {});
    setVerify(medicine?.packaging_verified === true || medicine?.packaging_verified === "true");
    setFormError("");
  }, [medicine]);

  const setup = getMedicineSetupStatus({ ...draft, packaging_verified: verify });
  const form = String(draft.dosage_form || "").toLowerCase();
  const isSolid = /tablet|capsule|sachet|powder|suppository/i.test(form) ||
    ["TABLET", "CAPSULE", "SACHET", "PIECE"].includes(String(draft.base_unit || "").toUpperCase());
  const isLiquid = /syrup|susp(?:ension)?|solution|oral liquid|drops?/i.test(form);
  const isTopical = /cream|ointment|gel|lotion|paste|topical/i.test(form);
  const isDevice = /inhaler|metered dose|mdi|dpi|nasal spray|pen/i.test(form);
  const update = (field, value) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setVerify(false);
    setFormError("");
  };
  const isMissing = (field, value) => {
    if (!missingOnly || setup.status === "INVALID") return true;
    if (value === null || value === undefined || String(value).trim() === "") return true;
    return setup.details.some((detail) => ({
      generic_name: "Generic name",
      dosage_form: "Dosage form",
      base_unit: "Stock base unit",
      units_per_strip: "Units per package",
      bottle_size_ml: "Bottle capacity",
      dispense_dose: "Adult dose",
      dispense_frequency: "Adult frequency",
      dispense_duration_days: "Adult duration",
      puff_capacity: "Device capacity",
    }[field] === detail));
  };

  const save = async (verifyNow) => {
    if (verifyNow && !verify) {
      setFormError("Confirm the verification checkbox before saving as verified.");
      return;
    }
    const payload = {
      generic_name: String(draft.generic_name || "").trim(),
      brand_name: String(draft.brand_name || "").trim() || null,
      strength: String(draft.strength || "").trim(),
      dosage_form: String(draft.dosage_form || "").trim(),
      base_unit: String(draft.base_unit || "").trim().toUpperCase(),
      units_per_strip: isSolid ? numericOrNull(draft.units_per_strip) : null,
      strips_per_inner_box: isSolid ? numericOrNull(draft.strips_per_inner_box) : null,
      inner_boxes_per_outer_box: isSolid ? numericOrNull(draft.inner_boxes_per_outer_box) : null,
      bottle_size_ml: isLiquid ? numericOrNull(draft.bottle_size_ml) : null,
      tube_capacity_g: isTopical ? numericOrNull(draft.tube_capacity_g) : null,
      puff_capacity: isDevice ? numericOrNull(draft.puff_capacity) : null,
      ...(isLiquid ? {
        dispense_dose: numericOrNull(draft.dispense_dose),
        dispense_frequency: String(draft.dispense_frequency || "").trim(),
        dispense_duration_days: numericOrNull(draft.dispense_duration_days),
      } : {}),
      allow_open_package: isSolid && Boolean(draft.allow_open_package),
      packaging_verified: verifyNow,
    };
    const nextSetup = getMedicineSetupStatus(payload);
    if (!payload.generic_name || !payload.dosage_form || !payload.base_unit) {
      setFormError("Generic name, dosage form, and stock base unit are required.");
      return;
    }
    if (nextSetup.status === "INVALID") {
      setFormError(nextSetup.details.join(". "));
      return;
    }
    if (verifyNow && nextSetup.status !== "COMPLETE") {
      setFormError(`Complete required fields before verification: ${nextSetup.details.join(", ")}.`);
      return;
    }
    setFormError("");
    try {
      await onSave(payload);
      setVerify(verifyNow);
    } catch (error) {
      setFormError(error.response?.data?.error || error.message || "Could not save medicine setup.");
    }
  };

  return (
    <section className="medicine-setup" aria-label="Medicine Setup and Verification">
      <header className="medicine-setup__header">
        <div>
          <h3>Medicine Setup &amp; Verification</h3>
          <p>Correct this existing medicine record. Stock and batch records are not changed.</p>
        </div>
        <span className={`medicine-setup__status ${setup.status.toLowerCase()}`}>{setup.label}</span>
      </header>

      <div className="medicine-setup__grid">
        <h4>Medicine identification</h4>
        <label className="medicine-setup__wide">Medicine name
          <input value={identity(medicine || {})} readOnly />
          <small>Linked to medicine ID {medicine?.medicine_id ?? medicine?.id ?? "—"}</small>
        </label>
        {isMissing("generic_name", draft.generic_name) && <label>Generic name <span className="required">*</span>
          <input value={draft.generic_name || ""} onChange={(event) => update("generic_name", event.target.value)} />
        </label>}
        {!missingOnly && <label>Brand name <small>Optional</small>
          <input value={draft.brand_name || ""} onChange={(event) => update("brand_name", event.target.value)} />
        </label>}
        {!missingOnly && <label>Strength <small>Optional</small>
          <input value={draft.strength || ""} onChange={(event) => update("strength", event.target.value)} placeholder="e.g. 500 mg or 250 mg/5 mL" />
        </label>}
        {isMissing("dosage_form", draft.dosage_form) && <label>Dosage form <span className="required">*</span>
          <input list="medicine-setup-dosage-forms" value={draft.dosage_form || ""} onChange={(event) => update("dosage_form", event.target.value)} placeholder="Select or enter a form" />
          <datalist id="medicine-setup-dosage-forms">{DOSAGE_FORMS.map((formOption) => <option key={formOption} value={formOption} />)}</datalist>
        </label>}
        {isMissing("base_unit", draft.base_unit) && <label>Stock base unit <span className="required">*</span>
          <select value={draft.base_unit || ""} onChange={(event) => update("base_unit", event.target.value)}>
            <option value="">Select base unit</option>
            {BASE_UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
          </select>
        </label>}

        <h4>Packaging information</h4>
        <label>Package type
          <input value={packageTypeForMedicine(draft)} readOnly />
          <small>Derived from dosage form and stock unit; conversions use the medicine's saved package factors.</small>
        </label>
        {isSolid && (
          <>
            {isMissing("units_per_strip", draft.units_per_strip) && <label>Units per package <span className="required">*</span>
              <input type="number" min="2" step="1" value={draft.units_per_strip ?? ""} onChange={(event) => update("units_per_strip", event.target.value)} placeholder={/sachet|powder/i.test(form) ? "e.g. actual sachets per pack" : /suppository/i.test(form) ? "e.g. actual units per pack" : "e.g. actual tablets or capsules per strip"} />
            </label>}
            {!missingOnly && <>
            <label>{/sachet|powder/i.test(form) ? "Packs per inner box" : "Strips per inner box"} <small>Optional</small>
              <input type="number" min="2" step="1" value={draft.strips_per_inner_box ?? ""} onChange={(event) => update("strips_per_inner_box", event.target.value)} />
            </label>
            <label>Inner boxes per outer box <small>Optional</small>
              <input type="number" min="2" step="1" value={draft.inner_boxes_per_outer_box ?? ""} onChange={(event) => update("inner_boxes_per_outer_box", event.target.value)} />
            </label>
            <label className="medicine-setup__check">
              <input type="checkbox" checked={Boolean(draft.allow_open_package)} onChange={(event) => update("allow_open_package", event.target.checked)} />
              Allow dispensing individual units from a package
            </label>
            </>}
          </>
        )}
        {isLiquid && <>
          {isMissing("bottle_size_ml", draft.bottle_size_ml) && <label>Bottle capacity (mL) <span className="required">*</span>
            <input type="number" min="0.01" step="any" value={draft.bottle_size_ml ?? ""} onChange={(event) => update("bottle_size_ml", event.target.value)} placeholder="Use the actual label capacity" />
          </label>}
          <h4>Adult default regimen</h4>
          {isMissing("dispense_dose", draft.dispense_dose) && <label>Adult dose (mL per dose) <span className="required">*</span>
            <input type="number" min="0.01" step="any" value={draft.dispense_dose ?? ""} onChange={(event) => update("dispense_dose", event.target.value)} placeholder="Dose from approved medicine information" />
          </label>}
          {isMissing("dispense_frequency", draft.dispense_frequency) && <label>Frequency <span className="required">*</span>
            <select value={draft.dispense_frequency || ""} onChange={(event) => update("dispense_frequency", event.target.value)}>
              <option value="">Select frequency</option>
              {FREQUENCIES.map((frequency) => <option key={frequency.code} value={frequency.code}>{frequency.label}</option>)}
            </select>
          </label>}
          {isMissing("dispense_duration_days", draft.dispense_duration_days) && <label>Duration (days) <span className="required">*</span>
            <input type="number" min="1" step="1" value={draft.dispense_duration_days ?? ""} onChange={(event) => update("dispense_duration_days", event.target.value)} />
          </label>}
          <p className="medicine-setup__hint">These saved defaults are for adult dispensing only. Infant and pediatric automatic dose calculation is disabled.</p>
        </>}
        {isTopical && <p className="medicine-setup__hint">Dispense as one tube or jar. Package weight is optional and is not required for completion.</p>}
        {isDevice && <label>Device capacity (puffs) <span className="required">*</span>
          <input type="number" min="1" step="1" value={draft.puff_capacity ?? ""} onChange={(event) => update("puff_capacity", event.target.value)} placeholder="Enter the labeled dose count" />
        </label>}
        {!isSolid && !isLiquid && !isTopical && !isDevice && (
          <p className="medicine-setup__hint">No additional package conversion is required for this dosage form. Confirm the stock base unit against the product label.</p>
        )}
      </div>

      <label className="medicine-setup__verify">
        <input type="checkbox" checked={verify} onChange={(event) => {
          setVerify(event.target.checked);
          setFormError("");
        }} />
        I confirm these medicine and package details against the product label.
      </label>
      {setup.details.length > 0 && <p className="medicine-setup__details">{setup.details.join(" · ")}</p>}
      {formError && <p className="medicine-setup__error" role="alert">{formError}</p>}
      <div className="medicine-setup__actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={saving} onClick={() => save(false)}>
          <Save size={14} /> {saving ? "Saving…" : "Save setup"}
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={saving || !verify || setup.status === "INCOMPLETE" || setup.status === "INVALID"} onClick={() => save(true)}>
          <ShieldCheck size={14} /> {saving ? "Saving…" : "Save &amp; verify"}
        </button>
      </div>
    </section>
  );
};
