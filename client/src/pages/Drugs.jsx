import React, { useState, useEffect, useMemo, useRef } from 'react';
import './Drugs.css';
import { Plus, Sparkles, Edit, Search, Check, Download, Pill as PillIcon, Loader2, BookOpen, LayoutGrid, List as ListIcon, Trash2, Filter, MoreVertical, Eye, ShoppingCart, Power, PowerOff, PackagePlus } from 'lucide-react';
import { medicinesAPI, aiAPI, categoriesAPI } from '../services/api';
import { MedicineLearnModal } from '../components/MedicineLearnModal';
import { MedicineDeleteModal } from '../components/MedicineDeleteModal';
import { MedicineImage } from '../components/MedicineImage';
import { CountrySelect, getCountryCode, getCountryName } from '../components/CountrySelect';
import { PronunciationSpeaker } from '../components/PronunciationSpeaker';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useGuestGuard } from '../hooks/useGuestGuard';
import { downloadCsv } from '../utils/csv';
import { getStockStatus, fmtExpiry } from '../utils/stockStatus';
import { administrationRoutesForForm, defaultAdministrationRouteForForm, defaultUnitsPerPackageForForm } from '../utils/medicineSetup';
import { TableSkeleton, EmptyState, ErrorState } from '../components/Feedback';
import { Pagination } from '../components/ui';
import { socket } from '../services/socket';

const VIEW_PREF_KEY = 'pharm_drug_view';
const DOSAGE_FORMS = ['Solid', 'Liquid', 'Semi-solid', 'Other'];
const DOSAGE_FORM_OPTIONS = [
  'Tablet', 'Effervescent tablet', 'Capsule', 'Suppository', 'Powder', 'Starch', 'Patch', 'Lozenge', 'Sachet',
  'Syrup', 'Suspension', 'Solution', 'Drops', 'Eye drops', 'Ear drops', 'Spray',
  'Cream', 'Ointment', 'Gel', 'Lotion', 'Paste', 'Inhaler', 'Injection',
  'Vial', 'Ampoule', 'Other',
];
const ADMINISTRATION_ROUTES = [
  { code: 'PO', label: 'Oral', legacy: 'Oral' },
  { code: 'SL', label: 'Sublingual', legacy: 'Sublingual' },
  { code: 'BU', label: 'Buccal', legacy: 'Oral' },
  { code: 'IV', label: 'Intravenous', legacy: 'IV' },
  { code: 'IM', label: 'Intramuscular', legacy: 'IM' },
  { code: 'SC', label: 'Subcutaneous', legacy: 'Subcutaneous' },
  { code: 'TOP', label: 'Topical', legacy: 'Topical' },
  { code: 'OPH', label: 'Ophthalmic', legacy: 'Ophthalmic' },
  { code: 'OD', label: 'Right eye', legacy: 'Ophthalmic' },
  { code: 'OS', label: 'Left eye', legacy: 'Ophthalmic' },
  { code: 'OU', label: 'Both eyes', legacy: 'Ophthalmic' },
  { code: 'OTIC', label: 'Otic', legacy: 'Otic' },
  { code: 'AD', label: 'Right ear', legacy: 'Otic' },
  { code: 'AS', label: 'Left ear', legacy: 'Otic' },
  { code: 'AU', label: 'Both ears', legacy: 'Otic' },
  { code: 'PR', label: 'Rectal', legacy: 'Rectal' },
  { code: 'PV', label: 'Vaginal', legacy: 'Vaginal' },
  { code: 'INH', label: 'Inhalation', legacy: 'Inhalation' },
];
const legacyRouteCode = (route) => ({
  oral: 'PO',
  iv: 'IV',
  im: 'IM',
  subcutaneous: 'SC',
  topical: 'TOP',
  inhalation: 'INH',
  sublingual: 'SL',
  rectal: 'PR',
  vaginal: 'PV',
  ophthalmic: 'OPH',
  otic: 'OTIC',
})[String(route || '').toLowerCase()] || '';
const hasStripPackaging = (form) => /tablet|capsule|suppository/i.test(form || '');
const getInventoryUnit = (form) => {
  const value = String(form || '').toLowerCase();
  if (value.includes('tablet')) return 'TABLET';
  if (value.includes('capsule')) return 'CAPSULE';
  if (value.includes('suppository')) return 'PIECE';
  if (/syrup|suspension|solution|drops?/.test(value)) return 'BOTTLE';
  if (/lotion/.test(value)) return 'BOTTLE';
  if (/cream|ointment|gel|paste/.test(value)) return 'TUBE';
  if (value === 'inhaler') return 'UNIT';
  if (value === 'injection') return 'VIAL';
  if (/sachet|powder|starch/.test(value)) return 'SACHET';
  if (value === 'vial') return 'VIAL';
  if (value === 'ampoule') return 'AMPOULE';
  return '';
};
const getInventoryUnitOptions = (form) => {
  const value = String(form || '').toLowerCase();
  if (value === 'injection') return ['VIAL', 'AMPOULE', 'INJECTION'];
  const inventoryUnit = getInventoryUnit(form);
  return inventoryUnit ? [inventoryUnit] : BASE_UNIT_OPTIONS.map((unit) => unit.value);
};
const getInventoryUnitLabel = (form, unit) => {
  if (String(unit || '').toUpperCase() === 'PIECE' && /suppository/i.test(form || '')) return 'suppository';
  return BASE_UNIT_OPTIONS.find((option) => option.value === unit)?.label || String(unit || '').toLowerCase();
};
const getInventoryUnitPlural = (form, unit) => {
  const label = getInventoryUnitLabel(form, unit);
  return label === 'suppository' ? 'suppositories' : `${label}s`;
};
const isLiquidDosageForm = (form) => /syrup|suspension|solution/i.test(form || '');
const isDropDosageForm = (form) => /drops?/i.test(form || '');
const isTopicalDosageForm = (form) => /cream|ointment|gel|lotion|paste/i.test(form || '');

/*
 * Inventory base units — the smallest unit stock is counted in.
 * These values MUST match server/src/utils/packaging.js (BASE_UNITS):
 * the medicine form requires an explicit unit and the backend validates it
 * against this set; every stock/POS calculation counts in it.
 */
const BASE_UNIT_OPTIONS = [
  { value: 'TABLET', label: 'tablet' },
  { value: 'CAPSULE', label: 'capsule' },
  { value: 'BOTTLE', label: 'bottle' },
  { value: 'TUBE', label: 'tube' },
  { value: 'JAR', label: 'jar' },
  { value: 'VIAL', label: 'vial' },
  { value: 'AMPOULE', label: 'ampoule' },
  { value: 'INJECTION', label: 'injection' },
  { value: 'SACHET', label: 'sachet' },
  { value: 'PIECE', label: 'piece' },
  { value: 'UNIT', label: 'unit' },
];

/*
 * Three-dot action menu used on medicine cards. Stops the card's own
 * click (which opens details) and closes on outside click / Escape.
 */
