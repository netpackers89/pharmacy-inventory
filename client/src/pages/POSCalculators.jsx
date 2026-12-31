import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Calculator, Pill, RotateCcw, X } from "lucide-react";

const DOSAGE_CATEGORIES = [
  { id: "pediatric", label: "Pediatric" },
  { id: "weight", label: "Weight-based" },
  { id: "iv", label: "IV" },
  { id: "other", label: "Other" },
];

const INITIAL_VALUES = {
  friedAgeMonths: "",
  youngAgeYears: "",
  cowlingAgeNextBirthday: "",
  adultDose: "",
  childWeight: "",
  childHeight: "",
  weightKg: "",
  prescribedDose: "",
  doseMode: "perDose",
  frequency: "",
  durationDays: "",
  volumeMl: "",
  durationHours: "",
  dropFactor: "",
  concentrationMgMl: "",
  requiredDoseMg: "",
  finalVolumeMl: "",
  conversionValue: "",
  conversionType: "g-mg",
  soluteAmount: "",
  solutionAmount: "",
  percentageBasis: "ww",
};

const finitePositive = (value) => value !== "" && Number.isFinite(Number(value)) && Number(value) > 0;
const finiteNonNegative = (value) => value !== "" && Number.isFinite(Number(value)) && Number(value) >= 0;
const numberText = (value, digits = 4) => Number(value).toLocaleString(undefined, { maximumFractionDigits: digits });

export function calculatePediatric(form, rule) {
  if (["fried", "young", "dilling", "cowling"].includes(rule)) {
    const ageField = rule === "fried" ? "friedAgeMonths"
      : rule === "cowling" ? "cowlingAgeNextBirthday" : "youngAgeYears";
    if ([form[ageField], form.adultDose].some((value) => value !== "" && !finitePositive(value))) return { error: "Age and adult dose must both be greater than zero." };
    if (!finitePositive(form[ageField]) || !finitePositive(form.adultDose)) return null;
    const age = Number(form[ageField]);
    const adultDose = Number(form.adultDose);
    const rules = {
      fried: {
        title: "Fried's Rule",
        ageLabel: "months",
        formula: "(Age in months / 150) × adult dose",
        factor: age / 150,
      },
      young: {
        title: "Young's Rule",
        ageLabel: "years",
        formula: "(Age in years / (Age in years + 12)) × adult dose",
        factor: age / (age + 12),
      },
      dilling: {
        title: "Dilling's Rule",
        ageLabel: "years",
        formula: "(Age in years / 20) × adult dose",
        factor: age / 20,
      },
      cowling: {
        title: "Cowling's Rule",
        ageLabel: "years at next birthday",
        formula: "(Age at next birthday in years / 24) × adult dose",
        factor: age / 24,
      },
    }[rule];
    const dose = rules.factor * adultDose;
    return {
      title: rules.title,
      inputs: `Age: ${numberText(age)} ${rules.ageLabel} · Adult dose: ${numberText(adultDose)} mg`,
      formula: rules.formula,
      steps: `(${numberText(age)} / ${rule === "young" ? `(${numberText(age)} + 12)` : rule === "fried" ? "150" : rule === "dilling" ? "20" : "24"}) × ${numberText(adultDose)} = ${numberText(dose)} mg`,
      result: `${numberText(dose)} mg (educational estimate)`,
    };
  }
  if (rule === "clark") {
    if ([form.childWeight, form.adultDose].some((value) => value !== "" && !finitePositive(value))) return { error: "Weight and adult dose must both be greater than zero." };
    if (!finitePositive(form.childWeight) || !finitePositive(form.adultDose)) return null;
    const weight = Number(form.childWeight);
    const adultDose = Number(form.adultDose);
    const dose = (weight / 70) * adultDose;
    return {
      title: "Clark's Rule",
      inputs: `Weight: ${numberText(weight)} kg · Adult dose: ${numberText(adultDose)} mg`,
      formula: "(Weight in kg / 70 kg) × adult dose",
      steps: `(${numberText(weight)} / 70) × ${numberText(adultDose)} = ${numberText(dose)} mg`,
      result: `${numberText(dose)} mg (educational estimate)`,
    };
  }
  if ([form.childHeight, form.childWeight, form.adultDose].some((value) => value !== "" && !finitePositive(value))) return { error: "Height, weight, and adult dose must all be greater than zero." };
  if (!finitePositive(form.childHeight) || !finitePositive(form.childWeight) || !finitePositive(form.adultDose)) return null;
  const height = Number(form.childHeight);
  const weight = Number(form.childWeight);
  const adultDose = Number(form.adultDose);
  const bsa = Math.sqrt((height * weight) / 3600);
  const dose = (bsa / 1.73) * adultDose;
  return {
    title: "Body Surface Area (Mosteller)",
    inputs: `Height: ${numberText(height)} cm · Weight: ${numberText(weight)} kg · Adult dose: ${numberText(adultDose)} mg`,
    formula: "BSA = √((height × weight) / 3600); child dose = (BSA / 1.73) × adult dose",
    steps: `BSA = √((${numberText(height)} × ${numberText(weight)}) / 3600) = ${numberText(bsa)} m²; (${numberText(bsa)} / 1.73) × ${numberText(adultDose)} = ${numberText(dose)} mg`,
    result: `${numberText(dose)} mg (educational estimate) · BSA ${numberText(bsa)} m²`,
  };
}

