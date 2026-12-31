const db = require('../config/db');
const { isCurrencyAmount } = require('../utils/finance');
const { normalizeIsoDate } = require('../utils/date');

/*
 * SUPPLIER INVOICES — FS Number based shared financial record.
 *
 * Two-level structure:
 *   Supplier Invoice  = financial record (one per supplier + FS number)
 *   Stock Receipts    = batches linked to that invoice (many per invoice)
 *
 * Rules enforced:
 *   • One supplier + one FS number = exactly one invoice (UNIQUE constraint).
 *   • Multiple medicines / batches can be received under one FS number.
 *   • Receiving stock increases the invoice total; payments decrease balance.
 *   • Recording a payment never changes stock.
 *   • Receiving stock never automatically marks an invoice as paid.
 */

function normalizeFsNumber(v) {
  return String(v || '').trim().toUpperCase();
}

function paymentStatusFrom(total, paid) {
  const balance = Number((total - paid).toFixed(2));
  if (balance <= 0) return 'PAID';
  if (paid > 0) return 'PARTIAL';
  return 'UNPAID';
}

/**
 * POST /api/suppliers/invoices
 * Create a new supplier invoice (FS number) or link stock to an existing one.
 * Body: supplier_id, fs_number, medicine_id, batch_number, expiry_date,
 *   quantity, units_per_package, buy_price, sell_price,
 *   payment_type ('FULL_CASH'|'CREDIT'|'PARTIAL'|'UNPAID'), paid_amount,
 *   due_date, received_date, packaging_unit, bottle_size_ml, etc.
 * Behavior:
 *   • If fs_number exists for this supplier → add stock to existing invoice.
 *   • If new → create invoice first, then add stock.
 *   • Invoice total increases by this receipt's purchase total.
 *   • Batch gets invoice_id foreign key.
 */