const CardMenu = ({ items }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="medicine-card__menu" ref={ref}>
      <button
        type="button"
        className="medicine-card__menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="More actions"
        title="More actions"
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
      >
        <MoreVertical size={15} />
      </button>
      {open && (
        <div className="medicine-card__menu-pop" role="menu" onClick={(e) => e.stopPropagation()}>
          {items.filter(Boolean).map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={it.danger ? 'is-danger' : ''}
              onClick={(e) => { e.stopPropagation(); setOpen(false); it.onClick(); }}
            >
              {it.icon}
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const Drugs = ({ onOpenPOS, prefillCode, onConsumePrefill, onNavigateImport, onRequestResupply, editMedicineId, onConsumeEditMedicine, openRegistration, onConsumeOpenRegistration }) => {
  const { user, isGuest } = useAuth();
  const isAdmin = String(user?.role || '').toUpperCase() === 'ADMIN';
  const { toast } = useToast();
  const guard = useGuestGuard();

  const [medicines, setMedicines] = useState([]);
  const [categories, setCategories] = useState([]);
  const [subcategories, setSubcategories] = useState([]);
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [page, setPage] = useState(1);
  const [liveTick, setLiveTick] = useState(0);
  const [limit, setLimit] = useState(18);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [sortBy, setSortBy] = useState('created_date');
  const [sortOrder, setSortOrder] = useState('desc');

  /* Card / table view preference persists per browser. */
  const [viewMode, setViewMode] = useState(() => localStorage.getItem(VIEW_PREF_KEY) || 'cards');
  useEffect(() => { localStorage.setItem(VIEW_PREF_KEY, viewMode); }, [viewMode]);

  /* Server-side filters (combined: category + subcategory + route + rx + status) */
  const [filters, setFilters] = useState({ category_id: '', sub_category_id: '', dosage_form: '', route: '', prescription_type: '', status: '' });
  const dosageForms = DOSAGE_FORMS;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editId, setEditId] = useState(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiNotice, setAiNotice] = useState(null);
  const [savingMedicine, setSavingMedicine] = useState(false);
  const [initialStockBarcode, setInitialStockBarcode] = useState('');

  /* Extra filters popover toggle (category, subcategory, dosage, route, rx) */
  const [filtersOpen, setFiltersOpen] = useState(false);

  /* Medicine learning card (Learn More) */
  const [learnMedId, setLearnMedId] = useState(null);

  /* Permanent-delete flow (type-to-confirm modal). The actual delete is a
   * server-side safe transaction that blocks medicines with history. */
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  /* Debounce the search box → avoids a request per keystroke */
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const filterParams = useMemo(() => {
    const p = {};
    if (searchQuery) p.search = searchQuery;
    if (filters.category_id) p.category_id = filters.category_id;
    if (filters.sub_category_id) p.sub_category_id = filters.sub_category_id;
      if (filters.dosage_form) p.dosage_form = filters.dosage_form;
    if (filters.route) p.route = filters.route;
    if (filters.prescription_type) p.prescription_type = filters.prescription_type;
    if (filters.status) p.status = filters.status;
    return p;
  }, [searchQuery, filters]);

  useEffect(() => {
    if (!socket.connected) socket.connect();
    const refresh = ({ topic } = {}) => {
      if (['medicines', 'stock', 'sales', 'inventory', 'general'].includes(topic)) setLiveTick((tick) => tick + 1);
    };
    socket.on('data_updated', refresh);
    return () => socket.off('data_updated', refresh);
  }, []);
  const initialForm = {
    generic_name: '',
    brand_name: '',
    strength: '',
    dosage_form: '',
    dispense_route: 'PO',
    drug_class: '',
    base_unit: '',
    units_per_strip: '',
    strips_per_inner_box: '',
    inner_boxes_per_outer_box: '',
    allow_open_package: false,
    packaging_verified: false,
    manufacturer_id: '',
    manufacturer: '',
    country: '',
    country_code: '',
    image_url: '',
    bottle_size_ml: '',
    tube_capacity_g: '',
    puff_capacity: '',
    route: 'Oral',
    prescription_type: '',
    category_id: '',
    sub_category_id: '',
    mass: '',
    mass_unit: 'mg',
    pronunciation_english: '',
    pronunciation_amharic: '',
    description: '',
    indications: '',
    contraindications: '',
    side_effects: '',
    warnings: '',
    storage_conditions: '',
  };

  useEffect(() => {
    if (!openRegistration || isGuest) return;
    setFormData(initialForm);
    setIsEditMode(false);
    setEditId(null);
    setInitialStockBarcode('');
    setIsModalOpen(true);
    onConsumeOpenRegistration?.();
  }, [openRegistration, isGuest]);

  const [formData, setFormData] = useState(initialForm);

  /*
   * Server-side paginated fetching with race-condition protection:
   * only the LATEST request may update state; earlier responses
   * (e.g. a slow stale search) are discarded.
   */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);

    medicinesAPI.getAll({ ...filterParams, page, limit, sortBy, sortOrder })
      .then(res => {
        if (cancelled) return;
        const data = res.data;
        if (Array.isArray(data)) {
          // Backward compatibility: some deployments still return a plain array.
          setMedicines(data);
          setTotal(data.length);
          setTotalPages(Math.max(1, Math.ceil(data.length / limit)));
        } else {
          setMedicines(Array.isArray(data.medicines) ? data.medicines : []);
          setTotal(data.total ?? 0);
          setTotalPages(data.totalPages ?? 1);
        }
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
        setMedicines([]);
        setLoading(false);
      });

    return () => { cancelled = true; };
  }, [filterParams, page, limit, sortBy, sortOrder, liveTick]);

  useEffect(() => {
    // getActive returns ACTIVE categories each containing ONLY their ACTIVE
    // subcategories — the composite availability rule is enforced server-side.
    categoriesAPI.getActive().then(res => setCategories(Array.isArray(res.data) ? res.data : [])).catch(() => {});
  }, []);

  /*
   * Edit-mode safeguard: if a medicine's existing category/subcategory is
   * inactive, keep it visible (labelled) so saving an unrelated edit does not
   * silently erase the historical classification. New records can only pick
   * active options.
   */
  const categoriesForForm = useMemo(() => {
    const list = [...categories];
    const assignedId = formData.category_id ? Number(formData.category_id) : null;
    if (
      isEditMode &&
      assignedId &&
      !list.some((c) => String(c.category_id) === String(assignedId))
    ) {
      list.push({
        category_id: assignedId,
        name: `${formData._assignedCategoryName || `Category #${assignedId}`} (inactive — historical)`,
        sub_categories: [],
        _historical: true,
      });
    }
    return list;
  }, [categories, formData.category_id, formData._assignedCategoryName, isEditMode]);

  const fetchMedicines = () => {
    setLoading(true);
    medicinesAPI.getAll({ ...filterParams, page, limit, sortBy, sortOrder })
      .then(res => {
        const data = res.data;
        if (Array.isArray(data)) {
          setMedicines(data);
          setTotal(data.length);
          setTotalPages(Math.max(1, Math.ceil(data.length / limit)));
        } else {
          setMedicines(Array.isArray(data.medicines) ? data.medicines : []);
          setTotal(data.total ?? 0);
          setTotalPages(data.totalPages ?? 1);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  };

  /* Server-side pagination state */
  const safePage = Math.min(page, totalPages);

  // When category changes, filter subcategories
  useEffect(() => {
    if (formData.category_id) {
      const cat = categories.find(c => c.category_id == formData.category_id);
      setSubcategories(cat?.sub_categories || []);
      setFormData(prev => ({ ...prev, sub_category_id: '' }));
    } else {
      setSubcategories([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.category_id, categories]);

  /*
   * Scanner hand-off: an unregistered scanned code opens the
   * registration modal with the code pre-filled in the batch barcode.
   */
  useEffect(() => {
    if (!prefillCode) return;
    // Guests are read-only — registration is a staff action.
    if (isGuest) {
      toast.warning('This code is not registered. Sign in with a pharmacy account to register this medicine.');
      if (onConsumePrefill) onConsumePrefill();
      return;
    }
    setFormData(prev => ({
      ...initialForm,
      generic_name: prev.generic_name,
    }));
    setInitialStockBarcode(prefillCode);
    setIsEditMode(false);
    setEditId(null);
    setIsModalOpen(true);
    if (onConsumePrefill) onConsumePrefill();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillCode, isGuest]);

  /*
   * Cross-page intent: the Medicine Details view (opened from Inventory) asked
   * to edit a medicine. Fetch the fresh master record (the detail payload may
   * only carry the id) and open the very same Edit form used on this page.
   */
  useEffect(() => {
    if (!editMedicineId) return;
    if (isGuest) {
      toast.warning('Editing medicine details requires a pharmacy staff account.');
      if (onConsumeEditMedicine) onConsumeEditMedicine();
      return;
    }
    let cancelled = false;
    medicinesAPI.getById(editMedicineId)
      .then((res) => { if (!cancelled && res?.data) handleOpenEditModal(res.data); })
      .catch(() => { if (!cancelled) toast.error('Unable to load this medicine for editing.'); })
      .finally(() => { if (!cancelled && onConsumeEditMedicine) onConsumeEditMedicine(); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMedicineId, isGuest]);

  /*
   * AI autofill: suggestions are populated into the form for review.
   * The response is labelled (Gemini vs local template) and NEVER silently
   * overwrites fields the user has already filled in.
   */
  const handleAiAutofill = async () => {
    const term = formData.generic_name || formData.brand_name;
    if (!term) { toast.warning('Please enter Generic Name or Brand Name first!'); return; }
    setAiLoading(true);
    setAiNotice(null);
    try {
      const res = await aiAPI.autofill(term, formData.dosage_form);
      const data = res.data || {};
      /* Structured lists (indications[], side_effects[] …) become readable text. */
      const joinList = (list) => (Array.isArray(list) ? list.filter(Boolean).join('; ') : '');
      // Merge only into EMPTY fields — never overwrite user-entered info.
      setFormData(prev => ({
        ...prev,
        description: prev.description || data.description || '',
        indications: prev.indications || data.indication || joinList(data.indications) || '',
        contraindications: prev.contraindications || data.contraindication || joinList(data.contraindications) || '',
        side_effects: prev.side_effects || data.side_effects_summary || joinList(data.side_effects) || '',
        warnings: prev.warnings || data.interactions || joinList(data.drug_interactions) || joinList(data.warnings) || '',
        storage_conditions: prev.storage_conditions || data.storage_condition_patient || data.storage || '',
        // Pronunciation is an optional guide — AI only suggests it when
        // confidently known, and it NEVER overrides a value already entered.
        pronunciation_english: prev.pronunciation_english || data.pronunciation_english || '',
        pronunciation_amharic: prev.pronunciation_amharic || data.pronunciation_amharic || ''
      }));

      if (data.ai_available === false) {
        setAiNotice(
          (data.fallback_reason || 'AI autofill is temporarily unavailable.') +
          ' A generic safety template was used instead — please fill in the clinical details manually.'
        );
      } else if (data.source === 'GOOGLE_GEMINI') {
        /*
         * The reference dose is SHOWN for the pharmacist, but it is never
         * written into a saved field automatically — doses must be confirmed
         * against the product literature before clinical use.
         */
        const adult = data.dosage?.adult;
        const pediatric = data.dosage?.pediatric;
        const doseText = (adult || pediatric)
          ? ` Reference dose — adult: ${adult || 'n/a'}; paediatric: ${pediatric || 'n/a'}.`
          : '';
        setAiNotice(
          'AI-assisted information generated — verify before saving or clinical use.' + doseText
        );
      }
    } catch (err) {
      const msg = err.response?.status === 503
        ? 'AI autofill is temporarily unavailable. Please continue filling the form manually.'
        : err.response?.data?.error || 'AI autofill failed. You can continue manually.';
      setAiNotice(msg);
    } finally { setAiLoading(false); }
  };

  const handleOpenAddModal = () => {
    setFormData(initialForm);
    setInitialStockBarcode('');
    setIsEditMode(false);
    setEditId(null);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (med) => {
    setFormData({
      generic_name: med.generic_name || '',
      brand_name: med.brand_name || '',
      strength: med.strength || '',
      dosage_form: med.dosage_form || '',
      dispense_route: med.dispense_route || legacyRouteCode(med.route) || defaultAdministrationRouteForForm(med.dosage_form),
      drug_class: med.drug_class || '',
      base_unit: med.base_unit || '',
      manufacturer_id: med.manufacturer_id || '',
      manufacturer: med.manufacturer || '',
      country: med.country || '',
      country_code: med.country_code || getCountryCode(med.country),
      image_url: med.image_url || '',
      bottle_size_ml: med.bottle_size_ml ?? '',
      tube_capacity_g: med.tube_capacity_g ?? '',
      puff_capacity: med.puff_capacity ?? '',
      units_per_strip: med.units_per_strip ?? '',
      strips_per_inner_box: med.strips_per_inner_box ?? '',
      inner_boxes_per_outer_box: med.inner_boxes_per_outer_box ?? '',
      allow_open_package: med.allow_open_package === true || med.allow_open_package === 'true',
      packaging_verified: med.packaging_verified === true,
      route: med.route || 'Oral',
      prescription_type: med.prescription_type || '',
      category_id: med.category_id || '',
      sub_category_id: med.sub_category_id || '',
      _assignedCategoryName: med.category_name || '',
      mass: med.mass ?? '',
      mass_unit: med.mass_unit || 'mg',
      pronunciation_english: med.pronunciation_english || '',
      pronunciation_amharic: med.pronunciation_amharic || '',
      description: med.description || '',
      indications: med.indications || '',
      contraindications: med.contraindications || '',
      side_effects: med.side_effects || '',
      warnings: med.warnings || '',
      storage_conditions: med.storage_conditions || '',
    });
    setInitialStockBarcode('');
    setIsEditMode(true);
    setEditId(med.medicine_id);
    setIsModalOpen(true);
  };

  const handleOpenCompleteEditModal = async (med) => {
    const medicineId = med?.medicine_id ?? med?.id;
    if (!medicineId) {
      toast.error('Unable to identify this medicine for editing.');
      return;
    }
    try {
      const response = await medicinesAPI.getById(String(medicineId));
      if (response?.data) handleOpenEditModal(response.data);
      else toast.error('Unable to load the complete medicine record.');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Unable to load this medicine for editing.');
    }
  };

  /*
   * PERMANENT delete flow. The Details view's Delete action sets
   * deleteTarget; this runs the safe server transaction and surfaces the
   * backend's refusal (medicine has history → must deactivate instead).
   */
  /*
   * Quick activate / deactivate from the card's ⋮ menu (ADMIN only — the
   * backend enforces the same rule on the PATCH /status route).
   */
  const handleQuickStatus = async (med) => {
    const next = med.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    try {
      await medicinesAPI.changeStatus(String(med.medicine_id), next);
      toast.success(`${next === 'ACTIVE' ? 'Activated' : 'Deactivated'} ${med.generic_name}.`);
      fetchMedicines();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Unable to change medicine status.');
    }
  };

  const handleRequestDelete = (med) => {
    if (!isAdmin) {
      toast.warning('Only administrators can permanently delete medicines.');
      return;
    }
    setDeleteTarget(med);
  };

  const confirmPermanentDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await medicinesAPI.delete(String(deleteTarget.medicine_id));
      toast.success(res?.data?.message || `${deleteTarget.generic_name || 'Medicine'} permanently deleted.`);
      setDeleteTarget(null);
      setLearnMedId(null);
      fetchMedicines();
    } catch (err) {
      const serverMsg = err.response?.data?.error;
      if (err.response?.status === 409) {
        // Historical pharmacy records exist — backend refuses destruction.
        toast.error(serverMsg || 'Cannot delete: this medicine has historical records.');
      } else if (err.response?.status === 403) {
        toast.error('Administrator permission required to delete medicines.');
      } else {
        toast.error(serverMsg || 'Unable to delete medicine.');
      }
    } finally {
      setDeleting(false);
    }
  };

  const handleSubmitForm = async (e) => {
    e.preventDefault();
    if (savingMedicine) return; // duplicate-submission guard
    const shouldReceiveStock = !isEditMode && e.nativeEvent.submitter?.value === 'save-receive-stock';

    // Frontend validation mirrors backend rules.
    if (!formData.generic_name.trim() || !formData.strength.trim()) {
      toast.warning('Generic name and strength are required.');
      return;
    }
    if (!formData.category_id) {
      toast.warning('Select a category before saving this medicine.');
      return;
    }
    if (!formData.base_unit) {
      toast.warning('Select the inventory unit used to count this medicine.');
      return;
    }
    setSavingMedicine(true);
    try {
      const payload = { ...formData };
      // These fields are only UI state and must never be sent as medicine data.
      delete payload._assignedCategoryName;
      delete payload.user_id;
      delete payload.packaging_verified;
      payload.generic_name = formData.generic_name.trim();
      payload.strength = formData.strength.trim();
      payload.category_id = formData.category_id || null;
      payload.sub_category_id = formData.sub_category_id || null;
      payload.manufacturer_id = formData.manufacturer_id || null;
      payload.country_code = formData.country_code || null;
      payload.country = getCountryName(formData.country_code) || formData.country || null;
      if (isEditMode) {
        await medicinesAPI.update(String(editId), payload);
        toast.success('Drug updated successfully.');
      } else {
        const response = await medicinesAPI.create(payload);
        toast.success('Drug registered successfully.');
        if (shouldReceiveStock) {
          if (response?.data?.medicine_id && onRequestResupply) {
            onRequestResupply(response.data.medicine_id, initialStockBarcode, true);
          } else {
            toast.warning('Medicine registered. Open Inventory to receive its first stock batch.');
          }
        }
      }
      setIsModalOpen(false);
      fetchMedicines();
    } catch (err) {
      // Keep the form open with values intact; show what went wrong.
      toast.error('Unable to save drug: ' + (err.response?.data?.details || err.response?.data?.error || err.message));
    } finally {
      setSavingMedicine(false);
    }
  };

  const handleExport = () => downloadCsv({
    rows: medicines,
    columns: [
      { key: 'generic_name', label: 'Generic Name' },
      { key: 'brand_name', label: 'Brand Name' },
      { key: 'strength', label: 'Strength' },
      { key: 'dosage_form', label: 'Dosage Form' },
      { key: 'manufacturer', label: 'Manufacturer' },
      { key: 'prescription_type', label: 'Prescription Type' },
      { key: 'category_name', label: 'Category' },
      { key: 'stock_on_hand', label: 'Stock On Hand' },
      { key: 'status', label: 'Status' },
    ],
    dataset: 'medicine-list',
    notify: toast,
  });


  /* Subcategories for the FILTER row (independent from the form's list) */
  const filterSubcategories = useMemo(() => {
    if (!filters.category_id) return [];
    // Compare as STRINGS: PostgreSQL returns bigint IDs as strings ("3"),
    // the select sends string values too — strict number === string breaks.
    const cat = categories.find((c) => String(c.category_id) === String(filters.category_id));
    return cat?.sub_categories || [];
  }, [categories, filters.category_id]);

  const setFilter = (key, value) => {
    setFilters((prev) => {
      const next = { ...prev, [key]: value };
      // Category changed → chained subcategory resets (they must work together).
      if (key === 'category_id') next.sub_category_id = '';
      return next;
    });
    setPage(1);
  };

  const anyFilter = filters.category_id || filters.sub_category_id || filters.dosage_form || filters.route || filters.prescription_type || filters.status;

  return (
    <div className="drugs-page">
      {/* ── Page header stays fixed; only the table scrolls horizontally ── */}
      <div className="page-header">
        <div className="page-title-group">
          <h1>Medicines</h1>
          <p>Permanent master records for every medicine in the pharmacy</p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => (onNavigateImport ? onNavigateImport() : toast.info?.('Use the Import page in the sidebar.'))}>
            <Download size={15} />
            <span className="hide-sm">Import</span>
          </button>
          <button className="btn btn-primary" onClick={() => guard(handleOpenAddModal)}>
            <PackagePlus size={16} />
            Register medicine
          </button>
        </div>
      </div>

      <div className="drugs-toolbar">
        <div className="smart-search-input-wrap" style={{ maxWidth: '380px' }}>
          <Search size={15} />
          <input
            type="text"
            placeholder="Search by generic, brand or strength…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Search medicines"
          />
        </div>

        {/* ── VIEW TOGGLE: modern cards / compact table ── */}
        <div className="view-toggle" role="group" aria-label="View mode">
          <button
            type="button"
            className={`view-toggle__btn ${viewMode === 'cards' ? 'active' : ''}`}
            onClick={() => setViewMode('cards')}
            title="Card view"
            aria-pressed={viewMode === 'cards'}
          >
            <LayoutGrid size={15} />
          </button>
          <button
            type="button"
            className={`view-toggle__btn ${viewMode === 'table' ? 'active' : ''}`}
            onClick={() => setViewMode('table')}
            title="Table view"
            aria-pressed={viewMode === 'table'}
          >
            <ListIcon size={15} />
          </button>
        </div>
      </div>

            {/* ── STATUS PILLS (inline, always visible) ── */}
      <div className="drugs-status-pills" role="group" aria-label="Filter by status">
        <button type="button" className={`status-pill ${filters.status === '' ? 'active' : ''}`} onClick={() => setFilter('status', '')}>All</button>
        <button type="button" className={`status-pill ${filters.status === 'ACTIVE' ? 'active' : ''}`} onClick={() => setFilter('status', 'ACTIVE')}>Active</button>
        <button type="button" className={`status-pill ${filters.status === 'INACTIVE' ? 'active' : ''}`} onClick={() => setFilter('status', 'INACTIVE')}>Inactive</button>
      </div>

      {/* ── MORE FILTERS (compact popover) ── */}
      <div className="drugs-extra-filters">
        <button type="button" className="drugs-filter-btn" onClick={() => setFiltersOpen((v) => !v)} aria-label="More filters">
          <Filter size={15} />
          <span>More filters</span>
        </button>

        {filtersOpen && (
          <div className="drugs-filters-popover" onMouseDown={(e) => e.stopPropagation()}>
            <div className="drugs-filters-grid">
              <select className="form-control form-control--sm" value={filters.category_id} onChange={(e) => setFilter('category_id', e.target.value)} aria-label="Filter by category">
                <option value="">All Categories</option>
                {categories.map((c) => <option key={`filter-category-${c.category_id}`} value={c.category_id}>{c.name}</option>)}
              </select>
              <select className="form-control form-control--sm" value={filters.sub_category_id} onChange={(e) => setFilter('sub_category_id', e.target.value)} disabled={!filters.category_id} aria-label="Filter by subcategory">
                <option value="">{filters.category_id ? 'All Subcategories' : 'All Subcategories'}</option>
                {filterSubcategories.map((s) => <option key={`filter-subcategory-${s.sub_category_id}`} value={s.sub_category_id}>{s.name}</option>)}
              </select>
              <select className="form-control form-control--sm" value={filters.dosage_form} onChange={(e) => setFilter('dosage_form', e.target.value)} aria-label="Filter by dosage form">
                <option value="">All Dosage Forms</option>
                {dosageForms.map((form) => <option key={form} value={form}>{form}</option>)}
              </select>
              <select className="form-control form-control--sm" value={filters.route} onChange={(e) => setFilter('route', e.target.value)} aria-label="Filter by route">
                <option value="">All Routes</option>
                {routes.map((r) => <option key={`filter-route-${r}`} value={r}>{r}</option>)}
              </select>
              <select className="form-control form-control--sm" value={filters.prescription_type} onChange={(e) => setFilter('prescription_type', e.target.value)} aria-label="Filter by prescription type">
                <option value="">All Types</option>
                {['OTC', 'PRESCRIPTION', 'CONTROLLED'].map((t) => <option key={`filter-rx-${t}`} value={t}>{t}</option>)}
              </select>
            </div>
            <div className="drugs-filters-popover__foot">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setFilters({ category_id: '', sub_category_id: '', dosage_form: '', route: '', prescription_type: '', status: '' }); setPage(1); setFiltersOpen(false); }}>
                Clear all filters
              </button>
            </div>
          </div>
        )}
        {filtersOpen && <div className="drugs-filters-overlay" onClick={() => setFiltersOpen(false)} />}
      </div>

      {/* ── SORT CONTROLS ── */}
      <div className="drugs-sort-row">
        <span className="sort-label">Sort by:</span>
        <select
          className="form-control sort-select"
          value={sortBy}
          onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
          aria-label="Sort medicines by"
        >
          <option value="generic_name">Name (A-Z)</option>
          <option value="brand_name">Brand Name</option>
          <option value="nearest_expiry">Expiry Date</option>
          <option value="created_date">Date Added</option>
          <option value="stock_on_hand">Stock Level</option>
        </select>
        <button
          type="button"
          className="btn btn-ghost btn-sm sort-order-btn"
          onClick={() => setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')}
          title={sortOrder === 'asc' ? 'Ascending' : 'Descending'}
          aria-label={`Sort ${sortOrder === 'asc' ? 'ascending' : 'descending'}`}
        >
          {sortOrder === 'asc' ? '↑ Asc' : '↓ Desc'}
        </button>
        <span className="sort-info">{total} medicine{total === 1 ? '' : 's'} · 18 per page</span>
      </div>

      <div className="table-container">
        {loading && viewMode === 'cards' ? (
          <div className="medicine-card-grid" aria-busy="true">
            {Array.from({ length: limit > 12 ? 12 : limit }).map((_, i) => (
              <div key={`med-skeleton-${i}`} className="medicine-card medicine-card--skeleton">
                <div className="skeleton" style={{ height: 132 }} />
                <div style={{ padding: '0.9rem' }}>
                  <div className="skeleton" style={{ width: '60%', height: '0.95rem' }} />
                  <div className="skeleton" style={{ width: '45%', height: '0.7rem', marginTop: '0.5rem' }} />
                  <div className="skeleton" style={{ width: '85%', height: '0.7rem', marginTop: '0.9rem' }} />
                  <div className="skeleton" style={{ width: '50%', height: '1.4rem', marginTop: '0.9rem', borderRadius: 8 }} />
                </div>
              </div>
            ))}
          </div>
        ) : loading ? (
          <TableSkeleton rows={8} cols={[26, 18, 16, 12, 12, 12]} />
        ) : loadError ? (
          <ErrorState
            title="Unable to load medicines"
            description="Something went wrong while retrieving the medicine list."
            onRetry={fetchMedicines}
          />
        ) : medicines.length === 0 ? (
          <EmptyState
            icon={<PillIcon size={26} />}
            title={searchQuery ? 'No medicines match your search' : 'No drugs registered yet'}
            description={searchQuery ? 'Try changing your search or filters.' : 'Register your first medicine to start building the directory.'}
            actionLabel={searchQuery ? 'Clear Filters' : undefined}
            onAction={searchQuery ? () => setSearchInput('') : undefined}
          />
        ) : viewMode === 'cards' ? (
          <div className="medicine-card-grid">
            {medicines.map((med) => {
              const st = getStockStatus(med);
              const stock = parseInt(med.stock_on_hand, 10) || 0;
              const brandDiffers =
                med.brand_name &&
                med.brand_name.trim().toLowerCase() !== (med.generic_name || '').trim().toLowerCase();

              const sellBlocked = st.key === 'inactive' || st.key === 'out' || st.key === 'expired';
              return (
                <article
                  key={`medicine-${med.medicine_id}`}
                  className="medicine-card stagger-item"
                  role="button"
                  tabIndex={0}
                  aria-label={`View details for ${med.generic_name}${brandDiffers ? ` (${med.brand_name})` : ''}`}
                  onClick={() => setLearnMedId(med.medicine_id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setLearnMedId(med.medicine_id);
                    }
                  }}
                >
                  {/* ── A. IMAGE (hero area, zooms on hover) ── */}
                  <div className="medicine-card__media">
                    <MedicineImage className="medicine-card__image" src={med.image_url} alt={med.generic_name} />
                    <div className="medicine-card__scrim" aria-hidden="true" />
                    <span className={`medicine-card__badge tone-${st.tone}`} title={st.label}>
                      <span className="medicine-card__badge-icon" aria-hidden="true">{st.icon}</span>
                      {st.label}
                    </span>
                    <span className="medicine-card__hover-hint" aria-hidden="true">
                      <Eye size={13} /> View Details
                    </span>
                  </div>

                  {/* ── B. IDENTITY ── */}
                  <div className="medicine-card__body">
                    <h3 className="medicine-card__title">{med.generic_name}</h3>
                    {brandDiffers && <p className="medicine-card__brand">{med.brand_name}</p>}
                    <p className="medicine-card__meta">
                      {[med.strength, med.dosage_form, med.route].filter(Boolean).join(' • ') || '—'}
                    </p>
                    {(med.pronunciation_english || med.pronunciation_amharic) && (
                      <p className="medicine-card__pron">
                        {med.pronunciation_english && <PronunciationSpeaker text={med.pronunciation_english} language="en" label="EN" compact />}
                        {med.pronunciation_english && med.pronunciation_amharic && ' · '}
                        {med.pronunciation_amharic && (
                          <PronunciationSpeaker
                            text={med.pronunciation_amharic}
                            language="am-ET"
                            label="አማ"
                            fallbackText={med.pronunciation_english}
                            compact
                          />
                        )}
                      </p>
                    )}

                    {/* ── C/D. STOCK SUMMARY + EXPIRY ── */}
                    <div className="medicine-card__facts">
                      <div className="medicine-card__fact">
                        <dt>Stock</dt>
                        <dd>
                          {stock} unit{stock === 1 ? '' : 's'}
                        </dd>
                      </div>
                      <div className="medicine-card__fact">
                        <dt>Batches</dt>
                        <dd>{med.active_batches || 0}</dd>
                      </div>
                      <div className="medicine-card__fact">
                        <dt>Expiry</dt>
                        <dd>{med.nearest_expiry ? fmtExpiry(med.nearest_expiry) : '—'}</dd>
                      </div>
                    </div>

                    {/* ── E. ACTIONS ── */}
                    <div className="medicine-card__actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={(e) => { e.stopPropagation(); setLearnMedId(med.medicine_id); }}
                      >
                        <BookOpen size={13} /> View Details
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        title={sellBlocked ? `Selling unavailable — ${st.label.toLowerCase()}` : 'Sell in POS'}
                        disabled={sellBlocked}
                        onClick={(e) => { e.stopPropagation(); guard(() => onOpenPOS && onOpenPOS()); }}
                      >
                        <ShoppingCart size={13} /> Sell
                      </button>
                      <CardMenu
                        items={[
                          { key: 'view', label: 'View Details', icon: <Eye size={14} />, onClick: () => setLearnMedId(med.medicine_id) },
                          { key: 'sell', label: 'Sell in POS', icon: <ShoppingCart size={14} />, onClick: () => guard(() => onOpenPOS && onOpenPOS(med)) },
                          { key: 'edit', label: 'Edit Medicine', icon: <Edit size={14} />, onClick: () => guard(() => handleOpenCompleteEditModal(med)) },
                          isAdmin && {
                            key: 'status',
                            label: med.status === 'ACTIVE' ? 'Deactivate' : 'Activate',
                            icon: med.status === 'ACTIVE' ? <PowerOff size={14} /> : <Power size={14} />,
                            onClick: () => handleQuickStatus(med),
                          },
                          isAdmin && {
                            key: 'delete',
                            label: 'Delete',
                            icon: <Trash2 size={14} />,
                            danger: true,
                            onClick: () => handleRequestDelete(med),
                          },
                        ]}
                      />
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <>
            {/* Desktop / tablet table */}
            <div className="table-scroll-wrap hide-mobile-table">
              <table className="custom-table">
                <thead>
                  <tr>
                    <th>Drug Name</th><th>Strength / Form</th><th>Category</th>
                    <th>Stock</th><th>Type</th><th>Status</th><th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {medicines.map((med) => (
                    <tr key={`table-medicine-${med.medicine_id}`}>
                      <td>
                        <strong className="td-strong">{med.generic_name}</strong>
                        {med.brand_name && <small className="muted-line">{med.brand_name}</small>}
                      </td>
                      <td>{med.strength} · {med.dosage_form}</td>
                      <td><span className="badge badge-primary">{med.category_name || 'Uncategorized'}</span></td>
                      <td>
                        <span className={`badge ${parseInt(med.stock_on_hand) === 0 ? 'badge-danger' : parseInt(med.stock_on_hand) < 10 ? 'badge-warning' : 'badge-secondary'}`}>
                          {med.stock_on_hand || 0}
                        </span>
                        {(parseInt(med.expired_batches, 10) || 0) > 0 && <span className="badge badge-danger" title="Contains expired batches">× Expired</span>}
                        {(parseInt(med.expiring_soon, 10) || 0) > 0 && <span className="badge badge-warning" title="Batches expiring within 90 days">⚠ Expiring</span>}
                      </td>
                      <td><span className="badge badge-neutral">{med.prescription_type}</span></td>
                      <td>
                        <span className={`badge ${med.status === 'ACTIVE' ? 'badge-success' : 'badge-danger'}`}>{med.status}</span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button className="btn btn-secondary btn-sm" onClick={() => setLearnMedId(med.medicine_id)}>
                          <BookOpen size={13} /> View
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => guard(() => handleOpenCompleteEditModal(med))}>
                          <Edit size={13} /> Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="mobile-card-list show-mobile-table">
              {medicines.map((med) => (
                <div key={`mobile-medicine-${med.medicine_id}`} className="mobile-card stagger-item">
                  <div className="mobile-card-head">
                    <strong>{med.generic_name}{med.brand_name ? ` (${med.brand_name})` : ''}</strong>
                    <span className={`badge ${parseInt(med.stock_on_hand) === 0 ? 'badge-danger' : parseInt(med.stock_on_hand) < 10 ? 'badge-warning' : 'badge-secondary'}`}>
                      {med.stock_on_hand || 0}
                    </span>
                  </div>
                  <div className="mobile-card-meta">
                    <span>{med.strength} · {med.dosage_form}</span>
                    <span className={`badge ${parseInt(med.stock_on_hand) === 0 ? 'badge-danger' : parseInt(med.stock_on_hand) < 10 ? 'badge-warning' : 'badge-secondary'}`}>
                      {med.stock_on_hand || 0}
                    </span>
                  </div>
                  <div className="mobile-card-meta">
                    <span className="muted-line">{med.nearest_expiry ? `Exp: ${fmtExpiry(med.nearest_expiry)}` : 'No active expiry'}</span>
                    <span className={`badge ${med.status === 'ACTIVE' ? 'badge-success' : 'badge-danger'}`}>{med.status}</span>
                  </div>
                  <div className="mobile-card-meta">
                    <span className="badge badge-neutral">{med.prescription_type}</span>
                    <span className="badge badge-primary">{med.category_name || 'Uncategorized'}</span>
                  </div>
                  <div className="mobile-card-actions">
                    <button className="btn btn-secondary btn-sm" onClick={() => setLearnMedId(med.medicine_id)}>
                      <BookOpen size={13} /> View
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={() => guard(() => handleOpenCompleteEditModal(med))}>
                      <Edit size={13} /> Edit
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {/* ── SHARED PAGINATION (cards + table) ── */}
        {!loading && !loadError && medicines.length > 0 && (
          <div className="drugs-pagination-bar">
            <div className="drugs-per-page">
              <label htmlFor="drug-per-page">Per page</label>
              <select
                id="drug-per-page"
                className="form-control"
                style={{ maxWidth: 92, padding: '0.3rem 0.5rem' }}
                value={limit}
                onChange={(e) => { setLimit(Number(e.target.value)); setPage(1); }}
                aria-label="Medicines per page"
              >
                {[18, 36, 72].map((n) => <option key={`limit-${n}`} value={n}>{n} / page</option>)}
              </select>
            </div>
            <Pagination
              page={safePage}
              totalPages={totalPages}
              total={total}
              label="medicines"
              onPageChange={(p) => setPage(Math.min(Math.max(1, p), totalPages))}
            />
            <button className="btn btn-ghost" onClick={handleExport}>
              <Download size={15} /> Export CSV
            </button>
          </div>
        )}
      </div>



      {/* ── PERMANENT-DELETE CONFIRMATION (type the name to confirm) ── */}
      <MedicineDeleteModal
        medicine={deleteTarget}
        loading={deleting}
        onConfirm={confirmPermanentDelete}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
      />

      {/* ── MEDICINE DETAILS VIEW (single instance): full action set ── */}
      {learnMedId && (
        <MedicineLearnModal
          medicineId={learnMedId}
          onClose={() => setLearnMedId(null)}
          onEdit={(med) => { setLearnMedId(null); handleOpenCompleteEditModal(med); }}
          onDeleteRequest={(med) => { setLearnMedId(null); handleRequestDelete(med); }}
          onStatusChanged={() => fetchMedicines()}
          onSell={(med) => guard(() => onOpenPOS && onOpenPOS(med))}
          onResupply={(med) => {
            setLearnMedId(null);
            if (med?.medicine_id && onRequestResupply) onRequestResupply(med.medicine_id);
          }}
        />
      )}

      {/* ── ADD / EDIT MODAL ── */}
      {isModalOpen && (
        <div className="modal-overlay">
          <div className="modal-card medicine-form-modal">
            <div className="modal-header">
              <div>
                <h2>{isEditMode ? 'Edit Medicine' : 'Register Medicine'}</h2>
                {!isEditMode && <p className="form-hint">Step 1 of 2 · Save the medicine first; stock is received separately.</p>}
              </div>
              <button type="button" className="modal-close-btn" onClick={() => !savingMedicine && setIsModalOpen(false)} disabled={savingMedicine} aria-label="Close">×</button>
            </div>

            <form onSubmit={handleSubmitForm}>
              <div className="medicine-live-preview" aria-live="polite">
                <MedicineImage
                  className="medicine-live-preview__image"
                  src={formData.image_url}
                  alt={formData.brand_name || formData.generic_name || 'Medicine preview'}
                />
                <div>
                  <strong>{formData.brand_name || formData.generic_name || 'Medicine preview'}</strong>
                  <span>{[formData.generic_name, formData.strength, formData.dosage_form].filter(Boolean).join(' · ') || 'Image and medicine details preview as you type'}</span>
                </div>
              </div>
              {/* SECTION A – Basic Info */}
              <div className="drug-section">
                <h3 className="drug-section-title">Medicine identification</h3>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Generic Name (Active Ingredient) *</label>
                    <input required type="text" className="form-control" value={formData.generic_name}
                      onChange={e => setFormData({ ...formData, generic_name: e.target.value })} placeholder="e.g. Paracetamol" />
                  </div>
                  <div className="form-group">
                    <label>Brand name</label>
                    <input type="text" className="form-control" value={formData.brand_name}
                      onChange={e => setFormData({ ...formData, brand_name: e.target.value })} placeholder="e.g. Panadol" />
                  </div>
                  <div className="form-group">
                    <label>Strength / Concentration *</label>
                    <input required type="text" className="form-control" placeholder="e.g. 500 mg" value={formData.strength}
                      onChange={e => setFormData({ ...formData, strength: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Dosage Form *</label>
                    <select required className="form-control" value={formData.dosage_form}
                      disabled={isEditMode && Boolean(formData.base_unit)}
                      onChange={e => {
                        const dosageForm = e.target.value;
                        setFormData({
                          ...formData,
                          dosage_form: dosageForm,
                          base_unit: getInventoryUnit(dosageForm),
                          dispense_route: defaultAdministrationRouteForForm(dosageForm),
                          route: ADMINISTRATION_ROUTES.find((route) => route.code === defaultAdministrationRouteForForm(dosageForm))?.legacy || '',
                          units_per_strip: hasStripPackaging(dosageForm) ? String(defaultUnitsPerPackageForForm(dosageForm)) : '',
                          strips_per_inner_box: '',
                          inner_boxes_per_outer_box: '',
                          allow_open_package: false,
                          packaging_verified: false,
                          bottle_size_ml: '',
                          tube_capacity_g: '',
                          puff_capacity: '',
                        });
                      }}>
                      <option value="">Select form</option>
                      {formData.dosage_form && !DOSAGE_FORM_OPTIONS.includes(formData.dosage_form) && (
                        <option value={formData.dosage_form}>{formData.dosage_form}</option>
                      )}
                      {DOSAGE_FORM_OPTIONS.map(form => <option key={`form-${form}`} value={form}>{form}</option>)}
                    </select>
                    {isEditMode && formData.base_unit && (
                      <span className="form-hint">Dosage form is fixed after registration to protect existing stock and sales history.</span>
                    )}
                  </div>
                  <div className="form-group">
                    <label>Inventory unit *</label>
                    <select required className="form-control" value={formData.base_unit || ''}
                      disabled={isEditMode && Boolean(formData.base_unit)}
                      onChange={e => setFormData({ ...formData, base_unit: e.target.value })}>
                      <option value="">Select the unit you count in</option>
                      {formData.base_unit && !getInventoryUnitOptions(formData.dosage_form).includes(formData.base_unit) && (
                        <option value={formData.base_unit}>{formData.base_unit.toLowerCase()} (existing)</option>
                      )}
                      {BASE_UNIT_OPTIONS.filter((unit) => getInventoryUnitOptions(formData.dosage_form).includes(unit.value)).map(u => (
                        <option key={`base-unit-${u.value || 'auto'}`} value={u.value}>
                          {getInventoryUnitLabel(formData.dosage_form, u.value)}
                        </option>
                      ))}
                    </select>
                    <span className="form-hint">
                      Stock is counted in this unit (for example, capsule, bottle, or tube). It is fixed after registration.
                    </span>
                  </div>
                </div>
              </div>

              <div className="drug-section outlined">
                <h3 className="drug-section-title">Manufacturer information</h3>
                <div className="form-grid">
                  <label className="form-group">
                    Manufacturer name
                    <input
                      type="text"
                      className="form-control"
                      maxLength="150"
                      value={formData.manufacturer || ''}
                      onChange={(event) => setFormData((current) => ({
                        ...current,
                        manufacturer_id: '',
                        manufacturer: event.target.value,
                      }))}
                      placeholder="Enter manufacturer name (optional)"
                    />
                  </label>
                  <CountrySelect
                    countryCode={formData.country_code}
                    legacyCountry={formData.country}
                    label="Country of manufacture (optional)"
                    onChange={(country_code) =>
                      setFormData((current) => ({
                        ...current,
                        country_code,
                        country: getCountryName(country_code),
                      }))
                    }
                  />
                </div>
              </div>

              <div className="drug-section outlined">
                <h3 className="drug-section-title">Other medicine information</h3>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Medicine Image URL</label>
                    <input type="url" className="form-control" value={formData.image_url || ''}
                      onChange={e => setFormData({ ...formData, image_url: e.target.value })} placeholder="https://…/augmentin.jpg" />
                  </div>
                  <div className="form-group form-group--wide">
                    <label>Pronunciation (English)</label>
                    <input type="text" className="form-control" value={formData.pronunciation_english}
                      onChange={e => setFormData({ ...formData, pronunciation_english: e.target.value })}
                      placeholder="Example: Nor-ETH-is-te-rone" />
                  </div>
                  <div className="form-group form-group--wide">
                    <label>Pronunciation (Amharic)</label>
                    <input type="text" className="form-control" value={formData.pronunciation_amharic}
                      onChange={e => setFormData({ ...formData, pronunciation_amharic: e.target.value })}
                      placeholder="Example: ኖሬቲስቴሮን" />
                  </div>
                </div>
              </div>

              <div className="drug-section outlined">
                <h3 className="drug-section-title">Classification</h3>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Drug class (optional)</label>
                    <input type="text" className="form-control" value={formData.drug_class}
                      onChange={e => setFormData({ ...formData, drug_class: e.target.value })}
                      placeholder="e.g. Antibiotic" />
                  </div>
                  <div className="form-group">
                    <label>Default route of administration *</label>
                    <select required className="form-control" value={formData.dispense_route || ''}
                      onChange={e => {
                        const selectedRoute = ADMINISTRATION_ROUTES.find((route) => route.code === e.target.value);
                        setFormData({ ...formData, dispense_route: e.target.value, route: selectedRoute?.legacy || '' });
                      }}>
                      {!formData.dispense_route && <option value="">Configure this medicine's route</option>}
                      {ADMINISTRATION_ROUTES.filter((route) => {
                        const allowed = administrationRoutesForForm(formData.dosage_form);
                        return !allowed || allowed.includes(route.code);
                      }).map((route) => <option key={`route-${route.code}`} value={route.code}>{route.label}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Prescription Type *</label>
                    <select required className="form-control" value={formData.prescription_type}
                      onChange={e => setFormData({ ...formData, prescription_type: e.target.value })}>
                      <option value="">— Select classification —</option>
                      <option value="OTC">OTC (select only when confirmed)</option>
                      <option value="PRESCRIPTION">PRESCRIPTION</option>
                      <option value="CONTROLLED">CONTROLLED</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Category *</label>
                    <div className="category-picker" role="listbox" aria-label="Medicine category">
                      {isEditMode && !formData.category_id && (
                        <div className="category-picker__notice">This medicine has no category. Select one to assign it.</div>
                      )}
                      {categoriesForForm.map(c => (
                        <button type="button" key={`form-category-${c.category_id}`}
                          className={`category-tile ${String(formData.category_id) === String(c.category_id) ? 'selected' : ''}`}
                          aria-pressed={String(formData.category_id) === String(c.category_id)}
                          onClick={() => setFormData({ ...formData, category_id: String(c.category_id), sub_category_id: '' })}>
                          <span className="category-tile__mark">{c.name.charAt(0).toUpperCase()}</span>
                          <span>{c.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="form-group">
                    <label>Subcategory (Optional)</label>
                    <select className="form-control" value={formData.sub_category_id}
                      onChange={e => setFormData({ ...formData, sub_category_id: e.target.value })}
                      disabled={!formData.category_id}>
                      <option value="">— No Subcategory —</option>
                      {subcategories.map(s => <option key={`form-subcategory-${s.sub_category_id}`} value={s.sub_category_id}>{s.name}</option>)}
                    </select>
                  </div>
                </div>
              </div>

              <div className="drug-section outlined">
                <h3 className="drug-section-title">Dispensing and packaging</h3>
                <p className="form-hint">Only enter package details the POS uses. Prices are recorded per shipment.</p>
                {isEditMode && (
                  <p className="form-hint">Packaging changes apply to future dispensing. Existing batch stock and saved sales are not rewritten.</p>
                )}
                <div className="form-grid">
                  {(isLiquidDosageForm(formData.dosage_form) || isDropDosageForm(formData.dosage_form) ||
                    /^(vial|ampoule|injection)$/i.test(formData.dosage_form || '')) && (
                    <div className="form-group">
                      <label>
                        {/^(vial|ampoule|injection)$/i.test(formData.dosage_form || '')
                          ? 'Ampoule / vial volume (mL) · optional'
                          : 'Container capacity (mL)'}
                        {' · optional'}
                      </label>
                      <input type="number" min="0.1" step="0.1" className="form-control"
                        value={formData.bottle_size_ml || ''}
                        onChange={e => setFormData({ ...formData, bottle_size_ml: e.target.value })}
                        placeholder="Read the labeled container size" />
                      {isLiquidDosageForm(formData.dosage_form) && (
                        <small className="form-hint">Stock remains counted as bottles; mL is not converted into stock units.</small>
                      )}
                    </div>
                  )}
                  {isTopicalDosageForm(formData.dosage_form) && (
                    <div className="form-group">
                      <label>Tube size (g) · optional</label>
                      <input type="number" min="0.1" step="0.1" className="form-control"
                        value={formData.tube_capacity_g || ''}
                        onChange={e => setFormData({ ...formData, tube_capacity_g: e.target.value })}
                        placeholder="e.g. 15 g" />
                      <small className="form-hint">One tube is one inventory unit.</small>
                    </div>
                  )}
                  {String(formData.dosage_form || '').toLowerCase() === 'inhaler' && (
                    <div className="form-group">
                      <label>Number of doses per inhaler · optional</label>
                      <input type="number" min="1" step="1" className="form-control"
                        value={formData.puff_capacity || ''}
                        onChange={e => setFormData({ ...formData, puff_capacity: e.target.value })}
                        placeholder="Read the labeled dose count" />
                      <small className="form-hint">One inhaler is one inventory unit.</small>
                    </div>
                  )}
                  {hasStripPackaging(formData.dosage_form) && (
                    <>
                      <div className="form-group">
                        <label>{/effervescent/i.test(formData.dosage_form) ? 'Units per tube / pack' : /suppository/i.test(formData.dosage_form) ? 'Units per suppository strip' : 'Units per strip'} · optional</label>
                        <input type="number" min="2" step="1" className="form-control"
                          value={formData.units_per_strip || ''}
                          onChange={e => setFormData({ ...formData, units_per_strip: e.target.value })}
                          placeholder={/effervescent/i.test(formData.dosage_form) ? 'Default 20; confirm the labeled pack size' : /suppository/i.test(formData.dosage_form) ? 'Default 5; confirm the labeled strip size' : 'Default 10; confirm the labeled strip size'} />
                        <small className="form-hint">
                          1 {getInventoryUnitLabel(formData.dosage_form, formData.base_unit)} = 1 stock unit; 1 { /effervescent/i.test(formData.dosage_form) ? 'tube / pack' : 'strip' } = {Number(formData.units_per_strip) > 1 ? formData.units_per_strip : '—'} {getInventoryUnitPlural(formData.dosage_form, formData.base_unit)}. Confirm or customize against the product label.
                        </small>
                      </div>
                      {formData.units_per_strip && (
                        <>
                          <label className="form-group">
                            <span>Allow partial dispensing</span>
                            <span><input type="checkbox" checked={formData.allow_open_package}
                              onChange={e => setFormData({ ...formData, allow_open_package: e.target.checked })} /> Allow selling individual doses from an opened package</span>
                          </label>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>

              {/* SECTION B – Clinical Info */}
              <details className="drug-clinical-details">
                <summary>Clinical details <span>Optional · open only when needed</span></summary>
                <div className="drug-section tinted">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div>
                    <h3 className="drug-section-title" style={{ margin: 0, borderBottom: 'none', paddingBottom: 0 }}>
                      Section B — Clinical Information
                    </h3>
                    <span className="form-hint">AI suggestions are pre-filled for review — nothing is saved until you confirm.</span>
                  </div>
                  <button type="button" onClick={handleAiAutofill} disabled={aiLoading} className="btn btn-secondary btn-sm">
                    <Sparkles size={14} /> {aiLoading ? 'Generating…' : 'AI Autofill'}
                  </button>
                </div>
                {aiNotice && (
                  <div className="auth-alert auth-alert--info" role="note" style={{ marginBottom: '1rem' }}>{aiNotice}</div>
                )}
                <div className="form-grid">
                  <div className="form-group full-width">
                    <label>Description</label>
                    <textarea rows="2" className="form-control" value={formData.description}
                      onChange={e => setFormData({ ...formData, description: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Indications (What it treats)</label>
                    <input type="text" className="form-control" value={formData.indications}
                      onChange={e => setFormData({ ...formData, indications: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Contraindications</label>
                    <input type="text" className="form-control" value={formData.contraindications}
                      onChange={e => setFormData({ ...formData, contraindications: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Side Effects</label>
                    <input type="text" className="form-control" value={formData.side_effects}
                      onChange={e => setFormData({ ...formData, side_effects: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Warnings</label>
                    <input type="text" className="form-control" value={formData.warnings}
                      onChange={e => setFormData({ ...formData, warnings: e.target.value })} />
                  </div>
                  <div className="form-group full-width">
                    <label>Storage Conditions</label>
                    <input type="text" className="form-control" value={formData.storage_conditions}
                      onChange={e => setFormData({ ...formData, storage_conditions: e.target.value })} />
                  </div>
                </div>
                </div>
              </details>

              <div className="confirm-actions" style={{ marginTop: '1.5rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => !savingMedicine && setIsModalOpen(false)} disabled={savingMedicine}>
                  Cancel
                </button>
                {isEditMode ? (
                  <button type="submit" className="btn btn-primary" disabled={savingMedicine} aria-busy={savingMedicine}>
                    {savingMedicine ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
                    {savingMedicine ? 'Saving Changes…' : 'Save Changes'}
                  </button>
                ) : (
                  <>
                    <button type="submit" name="saveAction" value="save-only" className="btn btn-secondary" disabled={savingMedicine}>
                      {savingMedicine ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
                      Save Medicine Only
                    </button>
                    <button type="submit" name="saveAction" value="save-receive-stock" className="btn btn-primary" disabled={savingMedicine} aria-busy={savingMedicine}>
                      {savingMedicine ? <Loader2 size={16} className="spin" /> : <PackagePlus size={16} />}
                      {savingMedicine ? 'Saving Medicine…' : 'Save & Receive Stock →'}
                    </button>
                  </>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MEDICINE DETAILS VIEW is rendered once, above (full action set) ── */}
    </div>
  );
};