export function calculateWeightBased(form) {
  if ([form.weightKg, form.prescribedDose, form.frequency].some((value) => value !== "" && !finitePositive(value))) {
    return { error: "Weight, prescribed dose, and frequency must be greater than zero." };
  }
  if (!finitePositive(form.weightKg) || !finitePositive(form.prescribedDose) || !finitePositive(form.frequency)) return null;
  if (!Number.isInteger(Number(form.frequency))) return { error: "Administrations per day must be a whole number." };
  if (form.durationDays !== "" && !finitePositive(form.durationDays)) {
    return { error: "Duration must be a positive number of days, or leave it blank." };
  }
  const weight = Number(form.weightKg);
  const prescribed = Number(form.prescribedDose);
  const frequency = Number(form.frequency);
  const dailyDose = form.doseMode === "perDay" ? weight * prescribed : weight * prescribed * frequency;
  const singleDose = form.doseMode === "perDay" ? dailyDose / frequency : weight * prescribed;
  const durationText = form.doseMode === "perDay" ? "mg/kg/day" : "mg/kg/dose";
  const inputs = `Weight: ${numberText(weight)} kg · Prescribed: ${numberText(prescribed)} ${durationText} · Frequency: ${numberText(frequency)} administrations/day`;
  const durationLine = form.durationDays !== ""
    ? ` · Total for ${numberText(Number(form.durationDays))} days: ${numberText(dailyDose * Number(form.durationDays))} mg`
    : "";
  const formula = form.doseMode === "perDay"
    ? "Daily dose = weight × mg/kg/day; dose per administration = daily dose / administrations per day"
    : "Single dose = weight × mg/kg/dose; daily dose = single dose × administrations per day";
  const steps = form.doseMode === "perDay"
    ? `Daily = ${numberText(weight)} × ${numberText(prescribed)} = ${numberText(dailyDose)} mg/day; each administration = ${numberText(dailyDose)} / ${numberText(frequency)} = ${numberText(singleDose)} mg${durationLine}`
    : `Each dose = ${numberText(weight)} × ${numberText(prescribed)} = ${numberText(singleDose)} mg; daily = ${numberText(singleDose)} × ${numberText(frequency)} = ${numberText(dailyDose)} mg/day${durationLine}`;
  return {
    title: form.doseMode === "perDay" ? "Weight-based dose (mg/kg/day)" : "Weight-based dose (mg/kg/dose)",
    inputs,
    formula,
    steps,
    result: `${numberText(singleDose)} mg per administration · ${numberText(dailyDose)} mg/day${form.durationDays !== "" ? ` · ${numberText(dailyDose * Number(form.durationDays))} mg total` : ""}`,
  };
}

