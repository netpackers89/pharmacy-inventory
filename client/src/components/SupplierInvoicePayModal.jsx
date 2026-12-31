import React, { useState } from 'react';
import { supplierInvoicesAPI } from '../services/api';
import { useToast } from '../context/ToastContext';

export const SupplierInvoicePayModal = ({ invoice, onClose, onPaymentRecorded }) => {
  const { toast } = useToast();
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('CASH');
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const maxPayable = Number(invoice.balance_due || 0);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const amt = Number(amount);
    if (!amt || amt <= 0 || amt > maxPayable) {
      toast.warning(`Enter a payment amount between 0.01 and ETB ${maxPayable.toFixed(2)}.`);
      return;
    }
    setSaving(true);
    try {
      await supplierInvoicesAPI.addPayment(invoice.invoice_id, {
        amount: amt,
        payment_method: paymentMethod,
        payment_date: paymentDate,
        notes: notes.trim() || undefined,
      });
      toast.success(`Payment of ETB ${amt.toFixed(2)} recorded.`);
      onPaymentRecorded?.();
      onClose();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Unable to record payment.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 500, width: '90vw' }}>
        <div className="modal-header">
          <div>
            <span className="resupply-kicker">Record Payment</span>
            <h2>Pay Invoice {invoice.fs_number}</h2>
            <p className="form-hint">Supplier: {invoice.supplier_name}</p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">×</button>
        </div>
        <form onSubmit={handleSubmit} className="form-grid" style={{ padding: '1rem 1.5rem' }}>
          <label className="form-group">
            Invoice Total (ETB)
            <div className="packaging-total">ETB {Number(invoice.total_amount || 0).toFixed(2)}</div>
          </label>
          <label className="form-group">
            Already Paid (ETB)
            <div className="packaging-total">ETB {Number(invoice.paid_amount || 0).toFixed(2)}</div>
          </label>
          <label className="form-group">
            Outstanding Balance (ETB)
            <div className="packaging-total" style={{ color: 'var(--warning)', fontWeight: 700 }}>
              ETB {maxPayable.toFixed(2)}
            </div>
          </label>
          <label className="form-group">
            Amount to Pay (ETB)
            <input
              type="number"
              min="0.01"
              step="0.01"
              max={maxPayable}
              className="form-control"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={`0.01 – ${maxPayable.toFixed(2)}`}
              required
            />
          </label>
          <label className="form-group">
            Payment Method
            <select className="form-control" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
              <option value="CASH">Cash</option>
              <option value="CARD">Card</option>
              <option value="TRANSFER">Bank Transfer</option>
              <option value="OTHER">Other</option>
            </select>
          </label>
          <label className="form-group">
            Payment Date
            <input type="date" className="form-control" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} required />
          </label>
          <label className="form-group">
            Notes (optional)
            <textarea className="form-control" rows="2" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Partial payment by check" />
          </label>
          <div className="confirm-actions" style={{ marginTop: '1rem' }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={saving || !amount || Number(amount) <= 0 || Number(amount) > maxPayable}>
              {saving ? 'Recording payment…' : 'Record Payment'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};