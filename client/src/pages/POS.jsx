import React, { useEffect, useMemo, useRef, useState } from "react";
import "./POS.css";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Package,
  Pill,
  BookOpen,
  ClipboardList,
  CreditCard,
  Wallet,
  BadgePercent,
  Receipt,
  QrCode,
  Search,
  ShoppingCart,
  Sparkles,
  Boxes,
  CalendarClock,
  Trash2,
  X,
  ShieldCheck,
  Calculator,
  MessageSquareText,
  RefreshCw,
} from "lucide-react";

import { inventoryAPI, medicinesAPI, salesAPI, ddiAPI } from "../services/api";
import { socket } from "../services/socket";
import { useToast } from "../context/ToastContext";
import { EmptyState } from "../components/Feedback";
import { MedicineImage } from "../components/MedicineImage";
import { MedicineLearnModal } from "../components/MedicineLearnModal";
import { MedicinePackagingPrompt } from "../components/MedicinePackagingPrompt";
import { POSMedicineCalculator } from "./POSMedicineCalculator.jsx";
import { POSCalculatorModal } from "./POSCalculators.jsx";
import {
  administrationRoutesForForm,
  defaultAdministrationRouteForForm,
} from "../utils/medicineSetup";
import {
  FREQUENCIES,
  calculateMedicineQuantity,
  getDispensingKind,
  getStockSafeSuggestedQuantity,
  getMissingPackageInfo,
  getSellingUnitInfo,
  hasCompleteRegimen,
  isPackageOnlyMedicine,
  requiresAdultPatientConfirmation,
  requiresPrescriptionDispensing,
  requiresRegimenCalculation,
} from "./POSDispensing";

/*
  POS WORKFLOW (prescription-type driven — there is NO "RX" button)

  Scan/Search
      -> medicine is identified from REAL inventory data
      -> its stored prescription_type controls the workflow automatically:
           OTC          -> simple quantity + checkout
           PRESCRIPTION -> form-specific dose/frequency/duration panel appears,
                           calculated requirement and final selling quantity are
                           shown separately
           CONTROLLED   -> same as prescription + mandatory authorization
                           note enforced by the Express backend at checkout
      -> multi-drug interaction checking runs on every cart change
      -> checkout uses an idempotent operation_id (network retries can
         never create a duplicate sale)

  IMPORTANT:
  POS never creates a medicine or a batch.
  It only consumes existing inventory records.
*/

const ROUTES = [
  { code: "PO", label: "PO — Oral" },
  { code: "SL", label: "SL — Sublingual" },
  { code: "BU", label: "BU — Buccal" },
  { code: "IV", label: "IV — Intravenous" },
  { code: "IM", label: "IM — Intramuscular" },
  { code: "SC", label: "SC — Subcutaneous" },
  { code: "TOP", label: "TOP — Topical" },
  { code: "OPH", label: "OPH — Ophthalmic" },
  { code: "OTIC", label: "OTIC — Otic" },
  { code: "OD", label: "OD — Right eye" },
  { code: "OS", label: "OS — Left eye" },
  { code: "OU", label: "OU — Both eyes" },
  { code: "AD", label: "AD — Right ear" },
  { code: "AS", label: "AS — Left ear" },
  { code: "AU", label: "AU — Both ears" },
  { code: "PR", label: "PR — Rectal" },
  { code: "PV", label: "PV — Vaginal" },
  { code: "INH", label: "INH — Inhalation" },
];

const numberOr = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const getFrequency = (code) =>
  FREQUENCIES.find((frequency) => frequency.code === code) || null;

const getRoute = (code) =>
  ROUTES.find((route) => route.code === code) || null;

const normalizeRxType = (value) => {
  const type = String(value || "").trim().toUpperCase();
  return ["OTC", "PRESCRIPTION", "CONTROLLED"].includes(type) ? type : "MISSING";
};

const pricePerSellingUnit = (item) => {
  // Current batch pricing is authoritative; medicine-level prices may be legacy values.
  const batchBasePrice = numberOr(item.current_price, 0) /
    Math.max(1, numberOr(item.strip_size, 1));
  return batchBasePrice * Math.max(1, numberOr(item.stock_units_per_selling_unit, 1));
};

const lineTotalFor = (item) => {
  return numberOr(item.final_qty, numberOr(item.quantity, 0)) * pricePerSellingUnit(item);
};

const generateCounseling = (item) => {
  const frequency = getFrequency(item.frequency_code);
  const route = getRoute(item.route_of_admin);
  if (!frequency || !hasCompleteRegimen(item)) return "";
  const doseUnit = getSellingUnitInfo(item).doseUnitLabel || "unit";
  const doseText = `${item.dose_per_admin} ${
    doseUnit === "mL"
      ? "mL"
      : `${doseUnit}${Number(item.dose_per_admin) === 1 ? "" : "s"}`
  }`;
  const routePhrase = route
    ? ` via ${route.label.split("—")[1]?.trim() || route.label}`
    : "";

  if (frequency.per_day === null) {
    if (item.frequency_code === "STAT") {
      return `Take ${doseText} immediately${routePhrase}.`;
    }
    return `Take ${doseText} as needed${routePhrase}, according to the pharmacist's instructions.`;
  }

  return `Take ${doseText} ${frequency.label.split("—")[1]?.trim() || frequency.label} for ${item.duration_days} days${routePhrase}. Follow the prescribed course and do not change the dose without professional advice.`;
};

const normalizeMedicine = (medicine) => ({
  ...medicine,
  medicine_id: medicine.medicine_id ?? medicine.id,
  generic_name: medicine.generic_name || medicine.name || "Unknown medicine",
  brand_name: medicine.brand_name || "",
  strength: medicine.strength || "",
  prescription_type: normalizeRxType(medicine.prescription_type),
  stock_on_hand: numberOr(medicine.stock_on_hand ?? medicine.stock_quantity, 0),
  // current_price is the batch package price; strip_size is its base-unit factor.
  current_price: numberOr(
    medicine.current_price ?? medicine.sell_price ?? medicine.price,
    0
  ),
  strip_size: Math.max(
    1,
    Math.floor(
      numberOr(
        medicine.strip_size ??
          medicine.units_per_package ??
          medicine.package_capacity,
        1
      )
    )
  ),
  batch_id: medicine.batch_id ?? null,
  batch_number: medicine.batch_number ?? "",
  expiry_date: medicine.expiry_date ?? null,
  base_unit: medicine.base_unit || "",
  dosage_form: medicine.dosage_form || "",
  route: medicine.route || "",
  image_url: medicine.image_url || null,
  bottle_size_ml: medicine.bottle_size_ml || null,
  tube_capacity_g: medicine.tube_capacity_g || null,
  packaging_verified: medicine.packaging_verified === true || medicine.packaging_verified === "true",
  batch_packaging_verified: medicine.batch_packaging_verified === true || medicine.batch_packaging_verified === "true",
  batch_bottle_size_ml: medicine.batch_bottle_size_ml || medicine.bottle_size_ml || null,
  puff_capacity: medicine.puff_capacity || null,
  dispense_dose: medicine.dispense_dose || null,
  dispense_frequency: medicine.dispense_frequency || null,
  dispense_duration_days: medicine.dispense_duration_days || null,
  dispense_route: medicine.dispense_route || null,
  units_per_strip: medicine.units_per_strip || null,
  strips_per_inner_box: medicine.strips_per_inner_box || null,
  inner_boxes_per_outer_box: medicine.inner_boxes_per_outer_box || null,
  allow_open_package: medicine.allow_open_package !== false,
  sell_price_unit: medicine.sell_price_unit ?? null,
  sell_price_strip: medicine.sell_price_strip ?? null,
  sell_price_inner_box: medicine.sell_price_inner_box ?? null,
  sell_price_outer_box: medicine.sell_price_outer_box ?? null,
  packaging_unit: medicine.packaging_unit ?? null,
});

const calculateDispensing = (item) => {
  return calculateMedicineQuantity(item, {
  dose: item.dose_per_admin,
  frequency: item.frequency_code,
  days: item.duration_days,
  bottleVolumeMl: item.dispense_bottle_size_ml || item.batch_bottle_size_ml || item.bottle_size_ml,
  puffCapacity: item.puff_capacity,
  packageVerified: item.packaging_verified || item.batch_packaging_verified,
  sellingUnit: item.selling_unit,
  });
};

const localDateInputValue = () => {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

const getCartItemKey = (item) => {
  const medicineId = item?.medicine_id ?? item?.id ?? "unknown";
  const batchId = item?.batch_id ?? item?.batch?.id ?? "no-batch";
  return `${medicineId}-${batchId}`;
};

const escapeHtml = (unsafe) => {
  if (!unsafe && unsafe !== 0) return "";
  return String(unsafe).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[m]);
};