export function calculateIv(form, mode) {
  if ([form.volumeMl, form.durationHours].some((value) => value !== "" && !finitePositive(value)) && mode !== "dilution") {
    return { error: "Volume and duration must both be greater than zero." };
  }
  if (mode === "drip" && form.dropFactor !== "" && !finitePositive(form.dropFactor)) {
    return { error: "Drop factor must be greater than zero." };
  }
  if (mode === "dilution" && [form.finalVolumeMl].some((value) => value !== "" && !finitePositive(value))) {
    return { error: "Final volume must be positive, or leave it blank." };
  }
  if (mode === "infusion") {
    if (!finitePositive(form.volumeMl) || !finitePositive(form.durationHours)) return null;
    const volume = Number(form.volumeMl);
    const hours = Number(form.durationHours);
    const rate = volume / hours;
    return {
      title: "IV Infusion Rate",
      inputs: `Volume: ${numberText(volume)} mL · Duration: ${numberText(hours)} hours`,
      formula: "Rate (mL/hour) = total volume / duration",
      steps: `${numberText(volume)} mL / ${numberText(hours)} hours = ${numberText(rate)} mL/hour`,
      result: `${numberText(rate)} mL/hour`,
    };
  }
  if (mode === "drip") {
    if (!finitePositive(form.volumeMl) || !finitePositive(form.durationHours) || !finitePositive(form.dropFactor)) return null;
    const volume = Number(form.volumeMl);
    const hours = Number(form.durationHours);
    const factor = Number(form.dropFactor);
    const rate = (volume * factor) / (hours * 60);
    return {
      title: "IV Drip Rate",
      inputs: `Volume: ${numberText(volume)} mL · Time: ${numberText(hours)} hours · Drop factor: ${numberText(factor)} drops/mL`,
      formula: "Drops/minute = (volume × drop factor) / (time in hours × 60)",
      steps: `(${numberText(volume)} × ${numberText(factor)}) / (${numberText(hours)} × 60) = ${numberText(rate)} drops/minute`,
      result: `${numberText(rate, 2)} drops/minute`,
    };
  }
  if ([form.concentrationMgMl, form.requiredDoseMg].some((value) => value !== "" && !finitePositive(value))) {
    return { error: "Concentration and required dose must both be greater than zero." };
  }
  if (!finitePositive(form.concentrationMgMl) || !finitePositive(form.requiredDoseMg)) return null;
  const concentration = Number(form.concentrationMgMl);
  const dose = Number(form.requiredDoseMg);
  const withdraw = dose / concentration;
  if (form.finalVolumeMl !== "" && !finitePositive(form.finalVolumeMl)) {
    return { error: "Final volume must be positive, or leave it blank." };
  }
  if (form.finalVolumeMl !== "" && withdraw > Number(form.finalVolumeMl)) {
    return { error: "Required stock-solution volume exceeds the final volume entered." };
  }
  const finalLine = form.finalVolumeMl !== ""
    ? ` · Diluent to add: ${numberText(Number(form.finalVolumeMl) - withdraw)} mL to reach ${numberText(Number(form.finalVolumeMl))} mL final volume`
    : "";
  return {
    title: "IV Dilution",
    inputs: `Available concentration: ${numberText(concentration)} mg/mL · Required dose: ${numberText(dose)} mg${form.finalVolumeMl !== "" ? ` · Final volume: ${numberText(Number(form.finalVolumeMl))} mL` : ""}`,
    formula: "Volume to withdraw (mL) = required dose (mg) / concentration (mg/mL)",
    steps: `${numberText(dose)} mg / ${numberText(concentration)} mg/mL = ${numberText(withdraw)} mL${finalLine}`,
    result: `${numberText(withdraw)} mL to withdraw${finalLine}`,
  };
}