exports.createOrLinkInvoice = async (req, res) => {
  const client = await db.getClient();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const {
      supplier_id, fs_number, medicine_id, batch_number, manufacture_date,
      expiry_date, quantity, user_id, barcode, qr_code, abc_category, ven_category,
      bottle_size_ml, packaging_unit = 'SINGLE_DOSE', units_per_package,
      packaging_verified = false, buy_price, sell_price,
      payment_type = 'FULL_CASH', payment_method = 'CASH', payment_date,
      invoice_mode = 'new',
      paid_amount, due_date, received_date,
      bonus_quantity = 0, minimum_stock = 0, shelf_location,
    } = req.body;
    const current_user_id = req.user && req.user.user_id;
    if (!current_user_id) {
      throw Object.assign(new Error('Authenticated staff account required'), { status: 401 });
    }
    const supplierId = Number(supplier_id);
    const fs = normalizeFsNumber(fs_number);
    const invoiceMode = String(invoice_mode).trim().toLowerCase();
    if (!['new', 'existing'].includes(invoiceMode)) {
      throw Object.assign(new Error('Select whether to create or link an invoice.'), { status: 400 });
    }
    if (!fs) {
      throw Object.assign(new Error('FS / Invoice number is required.'), { status: 400 });
    }
    const medicineId = Number(medicine_id);
    const unitsReceived = Number(quantity);
    const dosesPerUnit = Number(units_per_package);
    const batchNumber = String(batch_number || '').trim();
    const expiryDate = normalizeIsoDate(expiry_date);
    const dueDate = due_date ? normalizeIsoDate(due_date) : null;
    const paymentDateInput = payment_date;
    const paymentDate = paymentDateInput
      ? normalizeIsoDate(paymentDateInput)
      : new Date().toISOString().slice(0, 10);
    if (!paymentDate) {
      throw Object.assign(new Error('Invalid payment date. Use YYYY-MM-DD.'), { status: 400 });
    }
    const receivedDate = received_date || new Date().toISOString().slice(0, 10);
    if (!Number.isInteger(supplierId) || supplierId < 1) {
      throw Object.assign(new Error('Select a valid supplier.'), { status: 400 });
    }
    if (!Number.isInteger(medicineId) || medicineId < 1) {
      throw Object.assign(new Error('Select a valid medicine.'), { status: 400 });
    }
    if (!Number.isInteger(unitsReceived) || unitsReceived <= 0) {
      throw Object.assign(new Error('Units received must be a positive whole number.'), { status: 400 });
    }
    if (!batchNumber) throw Object.assign(new Error('Batch number is required.'), { status: 400 });
    if (!Number.isInteger(dosesPerUnit) || dosesPerUnit < 1) {
      throw Object.assign(new Error('Doses per package must be at least 1.'), { status: 400 });
    }
    if (!expiryDate) throw Object.assign(new Error('Invalid expiry date. Use YYYY-MM-DD.'), { status: 400 });
    if (expiryDate < new Date().toISOString().slice(0, 10)) {
      throw Object.assign(new Error('Expired stock cannot be received.'), { status: 400 });
    }
    const buyPerUnit = Number(buy_price);
    const sellPerUnit = Number(sell_price);
    if (!isCurrencyAmount(buyPerUnit) || buyPerUnit <= 0) {
      throw Object.assign(new Error('Valid purchase price required.'), { status: 400 });
    }
    if (!isCurrencyAmount(sellPerUnit) || sellPerUnit <= 0) {
      throw Object.assign(new Error('Valid selling price required.'), { status: 400 });
    }
    const paymentTypeAliases = {
      PAID: 'FULL_CASH',
      CASH: 'FULL_CASH',
      CREDIT: 'UNPAID',
    };
    const submittedPaymentType = String(payment_type).trim().toUpperCase();
    const selectedPaymentType = paymentTypeAliases[submittedPaymentType] || submittedPaymentType;
    if (!['FULL_CASH', 'PARTIAL', 'UNPAID'].includes(selectedPaymentType)) {
      throw Object.assign(new Error('Invalid payment type.'), { status: 400 });
    }
    const selectedPaymentMethod = String(payment_method).trim().toUpperCase();
    if (!['CASH', 'CARD', 'TRANSFER', 'OTHER'].includes(selectedPaymentMethod)) {
      throw Object.assign(new Error('Invalid payment method.'), { status: 400 });
    }
    const purchaseTotal = Number((unitsReceived * buyPerUnit).toFixed(2));
    const paymentType = selectedPaymentType === 'FULL_CASH' ? 'FULL_CASH' : 'CREDIT';
    let paidAmount = selectedPaymentType === 'FULL_CASH' ? purchaseTotal : Number(paid_amount || 0);
    if (!isCurrencyAmount(paidAmount) || paidAmount < 0 || paidAmount > purchaseTotal) {
      throw Object.assign(new Error('Paid amount must be between 0 and purchase total.'), { status: 400 });
    }
    if (selectedPaymentType === 'PARTIAL' && (paidAmount <= 0 || paidAmount >= purchaseTotal)) {
      throw Object.assign(new Error('Partial payment must be > 0 and < purchase total.'), { status: 400 });
    }
    if (selectedPaymentType === 'UNPAID' && paidAmount !== 0) {
      throw Object.assign(new Error('Paid amount must be 0 for unpaid purchases.'), { status: 400 });
    }
    const roundedPaid = Number(paidAmount.toFixed(2));
    const balanceDue = Number((purchaseTotal - roundedPaid).toFixed(2));
    if (due_date && !dueDate) {
      throw Object.assign(new Error('Invalid due date. Use YYYY-MM-DD.'), { status: 400 });
    }
    const supplierRes = await client.query(
      'SELECT name FROM suppliers WHERE supplier_id = $1 AND status = $2',
      [supplierId, 'ACTIVE']
    );
    if (!supplierRes.rows.length) {
      throw Object.assign(new Error('Supplier not found or inactive.'), { status: 400 });
    }
    const medRes = await client.query(
      'SELECT medicine_id, generic_name FROM medicines WHERE medicine_id = $1',
      [medicineId]
    );
    if (!medRes.rows.length) throw Object.assign(new Error('Medicine not found.'), { status: 404 });
    const createdInvoice = await client.query(`
      INSERT INTO supplier_invoices (supplier_id, fs_number)
      VALUES ($1, $2)
      ON CONFLICT (supplier_id, fs_number) DO NOTHING
      RETURNING *
    `, [supplierId, fs]);
    const existingInvoice = createdInvoice.rows.length === 0;
    if (invoiceMode === 'existing' && !existingInvoice) {
      throw Object.assign(new Error('That FS number is not an existing invoice for this supplier. Select a listed invoice or create a new one.'), { status: 404 });
    }
    let invoice = createdInvoice.rows[0];
    if (existingInvoice) {
      const locked = await client.query(
        'SELECT * FROM supplier_invoices WHERE supplier_id = $1 AND fs_number = $2 FOR UPDATE',
        [supplierId, fs]
      );
      if (!locked.rows.length) throw new Error('Unable to load supplier invoice after creating or matching it.');
      invoice = locked.rows[0];
    }
    const newTotal = Number((Number(invoice.total_amount) + purchaseTotal).toFixed(2));
    const newPaid = Number((Number(invoice.paid_amount) + roundedPaid).toFixed(2));
    const newBalance = Number((newTotal - newPaid).toFixed(2));
    const invoicePaymentStatus = paymentStatusFrom(newTotal, newPaid);
    const updatedInvoice = await client.query(`
      UPDATE supplier_invoices
      SET total_amount = $1, paid_amount = $2, balance_due = $3,
          payment_status = $4, due_date = COALESCE($5, due_date),
          updated_at = CURRENT_TIMESTAMP
      WHERE invoice_id = $6
      RETURNING *
    `, [newTotal, newPaid, newBalance, invoicePaymentStatus, dueDate, invoice.invoice_id]);
    invoice = updatedInvoice.rows[0];
    const buyPriceStored = purchaseTotal / (unitsReceived * dosesPerUnit);
    const sellPriceStored = sellPerUnit / dosesPerUnit;
    const totalSingleDoses = unitsReceived * dosesPerUnit + Number(bonus_quantity);
    const batchRes = await client.query(`
      INSERT INTO batches (
        medicine_id, supplier_id, batch_number, manufacture_date, expiry_date,
        buy_price, sell_price, stock_quantity, barcode, qr_code, abc_category, ven_category,
        packaging_unit, units_per_package, single_doses_received, bottle_size_ml,
        packaging_verified, minimum_stock, shelf_location, invoice_id
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      RETURNING batch_id
    `, [
      medicineId, supplierId, batchNumber, manufacture_date || null, expiryDate,
      buyPriceStored, sellPriceStored, totalSingleDoses, barcode || null, qr_code || null,
      abc_category || null, ven_category || null,
      String(packaging_unit).toUpperCase(), dosesPerUnit, totalSingleDoses,
      bottle_size_ml === '' || bottle_size_ml === null ? null : Number(bottle_size_ml),
      packaging_verified === true || packaging_verified === 'true',
      Number(minimum_stock) || 0, String(shelf_location || '').trim() || null,
      invoice.invoice_id
    ]);
    const batch_id = batchRes.rows[0].batch_id;
    const resupplyRes = await client.query(`
      INSERT INTO resupplies (supplier_id, user_id, invoice_number, resupply_date, total_amount, status)
      VALUES ($1, $2, $3, $4, $5, 'COMPLETED')
      RETURNING resupply_id
    `, [supplierId, current_user_id, fs || batchNumber, receivedDate, purchaseTotal]);
    const resupplyId = resupplyRes.rows[0].resupply_id;
    await client.query(`
      INSERT INTO resupply_items (resupply_id, batch_id, quantity, free_quantity, buy_price, total_price)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [resupplyId, batch_id, unitsReceived, Number(bonus_quantity) || 0, buyPerUnit, purchaseTotal]);
    const creditRes = await client.query(`
      INSERT INTO credit_accounts (
        transaction_type, resupply_id, total_amount, paid_amount, balance_due,
        payment_status, payment_method, party_name, phone_number, due_date, created_by
      )
      VALUES ('PURCHASE', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING credit_account_id
    `, [
      resupplyId, purchaseTotal, roundedPaid, balanceDue,
      balanceDue === 0 ? 'PAID' : roundedPaid > 0 ? 'PARTIAL' : 'UNPAID',
      paymentType === 'FULL_CASH' ? 'FULL_CASH' : 'CREDIT', supplierRes.rows[0].name, null,
      balanceDue > 0 ? dueDate : null, current_user_id
    ]);
    if (roundedPaid > 0) {
      const legacyPayment = await client.query(`
        INSERT INTO credit_payments (credit_account_id, amount, payment_method, recorded_by, notes)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING credit_payment_id
      `, [
        creditRes.rows[0].credit_account_id, roundedPaid, selectedPaymentMethod, current_user_id,
        paymentType === 'FULL_CASH' ? 'Paid in full at stock receipt' : 'Initial partial payment at supplier credit receipt'
      ]);
      const invoicePayment = await client.query(`
        INSERT INTO supplier_invoice_payments
          (invoice_id, amount, payment_date, payment_method, notes, recorded_by, receipt_batch_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING payment_id
      `, [
        invoice.invoice_id, roundedPaid, paymentDate, selectedPaymentMethod,
        paymentType === 'FULL_CASH' ? 'Paid in full at stock receipt' : 'Initial partial payment at stock receipt',
        current_user_id, batch_id,
      ]);
      await client.query(`
        UPDATE credit_payments
        SET supplier_invoice_payment_id = $1
        WHERE credit_payment_id = $2
      `, [invoicePayment.rows[0].payment_id, legacyPayment.rows[0].credit_payment_id]);
    }
    await client.query(`
      INSERT INTO stock_movements (medicine_id, batch_id, user_id, movement_type, quantity, previous_stock, new_stock, reference_type, notes)
      VALUES ($1, $2, $3, 'RESUPPLY', $4, 0, $5, 'RESUPPLY', $6)
    `, [medicineId, batch_id, current_user_id, totalSingleDoses, totalSingleDoses,
      `Received ${unitsReceived} × ${dosesPerUnit} = ${totalSingleDoses} doses under FS ${fs}`]);
    await client.query(`
      INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, ip_address, user_agent, status)
      VALUES ($1, 'SUPPLIER_INVOICE_RECEIVED', 'FINANCE', 'supplier_invoices', $2, 'supplier_invoice', $2, $3, $4::jsonb, $5, $6, 'SUCCESS')
    `, [
      current_user_id, invoice.invoice_id,
      `Stock received under FS ${fs} for supplier "${supplierRes.rows[0].name}"`,
      JSON.stringify({
        invoice_id: invoice.invoice_id, fs_number: fs, purchase_total: purchaseTotal,
        paid_amount: roundedPaid, balance_due: balanceDue, payment_status: invoicePaymentStatus,
        batch_id, medicine_id: medicineId, supplier_id: supplierId
      }),
      req.ipAddress || null, req.userAgent || null,
    ]);
    await client.query('COMMIT');
    transactionOpen = false;
    try { require('../socket').getIO().emit('data_updated', { topic: 'supplier_invoices' }); } catch (_) {}
    res.status(201).json({
      message: existingInvoice ? 'Stock added to existing invoice.' : 'New invoice created.',
      invoice_id: invoice.invoice_id,
      fs_number: invoice.fs_number,
      batch_id,
      resupply_id: resupplyId,
      payment_status: invoice.payment_status,
      balance_due: invoice.balance_due,
      invoice_total: invoice.total_amount,
      invoice_paid: invoice.paid_amount,
      invoice_balance: invoice.balance_due,
    });
  } catch (err) {
    if (transactionOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('[SUPPLIER_INVOICES] create/link:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to record supplier invoice.' });
  } finally {
    client.release();
  }
};

/**
 * POST /api/suppliers/invoices/:id/payments
 * Record a payment against an existing outstanding invoice (no stock change).
 */
exports.addPaymentToInvoice = async (req, res) => {
  const client = await db.getClient();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const { id } = req.params;
    const { amount, payment_method = 'CASH', payment_date, notes } = req.body;
    const current_user_id = req.user && req.user.user_id;
    if (!current_user_id) {
      throw Object.assign(new Error('Authenticated staff account required'), { status: 401 });
    }
    const amt = Number(amount);
    if (!isCurrencyAmount(amt) || amt <= 0) {
      throw Object.assign(new Error('Payment amount must be greater than zero.'), { status: 400 });
    }
    const paymentDate = payment_date
      ? normalizeIsoDate(payment_date)
      : new Date().toISOString().slice(0, 10);
    if (!paymentDate) {
      throw Object.assign(new Error('Invalid payment date. Use YYYY-MM-DD.'), { status: 400 });
    }
    const paymentMethod = String(payment_method).trim().toUpperCase();
    if (!['CASH', 'CARD', 'TRANSFER', 'OTHER'].includes(paymentMethod)) {
      throw Object.assign(new Error('Invalid payment method.'), { status: 400 });
    }
    const invoiceRes = await client.query(
      'SELECT * FROM supplier_invoices WHERE invoice_id = $1 FOR UPDATE',
      [id]
    );
    if (!invoiceRes.rows.length) {
      throw Object.assign(new Error('Invoice not found.'), { status: 404 });
    }
    const inv = invoiceRes.rows[0];
    if (inv.payment_status === 'PAID') {
      throw Object.assign(new Error('This invoice is already fully paid.'), { status: 400 });
    }
    if (amt > Number(inv.balance_due)) {
      throw Object.assign(new Error(`Payment exceeds remaining balance of ETB ${Number(inv.balance_due).toFixed(2)}.`), { status: 400 });
    }
    const newPaid = Number((Number(inv.paid_amount) + amt).toFixed(2));
    const newBalance = Number((Number(inv.total_amount) - newPaid).toFixed(2));
    const newStatus = paymentStatusFrom(Number(inv.total_amount), newPaid);
    await client.query(`
      UPDATE supplier_invoices
      SET paid_amount = $1, balance_due = $2, payment_status = $3, updated_at = CURRENT_TIMESTAMP
      WHERE invoice_id = $4
    `, [newPaid, newBalance, newStatus, id]);
    const invoicePayment = await client.query(`
      INSERT INTO supplier_invoice_payments
        (invoice_id, amount, payment_date, payment_method, notes, recorded_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING payment_id
    `, [id, amt, paymentDate, paymentMethod, notes || null, current_user_id]);
    const creditAccounts = await client.query(`
      SELECT ca.*
      FROM credit_accounts ca
      WHERE ca.transaction_type = 'PURCHASE'
        AND ca.balance_due > 0
        AND ca.credit_account_id IN (
          SELECT DISTINCT ca2.credit_account_id
          FROM credit_accounts ca2
          JOIN resupply_items ri ON ri.resupply_id = ca2.resupply_id
          JOIN batches b ON b.batch_id = ri.batch_id
          WHERE b.invoice_id = $1
        )
      ORDER BY ca.created_at, ca.credit_account_id
      FOR UPDATE
    `, [id]);
    let unallocatedPayment = amt;
    for (const account of creditAccounts.rows) {
      if (unallocatedPayment <= 0) break;
      const allocation = Number(Math.min(unallocatedPayment, Number(account.balance_due)).toFixed(2));
      if (allocation <= 0) continue;
      const accountPaid = Number((Number(account.paid_amount) + allocation).toFixed(2));
      const accountBalance = Number((Number(account.total_amount) - accountPaid).toFixed(2));
      await client.query(`
        UPDATE credit_accounts
        SET paid_amount = $1, balance_due = $2,
            payment_status = $3, updated_at = CURRENT_TIMESTAMP
        WHERE credit_account_id = $4
      `, [accountPaid, accountBalance, paymentStatusFrom(Number(account.total_amount), accountPaid), account.credit_account_id]);
      await client.query(`
        INSERT INTO credit_payments
          (credit_account_id, amount, payment_date, payment_method, recorded_by, notes, supplier_invoice_payment_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        account.credit_account_id, allocation, paymentDate, paymentMethod,
        current_user_id, notes || `Payment against supplier invoice ${inv.fs_number}`,
        invoicePayment.rows[0].payment_id,
      ]);
      unallocatedPayment = Number((unallocatedPayment - allocation).toFixed(2));
    }
    const paymentAudit = await client.query(`
      INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, ip_address, user_agent, status)
      VALUES ($1, 'SUPPLIER_INVOICE_PAYMENT', 'FINANCE', 'supplier_invoices', $2, 'supplier_invoice', $2, $3, $4::jsonb, $5, $6, 'SUCCESS')
      RETURNING audit_id
    `, [
      current_user_id, id,
      `Recorded payment ETB ${amt.toFixed(2)} against FS ${inv.fs_number}`,
      JSON.stringify({ invoice_id: id, fs_number: inv.fs_number, amount: amt, payment_date: paymentDate, payment_method: paymentMethod, balance_due: newBalance, payment_status: newStatus }),
      req.ipAddress || null, req.userAgent || null,
    ]);
    await client.query(`
      UPDATE supplier_invoice_payments
      SET audit_log_id = $1
      WHERE payment_id = $2
    `, [paymentAudit.rows[0].audit_id, invoicePayment.rows[0].payment_id]);
    await client.query('COMMIT');
    transactionOpen = false;
    try { require('../socket').getIO().emit('data_updated', { topic: 'supplier_invoices' }); } catch (_) {}
    res.status(201).json({
      message: 'Payment recorded.',
      invoice_id: id,
      fs_number: inv.fs_number,
      paid_amount: newPaid,
      balance_due: newBalance,
      payment_status: newStatus,
    });
  } catch (err) {
    if (transactionOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('[SUPPLIER_INVOICES] payment:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to record payment.' });
  } finally {
    client.release();
  }
};