export const POS = ({
  onOpenBarcodeScanner,
  scannedMedicine,
  onClearScannedMedicine,
  presetMedicine,
  onClearPresetMedicine,
  cart: cartProp,
  setCart: setCartProp,
}) => {
  const { toast, withLoading } = useToast();

  // Cart is lifted to App so page changes never clear an ongoing sale.
  const [internalCart, setInternalCart] = useState([]);
  const cart = cartProp !== undefined ? cartProp : internalCart;
  const setCart = setCartProp !== undefined ? setCartProp : setInternalCart;

  const [stockList, setStockList] = useState([]);
  const [stockLoading, setStockLoading] = useState(true);
  const [stockError, setStockError] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [savingMedicineSetup, setSavingMedicineSetup] = useState({});
  const [openMedicineSetup, setOpenMedicineSetup] = useState({});
  const [openPrescriptionDetails, setOpenPrescriptionDetails] = useState({});
  const [paymentDetailsOpen, setPaymentDetailsOpen] = useState(true);
  const [calculatorCartKey, setCalculatorCartKey] = useState(null);
  const [showDosageReference, setShowDosageReference] = useState(false);
  const [selectedDetailMedicineId, setSelectedDetailMedicineId] = useState(null);
  const [discountInput, setDiscountInput] = useState("0.00");
  const [additionalChargesInput, setAdditionalChargesInput] = useState("0.00");
  const [paymentMethod, setPaymentMethod] = useState("CASH");
  const [paymentType, setPaymentType] = useState("FULL_CASH");
  const [paidAmountInput, setPaidAmountInput] = useState("0.00");
  const [cashReceivedInput, setCashReceivedInput] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [dueDate, setDueDate] = useState("");

  const [aiWarnings, setAiWarnings] = useState([]);
  const [hasInteractions, setHasInteractions] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);

  const [showInteractionConfirm, setShowInteractionConfirm] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [overrideReason, setOverrideReason] = useState("");

  /*
    IDENTIFICATION HIGHLIGHT — the cart key of the medicine just handed over
    from a "Sell" action. The matching card is ringed and badged for a few
    seconds so the pharmacist can see instantly WHICH medicine was added.
  */
  const [justAddedKey, setJustAddedKey] = useState(null);

  /*
    SUCCESS MODAL STATE — printing is never part of the transaction.
    The sale is committed first; only then is "Print receipt?" offered.
  */
  const [saleResult, setSaleResult] = useState(null); // { sale_id, total, operation_id, items }
  const [showPrintPrompt, setShowPrintPrompt] = useState(false);

  // Idempotency: one operation_id per checkout attempt sequence. A network
  // failure + retry reuses the SAME id, so the backend can de-duplicate.
  const operationIdRef = useRef(null);
  const ensureOperationId = () => {
    if (!operationIdRef.current) {
      operationIdRef.current =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return operationIdRef.current;
  };

  const stockFetchRef = useRef(false);

  /* ── REAL-TIME STOCK ───────────────────────────────────────────────────── */
  const refreshStock = async ({ silent = false } = {}) => {
    if (!silent) setStockLoading(true);
    try {
      const response = await inventoryAPI.getStock();
      const rows = Array.isArray(response.data) ? response.data.map(normalizeMedicine) : [];
      setStockList(rows);
      setStockError(false);
      setLastUpdated(new Date());

      // Live reconciliation: update stock/prices of items already in the
      // cart and warn when a batch price changed while the POS was open.
      setCart((current) =>
        current.map((item) => {
          const fresh = rows.find((r) => r.medicine_id === item.medicine_id);
          if (!fresh) return item;
          const next = {
            ...item,
            stock_on_hand: fresh.stock_on_hand,
            expiry_date: item.batch_id ? item.expiry_date : fresh.expiry_date,
          };
          if (
            !item.batch_id &&
            Number(fresh.current_price) !== Number(item.current_price)
          ) {
            next.current_price = fresh.current_price;
            setTimeout(
              () =>
                toast.warning(
                `Price updated: ${item.generic_name} is now ETB ${pricePerSellingUnit({ ...item, ...fresh }).toFixed(2)} / ${item.selling_unit_label}. Please review the total.`
                ),
              0
            );
          }
          return next;
        })
      );
    } catch {
      setStockError(true);
      if (!silent) {
        setStockList([]);
        toast.error("Unable to retrieve current stock.");
      }
    } finally {
      setStockLoading(false);
    }
  };

  useEffect(() => {
    refreshStock();
    stockFetchRef.current = true;

    // Socket events keep this POS in sync when OTHER counters sell stock.
    socket.connect();
    const onDataUpdated = () => refreshStock({ silent: true });
    socket.on("data_updated", onDataUpdated);

    return () => {
      socket.off("data_updated", onDataUpdated);
      socket.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Scanner integration: scanned medicines join the current sale. */
  useEffect(() => {
    if (!scannedMedicine) return;

    const medicine = normalizeMedicine(scannedMedicine);
    addToCart(medicine);

    if (onClearScannedMedicine) {
      onClearScannedMedicine();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scannedMedicine]);

  /*
   * "Sell" in the Medicine Details view hands the EXACT medicine over.
   * The live stock list is the source of truth (price, batch, stock), so the
   * item is hydrated from it before joining the sale — the pharmacist sees the
   * real, current medicine on the cart card, never a stale copy.
   */
  useEffect(() => {
    if (!presetMedicine?.medicine) return;

    // Wait for inventory: adding before it loads would show no batch/price.
    if (stockLoading) return;

    const preset = normalizeMedicine(presetMedicine.medicine);
    const live =
      stockList.find(
        (row) =>
          row.medicine_id === preset.medicine_id &&
          preset.batch_id &&
          row.batch_id === preset.batch_id
      ) || stockList.find((row) => row.medicine_id === preset.medicine_id);

    const medicine = live ? { ...live, batch_id: preset.batch_id ?? live.batch_id } : null;

    /*
     * POS never invents stock or price: if the medicine has no sellable batch
     * in the live stock list we say so instead of adding a 0.00 line.
     */
    if (stockError && stockList.length === 0) {
      toast.warning(
        `Live stock is unavailable — retry the connection, then add ${preset.generic_name} again.`
      );
    } else if (!medicine) {
      toast.warning(
        `${preset.generic_name} has no sellable batch in inventory — resupply it first.`
      );
    } else {
      addToCart(medicine);
      setJustAddedKey(getCartItemKey(medicine));
    }

    if (onClearPresetMedicine) onClearPresetMedicine();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetMedicine, stockLoading]);

  /* The "just added" ring fades by itself — it must never become a stale flag. */
  useEffect(() => {
    if (!justAddedKey) return;
    const timer = setTimeout(() => setJustAddedKey(null), 6000);
    return () => clearTimeout(timer);
  }, [justAddedKey]);

  /* Drug–drug interaction checking on every cart change. */
  useEffect(() => {
    if (cart.length < 1) {
      setHasInteractions(false);
      setAiWarnings([]);
      setAiLoading(false);
      return;
    }

    let cancelled = false;

    const checkCombination = async () => {
      setAiLoading(true);

      try {
        const response = await ddiAPI.check(cart);
        if (cancelled) return;

        const data = response.data || {};
        setHasInteractions(Boolean(data.hasInteractions));
        setAiWarnings(Array.isArray(data.alerts) ? data.alerts : []);
        if (data.error) {
          toast.warning(data.error);
        }
      } catch {
        if (!cancelled) {
          setHasInteractions(false);
          setAiWarnings([]);
          toast.warning(
            "Interaction check is temporarily unavailable. Pharmacist judgement required."
          );
        }
      } finally {
        if (!cancelled) setAiLoading(false);
      }
    };

    checkCombination();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart.length]);

  /* ── CART ACTIONS ─────────────────────────────────────────────────────── */

  const buildCartItem = (med) => {
    const rxRequired = requiresPrescriptionDispensing(med.prescription_type);
    const needsAdultConfirmation = requiresAdultPatientConfirmation(med);
    const unitInfo = getSellingUnitInfo(med);
    const base = {
      ...med,
      cart_key: getCartItemKey(med),
      rx_required: rxRequired,
      dose_per_admin: needsAdultConfirmation ? "" : med.dispense_dose ?? "",
      frequency_code: needsAdultConfirmation ? "" : med.dispense_frequency || "",
      duration_days: needsAdultConfirmation ? "" : med.dispense_duration_days ?? "",
      prescription_date: med.prescription_date || localDateInputValue(),
      adult_default_regimen: needsAdultConfirmation ? {
        dose_per_admin: med.dispense_dose ?? "",
        frequency_code: med.dispense_frequency || "",
        duration_days: med.dispense_duration_days ?? "",
      } : null,
      adult_patient_confirmed: !needsAdultConfirmation,
      route_of_admin: med.dispense_route || defaultAdministrationRouteForForm(med.dosage_form),
      selling_unit: unitInfo.sellingUnit,
      selling_unit_label: unitInfo.sellingUnitLabel,
      stock_units_per_selling_unit: unitInfo.stockUnitsPerSellingUnit,
    };
    const calculation = calculateDispensing(base);
    const isKnownClassification = med.prescription_type !== "MISSING";
    const isManualPackage = isPackageOnlyMedicine(med) || calculation.manualOnly;
    const stockSafeSuggestedQty = getStockSafeSuggestedQuantity(calculation, med.stock_on_hand);
    const canDefaultCalculation = rxRequired &&
      requiresRegimenCalculation(med) &&
      calculation.ready &&
      stockSafeSuggestedQty > 0;
    const defaultQty = !isKnownClassification
      ? 0
      : rxRequired
        ? canDefaultCalculation
          ? stockSafeSuggestedQty
          : isManualPackage
            ? Math.min(1, Math.max(0, Math.floor(med.stock_on_hand / base.stock_units_per_selling_unit)))
            : 0
        : Math.min(1, Math.max(0, Math.floor(med.stock_on_hand / base.stock_units_per_selling_unit)));
    const manualOverride = rxRequired && isManualPackage && defaultQty > 0;
    return {
      ...base,
      final_qty: defaultQty,
      quantity: defaultQty * base.stock_units_per_selling_unit,
      calculated_qty: calculation.ready ? calculation.calculatedQty : null,
      required_qty: calculation.requiredQty || null,
      is_manual_override: manualOverride,
      dispense_difference_confirmed: !rxRequired || !calculation.ready ||
        defaultQty * base.stock_units_per_selling_unit === calculation.requiredQty,
      counseling_note: rxRequired ? generateCounseling(base) : null,
    };
  };

  const addToCart = (medicine) => {
    const med = normalizeMedicine(medicine);

    if (!med.medicine_id) {
      toast.error("This medicine has no valid inventory ID.");
      return;
    }

    // INACTIVE medicines must never be added to a new sale — even if a stale
    // record somehow reaches the POS. (The stock list already filters them.)
    if (med.status && String(med.status).toUpperCase() !== 'ACTIVE') {
      toast.error(
        `${med.generic_name} is inactive and cannot be sold. Please contact an administrator to activate it.`
      );
      return;
    }

    if (med.stock_on_hand <= 0) {
      toast.warning(`${med.generic_name} is out of stock.`);
      return;
    }

    if (getMissingPackageInfo(med)) {
      setOpenMedicineSetup((current) => ({ ...current, [med.medicine_id]: true }));
    }

    setCart((current) => {
      const itemKey = getCartItemKey(med);
      const existingIndex = current.findIndex(
        (item) => getCartItemKey(item) === itemKey
      );

      // Already in cart → increase dispensing. Never duplicate or replace.
      if (existingIndex >= 0) {
        const updated = [...current];
        const existing = updated[existingIndex];
        const step = Math.max(1, numberOr(existing.stock_units_per_selling_unit, 1));
        const proposedFinalQty = numberOr(existing.final_qty, 0) + 1;
        const proposedQty = proposedFinalQty * step;

        if (proposedQty > Number(existing.stock_on_hand)) {
          toast.warning(
            `Only ${existing.stock_on_hand} stock unit(s) of ${med.generic_name} are available.`
          );
          return current;
        }

        const updatedItem = {
          ...existing,
          final_qty: proposedFinalQty,
          quantity: proposedQty,
          is_manual_override: true,
        };
        toast.info(`${med.generic_name} added again.`);
        return [updatedItem, ...updated.filter((_, index) => index !== existingIndex)];
      }

      return [buildCartItem(med), ...current];
    });

    setSearchQuery("");
  };

  const removeFromCart = (index) => {
    setCart((current) => current.filter((_, i) => i !== index));
  };

  /* Quantities are entered in the selected selling unit; stock is in base units. */
  const updateQuantity = (index, value) => {
    const quantity = Math.floor(Number(value));

    if (!Number.isFinite(quantity) || quantity < 0) return;

    setCart((current) => {
      const updated = [...current];
      const item = updated[index];
      const stockUnits = Math.max(1, numberOr(item.stock_units_per_selling_unit, 1));
      if (quantity * stockUnits > item.stock_on_hand) {
        toast.warning("Quantity cannot exceed available stock.");
        return current;
      }

      const calculation = calculateDispensing(item);
      updated[index] = {
        ...item,
        final_qty: quantity,
        quantity: quantity * stockUnits,
        is_manual_override: item.rx_required
          ? quantity * stockUnits !== numberOr(calculation.requiredQty, -1)
          : false,
        dispense_difference_confirmed: !item.rx_required || !calculation.ready ||
          quantity * stockUnits === numberOr(calculation.requiredQty, 0),
      };
      return updated;
    });
  };

  const changeDispensingQuantity = (index, delta) => {
    setCart((current) => {
      const updated = [...current];
      const item = updated[index];
      const nextQty = Math.max(0, numberOr(item.final_qty, 0) + delta);
      const stockUnits = Math.max(1, numberOr(item.stock_units_per_selling_unit, 1));
      if (nextQty * stockUnits > numberOr(item.stock_on_hand, 0)) {
        toast.warning(`Only ${item.stock_on_hand} stock unit(s) are available.`);
        return current;
      }
      const calculation = calculateDispensing(item);
      updated[index] = {
        ...item,
        final_qty: nextQty,
        quantity: nextQty * stockUnits,
        is_manual_override: item.rx_required
          ? nextQty * stockUnits !== numberOr(calculation.requiredQty, -1)
          : false,
        dispense_difference_confirmed: !item.rx_required || !calculation.ready ||
          nextQty * stockUnits === numberOr(calculation.requiredQty, 0),
      };
      return updated;
    });
  };

  const updateRx = (index, field, value) => {
    setCart((current) => {
      const updated = [...current];
      const item = { ...updated[index] };
      if (field === "dispense_difference_confirmed") {
        item.dispense_difference_confirmed = value;
        updated[index] = item;
        return updated;
      }
      if (field === "adult_patient_confirmed") {
        item.adult_patient_confirmed = value;
        const regimen = value ? item.adult_default_regimen || {} : {};
        item.dose_per_admin = regimen.dose_per_admin ?? "";
        item.frequency_code = regimen.frequency_code || "";
        item.duration_days = regimen.duration_days ?? "";
      } else {
        item[field] = value;
      }

      if (!item.note_manual) {
        item.counseling_note = generateCounseling(item);
      }

      const calculation = calculateDispensing(item);
      item.calculated_qty = calculation.ready ? calculation.calculatedQty : null;
      item.required_qty = calculation.requiredQty || null;
      if (!item.is_manual_override) {
        const suggestedQty = calculation.ready
          ? numberOr(calculation.suggestedQty, calculation.calculatedQty)
          : 0;
        const suggestedStockUnits = suggestedQty * Math.max(1, numberOr(item.stock_units_per_selling_unit, 1));
        item.final_qty = suggestedStockUnits <= numberOr(item.stock_on_hand, 0) ? suggestedQty : 0;
        item.quantity = item.final_qty * item.stock_units_per_selling_unit;
      }
      item.dispense_difference_confirmed = !item.rx_required || !calculation.ready ||
        numberOr(item.quantity, 0) === numberOr(calculation.requiredQty, 0);

      updated[index] = item;
      return updated;
    });
  };

  const updateSellingUnit = (index, sellingUnit) => {
    setCart((current) => current.map((item, itemIndex) => {
      if (itemIndex !== index) return item;
      const info = getSellingUnitInfo(item);
      const option = info.packageOptions.find((entry) => entry.sellingUnit === sellingUnit);
      if (!option) return item;
      const nextItem = {
        ...item,
        selling_unit: option.sellingUnit,
        selling_unit_label: option.sellingUnitLabel,
        stock_units_per_selling_unit: option.stockUnitsPerSellingUnit,
      };
      const calculation = calculateDispensing(nextItem);
      const previousBaseQuantity = numberOr(item.quantity, 0);
      const finalQuantity = item.rx_required
        ? getStockSafeSuggestedQuantity(calculation, item.stock_on_hand)
        : previousBaseQuantity % option.stockUnitsPerSellingUnit === 0
          ? previousBaseQuantity / option.stockUnitsPerSellingUnit
          : 0;
      return {
        ...nextItem,
        final_qty: finalQuantity,
        quantity: finalQuantity * option.stockUnitsPerSellingUnit,
        calculated_qty: calculation.ready ? calculation.calculatedQty : null,
        required_qty: calculation.requiredQty || null,
        is_manual_override: false,
        dispense_difference_confirmed: !item.rx_required || !calculation.ready ||
          finalQuantity * option.stockUnitsPerSellingUnit === numberOr(calculation.requiredQty, 0),
      };
    }));
  };

  const savePackageInfo = async (item, payload) => {
    const medicineId = item.medicine_id;
    setSavingMedicineSetup((current) => ({ ...current, [medicineId]: true }));
    try {
      const response = await medicinesAPI.update(medicineId, payload);
      const saved = { ...item, ...payload, ...(response.data || {}) };
      const unitInfo = getSellingUnitInfo(saved);
      setCart((current) => current.map((cartItem) => {
        if (cartItem.medicine_id !== medicineId) return cartItem;
        const selectedUnit = unitInfo.packageOptions.find(
          (option) => option.sellingUnit === cartItem.selling_unit
        ) || unitInfo;
        const correctedItem = {
          ...cartItem,
          ...saved,
          selling_unit: selectedUnit.sellingUnit,
          selling_unit_label: selectedUnit.sellingUnitLabel,
          stock_units_per_selling_unit: selectedUnit.stockUnitsPerSellingUnit,
          dispense_bottle_size_ml: saved.bottle_size_ml,
        };
        const calculation = calculateDispensing(correctedItem);
        const canAutoSet = correctedItem.rx_required && !cartItem.is_manual_override &&
          calculation.ready;
        const finalQuantity = canAutoSet
          ? getStockSafeSuggestedQuantity(calculation, correctedItem.stock_on_hand)
          : numberOr(cartItem.final_qty, 0);
        return {
          ...correctedItem,
          final_qty: finalQuantity,
          quantity: finalQuantity * selectedUnit.stockUnitsPerSellingUnit,
          calculated_qty: calculation.ready ? calculation.calculatedQty : null,
          required_qty: calculation.requiredQty || null,
          is_manual_override: cartItem.is_manual_override,
          dispense_difference_confirmed: !correctedItem.rx_required || !calculation.ready ||
            finalQuantity * selectedUnit.stockUnitsPerSellingUnit === numberOr(calculation.requiredQty, 0),
        };
      }));
      setStockList((current) => current.map((stockItem) =>
        stockItem.medicine_id === medicineId
          ? { ...stockItem, ...payload, ...response.data }
          : stockItem
      ));
      setOpenMedicineSetup((current) => ({ ...current, [medicineId]: false }));
      toast.success("Package information saved to the medicine record.");
    } catch (error) {
      toast.error(error.response?.data?.error || "Could not save package information.");
      throw error;
    } finally {
      setSavingMedicineSetup((current) => ({ ...current, [medicineId]: false }));
    }
  };

  const editCounselingNote = (index, text) => {
    setCart((current) => {
      const updated = [...current];
      updated[index] = {
        ...updated[index],
        counseling_note: text,
        note_manual: true,
      };
      return updated;
    });
  };

  /* ── TOTALS & VALIDATION ──────────────────────────────────────────────── */

  const calculateSubtotal = useMemo(
    () => cart.reduce((sum, item) => sum + lineTotalFor(item), 0),
    [cart]
  );
  const discountAmount = discountInput.trim() === "" ? 0 : Number(discountInput);
  const additionalCharges = additionalChargesInput.trim() === "" ? 0 : Number(additionalChargesInput);
  const paymentAmount = paidAmountInput.trim() === "" ? 0 : Number(paidAmountInput);
  const cashReceived = cashReceivedInput.trim() === "" ? null : Number(cashReceivedInput);
  const currencyInputValid = (value) => Number.isFinite(value) && value >= 0 && Math.abs(value * 100 - Math.round(value * 100)) < 1e-7;
  const totalsInputValid = currencyInputValid(discountAmount) && discountAmount <= calculateSubtotal && currencyInputValid(additionalCharges);
  const calculateTotal = Math.max(0, calculateSubtotal - (Number.isFinite(discountAmount) ? discountAmount : 0) + (Number.isFinite(additionalCharges) ? additionalCharges : 0));
  const changeDue = paymentType === "FULL_CASH" && paymentMethod === "CASH" && cashReceived !== null && Number.isFinite(cashReceived)
    ? Math.max(0, cashReceived - calculateTotal)
    : 0;
  const paymentInputsValid = totalsInputValid && (paymentType === "FULL_CASH"
    ? cashReceived === null || (currencyInputValid(cashReceived) && cashReceived >= calculateTotal)
    : currencyInputValid(paymentAmount) && paymentAmount <= calculateTotal &&
      (paymentAmount === calculateTotal || (Boolean(dueDate) && Boolean(customerName.trim()))));
  const paymentValidationMessage = !totalsInputValid
    ? "Discount and additional charges must be valid amounts; discount cannot exceed subtotal."
    : paymentType === "FULL_CASH" && !paymentInputsValid
      ? "Cash received must be at least the grand total."
      : "For a credit balance, enter a valid paid amount, customer name, and due date.";

  const selectedItemCount = cart.length;

  const hasCriticalInteractions = useMemo(
    () => aiWarnings.filter((w) => w.severity === 1).length,
    [aiWarnings]
  );

  const hasControlled = useMemo(
    () => cart.some((item) => item.prescription_type === "CONTROLLED"),
    [cart]
  );

  const stockProblems = useMemo(
    () =>
      cart.filter(
        (item) => {
          const calculation = calculateDispensing(item);
          return item.prescription_type === "MISSING" ||
            (requiresAdultPatientConfirmation(item) && !item.adult_patient_confirmed && !hasCompleteRegimen(item)) ||
            pricePerSellingUnit(item) <= 0 ||
            numberOr(item.final_qty, 0) < 1 ||
            numberOr(item.quantity, 0) > numberOr(item.stock_on_hand, 0) ||
            (item.rx_required && calculation.ready &&
              numberOr(item.quantity, 0) !== numberOr(calculation.requiredQty, 0) &&
              !item.dispense_difference_confirmed) ||
            (item.rx_required && requiresRegimenCalculation(item) &&
              !calculation.ready && !item.is_manual_override);
        }
      ),
    [cart]
  );

  const handleCheckout = async () => {
    if (!cart.length) {
      toast.warning("Add at least one medicine before checkout.");
      return;
    }

    if (stockProblems.length) {
      toast.error("Complete required prescription, price, quantity, and stock checks before checkout.");
      return;
    }

    if (!paymentInputsValid) {
      toast.warning(paymentValidationMessage);
      return;
    }

    if (aiLoading) {
      toast.warning("Please wait for the interaction check to finish.");
      return;
    }

    // Critical interactions OR controlled medicines require an explicit
    // documented reason before the backend will accept the sale.
    const criticalCount = aiWarnings.filter((w) => w.severity === 1).length;
    if (criticalCount > 0 || hasControlled) {
      setShowInteractionConfirm(true);
      return;
    }

    await proceedCheckout();
  };

  const proceedCheckout = async () => {
    const criticalCount = aiWarnings.filter((w) => w.severity === 1).length;

    if ((criticalCount > 0 || hasControlled) && !overrideReason.trim()) {
      toast.error(
        hasControlled
          ? "An authorization/prescription reference is required for controlled medicines."
          : "A pharmacist review reason is required for critical interactions."
      );
      return;
    }

    setShowInteractionConfirm(false);

    const operation_id = ensureOperationId();

    // Snapshot for receipt printing BEFORE the cart is cleared.
    const saleSnapshot = {
      items: cart.map((item) => ({
        name: `${item.generic_name}${item.brand_name ? ` (${item.brand_name})` : ""}`,
        strength: item.strength,
        rx_type: item.prescription_type,
        dispense_units: numberOr(item.quantity, 0),
        selling_qty: numberOr(item.final_qty, 0),
        selling_unit_label: item.selling_unit_label,
        counseling_note: item.rx_required ? item.counseling_note : null,
      })),
    };

    try {
      const payload = {
        // NOTE: no user_id — identity comes from the authenticated token.
        operation_id,
        payment_method: paymentMethod,
        payment_type: paymentType,
        discount: discountAmount,
        tax: additionalCharges,
        paid_amount: paymentType === "FULL_CASH" ? calculateTotal : paymentAmount,
        cash_received: paymentMethod === "CASH" && paymentType === "FULL_CASH"
          ? cashReceived ?? calculateTotal
          : null,
        customer_name: customerName.trim() || null,
        customer_phone: customerPhone.trim() || null,
        due_date: paymentType === "CREDIT" ? dueDate || null : null,
        override_reason: overrideReason.trim() || null,

        items: cart.map((item) => {
          const calculation = calculateDispensing(item);

          return {
            medicine_id: item.medicine_id,
            batch_id: item.batch_id || null,
            package_qty: numberOr(item.final_qty, 0),
            dispensing_unit: item.selling_unit,
            // The server validates/deducts base stock units using its own packaging data.
            quantity: numberOr(item.quantity, 0),
            required_qty: item.rx_required ? calculation.requiredQty || null : null,
            dose_per_admin: item.rx_required ? item.dose_per_admin : null,
            frequency_code: item.rx_required ? item.frequency_code : null,
            duration_days: item.rx_required ? item.duration_days : null,
            route_of_admin: item.rx_required ? item.route_of_admin : null,
            prescription_date: item.rx_required ? item.prescription_date : null,
            counseling_note: item.rx_required ? item.counseling_note : null,
            bottle_size_ml: item.dispense_bottle_size_ml || item.batch_bottle_size_ml || item.bottle_size_ml || null,
            is_manual_override: Boolean(item.is_manual_override),
          };
        }),
      };

      const response = await withLoading(() => salesAPI.create(payload), {
        loadingMsg: "Processing sale and updating inventory...",
        successMsg: "Sale completed successfully!",
      });

      const sale_id = response.data?.sale_id;
      const total = numberOr(
        response.data?.total_amount,
        Number(calculateTotal.toFixed(2))
      );

      setSaleResult({
        sale_id,
        total,
        operation_id,
        items: saleSnapshot.items,
      });
      setShowPrintPrompt(true);
      setDiscountInput("0.00");
      setAdditionalChargesInput("0.00");
      setPaidAmountInput("0.00");
      setCashReceivedInput("");
      setPaymentType("FULL_CASH");
      setPaymentMethod("CASH");
      setCustomerName("");
      setCustomerPhone("");
      setDueDate("");

      // A NEW checkout after this success must be a NEW operation.
      operationIdRef.current = null;
      setCart([]);
      setJustAddedKey(null);
      setOverrideReason("");

      refreshStock({ silent: true });
    } catch (error) {
      const message =
        error.response?.data?.error || error.message || "Unknown error";
      toast.error(`Failed to process checkout: ${message}`);
      // Keep the SAME operation_id so an immediate retry after a network
      // failure cannot create a duplicate sale.
    }
  };

  const closePrintPrompt = () => {
    setShowPrintPrompt(false);
    setSaleResult(null);
  };

  const printReceipt = (sale) => {
    if (!sale) return;
    const pharmacyName = "NET-PHARMA";
    const now = new Date();

    const rows = sale.items
      .map(
        (it, i) => `
      <tr style="border-bottom:1px solid #eee">
        <td style="padding:8px 0">
          <strong>${i + 1}. ${escapeHtml(it.name)}</strong>
          <div style="font-size:12px;color:#666">${escapeHtml(it.strength || "")}${it.rx_type !== "OTC" ? ` · ${escapeHtml(it.rx_type)}` : ""}</div>
          <div style="font-size:12px;color:#333">${it.selling_qty} ${escapeHtml(it.selling_unit_label || "unit")}(s) — ${it.dispense_units} stock unit(s)</div>
        </td>
      </tr>
      ${
        it.counseling_note
          ? `<tr><td style="padding:0 0 12px 0;font-size:12px;color:#333">Counseling: ${escapeHtml(it.counseling_note)}</td></tr>`
          : ""
      }`
      )
      .join("");

    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Receipt #${escapeHtml(sale.sale_id)}</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0f172a;padding:20px}.card{max-width:680px;margin:0 auto;border-radius:12px;padding:20px;border:1px solid #e6eef7}h1{margin:0;font-size:20px}.meta{color:#64748b;font-size:13px;margin-top:6px}table{width:100%;border-collapse:collapse;margin-top:16px}td{vertical-align:top}.total{display:flex;justify-content:space-between;padding-top:12px;border-top:1px solid #e6eef7;margin-top:12px;font-weight:800;font-size:16px}.op{margin-top:14px;padding:10px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;font-size:12px;color:#334155;word-break:break-all}</style></head><body><div class="card"><div style="display:flex;justify-content:space-between;align-items:center"><div><h1>${escapeHtml(pharmacyName)}</h1><div class="meta">Receipt #${escapeHtml(sale.sale_id)} — ${now.toLocaleString()}</div></div><div style="text-align:right;color:#64748b;font-size:12px">Powered by NET-PHARMA</div></div><div class="op"><strong>Operation ID:</strong> ${escapeHtml(sale.operation_id || "-")}</div><div style="margin-top:12px;color:#334155">Items</div><table>${rows}</table><div class="total"><div>Total</div><div>ETB ${Number(sale.total).toFixed(2)}</div></div><div style="margin-top:18px;font-size:13px;color:#475569">Thank you for your purchase. For medicine counselling please follow instructions above or contact your pharmacist.</div></div><body onload="window.print()"></body></html>`;

    const w = window.open("", "_blank");
    if (!w) {
      toast.error("Pop-up blocked. Allow pop-ups for printing.");
      return;
    }
    w.document.write(html);
    w.document.close();
    w.focus();
  };

  /* ── SEARCH ───────────────────────────────────────────────────────────── */

  const searchResults = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    if (!query) return [];

    return stockList
      .filter((medicine) => {
        const searchableValues = [
          medicine.generic_name,
          medicine.brand_name,
          medicine.strength,
          medicine.dosage_form,
          medicine.batch_number,
          medicine.barcode,
          medicine.qr_code,
          ...(Array.isArray(medicine.barcodes) ? medicine.barcodes : []),
        ];
        return searchableValues.some((value) => String(value || "").toLowerCase().includes(query));
      })
      .slice(0, 20);
  }, [searchQuery, stockList]);

  const checkoutBlocked =
    cart.length === 0 || aiLoading || stockProblems.length > 0 || !paymentInputsValid;
  const calculatorMedicine = cart.find((item) =>
    (item.cart_key || getCartItemKey(item)) === calculatorCartKey
  );

  const applyCalculatedQuantity = (quantity, sellingOption) => {
    const item = cart.find((cartItem) =>
      (cartItem.cart_key || getCartItemKey(cartItem)) === calculatorCartKey
    );
    if (!item || !Number.isInteger(quantity) || quantity <= 0) return;
    const unitsPerSellingUnit = Math.max(1, Number(sellingOption?.stockUnitsPerSellingUnit) || 1);
    const stockDeduction = quantity * unitsPerSellingUnit;
    if (stockDeduction > numberOr(item.stock_on_hand, 0)) {
      toast.warning(`Only ${item.stock_on_hand} stock unit(s) are available for this calculation.`);
      return;
    }

    setCart((current) => current.map((cartItem) => {
      if ((cartItem.cart_key || getCartItemKey(cartItem)) !== calculatorCartKey) return cartItem;
      const calculation = calculateDispensing(cartItem);
      return {
        ...cartItem,
        selling_unit: sellingOption?.sellingUnit || cartItem.selling_unit,
        selling_unit_label: sellingOption?.sellingUnitLabel || cartItem.selling_unit_label,
        stock_units_per_selling_unit: unitsPerSellingUnit,
        final_qty: quantity,
        quantity: stockDeduction,
        required_qty: null,
        is_manual_override: true,
        dispense_difference_confirmed: !cartItem.rx_required || !calculation.ready ||
          stockDeduction === numberOr(calculation.requiredQty, 0),
      };
    }));
    setCalculatorCartKey(null);
    toast.success("Calculated quantity applied to the cart. Verify it before checkout.");
  };

  const badgeClass = (type) =>
    type === "CONTROLLED"
      ? "rx-badge controlled"
      : type === "PRESCRIPTION"
        ? "rx-badge prescription"
        : type === "OTC"
          ? "rx-badge otc"
          : "rx-badge missing";

  /* ════════════════════════ RENDER ════════════════════════ */

  return (
    <div className="pos-page">
      <div className="page-header">
        <div className="page-title-group">
          <h1>Point of Sale</h1>
          <p>NET-PHARMA · Pharmacy sales</p>
        </div>
        <div className="pos-header-actions">
          <button type="button" className="pos-reference-btn" onClick={() => setShowDosageReference(true)} title="Open pediatric dosing reference">
            <BookOpen size={15} /><span>Pediatric reference</span>
          </button>
          <div className="pos-sync-state" title={lastUpdated ? `Last updated ${lastUpdated.toLocaleTimeString()}` : undefined}>
            {stockLoading ? (
              <>
                <RefreshCw size={13} className="spin" /> Updating stock…
              </>
            ) : stockError ? (
              <button
                type="button"
                className="pos-retry-btn"
                onClick={() => refreshStock()}
              >
                <RefreshCw size={13} /> Unable to refresh stock — Retry
              </button>
            ) : (
              lastUpdated && <>Live · {lastUpdated.toLocaleTimeString()}</>
            )}
          </div>
        </div>
      </div>

      <div className="pos-layout">
        {/* ══ LEFT · SEARCH + CART ══ */}
        <section className="pos-main-card">
          <div className="pos-search-meta">
            <span>Find medicine</span>
            <span className="pos-selected-count"><Pill size={13} /> {selectedItemCount} selected</span>
          </div>
          <div className="pos-scan-and-search">
            <div className="smart-search-input-wrap pos-search-wrap">
              <Search size={17} />
              <input
                type="text"
                placeholder={
                  stockError
                    ? "Inventory unavailable — press Retry to reconnect"
                    : "Search name, brand, strength, barcode or batch…"
                }
                disabled={stockLoading || stockError}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                aria-label="Search medicines to add"
              />

              {searchResults.length > 0 && (
                <div className="pos-results fade-in" role="listbox">
                  {searchResults.map((medicine) => {
                    const unitInfo = getSellingUnitInfo(medicine);
                    const stockQuantity = numberOr(medicine.stock_on_hand, 0);
                    const outOfStock = stockQuantity <= 0;
                    const hasDistinctBrand = medicine.brand_name &&
                      medicine.brand_name.toLowerCase() !== medicine.generic_name.toLowerCase();
                    return (
                      <button
                        type="button"
                        key={`${medicine.medicine_id}-${medicine.batch_id || "stock"}`}
                        role="option"
                        aria-selected="false"
                        aria-disabled={outOfStock}
                        disabled={outOfStock}
                        onClick={() => addToCart(medicine)}
                        className={`pos-result-item${outOfStock ? " is-out-of-stock" : ""}`}
                      >
                        <span className="pos-result-name">
                          <strong>{hasDistinctBrand ? medicine.brand_name : medicine.generic_name}</strong>
                          {hasDistinctBrand && <small className="pos-result-generic">{medicine.generic_name}</small>}
                          <small>
                            {[medicine.strength, medicine.dosage_form]
                              .filter(Boolean)
                              .join(" · ") || "Medicine details incomplete"}
                          </small>
                          {medicine.batch_number && (
                            <small>Batch {medicine.batch_number}</small>
                          )}
                        </span>
                        <span className={`pos-result-stock${outOfStock ? " is-out-of-stock" : ""}`}>
                          {outOfStock ? "Out of stock" : `${stockQuantity} ${medicine.base_unit || unitInfo.sellingUnitLabel} in hand`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {searchQuery.trim() && searchResults.length === 0 && !stockLoading && (
                <div className="pos-results fade-in">
                  <div className="pos-no-result">
                    No medicine matches “{searchQuery}” in current stock.
                  </div>
                </div>
              )}
            </div>

            {onOpenBarcodeScanner && (
              <button className="btn-scan pos-scan-button" type="button" onClick={onOpenBarcodeScanner} aria-label="Scan medicine barcode or QR code" title="Scan barcode or QR code">
                <QrCode size={18} />
                <span className="hide-sm">Scan Medicine</span>
              </button>
            )}
          </div>

          {/* ── ITEM CARDS (auto workflow per prescription type) ── */}
          <div className="pos-items">
            {cart.length === 0 && !stockError && (
              <EmptyState
                icon={<Pill size={28} />}
                title="No medicines selected yet"
                description="Search or scan a medicine from inventory to start this sale."
              />
            )}

            {stockError && cart.length === 0 && (
              <EmptyState
                icon={<AlertTriangle size={28} />}
                title="Unable to load inventory"
                description="Check the connection to the server, then retry."
              />
            )}

            {cart.map((item, index) => {
              const calculation = calculateDispensing(item);
              const lineTotal = lineTotalFor(item);
              const unitInfo = getSellingUnitInfo(item);
              const stockUnitsPerSellUnit = Math.max(1, numberOr(item.stock_units_per_selling_unit, 1));
              const maxSellQty = Math.floor(numberOr(item.stock_on_hand, 0) / stockUnitsPerSellUnit);
              const itemKey = item.cart_key || getCartItemKey(item);
              const isJustAdded = Boolean(justAddedKey) && justAddedKey === itemKey;
              const unitPrice = pricePerSellingUnit(item);
              const expiryDays = item.expiry_date
                ? Math.ceil((new Date(item.expiry_date) - new Date()) / 86400000)
                : null;
              const expiryTone =
                expiryDays === null ? "" : expiryDays < 0 ? " danger" : expiryDays <= 90 ? " warn" : "";
              const missingPackageInfo = getMissingPackageInfo(item);

              return (
                <article
                  key={itemKey}
                  className={`pos-item-card${isJustAdded ? " is-new" : ""}`}
                >
                  <header className="pos-item-head">
                    <button
                      type="button"
                      className="pos-item-thumb pos-item-detail-trigger"
                      onClick={() => setSelectedDetailMedicineId(item.medicine_id)}
                      aria-label={`View details for ${item.brand_name || item.generic_name}`}
                    >
                      <MedicineImage className="medicine-image" src={item.image_url} alt="" />
                    </button>
                    <div className="pos-item-title">
                      {isJustAdded && (
                        <span className="pos-just-added">
                          <Sparkles size={12} /> Just added to this sale
                        </span>
                      )}
                      <button
                        type="button"
                        className="pos-item-name-link"
                        onClick={() => setSelectedDetailMedicineId(item.medicine_id)}
                      >
                        {item.brand_name || item.generic_name}
                      </button>
                      <span className="muted-line">
                        {[item.generic_name, item.strength, item.dosage_form]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </span>
                      <span className="pos-ident-chips">
                        {item.batch_number ? (
                          <span className="pos-ident-chip">
                            <Package size={12} /> Batch {item.batch_number}
                          </span>
                        ) : null}
                        {item.expiry_date ? (
                          <span className={`pos-ident-chip${expiryTone}`} title={`Expiry ${String(item.expiry_date).slice(0, 10)}`}>
                            <CalendarClock size={12} /> Exp {String(item.expiry_date).slice(0, 10)}
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <div className="pos-item-head-right">
                      <div className="pos-item-price-stock">
                        <strong>ETB {unitPrice.toFixed(2)} <small>/ {item.selling_unit_label}</small></strong>
                        <span className={`pos-stock-pill${numberOr(item.stock_on_hand, 0) <= 0 ? " is-empty" : ""}`}>
                          <Boxes size={12} /> {numberOr(item.stock_on_hand, 0)} in stock
                        </span>
                      </div>
                      <div className="pos-item-head-actions">
                        <span className={badgeClass(item.prescription_type)}>{item.prescription_type}</span>
                      {item.rx_required && (
                        <button
                          type="button"
                          className={`pos-rx-toggle${openPrescriptionDetails[item.cart_key] ? " active" : ""}`}
                          onClick={() => setOpenPrescriptionDetails((current) => ({
                            ...current,
                            [item.cart_key]: !current[item.cart_key],
                          }))}
                          aria-expanded={Boolean(openPrescriptionDetails[item.cart_key])}
                          aria-label={`${openPrescriptionDetails[item.cart_key] ? "Hide" : "Show"} prescription details for ${item.generic_name}`}
                        >
                          <ClipboardList size={14} />
                          <span>{item.dose_per_admin || "Dose"} {unitInfo.doseUnitLabel} · {getFrequency(item.frequency_code)?.label.split("—")[1]?.trim() || item.frequency_code || "Frequency"}{item.duration_days ? ` · ${item.duration_days}d` : ""}</span>
                          {openPrescriptionDetails[item.cart_key] ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => setCalculatorCartKey(itemKey)}
                        aria-label={`Open pharmacy calculator for ${item.generic_name}`}
                        title="Dosage and quantity calculator"
                      >
                        <Calculator size={15} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn remove"
                        onClick={() => removeFromCart(index)}
                        aria-label={`Remove ${item.generic_name}`}
                      >
                        <Trash2 size={15} />
                      </button>
                      </div>
                    </div>
                  </header>

                  {missingPackageInfo && openMedicineSetup[item.medicine_id] && (
                    <MedicinePackagingPrompt
                      medicine={item}
                      saving={Boolean(savingMedicineSetup[item.medicine_id])}
                      onSave={(payload) => savePackageInfo(item, payload)}
                    />
                  )}
                  {missingPackageInfo && !openMedicineSetup[item.medicine_id] && (
                    <button
                      type="button"
                      className="pos-package-info-trigger"
                      onClick={() => setOpenMedicineSetup((current) => ({ ...current, [item.medicine_id]: true }))}
                    >
                      Package information missing · Add once
                    </button>
                  )}

                  {item.prescription_type === "MISSING" && (
                    <div className="pos-prescription-manual-note">
                      <strong>Prescription classification is missing.</strong>
                      <span>Correct the medicine record to OTC, PRESCRIPTION, or CONTROLLED before checkout.</span>
                    </div>
                  )}
                  {!openPrescriptionDetails[item.cart_key] ? null : (
                    <>
                      <section className="pos-item-section">
                        <h4><ClipboardList size={14} /> Prescription details</h4>
                        {requiresAdultPatientConfirmation(item) && (
                          <label className="rx-adult-confirm">
                            <input
                              type="checkbox"
                              checked={Boolean(item.adult_patient_confirmed)}
                              onChange={(event) => updateRx(index, "adult_patient_confirmed", event.target.checked)}
                            />
                            Adult patient confirmed · use saved defaults
                          </label>
                        )}
                        {calculation.formula && <p className="pos-rx-formula">{calculation.formula}</p>}
                        <div className="rx-grid">
                          <label className="rx-field">
                            Prescription date
                            <input
                              type="date"
                              value={item.prescription_date || ""}
                              onChange={(event) => updateRx(index, "prescription_date", event.target.value)}
                            />
                          </label>
                          <label className="rx-field">
                            Dose ({calculation.unit || unitInfo.doseUnitLabel})
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={item.dose_per_admin}
                              onChange={(event) =>
                                updateRx(index, "dose_per_admin", event.target.value)
                              }
                            />
                          </label>

                          <label className="rx-field">
                            Frequency
                            <select
                              value={item.frequency_code}
                              onChange={(event) =>
                                updateRx(index, "frequency_code", event.target.value)
                              }
                            >
                              <option value="">Select prescribed frequency</option>
                              {FREQUENCIES.map((frequency) => (
                                <option key={frequency.code} value={frequency.code}>
                                  {frequency.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="rx-field">
                            Duration (days)
                            <input
                              type="number"
                              min="0"
                              value={item.duration_days}
                              disabled={
                                getFrequency(item.frequency_code)?.per_day === null
                              }
                              onChange={(event) =>
                                updateRx(index, "duration_days", event.target.value)
                              }
                            />
                          </label>

                          <label className="rx-field">
                            Route
                            <select
                              value={item.route_of_admin}
                              onChange={(event) =>
                                updateRx(index, "route_of_admin", event.target.value)
                              }
                            >
                              <option value="">Select route</option>
                              {ROUTES.filter((route) => {
                                const allowed = administrationRoutesForForm(item.dosage_form);
                                return !allowed || allowed.includes(route.code);
                              }).map((route) => (
                                <option key={route.code} value={route.code}>
                                  {route.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                      </section>

                      <section className="pos-item-section counseling">
                        <h4>
                          <MessageSquareText size={14} /> Counseling Note
                        </h4>
                        <textarea
                          rows="3"
                          value={item.counseling_note || ""}
                          onChange={(event) =>
                            editCounselingNote(index, event.target.value)
                          }
                          placeholder="Counselling guidance shown to the patient…"
                        />
                      </section>
                    </>
                  )}

                  <section className="pos-item-section pos-dispensing-final">
                    {item.rx_required && calculation.ready && (
                      <div className="pos-dispensing-summary" role="status">
                        <div className="pos-dispensing-summary__quantities">
                          <span>Calculated requirement</span>
                          <strong>{calculation.totalMl ? `${calculation.totalMl} mL` : `${calculation.requiredQty} ${calculation.baseUnitLabel}`}</strong>
                          <span>Actual supplied</span>
                          <strong>{numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1)} {calculation.baseUnitLabel}</strong>
                        </div>
                        <small>
                          {numberOr(item.final_qty, 0)} {item.selling_unit_label}{numberOr(item.final_qty, 0) === 1 ? "" : "s"} · ETB {lineTotal.toFixed(2)}
                        </small>
                        {calculation.mixedPackagePlan && (
                          <small>
                            Package equivalent: {calculation.mixedPackagePlan.packageQty > 0
                              ? `${calculation.mixedPackagePlan.packageQty} ${calculation.mixedPackagePlan.packageLabel}(s) + `
                              : ""}{calculation.mixedPackagePlan.looseQty} {calculation.mixedPackagePlan.looseLabel}
                            {calculation.mixedPackagePlan.looseQty === 1 ? "" : "s"}
                          </small>
                        )}
                        {numberOr(item.stock_on_hand, 0) < numberOr(calculation.requiredQty, 0) ? (
                          <strong className="pos-dispensing-summary__status insufficient">Insufficient stock</strong>
                        ) : numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1) === numberOr(calculation.requiredQty, 0) ? (
                          <strong className="pos-dispensing-summary__status">Dispensed quantity matches requirement</strong>
                        ) : numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1) < numberOr(calculation.requiredQty, 0) ? (
                          <strong className="pos-dispensing-summary__status review">
                            {numberOr(calculation.requiredQty, 0) - numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1)} {calculation.baseUnitLabel} short · confirm actual quantity
                          </strong>
                        ) : (
                          <strong className="pos-dispensing-summary__status review">
                            {numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1) - numberOr(calculation.requiredQty, 0)} {calculation.baseUnitLabel} extra · confirm actual quantity
                          </strong>
                        )}
                        {numberOr(item.final_qty, 0) * numberOr(item.stock_units_per_selling_unit, 1) !== numberOr(calculation.requiredQty, 0) && (
                          <label className="pos-dispensing-summary__confirm">
                            <input
                              type="checkbox"
                              checked={Boolean(item.dispense_difference_confirmed)}
                              onChange={(event) => updateRx(index, "dispense_difference_confirmed", event.target.checked)}
                            />
                            Confirm this actual quantity before checkout
                          </label>
                        )}
                      </div>
                    )}
                    {item.rx_required && !calculation.ready && (calculation.manualOnly || calculation.needsBottleConfig || calculation.needsPackageConfig || calculation.metadataMissing) && (
                      <p className="pos-dispensing-summary__status review">Dose or package information needs review before calculating.</p>
                    )}
                    {unitInfo.packageOptions.length > 1 && (
                      <label className="rx-field pos-package-select">
                        Selling package
                        <select
                          value={item.selling_unit}
                          onChange={(event) => updateSellingUnit(index, event.target.value)}
                        >
                          {unitInfo.packageOptions.map((option) => (
                            <option key={option.sellingUnit} value={option.sellingUnit}>
                              {option.sellingUnitLabel} ({option.stockUnitsPerSellingUnit} {unitInfo.baseUnitLabel})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="otc-qty-label">
                      Quantity · {item.selling_unit_label}
                      <div className="stepper">
                        <button
                          type="button"
                          onClick={() => changeDispensingQuantity(index, -1)}
                          disabled={numberOr(item.final_qty, 0) <= 0}
                          aria-label={`Decrease ${item.generic_name} quantity`}
                        >
                          −
                        </button>
                        <input
                          type="number"
                          min="0"
                          max={maxSellQty}
                          value={item.final_qty}
                          onChange={(event) => updateQuantity(index, event.target.value)}
                          aria-label={`Final dispensing quantity for ${item.generic_name}`}
                        />
                        <button
                          type="button"
                          onClick={() => changeDispensingQuantity(index, 1)}
                          disabled={numberOr(item.final_qty, 0) >= maxSellQty}
                          aria-label={`Increase ${item.generic_name} quantity`}
                        >
                          +
                        </button>
                      </div>
                    </label>
                    {unitInfo.packageOptions.length > 1 && (
                      <div className="pos-quick-sell-options" aria-label="Quick-sell package options">
                        {unitInfo.packageOptions.flatMap((option) => [1, 2].map((packageQty) => (
                          <button
                            type="button"
                            key={`${option.sellingUnit}-${packageQty}`}
                            className={item.selling_unit === option.sellingUnit && Number(item.final_qty) === packageQty ? "selected" : ""}
                            onClick={() => {
                              updateSellingUnit(index, option.sellingUnit);
                              updateQuantity(index, String(packageQty));
                            }}
                            title={`${packageQty} ${option.sellingUnitLabel}${packageQty === 1 ? "" : "s"} = ${packageQty * option.stockUnitsPerSellingUnit} ${unitInfo.baseUnitLabel}`}
                          >
                            {packageQty} {option.sellingUnitLabel}{packageQty === 1 ? "" : "s"}
                          </button>
                        )))}
                      </div>
                    )}
                    <div className="pos-line-pricing">
                      <span>{numberOr(item.quantity, 0)} {unitInfo.baseUnitLabel} equivalent</span>
                      <strong>ETB {lineTotal.toFixed(2)}</strong>
                      <small>ETB {unitPrice.toFixed(2)} / {item.selling_unit_label}</small>
                    </div>
                    {unitPrice <= 0 && (
                      <div className="pos-prescription-manual-note" role="alert">
                        <strong>Price unavailable.</strong>
                        <span>Set and verify a valid selling price for this unit before checkout.</span>
                      </div>
                    )}
                  </section>

                </article>
              );
            })}
          </div>
        </section>

        {/* ══ RIGHT · ORDER SUMMARY ══ */}
        <aside className="pos-sidebar dot-grid">
          <div className="pos-summary-heading">
            <h3 className="pos-summary-title">Order summary</h3>
            <span>{cart.length} {cart.length === 1 ? "medicine" : "medicines"}</span>
          </div>

          {aiWarnings.length > 0 && (
            <div className={`interaction-box ${hasCriticalInteractions ? "danger" : "warn"}`}>
              <div className="interaction-head">
                {hasCriticalInteractions ? (
                  <AlertTriangle size={18} />
                ) : (
                  <ShieldCheck size={18} />
                )}
                <strong>
                  {aiLoading
                    ? "Checking interactions…"
                    : hasCriticalInteractions
                      ? `${hasCriticalInteractions} critical interaction${hasCriticalInteractions > 1 ? "s" : ""}`
                      : "Interaction Notice"}
                </strong>
              </div>

              {!aiLoading &&
                aiWarnings.slice(0, 2).map((warning) => (
                  <div
                    key={warning.id || warning.drugs?.join("|")}
                    className="interaction-warning"
                  >
                    <span className={`badge ${warning.severity === 1 ? "badge-danger" : "badge-warning"}`}>
                      {warning.title}
                    </span>
                    <strong>{warning.drugs?.join(" + ")}</strong>
                    <p>{warning.clinical_effect || warning.recommended_action}</p>
                  </div>
                ))}
              {!aiLoading && aiWarnings.length > 2 && (
                <p className="muted-line" style={{ marginTop: "0.5rem" }}>
                  +{aiWarnings.length - 2} more interaction notice(s)
                </p>
              )}

              {!aiLoading && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ marginTop: "0.6rem" }}
                  onClick={() => setShowDetails(true)}
                >
                  View Details
                </button>
              )}
            </div>
          )}

          <section className="pos-order-totals" aria-label="Order totals">
            <div className="summary-row"><span>Subtotal</span><strong>ETB {calculateSubtotal.toFixed(2)}</strong></div>
            <div className="summary-row"><span>Discount</span><strong>− ETB {(Number.isFinite(discountAmount) ? discountAmount : 0).toFixed(2)}</strong></div>
            <div className="summary-row"><span>Additional charges</span><strong>ETB {(Number.isFinite(additionalCharges) ? additionalCharges : 0).toFixed(2)}</strong></div>
            <div className="summary-total">
              <span>Grand total</span>
              <span className="summary-total-value">ETB {calculateTotal.toFixed(2)}</span>
            </div>
            {paymentType === "CREDIT" && <div className="summary-row"><span>Balance due</span><strong>ETB {Math.max(0, calculateTotal - (Number.isFinite(paymentAmount) ? paymentAmount : 0)).toFixed(2)}</strong></div>}
            {paymentType === "FULL_CASH" && paymentMethod === "CASH" && <div className="summary-row"><span>Change</span><strong>ETB {changeDue.toFixed(2)}</strong></div>}
          </section>

          <section className="pos-payment-section">
            <button
              type="button"
              className="pos-payment-toggle"
              aria-expanded={paymentDetailsOpen}
              onClick={() => setPaymentDetailsOpen((open) => !open)}
            >
              <span><CreditCard size={16} /> Payment details</span>
              {paymentDetailsOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </button>
          {paymentDetailsOpen && <div className="pos-payment-fields">
            <label className="rx-field">
              <span className="pos-payment-label"><BadgePercent size={13} /> Discount (ETB)</span>
              <input type="number" min="0" step="0.01" value={discountInput} onChange={(event) => setDiscountInput(event.target.value)} />
            </label>
            <label className="rx-field">
              <span className="pos-payment-label"><Receipt size={13} /> Additional charges (ETB)</span>
              <input type="number" min="0" step="0.01" value={additionalChargesInput} onChange={(event) => setAdditionalChargesInput(event.target.value)} />
            </label>
            <label className="rx-field">
              <span className="pos-payment-label"><CreditCard size={13} /> Payment method</span>
              <select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value)}>
                <option value="CASH">Cash</option><option value="CARD">Card</option><option value="TRANSFER">Transfer</option><option value="OTHER">Other</option>
              </select>
            </label>
            <label className="rx-field">
              <span className="pos-payment-label"><Wallet size={13} /> Payment type</span>
              <select value={paymentType} onChange={(event) => setPaymentType(event.target.value)}>
                <option value="FULL_CASH">Paid in full</option><option value="CREDIT">Credit</option>
              </select>
            </label>
            {paymentType === "CREDIT" && (
              <>
                <label className="rx-field">Amount paid (ETB)
                  <input type="number" min="0" step="0.01" value={paidAmountInput} onChange={(event) => setPaidAmountInput(event.target.value)} />
                </label>
                <label className="rx-field">Customer name
                  <input value={customerName} onChange={(event) => setCustomerName(event.target.value)} />
                </label>
                <label className="rx-field">Customer phone (optional)
                  <input value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} />
                </label>
                <label className="rx-field">Due date
                  <input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
                </label>
              </>
            )}
            {paymentType === "FULL_CASH" && paymentMethod === "CASH" && (
              <label className="rx-field">Cash received (ETB)
                <span className="pos-payment-label"><Wallet size={13} /> Cash received</span>
                <input type="number" min="0" step="0.01" value={cashReceivedInput} onChange={(event) => setCashReceivedInput(event.target.value)} placeholder={calculateTotal.toFixed(2)} />
              </label>
            )}
          </div>}
          </section>
          {!paymentInputsValid && <div className="stock-problem"><strong>Payment details need attention</strong><div>{paymentValidationMessage}</div></div>}

          {stockProblems.length > 0 && (
            <div className="stock-problem">
              <strong>Review required</strong>
              <div>Correct missing medicine data, complete required directions, select a final quantity, and keep it within available stock.</div>
            </div>
          )}

          <button
            type="button"
            onClick={handleCheckout}
            disabled={checkoutBlocked}
            className="btn-scan checkout-btn"
          >
            <ShoppingCart size={19} />
            <span>{aiLoading ? "Checking medicines…" : "Checkout & Pay"}</span>
            <strong>ETB {calculateTotal.toFixed(2)}</strong>
          </button>
        </aside>
      </div>

      {cart.length > 0 && (
        <div className="pos-mobile-cart-bar" role="region" aria-label="Checkout summary">
          <div className="pos-mobile-cart-summary">
            <ShoppingCart size={16} />
            <span>{selectedItemCount} item{selectedItemCount === 1 ? "" : "s"}</span>
            <strong>ETB {calculateTotal.toFixed(2)}</strong>
          </div>
          <button
            type="button"
            className="btn btn-primary pos-mobile-checkout"
            onClick={handleCheckout}
            disabled={checkoutBlocked}
          >
            Checkout
          </button>
        </div>
      )}

      {/* ══ CHECKOUT CONFIRMATION (critical interactions / controlled meds) ══ */}
      {showInteractionConfirm && (
        <div className="modal-overlay" style={{ zIndex: 1100 }}>
          <div className="modal-card" style={{ maxWidth: "520px" }}>
            <div className={`interaction-confirm-head ${hasControlled && hasCriticalInteractions === 0 ? "controlled" : ""}`}>
              {hasControlled ? <ShieldCheck size={28} /> : <AlertTriangle size={28} />}
              <h3>
                {hasControlled && hasCriticalInteractions > 0
                  ? "Review Required Before Dispensing"
                  : hasControlled
                    ? "Controlled Medicine — Authorization Required"
                    : "Critical Interaction — Pharmacist Review Required"}
              </h3>
            </div>

            {hasCriticalInteractions > 0 && (
              <>
                <p className="muted-line" style={{ lineHeight: 1.6 }}>
                  These medicines have a potentially serious interaction.
                  Pharmacist review is required before dispensing.
                </p>
                <div className="confirm-warnings">
                  {aiWarnings
                    .filter((w) => w.severity === 1)
                    .map((warning) => (
                      <div
                        key={warning.id || warning.drugs?.join("|")}
                        className="interaction-warning boxed"
                      >
                        <span className="badge badge-danger">{warning.title}</span>
                        <strong>{warning.drugs?.join(" + ")}</strong>
                        {warning.clinical_effect && <p>{warning.clinical_effect}</p>}
                        {warning.recommended_action && (
                          <p>
                            <em>Recommended: {warning.recommended_action}</em>
                          </p>
                        )}
                      </div>
                    ))}
                </div>
              </>
            )}

            {hasControlled && (
              <p className="muted-line" style={{ lineHeight: 1.6 }}>
                This sale contains <strong>CONTROLLED</strong> medicine(s):{" "}
                {cart
                  .filter((i) => i.prescription_type === "CONTROLLED")
                  .map((i) => i.generic_name)
                  .join(", ")}
                . Document the prescription/authorization reference below. The
                server enforces this requirement and records the transaction in
                the audit log.
              </p>
            )}

            <label className="form-group" style={{ margin: "1rem 0" }}>
              {hasControlled ? "Prescription / authorization reference *" : "Pharmacist review reason *"}
              <textarea
                className="form-control"
                rows="3"
                value={overrideReason}
                onChange={(event) => setOverrideReason(event.target.value)}
                placeholder={
                  hasControlled
                    ? "e.g. Prescription #1234, prescriber name and license…"
                    : "Document the clinical reason for proceeding…"
                }
              />
            </label>

            <div className="confirm-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowInteractionConfirm(false)}
              >
                Cancel
              </button>

              <button
                type="button"
                className="btn btn-primary"
                onClick={proceedCheckout}
                disabled={!overrideReason.trim()}
              >
                Confirm &amp; Proceed
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══ SALE COMPLETED → PRINT? ══ */}
      {showPrintPrompt && saleResult && (
        <div className="modal-overlay" style={{ zIndex: 1200 }}>
          <div className="modal-card sale-complete-modal" style={{ maxWidth: "440px" }} role="dialog" aria-modal="true" aria-label="Sale completed">
            <div className="sale-complete-icon">
              <CheckCircle2 size={44} />
            </div>
            <h3>Sale Completed</h3>
            <p className="muted-line">
              Receipt #{saleResult.sale_id ?? "—"} · Total ETB{" "}
              {Number(saleResult.total).toFixed(2)}
            </p>

            <div className="sale-op-id">
              <span>Operation ID</span>
              <code>{saleResult.operation_id}</code>
            </div>

            <p style={{ margin: "1rem 0 0.4rem", fontWeight: 600 }}>
              Would you like to print the receipt?
            </p>

            <div className="confirm-actions center">
              <button type="button" className="btn btn-secondary" onClick={closePrintPrompt}>
                No
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  printReceipt(saleResult);
                  closePrintPrompt();
                }}
              >
                Yes, Print
              </button>
            </div>
          </div>
        </div>
      )}

      {calculatorMedicine && (
        <POSMedicineCalculator
          key={calculatorCartKey}
          medicine={calculatorMedicine}
          unitInfo={getSellingUnitInfo(calculatorMedicine)}
          onClose={() => setCalculatorCartKey(null)}
          onApply={applyCalculatedQuantity}
        />
      )}

      {showDosageReference && (
        <POSCalculatorModal mode="dosage" onClose={() => setShowDosageReference(false)} />
      )}

      {selectedDetailMedicineId && (
        <MedicineLearnModal
          medicineId={selectedDetailMedicineId}
          onClose={() => setSelectedDetailMedicineId(null)}
        />
      )}

      {/* Interaction details drawer */}
      {showDetails && (
        <div className="modal-overlay" style={{ zIndex: 1100 }} onClick={() => setShowDetails(false)}>
          <div className="modal-card" style={{ maxWidth: "560px" }} onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Interaction Details</h2>
              <button type="button" className="modal-close-btn" onClick={() => setShowDetails(false)}>×</button>
            </div>
            <p className="muted-line" style={{ marginBottom: "0.9rem" }}>
              Source: local structured DDI reference dataset. Clinical judgement and dose,
              duration and patient factors always apply.
            </p>
            <div className="confirm-warnings" style={{ maxHeight: "50vh" }}>
              {aiWarnings.map((warning) => (
                <div key={warning.id || warning.drugs?.join("|")} className={`interaction-warning boxed ${warning.severity === 1 ? "boxed-critical" : ""}`}>
                  <span className={`badge ${warning.severity === 1 ? "badge-danger" : warning.severity === 2 ? "badge-warning" : "badge-info"}`}>
                    {warning.title}
                  </span>
                  <strong>{warning.drugs?.join(" + ")}</strong>
                  {warning.category && <small className="muted-line">Category: {warning.category}</small>}
                  {warning.mechanism && <p>Mechanism: {warning.mechanism}</p>}
                  {warning.clinical_effect && <p>Effect: {warning.clinical_effect}</p>}
                  {warning.recommended_action && <p><em>Recommended action: {warning.recommended_action}</em></p>}
                </div>
              ))}
            </div>
            <div className="confirm-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setShowDetails(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
