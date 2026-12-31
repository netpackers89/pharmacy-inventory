import React, { useState, useEffect } from 'react';
import { FileText } from 'lucide-react';
import { supplierInvoicesAPI, suppliersAPI } from '../services/api';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import { SupplierInvoicePayModal } from '../components/SupplierInvoicePayModal';

export const SupplierAccount = ({ onNavigate }) => {
  const { toast } = useToast();
  const { user } = useAuth();
  const [supplierId, setSupplierId] = useState('');
  const [suppliers, setSuppliers] = useState([]);
  const [account, setAccount] = useState(null);
  const [loading, setLoading] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [payModalOpen, setPayModalOpen] = useState(false);

  useEffect(() => {
    suppliersAPI.getAll({ status: 'ACTIVE' })
      .then(res => setSuppliers(Array.isArray(res.data) ? res.data : []))
      .catch(() => toast.error('Unable to load suppliers.'));
  }, [toast]);

  const loadAccount = async () => {
    if (!supplierId) return;
    setLoading(true);
    try {
      const res = await supplierInvoicesAPI.getSupplierAccount(supplierId);
      setAccount(res.data);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Unable to load supplier account.');
    } finally {
      setLoading(false);
    }
  };

  const handlePayInvoice = (invoice) => {
    setSelectedInvoice(invoice);
    setPayModalOpen(true);
  };

  return (
    <div className="inventory-page">
      <div className="page-header">
        <div className="page-title-group">
          <h1>Supplier Account</h1>
          <p>Track supplier invoices, payments, and outstanding balances by FS number.</p>
        </div>
        <button
          className="btn btn-secondary"
          onClick={() => onNavigate && onNavigate('suppliers')}
        >
          ← Back to Suppliers
        </button>
      </div>

      <div className="form-grid" style={{ maxWidth: 700, margin: '0 auto 2rem' }}>
        <label className="form-group">
          Select Supplier
          <select className="form-control" value={supplierId} onChange={e => setSupplierId(e.target.value)}>
            <option value="">— Choose a supplier —</option>
            {suppliers.map(s => (
              <option key={s.supplier_id} value={s.supplier_id}>{s.name}</option>
            ))}
          </select>
        </label>
        <button
          className="btn btn-primary"
          disabled={!supplierId || loading}
          onClick={loadAccount}
        >
          {loading ? 'Loading…' : 'View Account'}
        </button>
      </div>

      {account && (
        <>
          <div className="summary-cards" style={{ display: 'flex', gap: '1rem', marginBottom: '2rem', flexWrap: 'wrap' }}>
            <div className="stat-card">
              <div className="stat-label">Total Purchases</div>
              <div className="stat-value">ETB {Number(account.summary.total_purchases || 0).toFixed(2)}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Total Paid</div>
              <div className="stat-value">ETB {Number(account.summary.total_paid || 0).toFixed(2)}</div>
            </div>
            <div className="stat-card" style={{ borderTop: '4px solid var(--warning)' }}>
              <div className="stat-label">Outstanding Balance</div>
              <div className="stat-value" style={{ color: 'var(--warning)', fontWeight: 700 }}>
                ETB {Number(account.summary.outstanding_balance || 0).toFixed(2)}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Invoices</div>
              <div className="stat-value">{account.summary.invoice_count}</div>
            </div>
          </div>

          <h3 style={{ marginBottom: '1rem' }}>Invoices for {account.invoices.length > 0 ? account.invoices[0]?.supplier_name || 'this supplier' : 'this supplier'}</h3>

          {account.invoices.length === 0 && (
            <div className="empty-state fade-in" style={{ minHeight: '40vh' }}>
              <div className="empty-state__icon"><FileText size={32} /></div>
              <div className="empty-state__title">No invoices found</div>
              <div className="empty-state__desc">Receive stock under an FS number to create supplier invoices.</div>
            </div>
          )}

          <table className="data-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>FS / Invoice No.</th>
                <th>Total</th>
                <th>Paid</th>
                <th>Balance</th>
                <th>Status</th>
                <th>Receipts</th>
                <th>Date</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {account.invoices.map(inv => (
                <React.Fragment key={inv.invoice_id}>
                  <tr>
                    <td><strong>{inv.fs_number}</strong></td>
                    <td>ETB {Number(inv.total_amount || 0).toFixed(2)}</td>
                    <td>ETB {Number(inv.paid_amount || 0).toFixed(2)}</td>
                    <td>
                      <span style={{ color: inv.balance_due > 0 ? 'var(--warning)' : 'var(--success)', fontWeight: 700 }}>
                        ETB {Number(inv.balance_due || 0).toFixed(2)}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${inv.payment_status === 'PAID' ? 'badge-success' : inv.payment_status === 'PARTIAL' ? 'badge-warning' : 'badge-danger'}`}>
                        {inv.payment_status}
                      </span>
                    </td>
                    <td>{inv.receipt_count}</td>
                    <td>{new Date(inv.created_at).toLocaleDateString()}</td>
                    <td>
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => onNavigate && onNavigate(`invoice-${inv.invoice_id}`)}
                          title="View invoice details"
                        >
                          View
                        </button>
                        {inv.balance_due > 0 && (
                          <button
                            className="btn btn-primary btn-sm"
                            onClick={() => handlePayInvoice(inv)}
                            title="Record payment"
                          >
                            Pay
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  <tr>
                    <td colSpan="8">
                      <details>
                        <summary>Receipt medicines and payment history</summary>
                        <div style={{ display: 'grid', gap: '0.75rem', padding: '0.75rem 0' }}>
                          <section>
                            <strong>Medicines received</strong>
                            {inv.receipts?.length ? (
                              <ul>
                                {inv.receipts.map((receipt) => (
                                  <li key={receipt.batch_id}>
                                    {receipt.brand_name || receipt.generic_name} · Batch {receipt.batch_number}
                                    {' · '}{receipt.quantity ?? '—'} received
                                    {' · '}ETB {Number(receipt.total_price || 0).toFixed(2)}
                                  </li>
                                ))}
                              </ul>
                            ) : <p>No stock receipts recorded.</p>}
                          </section>
                          <section>
                            <strong>Payments</strong>
                            {inv.payments?.length ? (
                              <ul>
                                {inv.payments.map((payment) => (
                                  <li key={payment.payment_id}>
                                    {String(payment.payment_date).slice(0, 10)} · {payment.payment_method}
                                    {' · '}ETB {Number(payment.amount).toFixed(2)}
                                    {payment.notes ? ` · ${payment.notes}` : ''}
                                  </li>
                                ))}
                              </ul>
                            ) : <p>No payments recorded.</p>}
                          </section>
                        </div>
                      </details>
                    </td>
                  </tr>
                </React.Fragment>
              ))}
            </tbody>
          </table>

          {selectedInvoice && (
            <SupplierInvoicePayModal
              invoice={selectedInvoice}
              onClose={() => { setPayModalOpen(false); setSelectedInvoice(null); loadAccount(); }}
              onPaymentRecorded={loadAccount}
            />
          )}
        </>
      )}
    </div>
  );
};