/**
 * GET /api/suppliers/invoices/supplier/:supplierId/account
 * Supplier account history: all invoices, totals, payments, balances.
 */
exports.getSupplierAccount = async (req, res) => {
  try {
    const { supplierId } = req.params;
    const invoices = await db.query(`
      SELECT si.invoice_id, si.supplier_id, s.name AS supplier_name, si.fs_number,
             si.total_amount, si.paid_amount, si.balance_due, si.payment_status,
             si.due_date, si.created_at, si.updated_at,
             COUNT(b.batch_id)::int AS receipt_count
      FROM supplier_invoices si
      JOIN suppliers s ON s.supplier_id = si.supplier_id
      LEFT JOIN batches b ON b.invoice_id = si.invoice_id
      WHERE si.supplier_id = $1
      GROUP BY si.invoice_id, s.name, si.fs_number, si.total_amount, si.paid_amount,
               si.balance_due, si.payment_status, si.due_date, si.created_at, si.updated_at
      ORDER BY si.created_at DESC
    `, [supplierId]);
    const invoiceIds = invoices.rows.map((invoice) => invoice.invoice_id);
    const payments = invoiceIds.length
      ? await db.query(`
          SELECT payment_id, invoice_id, amount, payment_date, payment_method,
                 notes, recorded_by, receipt_batch_id, created_at
          FROM supplier_invoice_payments
          WHERE invoice_id = ANY($1::bigint[])
          ORDER BY payment_date DESC, payment_id DESC
        `, [invoiceIds])
      : { rows: [] };
    const receipts = invoiceIds.length
      ? await db.query(`
          SELECT b.invoice_id, b.batch_id, b.batch_number, b.expiry_date,
                 m.generic_name, m.brand_name, ri.quantity, ri.free_quantity,
                 ri.buy_price, ri.total_price
          FROM batches b
          JOIN medicines m ON m.medicine_id = b.medicine_id
          LEFT JOIN resupply_items ri ON ri.batch_id = b.batch_id
          WHERE b.invoice_id = ANY($1::bigint[])
          ORDER BY b.created_at DESC, b.batch_id DESC
        `, [invoiceIds])
      : { rows: [] };
    const paymentsByInvoice = new Map();
    for (const payment of payments.rows) {
      const key = String(payment.invoice_id);
      if (!paymentsByInvoice.has(key)) paymentsByInvoice.set(key, []);
      paymentsByInvoice.get(key).push(payment);
    }
    const receiptsByInvoice = new Map();
    for (const receipt of receipts.rows) {
      const key = String(receipt.invoice_id);
      if (!receiptsByInvoice.has(key)) receiptsByInvoice.set(key, []);
      receiptsByInvoice.get(key).push(receipt);
    }
    const totals = await db.query(`
      SELECT
        COALESCE(SUM(total_amount), 0) AS total_purchases,
        COALESCE(SUM(paid_amount), 0) AS total_paid,
        COALESCE(SUM(balance_due), 0) AS outstanding_balance,
        COUNT(*)::int AS invoice_count
      FROM supplier_invoices
      WHERE supplier_id = $1
    `, [supplierId]);
    res.json({
      supplier_id: Number(supplierId),
      invoices: invoices.rows.map((invoice) => ({
        ...invoice,
        payments: paymentsByInvoice.get(String(invoice.invoice_id)) || [],
        receipts: receiptsByInvoice.get(String(invoice.invoice_id)) || [],
      })),
      summary: totals.rows[0],
    });
  } catch (err) {
    console.error('[SUPPLIER_INVOICES] supplier account:', err.message);
    res.status(500).json({ error: 'Unable to retrieve supplier account.' });
  }
};

