import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleHelp, Download, Search, Save, ShieldCheck, Upload } from 'lucide-react';
import { inventoryAPI, medicinesAPI, suppliersAPI } from '../services/api';
import { useToast } from '../context/ToastContext';
import { MedicineImage } from '../components/MedicineImage';
import { MedicineSetupVerification } from '../components/MedicineSetupVerification';
import { getMedicineSetupStatus } from '../utils/medicineSetup';
import './InventoryDataQuality.css';

const hasValue = (value) => value !== null && value !== undefined && String(value).trim() !== '';
const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;
const verified = (value) => value === true || value === 'true';

const medicineIssues = (medicine) => {
  const setup = getMedicineSetupStatus(medicine);
  const issueStatus = setup.status === 'INVALID' ? 'INVALID'
    : setup.status === 'INCOMPLETE' ? 'MISSING'
      : setup.status === 'UNVERIFIED' ? 'UNVERIFIED' : 'COMPLETE';
  return setup.details.map((label) => ({
    field: label.toLowerCase().replaceAll(' ', '_'),
    label,
    status: issueStatus,
  }));
};

const batchIssues = (batch) => {
  const issues = [];
  for (const [field, label] of [
    ['batch_number', 'Batch number'], ['expiry_date', 'Expiry date'], ['supplier_id', 'Supplier'],
    ['barcode', 'Barcode'],
  ]) {
    if (!hasValue(batch[field])) issues.push({ field, label, status: 'MISSING' });
  }
  for (const field of ['buy_price', 'sell_price']) {
    if (!positive(batch[field])) issues.push({ field, label: field === 'buy_price' ? 'Purchase price' : 'Selling price', status: 'INVALID' });
  }
  if (!Number.isInteger(Number(batch.units_per_package)) || Number(batch.units_per_package) < 1) {
    issues.push({ field: 'units_per_package', label: 'Package conversion', status: 'INVALID' });
  } else if (!verified(batch.packaging_verified)) {
    issues.push({ field: 'packaging_verified', label: 'Package conversion verification', status: 'UNVERIFIED' });
  }
  if (!Number.isInteger(Number(batch.stock_quantity)) || Number(batch.stock_quantity) < 0) {
    issues.push({ field: 'stock_quantity', label: 'Remaining stock', status: 'INVALID' });
  }
  if (!positive(batch.single_doses_received)) {
    issues.push({ field: 'single_doses_received', label: 'Initial received quantity', status: 'MISSING' });
  }
  if (batch.expiry_date && new Date(batch.expiry_date) < new Date(new Date().toDateString())) {
    issues.push({ field: 'expiry_date', label: 'Batch is expired', status: 'INVALID' });
  }
  return issues;
};

const statusFor = (issues) => issues.some((item) => item.status === 'INVALID')
  ? 'INVALID'
  : issues.some((item) => item.status === 'MISSING')
    ? 'INCOMPLETE'
    : issues.some((item) => item.status === 'UNVERIFIED') ? 'UNVERIFIED' : 'COMPLETE';

const statusIcon = (status) => status === 'COMPLETE'
  ? <CheckCircle2 size={15} />
  : status === 'UNVERIFIED' ? <CircleHelp size={15} /> : <AlertTriangle size={15} />;
const PAGE_SIZE = 15;

