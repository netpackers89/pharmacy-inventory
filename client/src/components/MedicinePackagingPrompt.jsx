import React, { useEffect, useState } from "react";
import { Save } from "lucide-react";
import { getMissingPackageInfo } from "../pages/POSDispensing";

export const MedicinePackagingPrompt = ({ medicine, onSave, saving = false }) => {
  const missing = getMissingPackageInfo(medicine);
  const [value, setValue] = useState("");

  useEffect(() => {
    setValue("");
  }, [medicine?.medicine_id, missing?.field]);

  if (!missing) return null;

  const submit = (event) => {
    event.preventDefault();
    const quantity = Number(value);
    if (!Number.isFinite(quantity) || quantity < Number(missing.min) ||
        (missing.step === "1" && !Number.isInteger(quantity))) return;
    onSave({ [missing.field]: quantity });
  };

  return (
    <section className="pos-package-prompt" aria-label="Missing package information">
      <div>
        <strong>Package information needed</strong>
        <span>{medicine.brand_name || medicine.generic_name}: {missing.label.toLowerCase()} is not saved. Enter it once to use the POS calculation.</span>
      </div>
      <form onSubmit={submit}>
        <label>
          {missing.label} ({missing.unit})
          <input
            autoFocus
            type="number"
            min={missing.min}
            step={missing.step}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            required
          />
        </label>
        <button type="submit" className="btn btn-primary btn-sm" disabled={saving || !value}>
          <Save size={14} /> {saving ? "Saving…" : "Save information"}
        </button>
      </form>
    </section>
  );
};