export function calculateOther(form, mode) {
  if (mode === "conversion") {
    if (form.conversionValue !== "" && !finiteNonNegative(form.conversionValue)) return { error: "Conversion value must be zero or greater." };
    if (!finiteNonNegative(form.conversionValue)) return null;
    const value = Number(form.conversionValue);
    const conversions = {
      "g-mg": { factor: 1000, resultUnit: "mg", formula: "grams × 1000 = milligrams" },
      "mg-g": { factor: 1 / 1000, resultUnit: "g", formula: "milligrams / 1000 = grams" },
      "mcg-mg": { factor: 1 / 1000, resultUnit: "mg", formula: "micrograms / 1000 = milligrams" },
      "l-ml": { factor: 1000, resultUnit: "mL", formula: "liters × 1000 = milliliters" },
      "ml-l": { factor: 1 / 1000, resultUnit: "L", formula: "milliliters / 1000 = liters" },
    };
    const conversion = conversions[form.conversionType];
    const result = value * conversion.factor;
    const [fromUnit] = form.conversionType.split("-");
    const displayUnits = { g: "g", mg: "mg", mcg: "mcg", l: "L", ml: "mL" };
    return {
      title: "Unit Conversion",
      inputs: `Entered value: ${numberText(value)} ${displayUnits[fromUnit]}`,
      formula: conversion.formula,
      steps: `${numberText(value)} ${displayUnits[fromUnit]} → ${numberText(result)} ${conversion.resultUnit}`,
      result: `${numberText(result)} ${conversion.resultUnit}`,
    };
  }
  if (mode === "percentage") {
    if ([form.soluteAmount].some((value) => value !== "" && !finiteNonNegative(value)) ||
      (form.solutionAmount !== "" && !finitePositive(form.solutionAmount))) {
      return { error: "Amounts must be non-negative, and total solution amount must be greater than zero." };
    }
    if (!finitePositive(form.solutionAmount) || !finiteNonNegative(form.soluteAmount)) return null;
    const solute = Number(form.soluteAmount);
    const solution = Number(form.solutionAmount);
    if (form.percentageBasis !== "wv" && solute > solution) {
      return { error: "Solute amount cannot exceed the total solution amount." };
    }
    const percent = (solute / solution) * 100;
    const basisUnits = {
      ww: ["g", "g", "% w/w (same mass units)"],
      vv: ["mL", "mL", "% v/v (same volume units)"],
      wv: ["g", "mL", "% w/v (g per 100 mL)"],
    }[form.percentageBasis];
    const [soluteUnit, solutionUnit, basis] = basisUnits;
    return {
      title: "Percentage Concentration",
      inputs: `Solute: ${numberText(solute)} ${soluteUnit} · Total solution: ${numberText(solution)} ${solutionUnit}`,
      formula: "(solute amount / total solution amount) × 100",
      steps: `(${numberText(solute)} ${soluteUnit} / ${numberText(solution)} ${solutionUnit}) × 100 = ${numberText(percent)}%`,
      result: `${numberText(percent)}% ${basis}`,
    };
  }
  if ([form.concentrationMgMl, form.requiredDoseMg].some((value) => value !== "" && !finitePositive(value))) {
    return { error: "Required dose and concentration must both be greater than zero." };
  }
  if (!finitePositive(form.concentrationMgMl) || !finitePositive(form.requiredDoseMg)) return null;
  const concentration = Number(form.concentrationMgMl);
  const dose = Number(form.requiredDoseMg);
  const volume = dose / concentration;
  return {
    title: "Liquid Dose Volume",
    inputs: `Required dose: ${numberText(dose)} mg · Available concentration: ${numberText(concentration)} mg/mL`,
    formula: "Volume (mL) = required dose (mg) / concentration (mg/mL)",
    steps: `${numberText(dose)} mg / ${numberText(concentration)} mg/mL = ${numberText(volume)} mL`,
    result: `${numberText(volume)} mL`,
  };
}