/*
 * List supplier invoices with balance and batch count.
 * Query: ?supplier_id=, ?status=UNPAID|PARTIAL|PAID, ?search=
 */
exports.listInvoices = async (req, res) => {
  try {
    const { supplier_id, status, search } = req.query;
    const params = [];
    let where = 'WHERE 1=1';

    if (supplier_id) {
      where += ' AND si.supplier_id = $' + (params.push(Number(supplier_id)));
    }
    if (status && ['UNPAID', 'PARTIAL', 'PAID'].includes(status.toUpperCase())) {
      where += ' AND si.payment_status = $' + (params.push(status.toUpperCase()));
    }
    if (search) {
      where += ` AND (si.fs_number ILIKE $${params.push(`%${search}%`)}
                   OR s.name ILIKE $${params.push(`%${search}%`)}
                   OR m.generic_name ILIKE $${params.push(`%${search}%`)}
                  )`;
    }

    const result = await db.query(`
      SELECT si.invoice_id, si.supplier_id, s.name AS supplier_name,
             si.fs_number, si.total_amount, si.paid_amount, si.balance_due,
             si.payment_status, si.due_date, si.created_at, si.updated_at,
             COUNT(b.batch_id)::int AS receipt_count
      FROM supplier_invoices si
      JOIN suppliers s ON s.supplier_id = si.supplier_id
      LEFT JOIN batches b ON b.invoice_id = si.invoice_id
      LEFT JOIN medicines m ON b.medicine_id = m.medicine_id
      ${where}
      GROUP BY si.invoice_id, si.supplier_id, s.name, si.fs_number,
               si.total_amount, si.paid_amount, si.balance_due,
               si.payment_status, si.due_date, si.created_at, si.updated_at
      ORDER BY (si.balance_due > 0) DESC, si.updated_at DESC
    `, params);
    res.json(result.rows);
  } catch (err) {
    console.error('[SUPPLIER_INVOICES] list:', err.message);
    res.status(500).json({ error: 'Unable to retrieve supplier invoices.' });
  }
};

