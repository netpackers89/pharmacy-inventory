import React, { useCallback, useEffect, useState } from 'react';
import { CreditCard, History, Loader2, Wallet } from 'lucide-react';
import { creditsAPI } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { socket } from '../services/socket';

const money = (value) => `ETB ${Number(value || 0).toFixed(2)}`;

const daysLeft = (date) => {
  if (!date) return null;
  const due = new Date(`${String(date).slice(0, 10)}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.ceil((due - today) / 86400000);
};

export const CreditManagement = () => {
  const { isGuest } = useAuth();
  const { toast } = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);
  const [amount, setAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().slice(0, 10));
  const [saving, setSaving] = useState(false);
  const [historyFor, setHistoryFor] = useState(null);
  const [history, setHistory] = useState([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await creditsAPI.getAll();
      setRows(Array.isArray(response.data) ? response.data : []);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Unable to load payment balances.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!socket.connected) socket.connect();
    const refresh = ({ topic } = {}) => {
      if (['credits', 'sale', 'stock', 'medicines', 'general'].includes(topic)) load();
    };
    socket.on('data_updated', refresh);
    return () => socket.off('data_updated', refresh);
  }, [load]);

  const openPayment = (row, payAll = false) => {
    setSelected(row);
    setAmount(payAll ? Number(row.balance_due).toFixed(2) : '');
    setPaymentDate(new Date().toISOString().slice(0, 10));
  };

  const submitPayment = async (event) => {
    event.preventDefault();
    if (!selected || saving) return;
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0 || value > Number(selected.balance_due)) {
      toast.warning(`Enter an amount up to ${money(selected.balance_due)}.`);
      return;
    }
    setSaving(true);
    try {
      await creditsAPI.addPayment(selected.credit_account_id, {
        amount: value,
        payment_date: paymentDate,
        payment_method: 'CASH',
      });
      toast.success('Payment recorded and balance updated.');
      setSelected(null);
      await load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Unable to record payment.');
    } finally {
      setSaving(false);
    }
  };

  const openHistory = async (row) => {
    try {
      const response = await creditsAPI.getPayments(row.credit_account_id);
      setHistory(Array.isArray(response.data) ? response.data : []);
      setHistoryFor(row);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Unable to load payment history.');
    }
  };

  return (
    <div className="page-container fade-in">
      <header className="page-header">
        <div>
          <h1>Cash &amp; Credit</h1>
          <p>Track customer sales and supplier purchases, outstanding balances, and every installment.</p>
        </div>
      </header>

      <div className="table-scroll-wrap">
        <table className="custom-table">
          <thead>
            <tr>
              <th>Type / Reference</th><th>Party</th><th>Total</th><th>Paid</th>
              <th>Remaining</th><th>Due date</th><th>Status</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan="8"><Loader2 className="spin" size={18} /> Loading balances…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan="8">No payment records yet.</td></tr>
            ) : rows.map((row) => {
              const days = daysLeft(row.due_date);
              const outstanding = Number(row.balance_due) > 0;
              return (
                <tr key={row.credit_account_id}>
                  <td>
                    <strong>{row.transaction_type === 'SALE' ? 'Sale' : 'Purchase'}</strong>
                    <small style={{ display: 'block' }}>{row.invoice_number || `#${row.sale_id || row.resupply_id}`}</small>
                  </td>
                  <td>{row.party_name || '—'}{row.phone_number ? <small style={{ display: 'block' }}>{row.phone_number}</small> : null}</td>
                  <td>{money(row.total_amount)}</td>
                  <td>{money(row.paid_amount)}</td>
                  <td><strong>{money(row.balance_due)}</strong></td>
                  <td>
                    {row.due_date ? String(row.due_date).slice(0, 10) : '—'}
                    {outstanding && days !== null && <small style={{ display: 'block' }}>{days < 0 ? `${Math.abs(days)} days overdue` : `${days} days left`}</small>}
                  </td>
                  <td><span className={`badge ${row.payment_status === 'PAID' ? 'badge-success' : row.payment_status === 'PARTIAL' ? 'badge-warning' : 'badge-danger'}`}>{row.payment_status}</span></td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => openHistory(row)}><History size={14} /> History</button>
                      {outstanding && !isGuest && (
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => openPayment(row, true)}><Wallet size={14} /> Pay Remaining</button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selected && (
        <div className="modal-overlay" style={{ zIndex: 1100 }}>
          <form className="modal-card" style={{ maxWidth: 480 }} onSubmit={submitPayment}>
            <div className="modal-header">
              <div><h2><CreditCard size={18} /> Record installment</h2><p>Outstanding: {money(selected.balance_due)}</p></div>
              <button type="button" className="modal-close-btn" onClick={() => !saving && setSelected(null)} aria-label="Close">×</button>
            </div>
            <label className="form-group">
              Payment amount (ETB)
              <input required autoFocus type="number" min="0.01" max={selected.balance_due} step="0.01" className="form-control" value={amount} onChange={(event) => setAmount(event.target.value)} />
            </label>
            <label className="form-group">
              Payment date
              <input required type="date" className="form-control" value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} />
            </label>
            <div className="confirm-actions">
              <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => setSelected(null)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save payment'}</button>
            </div>
          </form>
        </div>
      )}

      {historyFor && (
        <div className="modal-overlay" style={{ zIndex: 1100 }}>
          <div className="modal-card" style={{ maxWidth: 620 }}>
            <div className="modal-header">
              <div><h2>Payment history</h2><p>{historyFor.party_name || historyFor.description}</p></div>
              <button type="button" className="modal-close-btn" onClick={() => setHistoryFor(null)} aria-label="Close">×</button>
            </div>
            {history.length ? history.map((payment) => (
              <div key={payment.credit_payment_id} className="summary-row">
                <span>{String(payment.payment_date).slice(0, 16)} · {payment.payment_method}</span>
                <strong>{money(payment.amount)}</strong>
              </div>
            )) : <p>No installment payments have been recorded.</p>}
          </div>
        </div>
      )}
    </div>
  );
};