export function evaluateExpression(expression) {
  const tokens = expression.match(/(?:\d+\.?\d*|\.\d+)|[+\-*/%]/g) || [];
  if (tokens.join("") !== expression || tokens.length === 0) throw new Error("Enter a valid calculation.");
  let index = 0;
  const parseNumber = () => {
    let sign = 1;
    while (tokens[index] === "+" || tokens[index] === "-") {
      if (tokens[index] === "-") sign *= -1;
      index += 1;
    }
    const token = tokens[index];
    if (!token || !/^(?:\d+\.?\d*|\.\d+)$/.test(token)) throw new Error("Enter a number.");
    index += 1;
    let value = sign * Number(token);
    let isPercent = false;
    while (tokens[index] === "%") {
      value /= 100;
      isPercent = true;
      index += 1;
    }
    return { value, isPercent };
  };
  const parseTerm = () => {
    let left = parseNumber();
    while (tokens[index] === "*" || tokens[index] === "/") {
      const operator = tokens[index++];
      const right = parseNumber();
      if (operator === "/" && right.value === 0) throw new Error("Cannot divide by zero.");
      left = { value: operator === "*" ? left.value * right.value : left.value / right.value, isPercent: false };
    }
    return left;
  };
  let result = parseTerm();
  while (tokens[index] === "+" || tokens[index] === "-") {
    const operator = tokens[index++];
    const right = parseTerm();
    const delta = right.isPercent ? result.value * right.value : right.value;
    result = { value: operator === "+" ? result.value + delta : result.value - delta, isPercent: false };
  }
  if (index !== tokens.length || !Number.isFinite(result.value)) throw new Error("Enter a valid calculation.");
  return result.value;
}