/**
 * GET /api/suppliers/invoices/:id
 * Get a single invoice with all batches (medicines received) under it.
 */
exports.getInvoiceById = async (req, res) => {
  try {
    const { id } = req.params;
    const inv = await db.query(
      'SELECT * FROM supplier_invoices WHERE invoice_id = $1',
      [id]
    );
    if (!inv.rows.length) return res.status(404).json({ error: 'Invoice not found.' });

    const batches = await db.query(`
      SELECT b.batch_id, b.batch_number, m.generic_name, m.brand_name,
             m.strength, m.dosage_form, b.packaging_unit, b.units_per_package,
             b.stock_quantity, b.buy_price, b.sell_price,
             (b.stock_quantity * b.buy_price) AS batch_total,
             b.expiry_date, b.created_at AS received_at
      FROM batches b
      JOIN medicines m ON m.medicine_id = b.medicine_id
      WHERE b.invoice_id = $1
      ORDER BY b.created_at DESC
    `, [id]);

    const payments = await db.query(`
      SELECT payment_id, amount, payment_date, payment_method, notes,
             recorded_by, receipt_batch_id, created_at
      FROM supplier_invoice_payments
      WHERE invoice_id = $1
      ORDER BY payment_date DESC, payment_id DESC
    `, [id]);
    res.json({ ...inv.rows[0], batches: batches.rows, payments: payments.rows });
  } catch (err) {
    console.error('[SUPPLIER_INVOICES] get by id:', err.message);
    res.status(500).json({ error: 'Unable to retrieve invoice.' });
  }
};

module.exports = {
  listInvoices: exports.listInvoices,
  getInvoiceById: exports.getInvoiceById,
  createOrLinkInvoice: exports.createOrLinkInvoice,
  addPaymentToInvoice: exports.addPaymentToInvoice,
  getSupplierAccount: exports.getSupplierAccount,
};