import React, { useState, useEffect, useMemo } from 'react';
import './Inventory.css';
import {
  Boxes, FileText, Activity, Plus, CheckSquare, Download, Search,
  ArrowLeft, Printer, ShoppingCart, AlertTriangle, PackageX, Loader2, Upload,
  X, Calculator, ArrowRight, CheckCircle2, Sheet, FileType,
} from 'lucide-react';
import { inventoryAPI, medicinesAPI, suppliersAPI, supplierInvoicesAPI, reportDeliveryAPI } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useGuestGuard } from '../hooks/useGuestGuard';
import { downloadCsv } from '../utils/csv';
import { saveAxiosFile } from '../utils/download';
import { TableSkeleton, EmptyState, ErrorState } from '../components/Feedback';
import { Pagination } from '../components/ui';
import { MedicineLearnModal } from '../components/MedicineLearnModal';
import { MedicineDeleteModal } from '../components/MedicineDeleteModal';
import { MedicineImage } from '../components/MedicineImage';
import { ReceiveStockForm } from '../components/ReceiveStockForm';
import { Import } from './Import';
import { socket } from '../services/socket';

const PRIORITY_META = {
  URGENT:  { cls: 'badge-danger',  label: 'STOCK OUT' },
  HIGH:    { cls: 'badge-warning', label: 'LOW STOCK · PRIORITY' },
  PLAN:    { cls: 'badge-info',    label: 'IMPORTANT · LOW' },
  MONITOR: { cls: 'badge-neutral', label: 'LOW STOCK' },
};
const localDateInputValue = () => {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

const isStripMedicine = (medicine) =>
  /tablet|capsule|suppository/i.test(medicine?.dosage_form || '') ||
  ['TABLET', 'CAPSULE', 'SUPPOSITORY'].includes(String(medicine?.base_unit || '').toUpperCase());
const getInventoryUnitLabel = (medicine) =>
  String(medicine?.base_unit || 'unit').toUpperCase() === 'PIECE' &&
  /suppository/i.test(medicine?.dosage_form || '')
    ? 'suppository'
    : String(medicine?.base_unit || 'unit').toLowerCase();

const defaultReceivePackaging = (medicine) => {
  return {
    packaging_unit: 'SINGLE_DOSE',
    units_per_package: '1',
    bottle_size_ml: medicine?.bottle_size_ml || '',
    packaging_verified: false,
  };
};

/* ── Adaptive low-stock badge / alert ────────────────────────────────────── */
/* Replaces any hard-coded stock-count warning. The threshold (low_stock_threshold)
   is computed server-side as package-aware: max(configured minimum, 5% of usable
   baseline, 2 full packages), rounded up to whole packages. */
const getStockBadge = (item) => {
  const usable = Number(item.usable_stock ?? item.stock_on_hand ?? 0);
  const threshold = Number(item.low_stock_threshold ?? 0);
  if (usable <= 0) return 'badge-danger';
  if (threshold > 0 && usable <= threshold) return 'badge-warning';
  return 'badge-secondary';
};

const getStockAlert = (item) => {
  const usable = Number(item.usable_stock ?? item.stock_on_hand ?? 0);
  const threshold = Number(item.low_stock_threshold ?? 0);
  if (usable <= 0) {
    return <small className="muted-line" style={{ color: 'var(--danger)', fontWeight: 700 }}>OUT OF STOCK</small>;
  }
  if (threshold > 0 && usable <= threshold) {
    return (
      <small className="muted-line" style={{ color: 'var(--warning)', fontWeight: 700 }}>
        LOW STOCK · alert at {threshold.toLocaleString()}
      </small>
    );
  }
  return null;
};

const getExpiryStatus = (value) => {
  if (!value) return null;
  const [year, month, day] = String(value).split('-').map(Number);
  const expiry = new Date(year, month - 1, day);
  if (!year || !month || !day || Number.isNaN(expiry.getTime()) ||
      expiry.getFullYear() !== year || expiry.getMonth() !== month - 1 || expiry.getDate() !== day) {
    return { type: 'invalid', days: null };
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.ceil((expiry.getTime() - today.getTime()) / 86400000);
  if (days < 0) return { type: 'expired', days };
  if (days <= 90) return { type: 'near', days };
  return null;
};

const pluralUnit = (unit, count) => {
  if (count === 1) return unit;
  if (unit === 'suppository') return 'suppositories';
  return `${unit}s`;
};

const MOVEMENT_META = {
  FAST:     { cls: 'badge-warning', label: 'FAST' },
  MEDIUM:   { cls: 'badge-info',    label: 'MEDIUM' },
  SLOW:     { cls: 'badge-secondary', label: 'SLOW' },
  'NO DATA': { cls: 'badge-neutral', label: 'NO DATA' },
};

const CONFIDENCE_META = {
  HIGH:     { cls: 'badge-secondary', label: 'High' },
  MEDIUM:   { cls: 'badge-warning',   label: 'Medium' },
  LOW:      { cls: 'badge-warning',   label: 'Low' },
  NO_DATA:  { cls: 'badge-neutral',   label: 'No data' },
};

const TREND_ICON = { INCREASING: '↑', DECREASING: '↓', STABLE: '→', NO_DATA: '' };

const worksheetDefaults = (row) => ({
  windowMonths: 3,
  issued: Math.round(Number(row?.ads || 0) * 90) || Number(row?.issued_last_6_months || 0),
  stockoutDays: 0,
  stockOnHand: Number(row?.usable_stock ?? row?.current_stock ?? 0),
  onOrder: 0,
  leadTime: Number(row?.lead_time_days || 7) / 30.5,
  bufferMonths: Math.round((Number(row?.coverage_days || 30) / 30.5) * 10) / 10,
  unitPrice: Number(row?.last_buy_price || 0),
  packSize: Math.max(1, Number(row?.units_per_package || 1)),
});

const calculateWorksheet = (input) => {
  const denominator = Math.max(0.01, Number(input.windowMonths) - (Number(input.stockoutDays) / 30.5));
  const amc = Number(input.issued) / denominator;
  const safetyStock = amc * 0.5;
  const reorderLevel = (amc * Number(input.leadTime)) + safetyStock;
  const maxTarget = amc * Number(input.bufferMonths);
  const rawOrder = Math.max(0, maxTarget - (Number(input.stockOnHand) + Number(input.onOrder)));
  const orderQty = Math.ceil(rawOrder / Math.max(1, Number(input.packSize))) * Math.max(1, Number(input.packSize));
  return { amc, safetyStock, reorderLevel, maxTarget, rawOrder, orderQty, totalCost: orderQty * Number(input.unitPrice) };
};

export const Inventory = ({ view = 'stock', onNavigate, onEditMedicine, onSellMedicine, resupplyRequest, onConsumeResupplyRequest, onRegisterMedicine }) => {
  const { user, isGuest } = useAuth();
  const { toast } = useToast();
  const guard = useGuestGuard();
  const [activeTab, setActiveTab] = useState('stock');

  const [stockList, setStockList] = useState([]);
  const [movements, setMovements] = useState([]);
  const [whatToBuy, setWhatToBuy] = useState([]);
  const [whatToBuyPage, setWhatToBuyPage] = useState(1);
  const [whatToBuyTotal, setWhatToBuyTotal] = useState(0);
  const [whatToBuyTotalPages, setWhatToBuyTotalPages] = useState(1);
  const [whatToBuyPriorityCounts, setWhatToBuyPriorityCounts] = useState({});
  const [liveTick, setLiveTick] = useState(0);
  const [selectedPurchaseRow, setSelectedPurchaseRow] = useState(null);
  const [worksheetInput, setWorksheetInput] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [stockSearchQuery, setStockSearchQuery] = useState('');

  /* Status filter for the Stock list (client-side over the loaded page) */
  const [stockStatusFilter, setStockStatusFilter] = useState('ALL');

  /* Medicine Details view + permanent-delete flow */
  const isAdmin = String(user?.role || '').toUpperCase() === 'ADMIN';
  const [detailMedId, setDetailMedId] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  /* Pagination & Sorting states */
  const [stockPage, setStockPage] = useState(1);
  const [stockLimit] = useState(15);
  const [stockTotal, setStockTotal] = useState(0);
  const [stockTotalPages, setStockTotalPages] = useState(1);
  const [stockSortBy, setStockSortBy] = useState('created_date');
  const [stockSortOrder, setStockSortOrder] = useState('desc');

  const [movementsPage, setMovementsPage] = useState(1);
  const [movementsLimit] = useState(15);
  const [movementsTotal, setMovementsTotal] = useState(0);
  const [movementsTotalPages, setMovementsTotalPages] = useState(1);

  const [medicines, setMedicines] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [supplierInvoices, setSupplierInvoices] = useState([]);

  const [isAddStockModalOpen, setIsAddStockModalOpen] = useState(false);
  const [savingStock, setSavingStock] = useState(false);
  const [selectedBatchFilter, setSelectedBatchFilter] = useState('ALL');
  const [stockBinCardView, setStockBinCardView] = useState(false);
  const [editingBatch, setEditingBatch] = useState(null);
  const [showEditBatchModal, setShowEditBatchModal] = useState(false);
  const [savingBatch, setSavingBatch] = useState(false);
  const [editingResupply, setEditingResupply] = useState(null);
  const [adjustingBatch, setAdjustingBatch] = useState(null);
  const [showAdjustmentModal, setShowAdjustmentModal] = useState(false);
  const [savingAdjustment, setSavingAdjustment] = useState(false);
  const [batchEditForm, setBatchEditForm] = useState({
    batch_number: '', expiry_date: '', manufacture_date: '', supplier_id: '',
    buy_price: '', sell_price: '', packaging_unit: 'SINGLE_DOSE', units_per_package: '1',
    bottle_size_ml: '', abc_category: '', ven_category: '', minimum_stock: '0',
    maximum_stock: '', shelf_location: '', barcode: '', qr_code: '', packaging_verified: false,
  });
  const [batchEditSource, setBatchEditSource] = useState('batch');
  const [inventoryEditBatches, setInventoryEditBatches] = useState([]);
  const [batchEditMedicine, setBatchEditMedicine] = useState(null);
  const [adjustmentForm, setAdjustmentForm] = useState({
    adjustment_type: 'INCREASE', quantity: '', reason: '', remarks: '',
  });
  const adjustmentCurrentStock = Number(adjustingBatch?.stock_quantity || 0);
  const adjustmentQuantity = Number(adjustmentForm.quantity || 0);
  const adjustmentNewStock = adjustmentForm.adjustment_type === 'INCREASE'
    ? adjustmentCurrentStock + adjustmentQuantity
    : adjustmentCurrentStock - adjustmentQuantity;

  const [stockForm, setStockForm] = useState({
    medicine_id: '', supplier_id: '', batch_number: '', barcode: '', qr_code: '',
    abc_category: '', ven_category: '', expiry_date: '',
    packaging_unit: 'SINGLE_DOSE', units_per_package: '1', packaging_verified: false, quantity: '',
    bottle_size_ml: '',
    buy_price: '', sell_price: '', payment_type: 'FULL_CASH',
    paid_amount: '', due_date: '', received_date: localDateInputValue(),
    payment_date: localDateInputValue(), payment_method: 'CASH',
    invoice_number: '', bonus_quantity: '0', minimum_stock: '0', shelf_location: '',
    // FS Number / shared supplier invoice support
    fs_number: '',
    invoice_mode: 'new', // 'new' | 'existing'
  });
  const [medicineSearch, setMedicineSearch] = useState('');
  const [medicineSearchOpen, setMedicineSearchOpen] = useState(false);
  const [supplierSearch, setSupplierSearch] = useState('');
  const [supplierQuickAddOpen, setSupplierQuickAddOpen] = useState(false);
  const [supplierQuickAddName, setSupplierQuickAddName] = useState('');
  const [supplierQuickAddPhone, setSupplierQuickAddPhone] = useState('');
  const [savingSupplier, setSavingSupplier] = useState(false);
  const [isInitialStockFlow, setIsInitialStockFlow] = useState(false);
  const [profitMargin, setProfitMargin] = useState('25');

  useEffect(() => {
    if (view === 'stock' || view === 'receive' || view === 'adjustment' || view === 'import') {
      setActiveTab('stock');
      setSearchQuery('');
      setStockBinCardView(false);
      setSelectedBinCardMedicine(null);
      if (view !== 'receive') setIsAddStockModalOpen(false);
    }
  }, [view]);

  useEffect(() => {
    if (view !== 'receive' || !medicines.length || isAddStockModalOpen) return;
    setIsInitialStockFlow(false);
    setStockForm(emptyStockForm);
    setMedicineSearch('');
    setIsAddStockModalOpen(true);
  }, [view, medicines]);

  useEffect(() => {
    const timer = setTimeout(() => setStockSearchQuery(searchQuery.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const emptyStockForm = {
    medicine_id: '', supplier_id: '', batch_number: '', barcode: '', qr_code: '',
    abc_category: '', ven_category: '', expiry_date: '',
    packaging_unit: 'SINGLE_DOSE', units_per_package: '1', packaging_verified: false, quantity: '',
    bottle_size_ml: '',
    buy_price: '', sell_price: '', payment_type: 'FULL_CASH',
    paid_amount: '', due_date: '', received_date: localDateInputValue(),
    payment_date: localDateInputValue(), payment_method: 'CASH',
    invoice_number: '', bonus_quantity: '0', minimum_stock: '0', shelf_location: '',
    // FS Number / shared supplier invoice support
    fs_number: '',
    invoice_mode: 'new', // 'new' | 'existing'
  };

  useEffect(() => {
    const purchasePerPackage = Number(stockForm.buy_price);
    const margin = Number(profitMargin);
    if (!Number.isFinite(purchasePerPackage) || purchasePerPackage <= 0 ||
        !Number.isFinite(margin) || margin < 0) return;
    const suggestedUnitPrice = purchasePerPackage /
      Math.max(1, Math.floor(Number(stockForm.units_per_package) || 1)) *
      (1 + margin / 100);
    setStockForm((current) => ({
      ...current,
      sell_price: suggestedUnitPrice.toFixed(2),
    }));
  }, [stockForm.buy_price, stockForm.units_per_package, profitMargin]);

  useEffect(() => {
    if (!isAddStockModalOpen || !stockForm.supplier_id) {
      setSupplierInvoices([]);
      return;
    }
    let cancelled = false;
    supplierInvoicesAPI.list({ supplier_id: stockForm.supplier_id })
      .then((response) => {
        if (!cancelled) setSupplierInvoices(Array.isArray(response.data) ? response.data : []);
      })
      .catch((error) => {
        if (!cancelled) {
          toast.error(error.response?.data?.error || 'Unable to load this supplier’s invoices.');
          setSupplierInvoices([]);
        }
      });
    return () => { cancelled = true; };
  }, [isAddStockModalOpen, stockForm.supplier_id, toast]);

  useEffect(() => {
    if (!resupplyRequest || medicines.length === 0) return;
    const medicine = medicines.find((item) => String(item.medicine_id) === String(resupplyRequest.medicineId));
    if (!medicine) {
      toast.error('The newly registered medicine could not be loaded for stock receiving. Select it from the medicine list.');
      onConsumeResupplyRequest?.();
      return;
    }
    setMedicineSearch('');
    setIsInitialStockFlow(Boolean(resupplyRequest.initialStock));
    setStockForm({
      ...emptyStockForm,
      medicine_id: String(medicine.medicine_id),
      barcode: resupplyRequest.barcode || '',
      ...defaultReceivePackaging(medicine),
    });
    setIsAddStockModalOpen(true);
    onConsumeResupplyRequest?.();
  }, [resupplyRequest, medicines]);

  /* Live packaging calculations (single source of truth for the form preview). */
  const packagingCalc = useMemo(() => {
    const dosesPerUnit = Math.max(1, Math.floor(Number(stockForm.units_per_package) || 1));
    const units = Math.floor(Number(stockForm.quantity) || 0);
    const bonus = Math.max(0, Math.floor(Number(stockForm.bonus_quantity) || 0));
    const totalDoses = units > 0 ? units * dosesPerUnit + bonus : 0;
    const buy = parseFloat(stockForm.buy_price);
    const sell = parseFloat(stockForm.sell_price);
    const purchaseTotal = units > 0 && Number.isFinite(buy) && buy > 0 ? units * buy : 0;
    const sellPerDose = Number.isFinite(sell) && sell >= 0 ? sell : null;
    const salesTotal = totalDoses > 0 && sellPerDose !== null ? totalDoses * sellPerDose : 0;
    const purchaseUnitCost = units > 0
      ? purchaseTotal / (units * dosesPerUnit)
      : Number.isFinite(buy) && buy >= 0 ? buy / dosesPerUnit : null;
    return {
      dosesPerUnit,
      units,
      totalDoses,
      purchaseTotal,
      salesTotal,
      buyPerDose: purchaseUnitCost,
      sellPerDose,
      grossProfit: salesTotal - purchaseTotal,
      marginPercent: sellPerDose > 0 && purchaseUnitCost > 0
        ? ((sellPerDose - purchaseUnitCost) / sellPerDose) * 100
        : null,
    };
  }, [stockForm.units_per_package, stockForm.quantity, stockForm.bonus_quantity, stockForm.buy_price, stockForm.sell_price]);

  const selectedResupplyMedicine = useMemo(
    () => medicines.find((item) => String(item.medicine_id) === String(stockForm.medicine_id)) || null,
    [medicines, stockForm.medicine_id]
  );
  const expiryStatus = useMemo(() => getExpiryStatus(stockForm.expiry_date), [stockForm.expiry_date]);
  const selectedSupplierInvoice = supplierInvoices.find(
    (invoice) => invoice.fs_number === String(stockForm.fs_number || '').trim().toUpperCase()
  );
  const paymentNow = editingResupply
    ? Number(editingResupply.receipt_paid_amount || 0)
    : stockForm.payment_type === 'FULL_CASH'
      ? packagingCalc.purchaseTotal
      : Number(stockForm.paid_amount) || 0;
  const projectedInvoiceTotal = editingResupply
    ? selectedSupplierInvoice
      ? Math.max(0, Number(selectedSupplierInvoice.total_amount || 0)
        - Number(editingResupply.receipt_total_amount || 0) + packagingCalc.purchaseTotal)
      : packagingCalc.purchaseTotal
    : Number(selectedSupplierInvoice?.total_amount || 0) + packagingCalc.purchaseTotal;
  const projectedInvoicePaid = editingResupply
    ? Number(selectedSupplierInvoice?.paid_amount ?? paymentNow)
    : Number(selectedSupplierInvoice?.paid_amount || 0) + paymentNow;
  const projectedInvoiceBalance = Math.max(0, projectedInvoiceTotal - projectedInvoicePaid);
  const projectedInvoiceStatus = projectedInvoiceBalance === 0
    ? 'PAID'
    : projectedInvoicePaid > 0 ? 'PARTIAL' : 'UNPAID';
  const baseUnitLabel = getInventoryUnitLabel(selectedResupplyMedicine);
  const selectedPackageLabel = {
    SINGLE_DOSE: baseUnitLabel,
    STRIP: 'strip',
  }[stockForm.packaging_unit] || 'package';
  const canReceiveStrip = isStripMedicine(selectedResupplyMedicine);

  // Bin Card States
  const [selectedBinCardMedicine, setSelectedBinCardMedicine] = useState(null);
  const [binCardDetail, setBinCardDetail] = useState(null);
  const [exportingBinCard, setExportingBinCard] = useState('');

  /*
   * Export the formal Bin Card for the medicine currently open.
   * Formats: xlsx | pdf | docx — all produced by the backend from the same
   * getBinCardData() rows, so they can never disagree.
   */
  const exportBinCard = async (format) => {
    if (!selectedBinCardMedicine?.medicine_id) return;
    setExportingBinCard(format);
    try {
      const batch = selectedBatchFilter !== 'ALL'
        ? binCardDetail?.batches?.find(b => String(b.batch_id) === selectedBatchFilter)
        : null;
      const res = await reportDeliveryAPI.binCardExport({
        medicine_id: selectedBinCardMedicine.medicine_id,
        format,
        ...(batch?.batch_id ? { batch_id: batch.batch_id } : {}),
      });
      await saveAxiosFile(res, `bin_card.${format}`);
      toast.success(`Bin Card exported (${format.toUpperCase()}).`);
    } catch (err) {
      toast.error(err?.response?.data?.error || err?.message || 'Unable to export the Bin Card.');
    } finally {
      setExportingBinCard('');
    }
  };

  const refreshSelectedBinCard = async () => {
    if (selectedBinCardMedicine?.medicine_id) {
      const response = await inventoryAPI.getBinCardDetail(selectedBinCardMedicine.medicine_id);
      setBinCardDetail(response.data);
    }
    setLiveTick((tick) => tick + 1);
  };

  const handleOpenEditBatch = (batch, { source = 'batch', availableBatches = [], medicine = null } = {}) => {
    if (!batch?.batch_id) {
      toast.error('Invalid batch selected.');
      return;
    }
    setEditingBatch(batch);
    setBatchEditSource(source);
    setInventoryEditBatches(source === 'inventory' ? availableBatches : []);
    setBatchEditMedicine(medicine || binCardDetail?.medicine || null);
    setBatchEditForm({
      batch_number: batch.batch_number || '',
      expiry_date: batch.expiry_date ? String(batch.expiry_date).slice(0, 10) : '',
      manufacture_date: batch.manufacture_date ? String(batch.manufacture_date).slice(0, 10) : '',
      supplier_id: batch.supplier_id ? String(batch.supplier_id) : '',
      buy_price: String(batch.buy_price ?? ''),
      sell_price: String(batch.sell_price ?? ''),
      packaging_unit: batch.packaging_unit || 'SINGLE_DOSE',
      units_per_package: String(batch.units_per_package ?? 1),
      bottle_size_ml: String(batch.bottle_size_ml ?? ''),
      abc_category: batch.abc_category || '',
      ven_category: batch.ven_category || '',
      minimum_stock: String(batch.minimum_stock ?? 0),
      maximum_stock: String(batch.maximum_stock ?? ''),
      shelf_location: batch.shelf_location || '',
      barcode: batch.barcode || '',
      qr_code: batch.qr_code || '',
      packaging_verified: batch.packaging_verified === true,
    });
    setShowEditBatchModal(true);
  };

  const handleUpdateBatch = async (event) => {
    event.preventDefault();
    if (!editingBatch?.batch_id || savingBatch) return;
    const buyPrice = Number(batchEditForm.buy_price);
    const sellPrice = Number(batchEditForm.sell_price);
    const unitsPerPackage = Number(batchEditForm.units_per_package);
    const minimumStock = Number(batchEditForm.minimum_stock);
    const maximumStock = batchEditForm.maximum_stock === '' ? null : Number(batchEditForm.maximum_stock);
    if (!batchEditForm.batch_number.trim() || !batchEditForm.expiry_date || !batchEditForm.supplier_id) {
      toast.warning('Batch number, expiry date, and supplier are required.');
      return;
    }
    if (!Number.isFinite(buyPrice) || buyPrice <= 0 || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
        !Number.isSafeInteger(unitsPerPackage) || unitsPerPackage < 1 ||
        !Number.isSafeInteger(minimumStock) || minimumStock < 0 ||
        (maximumStock !== null && (!Number.isSafeInteger(maximumStock) || maximumStock < minimumStock))) {
      toast.warning('Check prices, package size, and stock thresholds.');
      return;
    }
    setSavingBatch(true);
    try {
      await inventoryAPI.updateBatch(editingBatch.batch_id, {
        batch_number: batchEditForm.batch_number.trim(),
        expiry_date: batchEditForm.expiry_date,
        manufacture_date: batchEditForm.manufacture_date || null,
        supplier_id: Number(batchEditForm.supplier_id),
        buy_price: buyPrice,
        sell_price: sellPrice,
        packaging_unit: batchEditForm.packaging_unit,
        units_per_package: unitsPerPackage,
        bottle_size_ml: batchEditForm.bottle_size_ml || null,
        abc_category: batchEditForm.abc_category || null,
        ven_category: batchEditForm.ven_category || null,
        minimum_stock: minimumStock,
        maximum_stock: maximumStock,
        shelf_location: batchEditForm.shelf_location.trim(),
        barcode: batchEditForm.barcode.trim() || null,
        qr_code: batchEditForm.qr_code.trim() || null,
        packaging_verified: batchEditForm.packaging_verified,
      });
      toast.success(`${batchEditSource === 'inventory' ? 'Inventory' : 'Batch'} information updated. Stock quantity was not changed.`);
      setShowEditBatchModal(false);
      setEditingBatch(null);
      setInventoryEditBatches([]);
      await refreshSelectedBinCard();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Unable to update batch information.');
    } finally {
      setSavingBatch(false);
    }
  };

  const handleOpenEditResupply = (batch) => {
    if (!batch?.batch_id || !batch?.resupply_id) {
      toast.error('No editable stock receipt is linked to this batch.');
      return;
    }
    setEditingResupply(batch);
    setIsInitialStockFlow(false);
    setStockForm({
      ...emptyStockForm,
      medicine_id: String(batch.medicine_id),
      supplier_id: String(batch.supplier_id || ''),
      batch_number: batch.batch_number || '',
      barcode: batch.barcode || '',
      qr_code: batch.qr_code || '',
      abc_category: batch.abc_category || '',
      ven_category: batch.ven_category || '',
      expiry_date: String(batch.expiry_date || '').slice(0, 10),
      received_date: String(batch.resupply_date || batch.received_date || '').slice(0, 10),
      quantity: String(batch.receipt_quantity || ''),
      bonus_quantity: String(batch.free_quantity || 0),
      buy_price: String(batch.receipt_buy_price || ''),
      sell_price: String(Number(batch.sell_price || 0).toFixed(2)),
      packaging_unit: batch.packaging_unit || 'SINGLE_DOSE',
      units_per_package: String(batch.units_per_package || 1),
      bottle_size_ml: String(batch.bottle_size_ml || ''),
      minimum_stock: String(batch.minimum_stock || 0),
      shelf_location: batch.shelf_location || '',
      invoice_number: batch.invoice_number || '',
      fs_number: batch.invoice_id ? String(batch.invoice_number || '').toUpperCase() : '',
      invoice_mode: batch.invoice_id ? 'existing' : 'new',
      payment_type: batch.receipt_payment_status === 'PAID'
        ? 'FULL_CASH'
        : batch.receipt_payment_status === 'PARTIAL' ? 'PARTIAL' : 'UNPAID',
      paid_amount: String(batch.receipt_paid_amount || 0),
      payment_method: batch.receipt_payment_method || 'CASH',
      payment_date: String(batch.receipt_payment_date || batch.resupply_date || localDateInputValue()).slice(0, 10),
      due_date: '',
    });
    setIsAddStockModalOpen(true);
  };

  const handleOpenStockAdjustment = (batch) => {
    if (!batch?.batch_id) {
      toast.error('Please select a valid batch.');
      return;
    }
    setAdjustingBatch(batch);
    setAdjustmentForm({ adjustment_type: 'INCREASE', quantity: '', reason: '', remarks: '' });
    setShowAdjustmentModal(true);
  };

  const handleSaveStockAdjustment = async (event) => {
    event.preventDefault();
    if (!adjustingBatch?.batch_id || savingAdjustment) return;
    const quantity = Number(adjustmentForm.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      toast.warning('Adjustment quantity must be a positive whole number.');
      return;
    }
    if (!adjustmentForm.reason.trim()) {
      toast.warning('Please provide a reason for this adjustment.');
      return;
    }
    if (!Number.isSafeInteger(adjustmentNewStock) || adjustmentNewStock < 0) {
      toast.error('Stock adjustment cannot result in negative inventory.');
      return;
    }
    const unit = getInventoryUnitLabel(binCardDetail?.medicine);
    const confirmed = window.confirm(
      `Confirm stock adjustment\n\nBatch: ${adjustingBatch.batch_number}\n` +
      `Current stock: ${adjustmentCurrentStock.toLocaleString()} ${unit}\n` +
      `Adjustment: ${adjustmentForm.adjustment_type === 'INCREASE' ? '+' : '-'}${quantity.toLocaleString()} ${unit}\n` +
      `New stock: ${adjustmentNewStock.toLocaleString()} ${unit}\nReason: ${adjustmentForm.reason.trim()}\n\nContinue?`
    );
    if (!confirmed) return;
    setSavingAdjustment(true);
    try {
      await inventoryAPI.adjustSingleBatch({
        batch_id: adjustingBatch.batch_id,
        adjustment_type: adjustmentForm.adjustment_type,
        quantity,
        expected_stock: adjustmentCurrentStock,
        reason: adjustmentForm.reason.trim(),
        remarks: adjustmentForm.remarks.trim(),
      });
      toast.success('Stock adjustment saved with movement and audit history.');
      setShowAdjustmentModal(false);
      setAdjustingBatch(null);
      await refreshSelectedBinCard();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Unable to save stock adjustment.');
    } finally {
      setSavingAdjustment(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);

    if (activeTab === 'stock') {
      if (stockBinCardView && selectedBinCardMedicine) {
        inventoryAPI.getBinCardDetail(selectedBinCardMedicine.medicine_id)
          .then(res => { if (!cancelled) { setBinCardDetail(res.data); setLoading(false); } })
          .catch(() => {
            if (cancelled) return;
            toast.error('Unable to load this bin card.');
            setSelectedBinCardMedicine(null);
            setStockBinCardView(false);
            setLoading(false);
          });
      } else {
        inventoryAPI.getStock(stockSearchQuery
          ? { search: stockSearchQuery, sortBy: stockSortBy, sortOrder: stockSortOrder }
          : { page: stockPage, limit: stockLimit, sortBy: stockSortBy, sortOrder: stockSortOrder })
          .then(res => {
            if (cancelled) return;
            if (Array.isArray(res.data)) {
              setStockList(res.data);
              setStockTotal(res.data.length);
              setStockTotalPages(stockSearchQuery ? 1 : Math.max(1, Math.ceil(res.data.length / stockLimit)));
            } else {
              setStockList(Array.isArray(res.data?.data) ? res.data.data : []);
              setStockTotal(res.data?.pagination?.total ?? res.data?.data?.length ?? 0);
              setStockTotalPages(res.data?.pagination?.totalPages ?? 1);
            }
            setLoading(false);
          })
          .catch(() => { if (!cancelled) { setLoadError(true); setLoading(false); } });
      }
    } else if (activeTab === 'movements') {
      inventoryAPI.getMovements({ page: movementsPage, limit: movementsLimit })
        .then(res => {
          if (cancelled) return;
          if (Array.isArray(res.data)) {
            setMovements(res.data);
            setMovementsTotal(res.data.length);
            setMovementsTotalPages(Math.max(1, Math.ceil(res.data.length / movementsLimit)));
          } else {
            setMovements(Array.isArray(res.data?.data) ? res.data.data : []);
            setMovementsTotal(res.data?.pagination?.total ?? res.data?.data?.length ?? 0);
            setMovementsTotalPages(res.data?.pagination?.totalPages ?? 1);
          }
          setLoading(false);
        })
        .catch(() => { if (!cancelled) { setLoadError(true); setLoading(false); } });
    } else if (activeTab === 'whatToBuy') {
      inventoryAPI.getWhatToBuy({ page: whatToBuyPage, limit: 18 })
        .then(res => { if (!cancelled) {
          const payload = res.data;
          setWhatToBuy(Array.isArray(payload) ? payload : (payload?.data || []));
          setWhatToBuyTotal(payload?.pagination?.total ?? (Array.isArray(payload) ? payload.length : 0));
          setWhatToBuyTotalPages(payload?.pagination?.totalPages ?? 1);
          setWhatToBuyPriorityCounts(payload?.priorityCounts || {});
          setLoading(false);
        } })
        .catch(() => { if (!cancelled) { setLoadError(true); setLoading(false); } });
    }

    return () => { cancelled = true; };
  }, [activeTab, selectedBinCardMedicine, stockBinCardView, stockPage, stockLimit, stockSortBy, stockSortOrder, stockSearchQuery, movementsPage, movementsLimit, whatToBuyPage, liveTick]);

  useEffect(() => {
    if (!socket.connected) socket.connect();
    const refresh = ({ topic } = {}) => {
      if (['stock', 'sales', 'inventory', 'medicines', 'general'].includes(topic)) setLiveTick((tick) => tick + 1);
    };
    socket.on('data_updated', refresh);
    return () => socket.off('data_updated', refresh);
  }, []);

  useEffect(() => {
    medicinesAPI.getAll()
      .then(res => setMedicines(Array.isArray(res.data) ? res.data : []))
      .catch((error) => toast.error(error.response?.data?.error || 'Unable to load medicines for stock receiving.'));
    // Batch/resupply forms select ACTIVE suppliers only (server-filtered).
    suppliersAPI.getAll({ status: 'ACTIVE' })
      .then(res => setSuppliers(Array.isArray(res.data) ? res.data : []))
      .catch((error) => toast.error(error.response?.data?.error || 'Unable to load active suppliers for stock receiving.'));
  }, [toast]);

  /* Filtered datasets — CSV export respects these too */
  const filteredStock = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = stockList;
    if (stockStatusFilter === 'ACTIVE') list = list.filter((i) => i.status === 'ACTIVE');
    else if (stockStatusFilter === 'INACTIVE') list = list.filter((i) => i.status !== 'ACTIVE');
    if (!q) return list;
    return list.filter((item) =>
      [
        item.generic_name, item.brand_name, item.strength, item.manufacturer,
        item.barcode, item.qr_code, item.batch_number, item.supplier_name,
        item.supplier_phone, item.expiry_date,
      ].some((value) => String(value || '').toLowerCase().includes(q))
    );
  }, [stockList, searchQuery, stockStatusFilter]);

  const filteredMovements = useMemo(() => movements, [movements]);

  const resupplyMedicines = useMemo(() => {
    const q = medicineSearch.trim().toLowerCase();
    const matches = medicines.filter((m) => {
      const searchable = [
        m.generic_name, m.brand_name, m.strength, m.dosage_form, m.manufacturer,
        m.barcode, m.qr_code, ...(Array.isArray(m.barcodes) ? m.barcodes : []),
      ].filter(Boolean).join(' ').toLowerCase();
      return !q || searchable.includes(q);
    });
    // Medicines at/below reorder level appear first when the selector opens.
    return matches.sort((a, b) => {
      const aLow = Number(a.stock_on_hand || 0) <= Number(a.reorder_level || 0);
      const bLow = Number(b.stock_on_hand || 0) <= Number(b.reorder_level || 0);
      return Number(bLow) - Number(aLow) || String(a.generic_name || '').localeCompare(String(b.generic_name || ''));
    });
  }, [medicines, medicineSearch]);
  const resupplySuppliers = useMemo(() => {
    const query = supplierSearch.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
    return suppliers.filter((supplier) =>
      !query || String(supplier.name || '').toLocaleLowerCase().replace(/\s+/g, ' ').includes(query)
    );
  }, [suppliers, supplierSearch]);

  const handleQuickAddSupplier = async () => {
    const name = supplierQuickAddName.trim();
    if (name.length < 2) {
      toast.warning('Enter a supplier name with at least two characters.');
      return;
    }
    if (savingSupplier) return;
    setSavingSupplier(true);
    try {
      const response = await suppliersAPI.create({
        name,
        phone: supplierQuickAddPhone.trim() || undefined,
      });
      const supplier = response.data;
      if (!supplier?.supplier_id) {
        throw new Error('Supplier was saved, but the server did not return its ID.');
      }
      setSuppliers((current) => [
        ...current.filter((item) => String(item.supplier_id) !== String(supplier.supplier_id)),
        supplier,
      ].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))));
      setStockForm((current) => ({ ...current, supplier_id: String(supplier.supplier_id) }));
      setSupplierSearch('');
      setSupplierQuickAddName('');
      setSupplierQuickAddPhone('');
      setSupplierQuickAddOpen(false);
      toast.success(`Supplier "${supplier.name}" added and selected.`);
    } catch (error) {
      toast.error(error.response?.data?.error || error.message || 'Unable to add supplier.');
    } finally {
      setSavingSupplier(false);
    }
  };

  const handleAddStockSubmit = async (e) => {
    e.preventDefault();
    const saveAnother = e.nativeEvent.submitter?.value === 'receive-another';
    if (editingResupply) {
      if (savingStock) return;
      setSavingStock(true);
      try {
        await inventoryAPI.updateResupply(editingResupply.batch_id, {
          batch_number: stockForm.batch_number.trim(),
          expiry_date: stockForm.expiry_date,
          received_date: stockForm.received_date,
          quantity: Number(stockForm.quantity),
          free_quantity: Number(stockForm.bonus_quantity || 0),
          buy_price: Number(stockForm.buy_price),
          sell_price: Number((Number(stockForm.sell_price) * Number(stockForm.units_per_package)).toFixed(2)),
          packaging_unit: stockForm.packaging_unit,
          units_per_package: Number(stockForm.units_per_package),
          bottle_size_ml: stockForm.bottle_size_ml || null,
          barcode: stockForm.barcode || null,
          qr_code: stockForm.qr_code || null,
          abc_category: stockForm.abc_category || null,
          ven_category: stockForm.ven_category || null,
          minimum_stock: Number(stockForm.minimum_stock || 0),
          shelf_location: stockForm.shelf_location || null,
          invoice_number: stockForm.invoice_number || null,
        });
        toast.success('Resupply updated. Stock changed by the receipt difference and recorded payments were preserved.');
        setIsAddStockModalOpen(false);
        setEditingResupply(null);
        await refreshSelectedBinCard();
      } catch (error) {
        toast.error(error.response?.data?.error || 'Unable to update this resupply.');
      } finally {
        setSavingStock(false);
      }
      return;
    }
    if (!stockForm.medicine_id) {
      toast.warning('Search for and select a registered medicine before receiving stock.');
      setMedicineSearchOpen(true);
      return;
    }
    if (stockForm.invoice_mode === 'existing' && !selectedSupplierInvoice) {
      toast.warning('Select an existing FS number belonging to the selected supplier.');
      return;
    }
    /* Packaging validation — mirror the server rules for instant feedback. */
    const dosesPerUnit = Math.floor(Number(stockForm.units_per_package));
    if (!Number.isFinite(dosesPerUnit) || dosesPerUnit < 1) {
      toast.warning('Inventory units per selected package must be at least 1.');
      return;
    }
    const units = Math.floor(Number(stockForm.quantity));
    if (!Number.isFinite(units) || units <= 0) {
      toast.warning('Units received must be a positive whole number.');
      return;
    }
    if (!stockForm.expiry_date || expiryStatus?.type === 'invalid') {
      toast.warning('Enter a valid batch expiry date.');
      return;
    }
    if (expiryStatus?.type === 'expired') {
      toast.warning('Expired stock cannot be received.');
      return;
    }
    const buy = parseFloat(stockForm.buy_price);
    const sell = parseFloat(stockForm.sell_price);
    if (!Number.isFinite(buy) || buy <= 0 || !Number.isFinite(sell) || sell <= 0) {
      toast.warning('Enter the purchase and selling price per selected unit.');
      return;
    }
    const paymentType = stockForm.payment_type;
    const purchaseTotal = Number((units * buy).toFixed(2));
    const paidAmount = paymentType === 'FULL_CASH' ? purchaseTotal : Number(stockForm.paid_amount);
    if (!Number.isFinite(paidAmount) || paidAmount < 0 || paidAmount > purchaseTotal) {
      toast.warning('Paid amount must be between zero and the purchase total.');
      return;
    }
    if (paymentType === 'PARTIAL' && (paidAmount <= 0 || paidAmount >= purchaseTotal)) {
      toast.warning('Partial payment must be greater than zero and less than the purchase total.');
      return;
    }
    if (paymentType === 'UNPAID' && paidAmount !== 0) {
      toast.warning('Amount paid must be zero when the purchase is unpaid.');
      return;
    }

    if (savingStock) return; // duplicate-submission guard
    setSavingStock(true);
    try {
      const fsNumber = String(stockForm.fs_number || '').trim().toUpperCase();
      const useSharedInvoice = !!fsNumber;

      if (useSharedInvoice) {
        // ── Create or link to a shared supplier invoice (FS Number) ──
        await supplierInvoicesAPI.createOrLink({
          supplier_id: Number(stockForm.supplier_id),
          fs_number: fsNumber,
          invoice_mode: stockForm.invoice_mode,
          medicine_id: Number(stockForm.medicine_id),
          batch_number: stockForm.batch_number,
          manufacture_date: stockForm.manufacture_date || null,
          expiry_date: stockForm.expiry_date,
          quantity: units,
          units_per_package: dosesPerUnit,
          buy_price: buy,
          sell_price: Number((sell * dosesPerUnit).toFixed(2)),
          payment_type: stockForm.payment_type,
          payment_method: stockForm.payment_method,
          payment_date: stockForm.payment_date || stockForm.received_date,
          paid_amount: paymentType === 'FULL_CASH' ? purchaseTotal : Number(stockForm.paid_amount || 0),
          due_date: stockForm.due_date || null,
          received_date: stockForm.received_date,
          packaging_unit: stockForm.packaging_unit.toUpperCase(),
          bottle_size_ml: stockForm.bottle_size_ml || null,
          bonus_quantity: Number(stockForm.bonus_quantity) || 0,
          minimum_stock: Number(stockForm.minimum_stock) || 0,
          shelf_location: stockForm.shelf_location || null,
        });
        toast.success(`Received ${packagingCalc.totalDoses} ${pluralUnit(baseUnitLabel, packagingCalc.totalDoses)} under FS ${fsNumber}.`);
      } else {
        // ── Standard stock receipt (no shared invoice) ──
        await inventoryAPI.addStock({
          ...stockForm,
          packaging_unit: stockForm.packaging_unit.toUpperCase(),
          units_per_package: dosesPerUnit,
          quantity: units,
          sell_price: Number((sell * dosesPerUnit).toFixed(2)),
          bottle_size_ml: stockForm.bottle_size_ml || null,
          received_date: stockForm.received_date,
          invoice_number: stockForm.invoice_number,
          bonus_quantity: Number(stockForm.bonus_quantity) || 0,
          minimum_stock: Number(stockForm.minimum_stock) || 0,
          shelf_location: stockForm.shelf_location,
          user_id: user?.id || 1
        });
        toast.success(`Received ${packagingCalc.totalDoses} ${pluralUnit(baseUnitLabel, packagingCalc.totalDoses)} into a new batch.`);
      }

      if (saveAnother) {
        setIsInitialStockFlow(false);
        setStockForm({
          ...emptyStockForm,
          medicine_id: String(selectedResupplyMedicine.medicine_id),
          ...defaultReceivePackaging(selectedResupplyMedicine),
        });
        setMedicineSearch('');
      } else {
        setIsAddStockModalOpen(false);
        setEditingResupply(null);
        setIsInitialStockFlow(false);
        setStockForm(emptyStockForm);
      }
      // reload current view (pagination-aware)
      setLoading(true);
      inventoryAPI.getStock({ page: stockPage, limit: stockLimit, sortBy: stockSortBy, sortOrder: stockSortOrder })
        .then(res => {
          if (Array.isArray(res.data)) {
            setStockList(res.data);
            setStockTotal(res.data.length);
            setStockTotalPages(Math.max(1, Math.ceil(res.data.length / stockLimit)));
          } else {
            setStockList(Array.isArray(res.data?.data) ? res.data.data : []);
            setStockTotal(res.data?.pagination?.total ?? 0);
            setStockTotalPages(res.data?.pagination?.totalPages ?? 1);
          }
          setLoading(false);
        })
        .catch(() => setLoading(false));
      medicinesAPI.getAll()
        .then((res) => setMedicines(Array.isArray(res.data) ? res.data : []))
        .catch(() => toast.error('Stock was received, but the medicine list could not be refreshed.'));
    } catch (err) {
      // Keep the modal open with values intact on failure.
      const message = err.response?.data?.error ||
        (err.request
          ? 'The API did not respond while saving the resupply. Check that the backend is running and review its server log.'
          : err.message) ||
        'Unable to save the resupply. Please try again.';
      toast.error(message);
    } finally {
      setSavingStock(false);
    }
  };

  const closeReceiveStockModal = () => {
    if (!savingStock) {
      setIsAddStockModalOpen(false);
      setIsInitialStockFlow(false);
      setEditingResupply(null);
    }
  };

  /* Permanent-delete from the Inventory Details view (admin only). */
  const handleRequestDelete = (med) => {
    if (!isAdmin) { toast.warning('Only administrators can permanently delete medicines.'); return; }
    setDeleteTarget(med);
  };

  /*
   * Inventory details edit a saved batch; medicine-master edits stay in the
   * Drug Directory. Resupply and POS actions keep their own dedicated flows.
   */
  const handleEditFromDetails = (med) => {
    if (!med?.medicine_id) {
      toast.error('Unable to identify this medicine inventory record.');
      return;
    }
    const batches = Array.isArray(med.batches) ? med.batches : [];
    if (batches.length === 0) {
      toast.warning('This medicine has no saved inventory batches to edit.');
      return;
    }
    setDetailMedId(null);
    handleOpenEditBatch(batches[0], { source: 'inventory', availableBatches: batches, medicine: med });
  };

  const handleEditResupplyFromDetails = (batch) => {
    setDetailMedId(null);
    handleOpenEditResupply({
      ...batch,
      resupply_date: batch.resupply_date || batch.received_date,
    });
  };

  const handleSellFromDetails = (med) => {
    if (!med?.medicine_id) return;
    setDetailMedId(null);
    if (onSellMedicine) onSellMedicine(med);
    else if (onNavigate) onNavigate('pos');
  };

  const handleResupplyFromDetails = (med) => {
    if (!med?.medicine_id) return;
    setDetailMedId(null);
    guard(() => {
      setIsInitialStockFlow(false);
      setStockForm({ ...emptyStockForm, medicine_id: String(med.medicine_id), ...defaultReceivePackaging(med) });
      setIsAddStockModalOpen(true);
    });
  };

  const openQuickResupply = (recommendation) => {
    if (!recommendation?.medicine_id) return;
    guard(() => {
      setIsInitialStockFlow(false);
      // Suggested quantity is supplied by the existing What to Buy calculation.
      const packaging = defaultReceivePackaging(recommendation);
      const suggestedBaseUnits = Number(recommendation.suggested_qty) || 0;
      const dosesPerPackage = Number(packaging.units_per_package);
      setStockForm({
        ...emptyStockForm,
        medicine_id: String(recommendation.medicine_id),
        ...packaging,
        quantity: suggestedBaseUnits > 0 ? String(Math.ceil(suggestedBaseUnits / dosesPerPackage)) : '',
      });
      setMedicineSearch('');
      setIsAddStockModalOpen(true);
    });
  };
  const confirmPermanentDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await medicinesAPI.delete(String(deleteTarget.medicine_id));
      toast.success(res?.data?.message || `${deleteTarget.generic_name || 'Medicine'} permanently deleted.`);
      setDeleteTarget(null);
      setDetailMedId(null);
      loadData();
    } catch (err) {
      const serverMsg = err.response?.data?.error;
      if (err.response?.status === 409) toast.error(serverMsg || 'Cannot delete: this medicine has historical records.');
      else if (err.response?.status === 403) toast.error('Administrator permission required to delete medicines.');
      else toast.error(serverMsg || 'Unable to delete medicine.');
    } finally {
      setDeleting(false);
    }
  };

  const handleExport = () => {
    const dataset = activeTab === 'movements'
      ? 'medicine-history'
      : activeTab === 'whatToBuy' ? 'what-to-buy' : 'inventory';

    const rows = activeTab === 'movements' ? filteredMovements : activeTab === 'whatToBuy' ? whatToBuy : filteredStock;
    downloadCsv({ rows, dataset, notify: toast });
  };

  const openPurchaseWorksheet = (row) => {
    setSelectedPurchaseRow(row);
    setWorksheetInput(worksheetDefaults(row));
  };

  const worksheet = worksheetInput ? calculateWorksheet(worksheetInput) : null;

  const tabs = [
    { id: 'stock', icon: <Boxes size={14} />, label: 'Stock List' },
    { id: 'movements', icon: <Activity size={14} />, label: 'History' },
    { id: 'whatToBuy', icon: <ShoppingCart size={14} />, label: 'What to Buy' },
  ];

  const ledgerRows = binCardDetail?.ledger?.filter(
    row => selectedBatchFilter === 'ALL' || String(row.batch_id) === selectedBatchFilter
  ) || [];

  const inventoryViews = [
    { id: 'inventory', label: 'Added to Inventory', icon: <Boxes size={15} /> },
    { id: 'inventory-receive', label: 'Receive Stock / Resupply', icon: <Plus size={15} /> },
    { id: 'inventory-adjustment', label: 'Stock Adjustment', icon: <Calculator size={15} /> },
    { id: 'inventory-import', label: 'Import', icon: <Upload size={15} /> },
  ];

  if (view === 'import') {
    return (
      <div className="inventory-page">
        <div className="tabs-row" role="tablist" aria-label="Inventory sections">
          {inventoryViews.map((tab) => {
            const selected = tab.id === 'inventory-import';
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`tab-btn ${selected ? 'active' : ''}`}
                onClick={() => onNavigate?.(tab.id)}
              >
                {tab.icon} {tab.label}
              </button>
            );
          })}
        </div>
        {isGuest ? (
          <div className="guest-notice" role="note">
            <strong>Import is unavailable in Guest Mode.</strong>
            <p>Bulk importing medicines and stock requires a pharmacy staff account.</p>
          </div>
        ) : <Import />}
      </div>
    );
  }

  return (
    <div className="inventory-page">
      <div className="tabs-row inventory-section-tabs" role="tablist" aria-label="Inventory sections">
        {inventoryViews.map((tab) => {
          const selected = (view === 'receive' && tab.id === 'inventory-receive')
            || (view === 'adjustment' && tab.id === 'inventory-adjustment')
            || (view === 'stock' && tab.id === 'inventory');
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`tab-btn ${selected ? 'active' : ''}`}
              onClick={() => onNavigate?.(tab.id)}
            >
              {tab.icon} {tab.label}
            </button>
          );
        })}
      </div>
      {/* ── Page header: NEVER scrolls horizontally with tables ── */}
      <div className="page-header">
        <div className="page-title-group">
          <h1>{view === 'receive' ? 'Receive Stock / Resupply' : view === 'adjustment' ? 'Stock Adjustment' : 'Added to Inventory'}</h1>
          <p>{view === 'receive'
            ? 'Record a new stock receipt and link it to the supplier’s shared FS invoice.'
            : view === 'adjustment'
              ? 'Choose a medicine and batch, then record an audited increase or decrease.'
              : 'Review medicines, batch details, movement history and reorder recommendations.'}</p>
        </div>
        {!stockBinCardView && view === 'stock' && (
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              className="btn btn-secondary"
              onClick={() => guard(() => {
                setIsInitialStockFlow(false);
                setStockForm(emptyStockForm);
                setMedicineSearch('');
                setIsAddStockModalOpen(true);
              })}
            >
              <Plus size={16} />
              <span className="hide-sm">Add Stock / Resupply</span>
            </button>
          </div>
        )}
      </div>

      {/* ── Tabs ── */}
      {!stockBinCardView && view === 'stock' && (
        <div className="tabs-row" role="tablist">
          {tabs.map(t => (
            <button
              key={t.id}
              role="tab"
              aria-selected={activeTab === t.id}
              className={`tab-btn ${activeTab === t.id ? 'active' : ''}`}
              onClick={() => { setActiveTab(t.id); setSearchQuery(''); }}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </div>
      )}

      {/* ══════════ STOCK TAB ══════════ */}

      {activeTab === 'stock' && !stockBinCardView && (
        <>
          <div className="inv-filters-row">
            <div className="smart-search-input-wrap inv-search">
              <Search size={15} />
              <input
                type="text"
                placeholder="Search medicine, manufacturer, barcode, batch, supplier or expiry…"
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setStockPage(1); }}
                aria-label="Search inventory by medicine, manufacturer, barcode, batch, supplier or expiry"
              />
            </div>
            <button className="btn btn-ghost" onClick={handleExport}>
              <Download size={16} /> Export CSV
            </button>
          </div>

          {/* ── STATUS FILTER (All / Active / Inactive) ── */}
          <div className="inv-status-filter">
            {[
              { key: 'ALL', label: 'All' },
              { key: 'ACTIVE', label: 'Active' },
              { key: 'INACTIVE', label: 'Inactive' },
            ].map((t) => (
              <button
                key={`sf-${t.key}`}
                type="button"
                className={`inv-status-btn ${stockStatusFilter === t.key ? 'active' : ''}`}
                onClick={() => setStockStatusFilter(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* ── SORT CONTROLS ── */}
          <div className="inv-sort-row">
            <span className="sort-label">Sort by:</span>
            <select
              className="form-control sort-select"
              value={stockSortBy}
              onChange={(e) => { setStockSortBy(e.target.value); setStockPage(1); }}
              aria-label="Sort stock by"
            >
              <option value="generic_name">Name (A-Z)</option>
              <option value="brand_name">Brand Name</option>
              <option value="stock_on_hand">Stock Level</option>
              <option value="nearest_expiry">Expiry Date</option>
              <option value="last_received">Last Received</option>
              <option value="created_date">Date Added</option>
            </select>
            <button
              type="button"
              className="btn btn-ghost btn-sm sort-order-btn"
              onClick={() => setStockSortOrder(stockSortOrder === 'asc' ? 'desc' : 'asc')}
              title={stockSortOrder === 'asc' ? 'Ascending' : 'Descending'}
            >
              {stockSortOrder === 'asc' ? '↑ Asc' : '↓ Desc'}
            </button>
            <span className="sort-info">
              {stockSearchQuery
                ? `${stockTotal}${stockTotal === 50 ? '+' : ''} matching batch${stockTotal === 1 ? '' : 'es'}`
                : `${stockTotal} medicine${stockTotal === 1 ? '' : 's'} · 15 per page`}
            </span>
          </div>

          <div className="table-container">
            {loading ? (
              <TableSkeleton rows={7} cols={[30, 18, 18, 16]} />
            ) : loadError ? (
              <ErrorState title="Unable to load stock" onRetry={() => setActiveTab('stock')} />
            ) : filteredStock.length === 0 ? (
              <EmptyState
                icon={<PackageX size={26} />}
                title={searchQuery ? 'No medicines match your search' : 'No stock data yet'}
                description={searchQuery ? 'Try changing your search or filters.' : 'Add a new batch or register a medicine with initial stock to see it here.'}
                actionLabel={searchQuery ? 'Clear Filters' : undefined}
                onAction={searchQuery ? () => setSearchQuery('') : undefined}
              />
            ) : (
              <>
                {/* Desktop / tablet table */}
                <div className="table-scroll-wrap hide-mobile-table">
                  <table className="custom-table">
                    <thead>
                      <tr>
                        <th>Drug Name</th><th>Strength</th>
                        {stockSearchQuery && <th>Batch / Expiry</th>}
                        <th>Packaging</th><th>Stock (doses)</th><th>Status</th><th style={{ textAlign: 'right' }}>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredStock.map(item => (
                        <tr key={item.batch_id || item.medicine_id} onClick={() => setDetailMedId(item.medicine_id)} style={{ cursor: 'pointer' }}>
                          <td>
                            <div className="stock-med-cell">
                              <span className="stock-med-thumb" aria-hidden="true">
                                <MedicineImage className="medicine-image" src={item.image_url} alt={item.generic_name} />
                              </span>
                              <span className="stock-med-text">
                                <strong className="td-strong">{item.generic_name}</strong>
                                {item.brand_name ? <small className="muted-line">({item.brand_name})</small> : null}
                              </span>
                            </div>
                          </td>
                          <td>{item.strength}{item.dosage_form ? <small className="muted-line">{item.dosage_form}</small> : null}</td>
                          {stockSearchQuery && (
                            <td>
                              <strong>{item.batch_number || '—'}</strong>
                              {item.expiry_date && <small className="muted-line">Exp {String(item.expiry_date).slice(0, 10)}</small>}
                            </td>
                          )}
                          <td><small className="muted-line">{(item.packaging_unit || 'SINGLE_DOSE').replace('_',' ')}{item.strip_size > 1 ? ` · ${item.strip_size}/unit` : ''}</small></td>
                          <td>
                            <span className={`badge ${getStockBadge(item)}`}>
                              {item.stock_on_hand}{item.strip_size > 1 ? ` ≈ ${Math.floor(item.stock_on_hand / item.strip_size)} ${item.packaging_unit === 'STRIP' ? 'strips' : 'units'}` : ''}
                            </span>
                            {getStockAlert(item)}
                          </td>
                          <td><span className="badge badge-neutral">{item.status}</span></td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              className={view === 'adjustment' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (view === 'adjustment') {
                                  setSelectedBinCardMedicine(item);
                                  setStockBinCardView(true);
                                  setSelectedBatchFilter('ALL');
                                } else {
                                  setDetailMedId(item.medicine_id);
                                }
                              }}
                            >
                              {view === 'adjustment' ? <><Calculator size={14} /> Select Batch</> : <><FileText size={14} /> Details</>}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile cards */}
                <div className="mobile-card-list show-mobile-table">
                  {filteredStock.map(item => (
                    <div key={item.batch_id || item.medicine_id} className="mobile-card stagger-item">
                      <div className="mobile-card-head">
                        <div className="stock-med-cell">
                          <span className="stock-med-thumb" aria-hidden="true">
                            <MedicineImage className="medicine-image" src={item.image_url} alt={item.generic_name} />
                          </span>
                          <span className="stock-med-text">
                            <strong>{item.generic_name}</strong>
                            {item.brand_name ? <small className="muted-line">{item.brand_name}</small> : null}
                          </span>
                        </div>
                        <span className={`badge ${getStockBadge(item)}`}>
                          {item.stock_on_hand} units
                        </span>
                      </div>
                      <div className="mobile-card-meta">
                        <span>{item.strength}{item.dosage_form ? ` · ${item.dosage_form}` : ''} · {(item.packaging_unit || 'SINGLE_DOSE').replace('_',' ')}{item.strip_size > 1 ? ` (${item.strip_size}/unit)` : ''}</span>
                        {getStockAlert(item)}
                        {stockSearchQuery && item.batch_number && (
                          <span>Batch {item.batch_number}{item.expiry_date ? ` · Exp ${String(item.expiry_date).slice(0, 10)}` : ''}</span>
                        )}
                        <span className="badge badge-neutral">{item.status}</span>
                      </div>
                      <div className="mobile-card-actions">
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => setDetailMedId(item.medicine_id)}
                        >
                          <FileText size={14} /> Details
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* ── PAGINATION ── */}
                {!stockSearchQuery && (
                  <Pagination
                    page={stockPage}
                    totalPages={stockTotalPages}
                    total={stockTotal}
                    label="medicines"
                    onPageChange={(p) => setStockPage(Math.min(Math.max(1, p), stockTotalPages))}
                  />
                )}
              </>
            )}
          </div>
        </>
      )}

      {/* ══════════ BIN CARD DETAIL VIEW ══════════ */}
      {activeTab === 'stock' && stockBinCardView && selectedBinCardMedicine && (
        <div className="table-container bincard-wrap fade-in">
          {loading ? (
            <TableSkeleton rows={8} cols={[16, 24, 16, 16, 12, 12]} />
          ) : !binCardDetail ? (
            <EmptyState icon={<FileText size={26} />} title="Loading bin card…" description="Retrieving ledger data." />
          ) : (
            <div style={{ padding: '1.1rem' }}>
              <div className="bincard-toolbar">
                <button
                  className="btn btn-ghost"
                  onClick={() => { setStockBinCardView(false); setSelectedBinCardMedicine(null); setBinCardDetail(null); }}
                >
                  <ArrowLeft size={16} /> Back to Stock List
                </button>
                <button className="btn btn-secondary" onClick={() => window.print()}>
                  <Printer size={16} /> Print
                </button>
                {[
                  { f: 'pdf', label: 'PDF', Icon: FileText },
                  { f: 'xlsx', label: 'Excel', Icon: Sheet },
                  { f: 'docx', label: 'Word', Icon: FileType },
                ].map(({ f, label, Icon }) => (
                  <button
                    key={f}
                    className="btn btn-secondary"
                    onClick={() => exportBinCard(f)}
                    disabled={Boolean(exportingBinCard)}
                    title={`Export this Bin Card as ${label}`}
                  >
                    {exportingBinCard === f ? <Loader2 size={16} className="spin" /> : <Icon size={16} />}
                    {label}
                  </button>
                ))}
              </div>

              {/* Medicine identity header — image + full identification */}
              <div className="bincard-identity">
                <div className="bincard-identity__img" aria-hidden="true">
                  <MedicineImage
                    className="medicine-image"
                    src={binCardDetail.medicine.image_url}
                    alt={binCardDetail.medicine.generic_name}
                  />
                </div>
                <div className="bincard-identity__info">
                  <div className="bincard-title" style={{ border: 'none', padding: 0, margin: 0 }}>
                    <FileText size={18} />
                    <span>Bin Card —</span>
                    <span className="bincard-med-name">
                      {binCardDetail.medicine.generic_name} {binCardDetail.medicine.strength}
                    </span>
                  </div>
                  {binCardDetail.medicine.brand_name && (
                    <span className="bincard-identity__brand">
                      Brand: <strong>{binCardDetail.medicine.brand_name}</strong>
                    </span>
                  )}
                  <div className="bincard-identity__meta">
                    {[
                      binCardDetail.medicine.dosage_form,
                      binCardDetail.medicine.route,
                      binCardDetail.medicine.prescription_type,
                      binCardDetail.medicine.category_name,
                    ].filter(Boolean).map((m, i) => (
                      <span key={i} className="chip">{m}</span>
                    ))}
                    {binCardDetail.medicine.status === 'ACTIVE'
                      ? <span className="badge badge-success">Active</span>
                      : <span className="badge badge-danger">Inactive</span>}
                  </div>
                </div>
              </div>

              {/* Summary cards - Modern card format */}
              <div className="bincard-stats">
                {[
                  { label: 'Total Stock', value: binCardDetail.medicine.total_stock || 0, cls: 'info' },
                  { label: 'Batches', value: binCardDetail.batches?.length || 0, cls: '' },
                  {
                    label: 'AMC (units/mo)',
                    value: binCardDetail.medicine.amc ?? 0,
                    cls: 'info',
                    title: 'Average Monthly Consumption — units sold in the last 90 days ÷ 3',
                  },
                  {
                    label: 'Months of Cover',
                    value: binCardDetail.medicine.months_of_cover ?? '—',
                    cls: (binCardDetail.medicine.months_of_cover != null && binCardDetail.medicine.months_of_cover < 1) ? 'danger' : 'success',
                    title: 'How long current stock lasts at the average monthly consumption rate',
                  },
                  {
                    label: 'Units Sold (all time)',
                    value: (binCardDetail.medicine.units_sold_all_time || 0).toLocaleString(),
                    cls: '',
                  },
                  { label: 'Reorder Level', value: binCardDetail.medicine.reorder_level ?? '—', cls: '' },
                  { label: 'Stock Value', value: `ETB ${parseFloat(binCardDetail.medicine.stock_value || 0).toFixed(2)}`, cls: '' },
                  { label: 'Avg Cost', value: `ETB ${parseFloat(binCardDetail.medicine.avg_purchase_price || 0).toFixed(2)}`, cls: '' },
                  {
                    label: 'Nearest Expiry',
                    value: binCardDetail.medicine.nearest_expiry ? new Date(binCardDetail.medicine.nearest_expiry).toLocaleDateString('en-GB') : '—',
                    cls: 'info',
                  },
                  { label: 'Expiring ≤ 90d', value: binCardDetail.medicine.expiring_soon_count || 0, cls: 'danger' },
                ].map(stat => (
                  <div key={stat.label} className={`bincard-stat ${stat.cls}`} title={stat.title}>
                    <span>{stat.label}</span>
                    <strong>{stat.value}</strong>
                  </div>
                ))}
              </div>

              <div className="bincard-batch-row">
                <label className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: '0.6rem' }}>
                  Batch:
                  <select
                    className="form-control"
                    style={{ minWidth: '220px' }}
                    value={selectedBatchFilter}
                    onChange={e => setSelectedBatchFilter(e.target.value)}
                  >
                    <option value="ALL">All Batches</option>
                    {binCardDetail.batches?.map(b => (
                      <option key={b.batch_id} value={String(b.batch_id)}>
                        {b.batch_number} · {String(b.expiry_date || '').slice(0, 10)} · Receipt #{b.batch_id}
                      </option>
                    ))}
                  </select>
                </label>

                {selectedBatchFilter !== 'ALL' && binCardDetail.batches?.find(b => String(b.batch_id) === selectedBatchFilter) && (() => {
                  const b = binCardDetail.batches.find(x => String(x.batch_id) === selectedBatchFilter);
                  return (
                    <div className="batch-chips">
                      <span className="chip">Barcode: <strong>{b.barcode || '—'}</strong></span>
                      <span className="chip">QR: <strong>{b.qr_code || '—'}</strong></span>
                      <span className="chip">ABC: <strong>{b.abc_category || '—'}</strong></span>
                      <span className="chip">VEN: <strong>{b.ven_category || '—'}</strong></span>
                      {(b.packaging_unit || b.units_available !== undefined) && (
                        <span className="chip">
                          Packaging: <strong>{(b.packaging_unit || 'SINGLE_DOSE').replace('_',' ')}{b.units_per_package > 1 ? ` ×${b.units_per_package}` : ''} · {b.units_available ?? Math.floor((b.stock_quantity||0) / (b.units_per_package||1))} left</strong>
                        </span>
                      )}
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleOpenEditBatch(b)}>
                        Edit Batch
                      </button>
                      {b.resupply_id && (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleOpenEditResupply(b)}>
                          Edit Resupply
                        </button>
                      )}
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => handleOpenStockAdjustment(b)}>
                        <Calculator size={14} /> Adjust Stock
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/*
                FORMAL BIN CARD LEDGER
                Layout follows the official Stock Keep Control Form: the four
                quantity columns (Received / Issued / Loss-Adj / Balance) are
                grouped under one "Quantity" heading. On narrow screens the
                wrapper scrolls horizontally instead of hiding columns.
              */}
              <div className="table-scroll-wrap bincard-form-wrap">
                <table className="custom-table bincard-form">
                  <thead>
                    <tr>
                      <th rowSpan={2}>Date</th>
                      <th rowSpan={2}>Doc. No.</th>
                      <th rowSpan={2}>Receiving or Issuing</th>
                      <th rowSpan={2}>Received from or Issued to</th>
                      <th colSpan={4} className="bincard-group">Quantity</th>
                      <th rowSpan={2}>Batch No.</th>
                      <th rowSpan={2}>Expiry Date</th>
                      <th rowSpan={2}>Remarks</th>
                    </tr>
                    <tr>
                      <th className="num">Received</th>
                      <th className="num">Issued</th>
                      <th className="num">Loss/Adj</th>
                      <th className="num">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerRows.map((row, i) => {
                      const type = row.movement_type || '';
                      const counterparty =
                        type === 'RESUPPLY' ? (row.source || 'Supplier')
                          : type === 'SALE' ? 'Customer / POS'
                            : type === 'RETURN' ? 'Customer return'
                              : type === 'DAMAGE' ? 'Write-off (damage)'
                                : type === 'EXPIRY' ? 'Write-off (expiry)'
                                  : row.reason || '—';
                      const docNo = row.reference_id
                        ? `${row.reference_type ? `${row.reference_type}-` : ''}${row.reference_id}`
                        : `MOV-${row.movement_id ?? i}`;
                      return (
                        <tr key={row.movement_id ?? i}>
                          <td>{row.movement_date ? new Date(row.movement_date).toLocaleDateString('en-GB') : '—'}</td>
                          <td><small className="muted-line">{docNo}</small></td>
                          <td>{type ? type.charAt(0) + type.slice(1).toLowerCase() : '—'}</td>
                          <td>{counterparty}</td>
                          <td className="num in-cell">{row.stock_in > 0 ? row.stock_in : ''}</td>
                          <td className="num out-cell">{row.stock_out > 0 ? row.stock_out : ''}</td>
                          <td className="num">{row.adjustment ? row.adjustment : ''}</td>
                          <td className="num"><strong className="td-strong">{row.balance ?? ''}</strong></td>
                          <td>{row.batch_number || '—'}</td>
                          <td>{row.batch_expiry ? new Date(row.batch_expiry).toLocaleDateString('en-GB') : '—'}</td>
                          <td><small className="muted-line">{row.notes || row.reason || ''}</small></td>
                        </tr>
                      );
                    })}
                    {ledgerRows.length === 0 && (
                      <tr>
                        <td colSpan="11">
                          <EmptyState
                            title="No transaction history"
                            description="No stock movements are recorded for this medicine, so no historical balances can be shown."
                          />
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ══════════ MOVEMENTS TAB ══════════ */}
      {activeTab === 'movements' && (
        <div className="table-container">
          {loading ? (
            <TableSkeleton rows={8} cols={[18, 14, 22, 10, 10, 10, 12]} />
          ) : loadError ? (
            <ErrorState title="Unable to load history" onRetry={() => setActiveTab('movements')} />
          ) : filteredMovements.length === 0 ? (
            <EmptyState icon={<Activity size={26} />} title="No movements recorded yet" description="Sales and resupply transactions will appear here." />
          ) : (
            <>
              <div className="inv-filters-row" style={{ borderBottom: '1px solid var(--border)' }}>
                <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)', padding: '0 0.25rem' }}>
                  Complete stock in/out history across all medicines.
                </span>
                <button className="btn btn-ghost" onClick={handleExport}>
                  <Download size={16} /> Export CSV
                </button>
              </div>
              <div className="table-scroll-wrap">
                <table className="custom-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Type</th><th>Drug (Batch)</th><th>Qty</th>
                      <th>Previous</th><th>New</th><th>User</th><th>Reference</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMovements.map((m) => (
                      <tr key={m.movement_id ?? `${m.movement_date}-${m.drug_name}-${m.batch_number}`}>
                        <td>{new Date(m.movement_date).toLocaleString()}</td>
                        <td>
                          <span className={`badge ${m.movement_type === 'SALE' ? 'badge-primary' : m.movement_type === 'RESUPPLY' ? 'badge-secondary' : 'badge-warning'}`}>
                            {m.movement_type}
                          </span>
                        </td>
                        <td className="cell-truncate">{m.drug_name} ({m.batch_number})</td>
                        <td className={m.quantity < 0 ? 'out-cell' : 'in-cell'}>
                          {m.quantity > 0 ? `+${m.quantity}` : m.quantity}
                        </td>
                        <td>{m.previous_stock}</td>
                        <td>{m.new_stock}</td>
                        <td>{m.user_name}</td>
                        <td><small className="muted-line">{m.reference}</small></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {/* ── PAGINATION ── */}
              <Pagination
                page={movementsPage}
                totalPages={movementsTotalPages}
                total={movementsTotal}
                label="movements"
                onPageChange={(p) => setMovementsPage(Math.min(Math.max(1, p), movementsTotalPages))}
              />
            </>
          )}
        </div>
      )}

      {/* ══════════ WHAT TO BUY TAB ══════════ */}
      {activeTab === 'whatToBuy' && (
        <>
          <div className="wtb-priority-grid">
            {['URGENT', 'HIGH', 'PLAN', 'MONITOR'].map(p => {
              const count = whatToBuyPriorityCounts[p] || 0;
              const meta = PRIORITY_META[p];
              return (
                <div key={p} className="wtb-priority-card stagger-item">
                  <span className={`badge ${meta.cls}`}>{meta.label}</span>
                  <strong>{count}</strong>
                </div>
              );
            })}
          </div>

          <div className="table-container">
            {loading ? (
              <TableSkeleton rows={6} cols={[16, 24, 12, 10, 10, 12, 12]} />
            ) : loadError ? (
              <ErrorState title="Unable to load recommendations" onRetry={() => setActiveTab('whatToBuy')} />
            ) : whatToBuy.length === 0 ? (
              <EmptyState
                icon={<CheckSquare size={26} />}
                title="Nothing to buy right now"
                description="All tracked medicines are above their minimum levels."
              />
            ) : (
              <>
                <div className="inv-filters-row" style={{ borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)', padding: '0 0.25rem' }}>
                    Recommendations from real sales history: demand, stock cover, lead time, safety stock and reorder point.
                  </span>
                  <button className="btn btn-ghost" onClick={handleExport}>
                    <Download size={16} /> Export CSV
                  </button>
                </div>

                {/* Desktop table */}
                <div className="table-scroll-wrap hide-mobile-table">
                  <table className="custom-table">
                    <thead>
                      <tr>
                        <th>Priority</th><th>Medicine</th><th>Stock</th><th>Avg. Daily Sales</th>
                        <th>Stock Cover</th><th>Movement</th><th>Reorder Point</th><th>Buy Qty</th>
                        <th>ABC/VEN</th><th>Est. Cost</th><th>Confidence</th><th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {whatToBuy.map((w) => (
                        <tr key={w.medicine_id ?? w.generic_name} className="wtb-clickable" onClick={() => openPurchaseWorksheet(w)}>
                          <td>
                            <span className={`badge ${PRIORITY_META[w.priority]?.cls || 'badge-neutral'}`}>{PRIORITY_META[w.priority]?.label || w.priority}</span>
                            {w.expiry_risk && <small className="muted-line" style={{ color: 'var(--danger)' }}>Expiry risk</small>}
                          </td>
                          <td className="cell-truncate"><strong className="td-strong">{w.generic_name}{w.brand_name ? ` (${w.brand_name})` : ''}</strong>
                            <small className="muted-line">{w.strength}{w.dosage_form ? ` · ${w.dosage_form}` : ''}</small>
                          </td>
                          <td>{w.current_stock}</td>
                          <td>{w.ads > 0 ? (Number(w.ads) < 10 ? Number(w.ads).toFixed(1) : Math.round(Number(w.ads))) : '—'}{w.trend && w.trend !== 'NO_DATA' ? ` ${TREND_ICON[w.trend]}` : ''}</td>
                          <td>{w.coverage_days !== null && w.coverage_days !== undefined ? `${w.coverage_days} days` : 'No sales'}</td>
                          <td><span className={`badge ${MOVEMENT_META[w.movement]?.cls || 'badge-neutral'}`}>{w.movement || 'NO DATA'}</span></td>
                          <td>{w.reorder_point ?? '—'}</td>
                          <td><strong className="buy-qty">{w.suggested_qty || '—'}</strong></td>
                          <td>{[w.abc_category, w.ven_category].filter(Boolean).join('/') || '—'}</td>
                          <td>{(w.suggested_qty && w.last_buy_price) ? `ETB ${Number(w.estimated_cost || Number(w.suggested_qty) * Number(w.last_buy_price)).toFixed(2)}` : '—'}</td>
                          <td><span className={`badge ${CONFIDENCE_META[w.confidence]?.cls || 'badge-neutral'}`}>{CONFIDENCE_META[w.confidence]?.label || w.confidence}</span></td>
                          <td><button type="button" className="btn btn-primary btn-sm" onClick={(e) => { e.stopPropagation(); openQuickResupply(w); }}>Quick Resupply</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile cards */}
                <div className="mobile-card-list show-mobile-table">
                  {whatToBuy.map((w) => (
                    <button type="button" key={w.medicine_id ?? w.generic_name} className="mobile-card stagger-item wtb-mobile-card" onClick={() => openPurchaseWorksheet(w)}>
                      <div className="mobile-card-head">
                        <strong className="cell-truncate">{w.generic_name}{w.strength ? ` ${w.strength}` : ''}{w.brand_name ? ` (${w.brand_name})` : ''}</strong>
                        <span className={`badge ${PRIORITY_META[w.priority]?.cls || 'badge-neutral'}`}>
                          {PRIORITY_META[w.priority]?.label || w.priority}
                        </span>
                      </div>
                      <div className="wtb-card-grid">
                        <span>Stock <strong>{w.current_stock}</strong></span>
                        <span>Daily sales <strong>{w.ads > 0 ? (Number(w.ads) < 10 ? Number(w.ads).toFixed(1) : Math.round(Number(w.ads))) : '—'}{w.trend && w.trend !== 'NO_DATA' ? ` ${TREND_ICON[w.trend]}` : ''}</strong></span>
                        <span>Cover <strong>{w.coverage_days !== null && w.coverage_days !== undefined ? `${w.coverage_days}d` : 'No sales'}</strong></span>
                        <span>Buy Qty <strong className="buy-qty">{w.suggested_qty || '—'}</strong></span>
                        {(w.suggested_qty && w.last_buy_price) && (
                          <span>Est. Cost <strong>ETB {Number(w.estimated_cost || Number(w.suggested_qty) * Number(w.last_buy_price)).toFixed(2)}</strong></span>
                        )}
                      </div>
                      <small className="muted-line">
                        {[w.when_to_buy, w.movement && `${w.movement} mover`, w.expiry_risk && 'Expiry risk', w.abc_category && `ABC ${w.abc_category}`, w.ven_category && `VEN ${w.ven_category}`].filter(Boolean).join(' · ')}
                      </small>
                      <span className="btn btn-primary btn-sm" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openQuickResupply(w); }}>Quick Resupply</span>
                    </button>
                  ))}
                </div>

                <div className="table-footer">
                  <span>{whatToBuyTotal} recommendation{whatToBuyTotal === 1 ? '' : 's'} requiring action</span>
                </div>
                <Pagination
                  page={whatToBuyPage}
                  totalPages={whatToBuyTotalPages}
                  total={whatToBuyTotal}
                  label="reorder recommendations"
                  onPageChange={(p) => setWhatToBuyPage(Math.min(Math.max(1, p), whatToBuyTotalPages))}
                />
              </>
            )}
          </div>
        </>
      )}

      {selectedPurchaseRow && worksheetInput && worksheet && (
        <div className="modal-overlay" onClick={() => setSelectedPurchaseRow(null)}>
          <div className="purchase-worksheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Reorder worksheet">
            <div className="purchase-worksheet__head">
              <div>
                <span className="worksheet-kicker"><Calculator size={14} /> DSM REORDER WORKSHEET</span>
                <h2>{selectedPurchaseRow.generic_name}</h2>
                <p>{selectedPurchaseRow.strength} · {selectedPurchaseRow.dosage_form} · {selectedPurchaseRow.last_supplier || 'Supplier not recorded'}</p>
              </div>
              <button type="button" className="lm__close" onClick={() => setSelectedPurchaseRow(null)} aria-label="Close"><X size={18} /></button>
            </div>

            <div className="worksheet-inputs">
              <label>Window (months)<input type="number" min="1" step="1" value={worksheetInput.windowMonths} onChange={e => setWorksheetInput({ ...worksheetInput, windowMonths: e.target.value })} /></label>
              <label>Issued / sold<input type="number" min="0" value={worksheetInput.issued} onChange={e => setWorksheetInput({ ...worksheetInput, issued: e.target.value })} /></label>
              <label>Stockout days<input type="number" min="0" value={worksheetInput.stockoutDays} onChange={e => setWorksheetInput({ ...worksheetInput, stockoutDays: e.target.value })} /></label>
              <label>Stock on hand<input type="number" min="0" value={worksheetInput.stockOnHand} onChange={e => setWorksheetInput({ ...worksheetInput, stockOnHand: e.target.value })} /></label>
              <label>Already on order<input type="number" min="0" value={worksheetInput.onOrder} onChange={e => setWorksheetInput({ ...worksheetInput, onOrder: e.target.value })} /></label>
              <label>Lead time (months)<input type="number" min="0.1" step="0.1" value={worksheetInput.leadTime} onChange={e => setWorksheetInput({ ...worksheetInput, leadTime: e.target.value })} /></label>
              <label>Max buffer (months)<input type="number" min="1" step="0.5" value={worksheetInput.bufferMonths} onChange={e => setWorksheetInput({ ...worksheetInput, bufferMonths: e.target.value })} /></label>
              <label>Unit price<input type="number" min="0" step="0.01" value={worksheetInput.unitPrice} onChange={e => setWorksheetInput({ ...worksheetInput, unitPrice: e.target.value })} /></label>
              <label>Pack size<input type="number" min="1" step="1" value={worksheetInput.packSize} onChange={e => setWorksheetInput({ ...worksheetInput, packSize: e.target.value })} /></label>
            </div>

            {selectedPurchaseRow?.why && (
              <div className="purchase-worksheet__why" role="note">
                <AlertTriangle size={15} />
                <div>
                  <strong>Why this recommendation?</strong>
                  <p>{selectedPurchaseRow.why}</p>
                  {selectedPurchaseRow.when_to_buy && (
                    <p style={{ marginTop: 2 }}><strong>When to buy:</strong> {selectedPurchaseRow.when_to_buy}</p>
                  )}
                </div>
              </div>
            )}

            <div className="worksheet-flow">
              {[
                ['01', 'Adjusted monthly consumption', 'Issued ÷ (window − stockout days ÷ 30.5)', worksheet.amc, 'units / month'],
                ['02', 'Safety stock', 'AMC × 0.5 months', worksheet.safetyStock, 'units'],
                ['03', 'Reorder level', '(AMC × lead time) + safety stock', worksheet.reorderLevel, 'units'],
                ['04', 'Max stock target', 'AMC × max policy buffer', worksheet.maxTarget, 'units'],
                ['05', 'Order quantity', 'Target − (stock on hand + on order)', worksheet.orderQty, 'units / packs'],
              ].map(([step, title, formula, value, unit]) => (
                <div className="worksheet-step" key={step}>
                  <span className="worksheet-step__number">{step}</span>
                  <div><strong>{title}</strong><small>{formula}</small></div>
                  <b>{Number(value).toFixed(title === 'Order quantity' ? 0 : 1)} <em>{unit}</em></b>
                </div>
              ))}
            </div>

            <div className={`worksheet-decision ${Number(worksheetInput.stockOnHand) <= worksheet.reorderLevel ? 'is-order' : 'is-ok'}`}>
              {Number(worksheetInput.stockOnHand) <= worksheet.reorderLevel ? <AlertTriangle size={19} /> : <CheckCircle2 size={19} />}
              <div><strong>{Number(worksheetInput.stockOnHand) <= worksheet.reorderLevel ? 'REORDER REQUIRED NOW' : 'DO NOT ORDER YET'}</strong><span>Current stock {Number(worksheetInput.stockOnHand).toFixed(0)} vs reorder level {worksheet.reorderLevel.toFixed(1)}</span></div>
            </div>
            <div className="worksheet-summary">
              <span>Recommended purchase <strong>{worksheet.orderQty.toFixed(0)} units / packs</strong></span>
              <span>Estimated cost <strong>ETB {worksheet.totalCost.toFixed(2)}</strong></span>
            </div>
          </div>
        </div>
      )}

      {showEditBatchModal && editingBatch && (
        <div className="modal-overlay" style={{ zIndex: 1200 }}>
          <div className="modal-card resupply-modal batch-edit-modal" role="dialog" aria-modal="true" aria-labelledby="edit-batch-title">
            <div className="modal-header">
              <div>
                <span className="resupply-kicker">BATCH DETAILS</span>
                <h2 id="edit-batch-title">{batchEditSource === 'inventory' ? 'Edit Inventory' : 'Edit Batch Information'}</h2>
                <p className="form-hint">Update saved inventory details without receiving stock or changing its current quantity.</p>
              </div>
              <button type="button" className="modal-close-btn" disabled={savingBatch} onClick={() => setShowEditBatchModal(false)} aria-label="Close">×</button>
            </div>
            <ReceiveStockForm onSubmit={handleUpdateBatch}>
              <div className="resupply-form-main">
                {batchEditSource === 'inventory' && inventoryEditBatches.length > 1 && (
                  <label className="form-group">
                    Inventory batch
                    <select
                      className="form-control"
                      value={String(editingBatch.batch_id)}
                      onChange={(event) => {
                        const selected = inventoryEditBatches.find((batch) => String(batch.batch_id) === event.target.value);
                        if (selected) handleOpenEditBatch(selected, {
                          source: 'inventory',
                          availableBatches: inventoryEditBatches,
                          medicine: batchEditMedicine,
                        });
                      }}
                    >
                      {inventoryEditBatches.map((batch) => (
                        <option key={batch.batch_id} value={String(batch.batch_id)}>
                          {batch.batch_number || `Batch ${batch.batch_id}`} · {String(batch.expiry_date || '').slice(0, 10)} · {Number(batch.stock_quantity || 0).toLocaleString()} in stock
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="resupply-step-heading">
                  <span>Selected batch</span>
                  <div><h3>{batchEditMedicine?.generic_name || 'Medicine'} {batchEditMedicine?.strength || ''}</h3><p>Batch {editingBatch.batch_number} · {Number(editingBatch.stock_quantity || 0).toLocaleString()} {getInventoryUnitLabel(batchEditMedicine)} on hand</p></div>
                </div>
                <fieldset disabled={savingBatch} className="batch-edit-fieldset">
                  <div className="form-grid">
                    <label className="form-group">Batch number *<input required maxLength="100" className="form-control" value={batchEditForm.batch_number} onChange={(event) => setBatchEditForm({ ...batchEditForm, batch_number: event.target.value })} /></label>
                    <label className="form-group">Expiry date *<input required type="date" className="form-control" value={batchEditForm.expiry_date} onChange={(event) => setBatchEditForm({ ...batchEditForm, expiry_date: event.target.value })} /></label>
                    <label className="form-group">Manufacture date<input type="date" className="form-control" value={batchEditForm.manufacture_date} onChange={(event) => setBatchEditForm({ ...batchEditForm, manufacture_date: event.target.value })} /></label>
                    <label className="form-group">Supplier *
                      <select required disabled={Boolean(editingBatch.invoice_id || editingBatch.resupply_id)} className="form-control" value={batchEditForm.supplier_id} onChange={(event) => setBatchEditForm({ ...batchEditForm, supplier_id: event.target.value })}>
                        <option value="">Select supplier</option>
                        {editingBatch.supplier_id && !suppliers.some((supplier) => String(supplier.supplier_id) === String(editingBatch.supplier_id)) && <option value={editingBatch.supplier_id}>{editingBatch.supplier_name || 'Current supplier'} · inactive</option>}
                        {suppliers.map((supplier) => <option key={supplier.supplier_id} value={supplier.supplier_id}>{supplier.name}</option>)}
                      </select>
                      {(editingBatch.invoice_id || editingBatch.resupply_id) && <span className="form-hint">Supplier is locked because this batch has existing purchase history.</span>}
                    </label>
                    <label className="form-group">Purchase price per base unit (ETB) *<input required type="number" min="0.01" step="0.01" className="form-control" value={batchEditForm.buy_price} onChange={(event) => setBatchEditForm({ ...batchEditForm, buy_price: event.target.value })} /></label>
                    <label className="form-group">Selling price per base unit (ETB) *<input required type="number" min="0.01" step="0.01" className="form-control" value={batchEditForm.sell_price} onChange={(event) => setBatchEditForm({ ...batchEditForm, sell_price: event.target.value })} /></label>
                    <label className="form-group">Receiving package
                      <select className="form-control" value={batchEditForm.packaging_unit} onChange={(event) => setBatchEditForm({ ...batchEditForm, packaging_unit: event.target.value })}>
                        <option value="SINGLE_DOSE">Single dose</option><option value="STRIP">Strip</option>
                      </select>
                    </label>
                    <label className="form-group">Units per package<input required type="number" min="1" step="1" className="form-control" value={batchEditForm.units_per_package} onChange={(event) => setBatchEditForm({ ...batchEditForm, units_per_package: event.target.value })} /></label>
                    <label className="form-group">Bottle size (mL)<input type="number" min="0.1" step="0.1" className="form-control" value={batchEditForm.bottle_size_ml} onChange={(event) => setBatchEditForm({ ...batchEditForm, bottle_size_ml: event.target.value })} placeholder="Optional" /></label>
                    <label className="form-group">ABC category<select className="form-control" value={batchEditForm.abc_category} onChange={(event) => setBatchEditForm({ ...batchEditForm, abc_category: event.target.value })}><option value="">Not classified</option><option value="A">A · High value</option><option value="B">B · Medium value</option><option value="C">C · Low value</option></select></label>
                    <label className="form-group">VEN category<select className="form-control" value={batchEditForm.ven_category} onChange={(event) => setBatchEditForm({ ...batchEditForm, ven_category: event.target.value })}><option value="">Not classified</option><option value="V">V · Vital</option><option value="E">E · Essential</option><option value="N">N · Non-essential</option></select></label>
                    <label className="form-group">Minimum stock<input type="number" min="0" step="1" className="form-control" value={batchEditForm.minimum_stock} onChange={(event) => setBatchEditForm({ ...batchEditForm, minimum_stock: event.target.value })} /></label>
                    <label className="form-group">Maximum stock<input type="number" min="0" step="1" className="form-control" value={batchEditForm.maximum_stock} onChange={(event) => setBatchEditForm({ ...batchEditForm, maximum_stock: event.target.value })} placeholder="No maximum" /></label>
                    <label className="form-group full-width">Shelf / rack location<input maxLength="100" className="form-control" value={batchEditForm.shelf_location} onChange={(event) => setBatchEditForm({ ...batchEditForm, shelf_location: event.target.value })} placeholder="Optional location" /></label>
                    <label className="form-group">Barcode<input type="text" maxLength="100" className="form-control" value={batchEditForm.barcode} onChange={(event) => setBatchEditForm({ ...batchEditForm, barcode: event.target.value })} placeholder="Optional" /></label>
                    <label className="form-group">QR code value<input type="text" maxLength="4000" className="form-control" value={batchEditForm.qr_code} onChange={(event) => setBatchEditForm({ ...batchEditForm, qr_code: event.target.value })} placeholder="Optional" /></label>
                    <label className="batch-edit-verified"><input type="checkbox" checked={batchEditForm.packaging_verified} onChange={(event) => setBatchEditForm({ ...batchEditForm, packaging_verified: event.target.checked })} /> Packaging verified against the batch label</label>
                  </div>
                </fieldset>
                <div className="guest-notice batch-edit-protection"><strong>Stock protection</strong><p>Current quantity is read-only. Saving updates only this batch ID and does not create a medicine, receive stock, or rewrite resupply/payment history.</p></div>
                <div className="confirm-actions">
                  <button type="button" className="btn btn-secondary" disabled={savingBatch} onClick={() => setShowEditBatchModal(false)}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={savingBatch}>{savingBatch ? 'Saving…' : batchEditSource === 'inventory' ? 'Save Inventory Changes' : 'Save Batch Changes'}</button>
                </div>
              </div>
            </ReceiveStockForm>
          </div>
        </div>
      )}

      {showAdjustmentModal && adjustingBatch && (
        <div className="modal-overlay" style={{ zIndex: 1250 }}>
          <div className="modal-card resupply-modal stock-adjustment-modal" role="dialog" aria-modal="true" aria-labelledby="stock-adjustment-title">
            <div className="modal-header">
              <div>
                <span className="resupply-kicker">INVENTORY ADJUSTMENT</span>
                <h2 id="stock-adjustment-title">Adjust Batch Stock</h2>
                <p className="form-hint">Only the selected batch will be changed.</p>
              </div>
              <button type="button" className="modal-close-btn" disabled={savingAdjustment} onClick={() => setShowAdjustmentModal(false)} aria-label="Close">×</button>
            </div>
            <form onSubmit={handleSaveStockAdjustment}>
              <div className="stock-adjustment-product">
                <MedicineImage className="stock-adjustment-image" src={binCardDetail?.medicine?.image_url} alt={binCardDetail?.medicine?.generic_name || 'Medicine'} medicineId={binCardDetail?.medicine?.medicine_id} />
                <div><strong>{binCardDetail?.medicine?.generic_name || 'Medicine'} {binCardDetail?.medicine?.strength || ''}</strong><span>Batch {adjustingBatch.batch_number}</span><small>{adjustingBatch.expiry_date ? `Expires ${String(adjustingBatch.expiry_date).slice(0, 10)}` : 'Expiry not recorded'}</small></div>
              </div>
              <div className="stock-adjustment-preview">
                <div><span>Current stock</span><strong>{adjustmentCurrentStock.toLocaleString()} <small>{getInventoryUnitLabel(binCardDetail?.medicine)}</small></strong></div>
                <div><span>Adjustment</span><strong className={adjustmentForm.adjustment_type === 'INCREASE' ? 'adjustment-increase' : 'adjustment-decrease'}>{adjustmentForm.adjustment_type === 'INCREASE' ? '+' : '−'}{adjustmentQuantity.toLocaleString()} <small>{getInventoryUnitLabel(binCardDetail?.medicine)}</small></strong></div>
                <div><span>New stock</span><strong>{Number.isFinite(adjustmentNewStock) ? adjustmentNewStock.toLocaleString() : '—'} <small>{getInventoryUnitLabel(binCardDetail?.medicine)}</small></strong></div>
              </div>
              <div className="form-grid">
                <label className="form-group">Adjustment type<select className="form-control" value={adjustmentForm.adjustment_type} onChange={(event) => setAdjustmentForm({ ...adjustmentForm, adjustment_type: event.target.value })}><option value="INCREASE">Increase stock (+)</option><option value="DECREASE">Decrease stock (−)</option></select></label>
                <label className="form-group">Adjustment quantity<input required type="number" min="1" max="2147483647" step="1" className="form-control" value={adjustmentForm.quantity} onChange={(event) => setAdjustmentForm({ ...adjustmentForm, quantity: event.target.value })} placeholder="Whole units" /></label>
                <label className="form-group full-width">Reason for adjustment<select required className="form-control" value={adjustmentForm.reason} onChange={(event) => setAdjustmentForm({ ...adjustmentForm, reason: event.target.value })}><option value="">Select reason</option><option value="DAMAGED">Damaged stock</option><option value="EXPIRED">Expired stock</option><option value="LOST">Lost stock</option><option value="FOUND">Previously unrecorded stock found</option><option value="CORRECTION">Inventory correction</option><option value="OTHER">Other</option></select></label>
                <label className="form-group full-width">Remarks (optional)<textarea className="form-control" rows="3" maxLength="2000" value={adjustmentForm.remarks} onChange={(event) => setAdjustmentForm({ ...adjustmentForm, remarks: event.target.value })} placeholder="Additional details for the audit history" /></label>
              </div>
              {adjustmentQuantity > 0 && adjustmentNewStock < 0 && <div className="resupply-expiry-alert resupply-expiry-alert--expired" role="alert">This adjustment would make stock negative. Reduce the quantity.</div>}
              <div className="guest-notice batch-edit-protection"><strong>Audit trail</strong><p>Saving creates a stock movement and audit record with the user, time, reason, previous quantity, and new quantity.</p></div>
              <div className="confirm-actions">
                <button type="button" className="btn btn-secondary" disabled={savingAdjustment} onClick={() => setShowAdjustmentModal(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={savingAdjustment || !Number.isSafeInteger(adjustmentQuantity) || adjustmentQuantity <= 0 || !adjustmentForm.reason || adjustmentNewStock < 0 || adjustmentNewStock > 2147483647}>{savingAdjustment ? 'Saving adjustment…' : 'Confirm Stock Adjustment'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── ADD STOCK MODAL ── */}
      {isAddStockModalOpen && (
        <div className="modal-overlay">
          <div className="modal-card resupply-modal">
            <div className="modal-header">
              <div>
                <span className="resupply-kicker">{editingResupply ? 'EDIT STOCK RECEIPT' : 'STOCK RECEIVING'}</span>
                <h2>{editingResupply ? 'Editing Resupply' : isInitialStockFlow ? 'Step 2 of 2 · Receive Stock' : 'Receive Stock / Resupply'}</h2>
                <p className="form-hint">
                  {editingResupply
                    ? 'Correct this existing receipt. Stock updates by the quantity difference; payment history is not rewritten.'
                    : isInitialStockFlow
                    ? 'Medicine saved! Add its first stock batch now, or skip and receive stock later.'
                    : 'Find the medicine, record the shipment, and confirm the quantity and cost.'}
                </p>
              </div>
              <button type="button" className="modal-close-btn" onClick={closeReceiveStockModal} disabled={savingStock} aria-label="Close">×</button>
            </div>
            <ol className="resupply-progress" aria-label="Receive stock steps">
              <li><span>1</span> Medicine</li>
              <li><span>2</span> Shipment</li>
              <li><span>3</span> Cost</li>
              <li><span>4</span> Payment</li>
              <li><span>5</span> More</li>
            </ol>
            {editingResupply && (
              <div className="resupply-edit-banner" role="status">
                <strong>Editing Resupply</strong>
                <span>{selectedResupplyMedicine?.generic_name || 'Medicine'} · Batch {stockForm.batch_number || '—'} · FS {stockForm.fs_number || stockForm.invoice_number || '—'}</span>
              </div>
            )}
            <ReceiveStockForm onSubmit={handleAddStockSubmit}>
                <div className="resupply-form-main">
              <fieldset disabled={savingStock} style={{ border: 'none', margin: 0, padding: 0 }}>
              <div className="form-grid">
                <div className="resupply-step-heading">
                  <span>Step 1</span>
                  <div><h3>Find registered medicine</h3><p>Search by brand, generic name, strength, dosage form, or barcode.</p></div>
                </div>
                <div className="form-group full-width">
                  {!selectedResupplyMedicine ? (
                    <>
                      <label htmlFor="resupply-medicine-search">Search medicine *</label>
                      <input
                        id="resupply-medicine-search"
                        type="search"
                        className="form-control"
                        value={medicineSearch}
                        onFocus={() => setMedicineSearchOpen(true)}
                        onChange={(e) => {
                          setMedicineSearch(e.target.value);
                          setMedicineSearchOpen(true);
                        }}
                        placeholder="e.g. clotvagy / clotrimazole / amox / scan barcode…"
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={medicineSearchOpen}
                        aria-controls="resupply-medicine-results"
                        autoComplete="off"
                      />
                      {medicineSearchOpen && (
                        <div id="resupply-medicine-results" className="resupply-search-results" role="listbox" aria-label="Matching medicines">
                          {resupplyMedicines.slice(0, 8).map((medicine) => (
                            <button
                              key={medicine.medicine_id}
                              type="button"
                              className="resupply-search-result"
                              role="option"
                              aria-selected={false}
                              onClick={() => {
                                setMedicineSearch('');
                                setMedicineSearchOpen(false);
                                setSupplierSearch('');
                                setStockForm({ ...emptyStockForm, medicine_id: String(medicine.medicine_id), ...defaultReceivePackaging(medicine) });
                              }}
                            >
                              <MedicineImage className="resupply-search-thumb" src={medicine.image_url} alt={medicine.generic_name} medicineId={medicine.medicine_id} medicine={medicine} />
                              <span className="resupply-search-result__identity">
                                <span className="resupply-search-result__title">{medicine.brand_name || medicine.generic_name} <small>· {medicine.generic_name} {medicine.strength || ''}</small></span>
                                <span>{medicine.dosage_form || 'Form not recorded'} · {[medicine.manufacturer, medicine.country].filter(Boolean).join(' · ') || 'Manufacturer not recorded'}</span>
                              </span>
                              <span className={`resupply-stock-pill${Number(medicine.stock_on_hand || 0) <= Number(medicine.minimum_stock || 0) ? ' is-low' : ''}`}>
                                {Number(medicine.stock_on_hand || 0).toLocaleString()} {String(medicine.base_unit || 'unit').toLowerCase()}s
                              </span>
                              <span className="resupply-result-price">
                                {Number(medicine.min_sell_price || 0) > 0 ? `ETB ${Number(medicine.min_sell_price).toFixed(2)}` : 'Price —'}
                                <small> / {String(medicine.base_unit || 'unit').toLowerCase()}</small>
                              </span>
                            </button>
                          ))}
                          {resupplyMedicines.length === 0 && <p className="resupply-search-empty">No registered medicines match this search.</p>}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="resupply-selected-medicine">
                      <div className="resupply-selected-photo">
                        <MedicineImage
                          className="medicine-image"
                          src={selectedResupplyMedicine.image_url}
                          alt={selectedResupplyMedicine.generic_name}
                          medicineId={selectedResupplyMedicine.medicine_id}
                          medicine={selectedResupplyMedicine}
                        />
                        {onEditMedicine && !editingResupply && (
                          <button type="button" className="resupply-photo-update" onClick={() => {
                            closeReceiveStockModal();
                            onEditMedicine(selectedResupplyMedicine);
                          }}>Update photo</button>
                        )}
                      </div>
                      <div className="resupply-medicine-summary">
                        <strong>{selectedResupplyMedicine.brand_name || selectedResupplyMedicine.generic_name}</strong>
                        <span>{selectedResupplyMedicine.generic_name} {selectedResupplyMedicine.strength || ''} · {[selectedResupplyMedicine.dosage_form, selectedResupplyMedicine.route].filter(Boolean).join(' · ')}</span>
                        <span>Manufacturer: <b>{selectedResupplyMedicine.manufacturer || 'Not recorded'}</b>{selectedResupplyMedicine.country ? ` (${selectedResupplyMedicine.country})` : ''}</span>
                        <span>Inventory unit: <b>{String(selectedResupplyMedicine.base_unit || 'unit').toLowerCase()}</b> · Current stock: <b>{Number(selectedResupplyMedicine.stock_on_hand || 0).toLocaleString()} {pluralUnit(baseUnitLabel, Number(selectedResupplyMedicine.stock_on_hand || 0))}</b></span>
                      </div>
                      {!isInitialStockFlow && !editingResupply && (
                        <button type="button" className="btn btn-secondary resupply-change-medicine" onClick={() => {
                          setStockForm({ ...emptyStockForm });
                          setMedicineSearch('');
                          setMedicineSearchOpen(true);
                          setSupplierSearch('');
                        }}>Change</button>
                      )}
                    </div>
                  )}
                  {!selectedResupplyMedicine && !editingResupply && (
                    <span className="form-hint resupply-register-hint">
                      Medicine not found?{' '}
                      <button type="button" className="resupply-register-link" onClick={() => {
                        closeReceiveStockModal();
                        if (onRegisterMedicine) onRegisterMedicine();
                        else onNavigate?.('drugs');
                      }}>+ Register New Medicine</button>
                    </span>
                  )}
                </div>
                <div className="resupply-step-heading">
                  <span>Step 2</span>
                  <div><h3>Shipment and quantity</h3><p>Enter the supplier, labeled batch details, and the amount received.</p></div>
                </div>
                <div className="form-group full-width">
                  <label>Supplier *</label>
                  {!editingResupply && (
                    <button type="button" className="resupply-register-link" onClick={() => setSupplierQuickAddOpen((open) => !open)}>
                      + Add supplier
                    </button>
                  )}
                  {!editingResupply && supplierQuickAddOpen && (
                    <div className="resupply-quick-supplier">
                      <label className="form-group">
                        Supplier name *
                        <input type="text" className="form-control" value={supplierQuickAddName}
                          onChange={(event) => setSupplierQuickAddName(event.target.value)} maxLength="150" />
                      </label>
                      <label className="form-group">
                        Phone (optional)
                        <input type="tel" className="form-control" value={supplierQuickAddPhone}
                          onChange={(event) => setSupplierQuickAddPhone(event.target.value)} maxLength="50" />
                      </label>
                      <button type="button" className="btn btn-primary" onClick={handleQuickAddSupplier} disabled={savingSupplier}>
                        {savingSupplier ? 'Saving supplier…' : 'Save & Select Supplier'}
                      </button>
                    </div>
                  )}
                  {!editingResupply && suppliers.length > 25 && (
                    <input
                      type="search"
                      className="form-control"
                      value={supplierSearch}
                      onChange={(e) => setSupplierSearch(e.target.value)}
                      placeholder="Search supplier by name…"
                      aria-label="Search suppliers"
                    />
                  )}
                  <select required disabled={Boolean(editingResupply)} className="form-control" style={{ marginTop: '0.45rem' }} value={stockForm.supplier_id} onChange={e => {
                    setStockForm({...stockForm, supplier_id: e.target.value, fs_number: ''});
                    setSupplierSearch('');
                  }}>
                    <option value="">— Choose Supplier —</option>
                    {editingResupply && !suppliers.some((supplier) => String(supplier.supplier_id) === String(stockForm.supplier_id)) && (
                      <option value={stockForm.supplier_id}>{editingResupply.supplier_name || 'Current supplier'}</option>
                    )}
                    {resupplySuppliers.map(s => <option key={s.supplier_id} value={s.supplier_id}>{s.name}</option>)}
                  </select>
                  {resupplySuppliers.length === 0 && (
                    <span className="form-hint resupply-register-hint">
                      No active suppliers match.{' '}
                      <button type="button" className="resupply-register-link" onClick={() => {
                        setSupplierQuickAddOpen(true);
                        setSupplierSearch('');
                      }}>+ Add Supplier</button>
                    </span>
                  )}
                </div>
                <div className="form-group">
                  <label>Batch number *</label>
                  <input required type="text" className="form-control" value={stockForm.batch_number} onChange={e => setStockForm({...stockForm, batch_number: e.target.value})} placeholder="e.g. B-2026-001" />
                </div>
                <div className="form-group">
                  <label>Expiry date *</label>
                  <input required type="date" className="form-control" value={stockForm.expiry_date} onChange={e => setStockForm({...stockForm, expiry_date: e.target.value})} />
                </div>
                {expiryStatus?.type === 'expired' && (
                  <div className="resupply-expiry-alert resupply-expiry-alert--expired" role="alert">
                    This batch is expired. Choose a valid future expiry date before receiving stock.
                  </div>
                )}
                {expiryStatus?.type === 'invalid' && (
                  <div className="resupply-expiry-alert resupply-expiry-alert--expired" role="alert">
                    Enter a valid expiry date from the product label.
                  </div>
                )}
                {expiryStatus?.type === 'near' && (
                  <div className="resupply-expiry-alert" role="status">
                    This batch expires in {expiryStatus.days} day{expiryStatus.days === 1 ? '' : 's'}. Please verify the date.
                  </div>
                )}

                {/* ── PACKAGING UNIT SYSTEM ── */}
                <div className="form-group full-width packaging-section">
                  <div className="resupply-step-heading">
                    <span>Step 3</span>
                    <div><h3>Cost and POS selling setup</h3><p>Prices use the selected receiving unit. Verify the package label before using a strip conversion.</p></div>
                  </div>
                  <p className="form-hint">Received quantities are converted to the medicine's inventory unit. The conversion is saved with this batch.</p>
                  <fieldset className="resupply-margin-presets">
                    <legend>Selling price markup · default 25%</legend>
                    <div className="resupply-margin-presets__options">
                      {['10', '15', '20', '25', '30'].map((margin) => (
                        <button
                          type="button"
                          key={margin}
                          className={profitMargin === margin ? 'selected' : ''}
                          aria-pressed={profitMargin === margin}
                          onClick={() => setProfitMargin(margin)}
                        >
                          {margin}%
                        </button>
                      ))}
                      <button
                        type="button"
                        className={!['10', '15', '20', '25', '30'].includes(profitMargin) ? 'selected' : ''}
                        aria-pressed={!['10', '15', '20', '25', '30'].includes(profitMargin)}
                        onClick={() => setProfitMargin((current) =>
                          ['10', '15', '20', '25', '30'].includes(current) ? '25' : current
                        )}
                      >Custom %</button>
                      {!['10', '15', '20', '25', '30'].includes(profitMargin) && (
                        <input
                          aria-label="Custom selling price markup percentage"
                          type="number"
                          min="0"
                          step="0.1"
                          value={profitMargin}
                          onChange={(event) => setProfitMargin(event.target.value)}
                          placeholder="Enter %"
                        />
                      )}
                    </div>
                  </fieldset>
                  <div className="form-grid">
                    <div className="form-group">
                      <label>Received packaging *</label>
                      <select
                        className="form-control"
                        value={stockForm.packaging_unit}
                        onChange={e => {
                          const unit = e.target.value;
                          const medicine = medicines.find((item) => String(item.medicine_id) === String(stockForm.medicine_id));
                          const defaults = {
                            SINGLE_DOSE: 1,
                            STRIP: isStripMedicine(medicine) ? Number(medicine?.units_per_strip) || '' : '',
                          };
                          setStockForm({
                            ...stockForm,
                            packaging_unit: unit,
                            // Pre-fill saved medicine packaging; batch-specific sizes remain editable.
                            units_per_package: String(defaults[unit] || ''),
                            quantity: '',
                            buy_price: '',
                            sell_price: '',
                            paid_amount: '',
                            due_date: '',
                          });
                        }}
                      >
                        <option value="SINGLE_DOSE">Individual {baseUnitLabel}</option>
                        {canReceiveStrip && <option value="STRIP">Strip</option>}
                      </select>
                    </div>
                    <div className="form-group">
                      <label>
                        {stockForm.packaging_unit === 'STRIP'
                          ? 'Number of strips received *'
                          : `Quantity received (${baseUnitLabel}) *`}
                      </label>
                      <input
                        required type="number" min="1" step="1"
                        className="form-control"
                        value={stockForm.quantity}
                        onChange={e => setStockForm({...stockForm, quantity: e.target.value})}
                        placeholder={stockForm.packaging_unit === 'STRIP' ? 'For example, 3' : 'Enter the exact number received'}
                      />
                    </div>
                    {stockForm.packaging_unit === 'STRIP' && (
                      <div className="form-group">
                        <label>Units per strip *</label>
                        <input
                          required type="number" min="2" step="1"
                          className="form-control"
                          value={stockForm.units_per_package}
                          onChange={e => setStockForm({...stockForm, units_per_package: e.target.value})}
                          title="Use the saved conversion or enter a different count for this batch"
                        />
                        <span className="form-hint">1 strip = {stockForm.units_per_package || '—'} {pluralUnit(baseUnitLabel, Number(stockForm.units_per_package) || 0)}. Change only when this batch has a different package size.</span>
                      </div>
                    )}
                    {/\b(syrup|suspension|oral solution|oral liquid|drops?)\b/i.test(selectedResupplyMedicine?.dosage_form || '') && (
                      <div className="form-group">
                        <label>Actual bottle capacity for this batch (mL) · optional</label>
                        <input
                          type="number" min="0.1" step="0.1" className="form-control"
                          value={stockForm.bottle_size_ml}
                          onChange={(event) => setStockForm({ ...stockForm, bottle_size_ml: event.target.value })}
                          placeholder="Confirm the labeled capacity for this batch"
                        />
                        <span className="form-hint">Prefilled from the medicine record; change only for a different bottle size.</span>
                      </div>
                    )}
                    <div className="form-group full-width">
                      <label>Automatic quantity calculation</label>
                      <div className="resupply-total-stock">
                        <span className="resupply-total-stock__formula">
                          {packagingCalc.units.toLocaleString()} {pluralUnit(selectedPackageLabel, packagingCalc.units)} × {packagingCalc.dosesPerUnit}
                          {Number(stockForm.bonus_quantity) > 0 ? ` + ${Number(stockForm.bonus_quantity).toLocaleString()} bonus` : ''} =
                          {' '}{packagingCalc.totalDoses.toLocaleString()} {pluralUnit(baseUnitLabel, packagingCalc.totalDoses)}
                        </span>
                        <strong>Total stock added: {packagingCalc.totalDoses.toLocaleString()} {pluralUnit(baseUnitLabel, packagingCalc.totalDoses)}</strong>
                      </div>
                    </div>

                    <div className="form-group">
                      <label>Purchase price per {selectedPackageLabel} (ETB) *</label>
                      <input
                        required type="number" min="0.01" step="0.01"
                        className="form-control"
                        value={stockForm.buy_price}
                        onChange={e => setStockForm({...stockForm, buy_price: e.target.value})}
                      />
                    </div>
                    <div className="form-group">
                      <label>POS selling price per {baseUnitLabel} (ETB) *</label>
                      <input
                        required type="number" min="0.01" step="0.01"
                        className="form-control"
                        value={stockForm.sell_price}
                        onChange={e => setStockForm({...stockForm, sell_price: e.target.value})}
                      />
                      <span className="form-hint">
                        Suggested at {profitMargin || '0'}% markup: {packagingCalc.buyPerDose !== null
                          ? `ETB ${(packagingCalc.buyPerDose * (1 + (Number(profitMargin) || 0) / 100)).toFixed(2)} / ${baseUnitLabel}`
                          : 'enter purchase cost to calculate'}
                      </span>
                    </div>
                    <div className="form-group">
                      <label>Purchase price per {baseUnitLabel}</label>
                      <div className="packaging-total">
                        {packagingCalc.buyPerDose !== null ? `ETB ${packagingCalc.buyPerDose.toFixed(4)}` : '—'}
                      </div>
                    </div>
                    <div className="form-group">
                      <label>Selling price per {baseUnitLabel}</label>
                      <div className="packaging-total">
                        {packagingCalc.sellPerDose !== null ? `ETB ${packagingCalc.sellPerDose.toFixed(4)}` : '—'}
                      </div>
                    </div>
                    <div className="resupply-price-summary">
                      <div><span>Total purchase cost ({packagingCalc.units} {pluralUnit(selectedPackageLabel, packagingCalc.units)})</span><strong>ETB {packagingCalc.purchaseTotal.toFixed(2)}</strong></div>
                      <div><span>Expected sales value</span><strong>ETB {packagingCalc.salesTotal.toFixed(2)}</strong></div>
                      <div className="resupply-price-summary__profit">
                        <span>Potential gross profit</span>
                        <strong>ETB {packagingCalc.grossProfit.toFixed(2)}</strong>
                        {packagingCalc.marginPercent !== null && (
                          <span>Gross margin: {packagingCalc.marginPercent.toFixed(1)}%</span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="form-group full-width">
                  <div className="resupply-step-heading">
                    <span>Step 4</span>
                    <div><h3 id="supplier-payment-heading">Supplier payment</h3><p>Choose payment status. Balance updates automatically from the invoice total.</p></div>
                  </div>
                  <div className="form-grid supplier-payment-grid" aria-labelledby="supplier-payment-heading">
                    <label className="form-group">
                      Payment status
                      <select disabled={Boolean(editingResupply)} className="form-control" value={stockForm.payment_type}
                        onChange={e => setStockForm({
                          ...stockForm,
                          payment_type: e.target.value,
                          paid_amount: e.target.value === 'UNPAID' ? '0' : e.target.value === 'PARTIAL' && Number(stockForm.paid_amount) >= packagingCalc.purchaseTotal ? '' : stockForm.paid_amount,
                        })}>
                        <option value="FULL_CASH">Paid in full (cash)</option>
                        <option value="UNPAID">Credit (unpaid)</option>
                        <option value="PARTIAL">Partial payment</option>
                      </select>
                    </label>

                    {/* ── FS Number / shared supplier invoice ── */}
                    <label className="form-group">
                      Invoice mode
                      <select disabled={Boolean(editingResupply)} className="form-control" value={stockForm.invoice_mode}
                        onChange={e => setStockForm({ ...stockForm, invoice_mode: e.target.value, fs_number: e.target.value === 'new' ? '' : stockForm.fs_number })}>
                        <option value="new">Create new FS / invoice</option>
                        <option value="existing">Link to existing FS / invoice</option>
                      </select>
                    </label>
                    {stockForm.invoice_mode === 'existing' && (
                      <>
                        <label className="form-group">
                          FS / Invoice number *
                          <input disabled={Boolean(editingResupply)} type="search" maxLength="100" className="form-control"
                            list="supplier-invoice-options"
                            value={stockForm.fs_number}
                            onChange={e => setStockForm({ ...stockForm, fs_number: e.target.value.trim().toUpperCase() })}
                            placeholder={stockForm.supplier_id ? 'Search supplier invoices' : 'Select supplier first'} />
                        </label>
                        <datalist id="supplier-invoice-options">
                          {supplierInvoices.map((invoice) => (
                            <option key={invoice.invoice_id} value={invoice.fs_number}>
                              {invoice.payment_status} · ETB {Number(invoice.balance_due || 0).toFixed(2)} due
                            </option>
                          ))}
                        </datalist>
                        {selectedSupplierInvoice ? (
                          <div className="form-hint">
                            {selectedSupplierInvoice.payment_status} · Existing total ETB {Number(selectedSupplierInvoice.total_amount || 0).toFixed(2)}
                            · Paid ETB {Number(selectedSupplierInvoice.paid_amount || 0).toFixed(2)}
                            · Balance ETB {Number(selectedSupplierInvoice.balance_due || 0).toFixed(2)}
                          </div>
                        ) : (
                          <small className="form-hint">
                            Select an existing FS number. New FS numbers cannot be used in existing-invoice mode.
                          </small>
                        )}
                      </>
                    )}
                    {stockForm.invoice_mode === 'new' && (
                      <label className="form-group">
                        FS / Invoice number (optional)
                        <input disabled={Boolean(editingResupply)} type="text" maxLength="100" className="form-control"
                          value={stockForm.fs_number}
                          onChange={e => setStockForm({ ...stockForm, fs_number: e.target.value.trim().toUpperCase() })}
                          placeholder="e.g. FS-1025" />
                      </label>
                    )}
                    <label className="form-group">
                      Payment date
                      <input disabled={Boolean(editingResupply) || stockForm.payment_type === 'UNPAID'} type="date" className="form-control" value={stockForm.payment_date}
                        onChange={e => setStockForm({ ...stockForm, payment_date: e.target.value })} />
                    </label>
                    <label className="form-group">
                      Payment method
                      <select disabled={Boolean(editingResupply) || stockForm.payment_type === 'UNPAID'} className="form-control" value={stockForm.payment_method}
                        onChange={e => setStockForm({ ...stockForm, payment_method: e.target.value })}>
                        <option value="CASH">Cash</option>
                        <option value="CARD">Card</option>
                        <option value="TRANSFER">Bank transfer</option>
                        <option value="OTHER">Other</option>
                      </select>
                    </label>
                    <label className="form-group">
                      Amount paid now (ETB)
                      {editingResupply || stockForm.payment_type !== 'PARTIAL' ? (
                        <output className="resupply-readonly-value" aria-live="polite">
                          ETB {paymentNow.toFixed(2)}
                          {editingResupply && <small>Existing payments are unchanged here.</small>}
                          {!editingResupply && stockForm.payment_type === 'FULL_CASH' && <small>Full receipt total</small>}
                          {!editingResupply && stockForm.payment_type === 'UNPAID' && <small>No payment recorded</small>}
                        </output>
                      ) : (
                        <input type="number" min="0" max={packagingCalc.purchaseTotal} step="0.01"
                          className="form-control" value={stockForm.paid_amount}
                          onChange={e => setStockForm({ ...stockForm, paid_amount: e.target.value })}
                          placeholder="Enter amount paid" />
                      )}
                    </label>
                  </div>
                  <dl className="supplier-payment-kpis" aria-label="Calculated invoice summary">
                    <div>
                      <dt>{selectedSupplierInvoice || editingResupply?.invoice_id ? 'Invoice total' : 'Receipt total'}</dt>
                      <dd className="tabular-nums">ETB {projectedInvoiceTotal.toFixed(2)}</dd>
                    </div>
                    <div>
                      <dt>Outstanding after receipt</dt>
                      <dd className="tabular-nums">{`ETB ${projectedInvoiceBalance.toFixed(2)}`}</dd>
                    </div>
                    <div>
                      <dt>Status after receipt</dt>
                      <dd><span className={`supplier-payment-status supplier-payment-status--${projectedInvoiceStatus.toLowerCase()}`}>{projectedInvoiceStatus}</span></dd>
                    </div>
                  </dl>
                  {editingResupply && (
                    <p className="form-hint supplier-payment-lock-note">
                      Payment records are append-only. To record another payment, use the supplier account payment action.
                    </p>
                  )}
                </div>
              </div>
              <details className="drug-clinical-details">
                <summary><span className="resupply-step-badge">Step 5</span> Additional options <span>Optional shipment details</span></summary>
                <div className="form-grid" style={{ padding: '1rem 0' }}>
                  <label className="form-group">
                    Barcode (optional)
                    <input type="text" className="form-control" value={stockForm.barcode} onChange={e => setStockForm({...stockForm, barcode: e.target.value})} placeholder="Scan or enter if available" />
                  </label>
                  <label className="form-group">
                    QR code (optional)
                    <input type="text" className="form-control" value={stockForm.qr_code} onChange={e => setStockForm({...stockForm, qr_code: e.target.value})} />
                  </label>
                  <label className="form-group">
                    ABC category
                    <select className="form-control" value={stockForm.abc_category} onChange={e => setStockForm({...stockForm, abc_category: e.target.value})}>
                      <option value="">— Select —</option>
                      <option value="A">A - High Value</option>
                      <option value="B">B - Medium Value</option>
                      <option value="C">C - Low Value</option>
                    </select>
                  </label>
                  <label className="form-group">
                    VEN category
                    <select className="form-control" value={stockForm.ven_category} onChange={e => setStockForm({...stockForm, ven_category: e.target.value})}>
                      <option value="">— Select —</option>
                      <option value="V">V - Vital</option>
                      <option value="E">E - Essential</option>
                      <option value="N">N - Non-Essential</option>
                    </select>
                  </label>
                  <label className="form-group">
                    Received date
                    <input type="date" className="form-control" value={stockForm.received_date}
                      onChange={(e) => setStockForm({ ...stockForm, received_date: e.target.value })} />
                  </label>
                  <label className="form-group">
                    Supplier balance due date (optional)
                    <input disabled={Boolean(editingResupply)} type="date" className="form-control" value={stockForm.due_date}
                      onChange={(e) => setStockForm({ ...stockForm, due_date: e.target.value })} />
                  </label>
                  <label className="form-group">
                    Invoice / reference number
                    <input disabled={Boolean(editingResupply?.invoice_id)} type="text" maxLength="100" className="form-control" value={stockForm.invoice_number}
                      onChange={(e) => setStockForm({ ...stockForm, invoice_number: e.target.value })} placeholder="Optional" />
                  </label>
                  <label className="form-group">
                    Bonus / free quantity ({baseUnitLabel})
                    <input type="number" min="0" step="1" className="form-control" value={stockForm.bonus_quantity}
                      onChange={(e) => setStockForm({ ...stockForm, bonus_quantity: e.target.value })} />
                  </label>
                  <label className="form-group">
                    Low-stock threshold ({baseUnitLabel})
                    <input type="number" min="0" step="1" className="form-control" value={stockForm.minimum_stock}
                      onChange={(e) => setStockForm({ ...stockForm, minimum_stock: e.target.value })} />
                  </label>
                  <label className="form-group">
                    Shelf / rack location
                    <input type="text" maxLength="100" className="form-control" value={stockForm.shelf_location}
                      onChange={(e) => setStockForm({ ...stockForm, shelf_location: e.target.value })} placeholder="Unassigned" />
                  </label>
                </div>
              </details>
              </fieldset>
              {savingStock && (
                <p className="form-hint" role="status" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: '0.8rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
                  <Loader2 size={14} className="spin" /> {editingResupply ? 'Saving receipt corrections and adjusting stock by the difference…' : 'Saving Resupply — creating batch and updating inventory…'}
                </p>
              )}
                </div>
                <aside className="resupply-summary-card" aria-label={editingResupply ? 'Resupply edit summary' : 'Resupply summary'}>
                  <div className="resupply-summary-heading">
                    <h3>{editingResupply ? 'Editing Resupply' : 'Resupply Summary'}</h3>
                    {editingResupply && <span className="resupply-edit-pill">EDIT MODE</span>}
                  </div>
                  {selectedResupplyMedicine ? (
                    <>
                      <div className="resupply-summary-product">
                        <MedicineImage className="resupply-summary-thumb" src={selectedResupplyMedicine.image_url} alt={selectedResupplyMedicine.generic_name} medicineId={selectedResupplyMedicine.medicine_id} medicine={selectedResupplyMedicine} />
                        <div>
                          <strong>{selectedResupplyMedicine.brand_name || selectedResupplyMedicine.generic_name}</strong>
                          <span>{selectedResupplyMedicine.generic_name} {selectedResupplyMedicine.strength || ''}</span>
                        </div>
                      </div>
                      <dl>
                        <div>
                          <dt>{editingResupply ? 'Stock after correction' : 'Stock after receipt'}</dt>
                          <dd className="tabular-nums">
                            {Number(selectedResupplyMedicine.stock_on_hand || 0).toLocaleString()} → {
                              (Number(selectedResupplyMedicine.stock_on_hand || 0) + packagingCalc.totalDoses
                                - (editingResupply
                                  ? Number(editingResupply.receipt_quantity || 0) * Number(editingResupply.units_per_package || 1)
                                    + Number(editingResupply.free_quantity || 0)
                                  : 0)).toLocaleString()
                            } {baseUnitLabel}
                          </dd>
                        </div>
                        <div><dt>Unit cost</dt><dd className="tabular-nums">{packagingCalc.buyPerDose !== null ? `ETB ${packagingCalc.buyPerDose.toFixed(2)} / ${baseUnitLabel}` : '—'}</dd></div>
                        <div><dt>POS selling price</dt><dd className="tabular-nums">{packagingCalc.sellPerDose !== null ? `ETB ${packagingCalc.sellPerDose.toFixed(2)} / ${baseUnitLabel}` : '—'}</dd></div>
                        <div><dt>{editingResupply ? 'Invoice total after correction' : 'Total purchase bill'}</dt><dd className="tabular-nums">ETB {projectedInvoiceTotal.toFixed(2)}</dd></div>
                        <div><dt>{editingResupply ? 'Payments preserved' : 'Paid now'}</dt><dd className="tabular-nums">ETB {(editingResupply ? projectedInvoicePaid : paymentNow).toFixed(2)}</dd></div>
                        <div className="resupply-summary-balance">
                          <dt>Credit balance</dt>
                          <dd className="tabular-nums">
                            ETB {projectedInvoiceBalance.toFixed(2)}
                            {stockForm.due_date && <small> · Due {stockForm.due_date}</small>}
                          </dd>
                        </div>
                      </dl>
                    </>
                  ) : (
                    <p className="form-hint">Select a medicine to preview the shipment summary.</p>
                  )}
                  <div className="confirm-actions">
                    <button type="button" className="btn btn-secondary" onClick={closeReceiveStockModal} disabled={savingStock}>
                      {isInitialStockFlow ? 'Skip for Now' : 'Cancel'}
                    </button>
                    {!editingResupply && (
                      <button type="submit" className="btn btn-secondary" value="receive-another" disabled={savingStock || !selectedResupplyMedicine}>
                        Save &amp; Receive Another
                      </button>
                    )}
                    <button type="submit" className="btn btn-primary" value="receive" disabled={savingStock || !selectedResupplyMedicine} aria-busy={savingStock}>
                      {savingStock ? (<><Loader2 size={15} className="spin" /> Saving…</>) : editingResupply ? 'Save Changes' : isInitialStockFlow ? 'Complete & Add to Stock' : 'Confirm & Add to Stock'}
                    </button>
                  </div>
                </aside>
                <div className="resupply-mobile-actions">
                  <div className="resupply-mobile-actions__secondary">
                    {!editingResupply && (
                      <button type="submit" className="btn btn-secondary" value="receive-another" disabled={savingStock || !selectedResupplyMedicine}>
                        Save &amp; Receive Another
                      </button>
                    )}
                    <button type="button" className="btn btn-ghost" onClick={closeReceiveStockModal} disabled={savingStock}>
                      Cancel
                    </button>
                  </div>
                  <button type="submit" className="btn btn-primary" value="receive" disabled={savingStock || !selectedResupplyMedicine} aria-busy={savingStock}>
                    {savingStock ? 'Saving…' : editingResupply ? 'Save Changes' : isInitialStockFlow ? 'Complete & Add to Stock' : 'Confirm & Add to Stock'}
                  </button>
                </div>
            </ReceiveStockForm>
          </div>
        </div>
      )}

      {/* ── MEDICINE DETAILS VIEW: full action set (Edit / Deactivate / Delete / Sell / Resupply) ── */}
      {detailMedId && (
        <MedicineLearnModal
          medicineId={detailMedId}
          onClose={() => setDetailMedId(null)}
          onEdit={handleEditFromDetails}
          editActionLabel="Edit Inventory"
          onSell={handleSellFromDetails}
          onResupply={handleResupplyFromDetails}
          onEditResupply={handleEditResupplyFromDetails}
          onDeleteRequest={(med) => { setDetailMedId(null); handleRequestDelete(med); }}
          onStatusChanged={() => loadData()}
        />
      )}

      {/* ── PERMANENT-DELETE CONFIRMATION ── */}
      <MedicineDeleteModal
        medicine={deleteTarget}
        loading={deleting}
        onConfirm={confirmPermanentDelete}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
      />
    </div>
  );
};