function BasicCalculatorModal({ onClose }) {
  const [expression, setExpression] = useState("");
  const [previousExpression, setPreviousExpression] = useState("");
  const [error, setError] = useState("");

  const display = useMemo(() => {
    if (!expression) return "0";
    try {
      return numberText(evaluateExpression(expression), 10);
    } catch {
      const lastNumber = expression.match(/(?:\d+\.?\d*|\.\d+)$/);
      return lastNumber?.[0] || expression.replaceAll("*", "×").replaceAll("/", "÷");
    }
  }, [expression]);

  const append = (value) => {
    setError("");
    setPreviousExpression("");
    setExpression((current) => {
      if ("+-*/".includes(value)) {
        if (!current && value !== "-") return current;
        if (/[+\-*/]$/.test(current)) return `${current.slice(0, -1)}${value}`;
        return `${current}${value}`;
      }
      if (value === "%") {
        if (!/\d$/.test(current)) return current;
        return `${current}%`;
      }
      if (value === ".") {
        const segment = current.split(/[+\-*/]/).pop() || "";
        if (segment.includes(".")) return current;
        if (!segment || segment.endsWith("%")) return `${current}0.`;
      }
      return `${current}${value}`;
    });
  };

  const clear = () => {
    setExpression("");
    setPreviousExpression("");
    setError("");
  };
  const backspace = () => {
    setError("");
    setPreviousExpression("");
    setExpression((current) => current.slice(0, -1));
  };
  const toggleSign = () => {
    setError("");
    setPreviousExpression("");
    setExpression((current) => {
      if (!current) return "-";
      const match = current.match(/(?:\d+\.?\d*|\.\d+)%?$/);
      if (!match) return current.startsWith("-") ? current.slice(1) : `-${current}`;
      const start = current.length - match[0].length;
      const before = current.slice(0, start);
      const number = match[0].replace(/%$/, "");
      const suffix = match[0].endsWith("%") ? "%" : "";
      if (before.endsWith("-") && before.length > 1 && !/[+\-*/]$/.test(before.slice(0, -1))) {
        return `${before.slice(0, -1)}+-${number}${suffix}`;
      }
      if (before.endsWith("-") && (before.length === 1 || /[+\-*/]$/.test(before.slice(0, -1)))) {
        return `${before.slice(0, -1)}${number}${suffix}`;
      }
      return `${before}-${number}${suffix}`;
    });
  };
  const calculate = () => {
    try {
      const result = evaluateExpression(expression);
      setPreviousExpression(`${expression.replaceAll("*", "×").replaceAll("/", "÷")} =`);
      setExpression(String(Number(result.toPrecision(12))));
      setError("");
    } catch (calculationError) {
      setError(calculationError.message);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") onClose();
      else if (/^\d$/.test(event.key)) append(event.key);
      else if (["+", "-", "*", "/", "%", "."].includes(event.key)) {
        event.preventDefault();
        append(event.key);
      } else if (event.key === "Enter" || event.key === "=") {
        event.preventDefault();
        calculate();
      } else if (event.key === "Backspace") {
        event.preventDefault();
        backspace();
      } else if (event.key.toLowerCase() === "c") clear();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  const keys = [
    { label: "C", action: clear, style: "utility" },
    { label: "+/-", action: toggleSign, style: "utility" },
    { label: "%", action: () => append("%"), style: "operator" },
    { label: "÷", action: () => append("/"), style: "operator" },
    { label: "7", action: () => append("7") },
    { label: "8", action: () => append("8") },
    { label: "9", action: () => append("9") },
    { label: "×", action: () => append("*"), style: "operator" },
    { label: "4", action: () => append("4") },
    { label: "5", action: () => append("5") },
    { label: "6", action: () => append("6") },
    { label: "−", action: () => append("-"), style: "operator" },
    { label: "1", action: () => append("1") },
    { label: "2", action: () => append("2") },
    { label: "3", action: () => append("3") },
    { label: "+", action: () => append("+"), style: "operator" },
    { label: "⌫", action: backspace, style: "utility" },
    { label: "0", action: () => append("0") },
    { label: ".", action: () => append(".") },
    { label: "=", action: calculate, style: "equals" },
  ];

  return (
    <CalculatorModal title="Basic calculator" subtitle="Standard arithmetic · keyboard supported" onClose={onClose} icon={<Calculator size={19} />}>
      <div className="pos-basic-display" aria-live="polite">
        {previousExpression && <small>{previousExpression}</small>}
        <strong>{display}</strong>
        {error && <span role="alert">{error}</span>}
      </div>
      <div className="pos-basic-keypad">
        {keys.map((key) => (
          <button key={key.label} type="button" className={`pos-basic-key ${key.style || ""}`} onClick={key.action} aria-label={key.label === "⌫" ? "Delete last digit" : key.label}>
            {key.label}
          </button>
        ))}
      </div>
    </CalculatorModal>
  );
}

function CalculatorModal({ title, subtitle, icon, onClose, children }) {
  return (
    <div className="modal-overlay pos-modal-overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="modal-card pos-calculator-modal pos-independent-calculator" role="dialog" aria-modal="true" aria-label={title}>
        <header className="pos-modal-header">
          <div className="pos-calculator-title">
            <span className="pos-calculator-icon">{icon}</span>
            <div>
              <span className="pos-modal-eyebrow">NET-PHARMA calculator</span>
              <h2>{title}</h2>
              {subtitle && <p>{subtitle}</p>}
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close calculator"><X size={19} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

function ValueInput({ label, value, onChange, unit, step = "any", optional = false }) {
  return (
    <label className="form-group">
      {label}{unit ? ` (${unit})` : ""}{optional ? " · optional" : ""}
      <input
        type="number"
        min="0"
        step={step}
        inputMode="decimal"
        className="form-control"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function CalculationResult({ calculation }) {
  if (!calculation) return <p className="pos-calculator-prompt">Enter the required values to calculate.</p>;
  if (calculation.error) return <p className="pos-calculator-error" role="alert">{calculation.error}</p>;
  return (
    <section className="pos-dosage-result" aria-live="polite">
      <span className="pos-modal-eyebrow">{calculation.title}</span>
      <strong className="pos-dosage-final">{calculation.result}</strong>
      <p><b>Entered values:</b> {calculation.inputs}</p>
      <p><b>Formula:</b> {calculation.formula}</p>
      <p><b>Calculation:</b> {calculation.steps}</p>
    </section>
  );
}

function DosageCalculatorModal({ onClose }) {
  const [category, setCategory] = useState("pediatric");
  const [pediatricRule, setPediatricRule] = useState("fried");
  const [ivMode, setIvMode] = useState("infusion");
  const [otherMode, setOtherMode] = useState("conversion");
  const [values, setValues] = useState(INITIAL_VALUES);
  const setValue = (key, value) => setValues((current) => ({ ...current, [key]: value }));

  const calculation = useMemo(() => {
    if (category === "pediatric") return calculatePediatric(values, pediatricRule);
    if (category === "weight") return calculateWeightBased(values);
    if (category === "iv") return calculateIv(values, ivMode);
    return calculateOther(values, otherMode);
  }, [category, pediatricRule, ivMode, otherMode, values]);

  const reset = () => setValues(INITIAL_VALUES);
  const selectCategory = (nextCategory) => {
    setCategory(nextCategory);
    reset();
  };

  return (
    <CalculatorModal title="Dosage calculator" subtitle="Independent clinical calculation tools · no medicine record is changed" onClose={onClose} icon={<Pill size={19} />}>
      <nav className="pos-dosage-tabs" aria-label="Dosage calculation categories">
        {DOSAGE_CATEGORIES.map((item) => (
          <button key={item.id} type="button" className={category === item.id ? "active" : ""}
            aria-pressed={category === item.id} onClick={() => selectCategory(item.id)}>{item.label}</button>
        ))}
      </nav>

      <div className="pos-dosage-form">
        {category === "pediatric" && (
          <>
            <label className="form-group">Pediatric formula
              <select className="form-control" value={pediatricRule} onChange={(event) => { setPediatricRule(event.target.value); reset(); }}>
                <option value="fried">Fried's Rule — age in months</option>
                <option value="young">Young's Rule — age in years</option>
                <option value="dilling">Dilling's Rule — age in years</option>
                <option value="cowling">Cowling's Rule — age at next birthday</option>
                <option value="clark">Clark's Rule — weight in kg</option>
                <option value="bsa">BSA — Mosteller formula</option>
              </select>
            </label>
            {pediatricRule === "fried" && <ValueInput label="Age" unit="months" value={values.friedAgeMonths} onChange={(value) => setValue("friedAgeMonths", value)} step="1" />}
            {["young", "dilling"].includes(pediatricRule) && <ValueInput label="Age" unit="years" value={values.youngAgeYears} onChange={(value) => setValue("youngAgeYears", value)} />}
            {pediatricRule === "cowling" && <ValueInput label="Age at next birthday" unit="years" value={values.cowlingAgeNextBirthday} onChange={(value) => setValue("cowlingAgeNextBirthday", value)} step="1" />}
            {["clark", "bsa"].includes(pediatricRule) && <ValueInput label="Child weight" unit="kg" value={values.childWeight} onChange={(value) => setValue("childWeight", value)} />}
            {pediatricRule === "bsa" && <ValueInput label="Height" unit="cm" value={values.childHeight} onChange={(value) => setValue("childHeight", value)} />}
            <ValueInput label="Adult dose" unit="mg" value={values.adultDose} onChange={(value) => setValue("adultDose", value)} />
          </>
        )}

        {category === "weight" && (
          <>
            <ValueInput label="Patient weight" unit="kg" value={values.weightKg} onChange={(value) => setValue("weightKg", value)} />
            <label className="form-group">Prescribed dose basis
              <select className="form-control" value={values.doseMode} onChange={(event) => setValue("doseMode", event.target.value)}>
                <option value="perDose">mg/kg/dose</option>
                <option value="perDay">mg/kg/day</option>
              </select>
            </label>
            <ValueInput label="Prescribed dose" unit={values.doseMode === "perDay" ? "mg/kg/day" : "mg/kg/dose"} value={values.prescribedDose} onChange={(value) => setValue("prescribedDose", value)} />
            <ValueInput label="Administrations per day" unit="times/day" value={values.frequency} onChange={(value) => setValue("frequency", value)} step="1" />
            <ValueInput label="Duration" unit="days" value={values.durationDays} onChange={(value) => setValue("durationDays", value)} step="1" optional />
          </>
        )}

        {category === "iv" && (
          <>
            <label className="form-group">IV calculation
              <select className="form-control" value={ivMode} onChange={(event) => { setIvMode(event.target.value); reset(); }}>
                <option value="infusion">Infusion rate (mL/hour)</option>
                <option value="drip">Drip rate (drops/minute)</option>
                <option value="dilution">Dilution (withdrawal volume)</option>
              </select>
            </label>
            {ivMode !== "dilution" && <ValueInput label="Total fluid volume" unit="mL" value={values.volumeMl} onChange={(value) => setValue("volumeMl", value)} />}
            {ivMode !== "dilution" && <ValueInput label={ivMode === "drip" ? "Infusion time" : "Duration"} unit="hours" value={values.durationHours} onChange={(value) => setValue("durationHours", value)} />}
            {ivMode === "drip" && <ValueInput label="Drop factor" unit="drops/mL" value={values.dropFactor} onChange={(value) => setValue("dropFactor", value)} />}
            {ivMode === "dilution" && (
              <>
                <ValueInput label="Available concentration" unit="mg/mL" value={values.concentrationMgMl} onChange={(value) => setValue("concentrationMgMl", value)} />
                <ValueInput label="Required dose" unit="mg" value={values.requiredDoseMg} onChange={(value) => setValue("requiredDoseMg", value)} />
                <ValueInput label="Final volume" unit="mL" value={values.finalVolumeMl} onChange={(value) => setValue("finalVolumeMl", value)} optional />
              </>
            )}
          </>
        )}

        {category === "other" && (
          <>
            <label className="form-group">Calculation
              <select className="form-control" value={otherMode} onChange={(event) => { setOtherMode(event.target.value); reset(); }}>
                <option value="conversion">Unit conversion</option>
                <option value="percentage">Percentage concentration</option>
                <option value="doseVolume">Liquid dose volume</option>
              </select>
            </label>
            {otherMode === "conversion" && (
              <>
                <label className="form-group">Convert
                  <select className="form-control" value={values.conversionType} onChange={(event) => setValue("conversionType", event.target.value)}>
                    <option value="g-mg">Grams to milligrams (g → mg)</option>
                    <option value="mg-g">Milligrams to grams (mg → g)</option>
                    <option value="mcg-mg">Micrograms to milligrams (mcg → mg)</option>
                    <option value="l-ml">Liters to milliliters (L → mL)</option>
                    <option value="ml-l">Milliliters to liters (mL → L)</option>
                  </select>
                </label>
                <ValueInput label="Value" unit={{ g: "g", mg: "mg", mcg: "mcg", l: "L", ml: "mL" }[values.conversionType.split("-")[0]]} value={values.conversionValue} onChange={(value) => setValue("conversionValue", value)} />
              </>
            )}
            {otherMode === "percentage" && (
              <>
                <label className="form-group">Concentration basis
                  <select className="form-control" value={values.percentageBasis} onChange={(event) => setValue("percentageBasis", event.target.value)}>
                    <option value="ww">% w/w (mass / mass)</option>
                    <option value="vv">% v/v (volume / volume)</option>
                    <option value="wv">% w/v (grams / 100 mL)</option>
                  </select>
                </label>
                <ValueInput label="Solute amount" unit={values.percentageBasis === "vv" ? "mL" : "g"} value={values.soluteAmount} onChange={(value) => setValue("soluteAmount", value)} />
                <ValueInput label="Total solution amount" unit={values.percentageBasis === "ww" ? "g" : "mL"} value={values.solutionAmount} onChange={(value) => setValue("solutionAmount", value)} />
              </>
            )}
            {otherMode === "doseVolume" && (
              <>
                <ValueInput label="Required dose" unit="mg" value={values.requiredDoseMg} onChange={(value) => setValue("requiredDoseMg", value)} />
                <ValueInput label="Available concentration" unit="mg/mL" value={values.concentrationMgMl} onChange={(value) => setValue("concentrationMgMl", value)} />
              </>
            )}
          </>
        )}

        <CalculationResult calculation={calculation} />
      </div>

      <div className="pos-dosage-footer">
        <p className="pos-clinical-warning"><AlertTriangle size={17} /> Historical pediatric rules are educational estimates only, not prescribing or dispensing instructions. Verify medication-specific mg/kg or mg/m² guidance, maximum doses, contraindications, and pharmacist review before dispensing.</p>
        <button type="button" className="btn btn-secondary" onClick={reset}><RotateCcw size={15} /> Clear / Reset</button>
      </div>
    </CalculatorModal>
  );
}

export function POSCalculatorModal({ mode, onClose }) {
  if (mode === "basic") return <BasicCalculatorModal onClose={onClose} />;
  if (mode === "dosage") return <DosageCalculatorModal onClose={onClose} />;
  return null;
}