export const InventoryDataQuality = () => {
  const { toast } = useToast();
  const [payload, setPayload] = useState({ medicines: [], batches: [] });
  const [suppliers, setSuppliers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [search, setSearch] = useState('');
  const [formFilter, setFormFilter] = useState('');
  const [fieldFilter, setFieldFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('OPEN');
  const [selected, setSelected] = useState(null);
  const [batchDraft, setBatchDraft] = useState(null);
  const [page, setPage] = useState(1);
  const [setupFile, setSetupFile] = useState(null);
  const [setupPreview, setSetupPreview] = useState(null);
  const [setupImportBusy, setSetupImportBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([inventoryAPI.getDataQuality(), suppliersAPI.getAll({ status: 'ACTIVE' })])
      .then(([audit, supplierResponse]) => {
        if (cancelled) return;
        setPayload({ medicines: audit.data?.medicines || [], batches: audit.data?.batches || [] });
        setSuppliers(Array.isArray(supplierResponse.data) ? supplierResponse.data : []);
      })
      .catch(() => { if (!cancelled) toast.error('Unable to load incomplete information.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [refreshKey]);

  const medicineRows = useMemo(() => payload.medicines.map((medicine) => {
    const issues = medicineIssues(medicine);
    return { type: 'medicine', id: medicine.medicine_id, medicine, issues, status: statusFor(issues) };
  }), [payload.medicines]);
  const batchRows = useMemo(() => payload.batches.map((batch) => {
    const issues = batchIssues(batch);
    return { type: 'batch', id: batch.batch_id, batch, issues, status: statusFor(issues) };
  }), [payload.batches]);
  const records = useMemo(() => [...medicineRows, ...batchRows].filter((row) => {
    if (statusFilter === 'OPEN' && row.status === 'COMPLETE') return false;
    if (statusFilter !== 'OPEN' && statusFilter !== 'ALL' && row.status !== statusFilter) return false;
    const medicine = row.type === 'medicine' ? row.medicine : row.batch;
    const haystack = [medicine.generic_name, medicine.brand_name, medicine.strength, medicine.batch_number].join(' ').toLowerCase();
    if (search && !haystack.includes(search.trim().toLowerCase())) return false;
    if (formFilter && String(medicine.dosage_form || '').toLowerCase() !== formFilter) return false;
    if (fieldFilter && !row.issues.some((issue) => issue.field === fieldFilter)) return false;
    return true;
  }).sort((a, b) => Number(b.status === 'INVALID') - Number(a.status === 'INVALID') || b.issues.length - a.issues.length || String(a.id).localeCompare(String(b.id))), [
    medicineRows, batchRows, statusFilter, search, formFilter, fieldFilter,
  ]);
  const pageCount = Math.max(1, Math.ceil(records.length / PAGE_SIZE));
  const pageRecords = records.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  useEffect(() => {
    setPage(1);
  }, [statusFilter, search, formFilter, fieldFilter]);

  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  useEffect(() => {
    if (!selected) return;
    const row = selected.type === 'medicine'
      ? medicineRows.find((item) => item.id === selected.id)
      : batchRows.find((item) => item.id === selected.id);
    if (!row) return;
    setBatchDraft(selected.type === 'batch' ? { ...row.batch } : null);
  }, [selected, medicineRows, batchRows]);

  const summary = {
    totalMedicines: medicineRows.length,
    completeMedicines: medicineRows.filter((row) => row.status === 'COMPLETE').length,
    incompleteMedicines: medicineRows.filter((row) => row.status !== 'COMPLETE').length,
    incompleteBatches: batchRows.filter((row) => row.status !== 'COMPLETE').length,
    critical: [...medicineRows, ...batchRows].filter((row) => row.issues.some((issue) => issue.status === 'INVALID')).length,
  };
  const progress = summary.totalMedicines ? Math.round((summary.completeMedicines / summary.totalMedicines) * 100) : 100;

  const updateBatch = (field, value) => setBatchDraft((current) => ({ ...current, [field]: value }));

  const save = async (verifyNow = false) => {
    if (!selected) return;
    setSaving(true);
    try {
      if (selected.type !== 'batch') return;
      const draft = { ...batchDraft, packaging_verified: verifyNow || verified(batchDraft.packaging_verified) };
      if (verifyNow && batchIssues(draft).some((issue) => ['MISSING', 'INVALID'].includes(issue.status))) {
        toast.warning('Complete required batch fields and correct invalid values before verification.');
        return;
      }
      await inventoryAPI.updateBatchMetadata(draft.batch_id, draft);
      toast.success(verifyNow ? 'Record saved and verified.' : 'Record saved.');
      setRefreshKey((value) => value + 1);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not save this record.');
    } finally {
      setSaving(false);
    }
  };

  const selectedMedicineRow = selected?.type === 'medicine'
    ? medicineRows.find((item) => item.id === selected.id)
    : null;
  const selectedIssues = selectedMedicineRow
    ? selectedMedicineRow.issues
    : selected?.type === 'batch' && batchDraft ? batchIssues(batchDraft) : [];

  const saveMedicineSetup = async (medicineId, data) => {
    setSaving(true);
    try {
      await medicinesAPI.update(medicineId, data);
      toast.success(data.packaging_verified ? 'Medicine setup saved and verified.' : 'Medicine setup saved.');
      setRefreshKey((value) => value + 1);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not save medicine setup.');
      throw error;
    } finally {
      setSaving(false);
    }
  };

  const downloadSetupTemplate = async () => {
    try {
      const response = await medicinesAPI.setupTemplate();
      const url = URL.createObjectURL(response.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'medicine-setup-corrections.xlsx';
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not download the medicine correction template.');
    }
  };

  const previewSetupImport = async () => {
    if (!setupFile) return;
    setSetupImportBusy(true);
    setSetupPreview(null);
    try {
      const response = await medicinesAPI.previewSetupImport(setupFile);
      setSetupPreview(response.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not validate this spreadsheet.');
    } finally {
      setSetupImportBusy(false);
    }
  };

  const applySetupImport = async () => {
    if (!setupFile || !setupPreview || setupPreview.errors?.length) return;
    setSetupImportBusy(true);
    try {
      const response = await medicinesAPI.confirmSetupImport(setupFile);
      toast.success(`${response.data.updated} existing medicine record${response.data.updated === 1 ? '' : 's'} updated.`);
      setSetupFile(null);
      setSetupPreview(null);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not apply these corrections.');
    } finally {
      setSetupImportBusy(false);
    }
  };

  return (
    <section className="inventory-quality">
      <header className="inventory-quality__header">
        <div>
          <h2>Medicine Setup &amp; Verification</h2>
          <p>Complete medicine metadata in one place. Batch review remains separate; optional medicine details are not treated as errors.</p>
        </div>
        <div className="inventory-quality__progress">
          <strong>{progress}%</strong>
          <span>medicine records complete</span>
          <div className="inventory-quality__progress-track"><i style={{ width: `${progress}%` }} /></div>
        </div>
      </header>

      <div className="inventory-quality__metrics">
        <div><span>Total medicines</span><strong>{summary.totalMedicines}</strong></div>
        <div><span>Complete medicines</span><strong>{summary.completeMedicines}</strong></div>
        <div><span>Incomplete medicines</span><strong>{summary.incompleteMedicines}</strong></div>
        <div><span>Incomplete batches</span><strong>{summary.incompleteBatches}</strong></div>
        <div className="critical"><span>Invalid / critical records</span><strong>{summary.critical}</strong></div>
      </div>

      <div className="inventory-quality__filters">
        <label className="inventory-quality__search"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search medicine or batch" /></label>
        <select value={formFilter} onChange={(event) => setFormFilter(event.target.value)} aria-label="Filter by dosage form">
          <option value="">All dosage forms</option>
          {[...new Set(payload.medicines.map((medicine) => String(medicine.dosage_form || '').toLowerCase()).filter(Boolean))].sort().map((form) => <option key={form} value={form}>{form}</option>)}
        </select>
        <select value={fieldFilter} onChange={(event) => setFieldFilter(event.target.value)} aria-label="Filter by missing field">
          <option value="">All missing fields</option>
          {[...new Set([...medicineRows, ...batchRows].flatMap((row) => row.issues.map((issue) => issue.field)))].sort().map((field) => <option key={field} value={field}>{field.replaceAll('_', ' ')}</option>)}
        </select>
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter by completion status">
          <option value="OPEN">Incomplete and unverified</option><option value="ALL">All records</option>
          <option value="INCOMPLETE">Incomplete</option><option value="INVALID">Invalid</option><option value="UNVERIFIED">Unverified</option><option value="COMPLETE">Complete</option>
        </select>
      </div>

      <section className="inventory-quality__bulk" aria-label="Bulk medicine corrections">
        <div>
          <strong>Correct many medicines at once</strong>
          <p>Download an Excel sheet of medicines needing setup. Uploading only updates the listed medicine IDs; it never creates medicines or changes stock, batches, or purchases.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={downloadSetupTemplate}><Download size={15} /> Download Excel template</button>
        <label className="inventory-quality__file">
          <Upload size={15} />
          {setupFile ? setupFile.name : 'Choose completed .xlsx'}
          <input key={refreshKey} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => {
            const file = event.target.files?.[0] || null;
            setSetupFile(file);
            setSetupPreview(null);
            event.target.value = '';
          }} />
        </label>
        <button type="button" className="btn btn-primary btn-sm" disabled={!setupFile || setupImportBusy} onClick={previewSetupImport}>
          {setupImportBusy ? 'Checking…' : 'Check spreadsheet'}
        </button>
        {setupPreview && <>
          <div className={`inventory-quality__bulk-result${setupPreview.errors?.length ? ' has-errors' : ''}`} role="status">
            <strong>{setupPreview.errors?.length ? `${setupPreview.errors.length} issue(s) to fix` : `${setupPreview.rows?.length || 0} medicine(s) ready`}</strong>
            {setupPreview.rows?.slice(0, 5).map((row) => <span key={row.medicine_id}>{row.medicine_name} · {row.changes.join(', ')}</span>)}
            {setupPreview.errors?.slice(0, 5).map((error) => <span key={`${error.row}-${error.message}`}>Row {error.row}: {error.message}</span>)}
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={setupImportBusy || Boolean(setupPreview.errors?.length) || !setupPreview.rows?.length} onClick={applySetupImport}>
            {setupImportBusy ? 'Saving…' : 'Apply corrections'}
          </button>
        </>}
      </section>

      {loading ? <div className="inventory-quality__empty">Loading records…</div> : (
        <div className="inventory-quality__layout">
          <div className="inventory-quality__list" role="list" aria-label="Records needing review">
            {pageRecords.length ? pageRecords.map((row) => {
              const medicine = row.type === 'medicine' ? row.medicine : row.batch;
              const label = `${medicine.generic_name || 'Unnamed medicine'} ${medicine.strength || ''}`.trim();
              return (
                <button type="button" className={`inventory-quality__row${selected?.type === row.type && selected.id === row.id ? ' selected' : ''}`} key={`${row.type}-${row.id}`} onClick={() => setSelected({ type: row.type, id: row.id })}>
                  {row.type === 'medicine' && <span className="inventory-quality__image"><MedicineImage src={medicine.image_url} alt="" /></span>}
                  <span className="inventory-quality__row-main"><strong>{label}</strong><small>{row.type === 'medicine' ? 'Medicine master' : `Batch ${medicine.batch_number || 'number missing'}`} · {medicine.dosage_form || 'Form missing'}</small><small>{row.issues.map((issue) => issue.label).join(', ') || 'Complete'}</small></span>
                  <span className={`inventory-quality__status ${row.status.toLowerCase()}`}>{statusIcon(row.status)}{row.type === 'medicine' ? getMedicineSetupStatus(medicine).label : row.status}</span>
                </button>
              );
            }) : <div className="inventory-quality__empty">No records match these filters.</div>}
            <div className="inventory-quality__pagination" aria-label="Incomplete information pages">
              <span>{records.length ? `${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, records.length)} of ${records.length}` : '0 records'}</span>
              <div>
                <button type="button" className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Previous</button>
                <span>Page {page} of {pageCount}</span>
                <button type="button" className="btn btn-secondary btn-sm" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}>Next</button>
              </div>
            </div>
          </div>

          <div className="inventory-quality__editor">
            {!selected ? <div className="inventory-quality__empty">Select an affected medicine or batch to review its record.</div> : selected.type === 'medicine' && selectedMedicineRow ? (
              <MedicineSetupVerification
                medicine={selectedMedicineRow.medicine}
                saving={saving}
                missingOnly
                onSave={(data) => saveMedicineSetup(selectedMedicineRow.id, data)}
              />
            ) : batchDraft ? (
              <>
                <div className="inventory-quality__editor-title"><h3>{batchDraft.generic_name} · Batch record</h3><span>{selectedIssues.length} item{selectedIssues.length === 1 ? '' : 's'} to review</span></div>
                <div className="inventory-quality__issues">{selectedIssues.map((issue) => <span key={issue.field} className={issue.status.toLowerCase()}>{issue.label}: {issue.status.toLowerCase()}</span>)}</div>
                <div className="inventory-quality__form">
                  <h4>Stock and batch information</h4>
                  <label>Batch number<input value={batchDraft.batch_number || ''} onChange={(event) => updateBatch('batch_number', event.target.value)} /></label>
                  <label>Expiry date<input type="date" value={String(batchDraft.expiry_date || '').slice(0, 10)} onChange={(event) => updateBatch('expiry_date', event.target.value)} /></label>
                  <label>Supplier<select value={batchDraft.supplier_id || ''} onChange={(event) => updateBatch('supplier_id', event.target.value)}><option value="">Select supplier</option>{suppliers.map((supplier) => <option key={supplier.supplier_id} value={supplier.supplier_id}>{supplier.name}</option>)}</select></label>
                  <label>Barcode<input value={batchDraft.barcode || ''} onChange={(event) => updateBatch('barcode', event.target.value)} /></label>
                  <label>Purchase price per base unit<input type="number" min="0.01" step="0.01" value={batchDraft.buy_price ?? ''} onChange={(event) => updateBatch('buy_price', event.target.value)} /></label>
                  <label>Selling price per base unit<input type="number" min="0.01" step="0.01" value={batchDraft.sell_price ?? ''} onChange={(event) => updateBatch('sell_price', event.target.value)} /></label>
                  <label>Received package unit<input value={batchDraft.packaging_unit || ''} readOnly /></label>
                  <label>Base units per received package<input value={batchDraft.units_per_package ?? ''} readOnly /></label>
                  <label>Remaining stock (base units)<input value={batchDraft.stock_quantity ?? ''} readOnly /></label>
                  <label>Initial received quantity (base units)<input value={batchDraft.single_doses_received ?? ''} readOnly /></label>
                  <label className="check wide"><input type="checkbox" checked={verified(batchDraft.packaging_verified)} onChange={(event) => updateBatch('packaging_verified', event.target.checked)} /> I verified this batch's package conversion and labeled capacities</label>
                </div>
                <div className="inventory-quality__actions"><button type="button" className="btn btn-secondary" disabled={saving} onClick={() => save(false)}><Save size={15} /> Save partial</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => save(true)}><ShieldCheck size={15} /> Save &amp; verify</button></div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
};