const db = require('../config/db');
const { emitDataUpdated } = require('../socket');
const { isCurrencyAmount } = require('../utils/finance');

exports.listCredits = async (req, res) => {
  try {
    const result = await db.query(`
      SELECT c.*,
             COALESCE(s.invoice_number, r.invoice_number) AS invoice_number,
             COALESCE(c.party_name, sp.name) AS party_name,
             COALESCE(c.phone_number, sp.phone) AS phone_number,
             COALESCE(s.sale_date, r.created_at) AS transaction_date,
             CASE WHEN c.transaction_type = 'SALE' THEN 'Customer sale' ELSE 'Supplier purchase' END AS description
        FROM credit_accounts c
        LEFT JOIN sales s ON s.sale_id = c.sale_id
        LEFT JOIN resupplies r ON r.resupply_id = c.resupply_id
        LEFT JOIN suppliers sp ON sp.supplier_id = r.supplier_id
       ORDER BY (c.balance_due > 0) DESC, c.due_date ASC NULLS LAST, c.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[CREDITS] Unable to list balances:', err.message);
    res.status(500).json({ error: 'Unable to retrieve credit balances.' });
  }
};

exports.addPayment = async (req, res) => {
  const client = await db.getClient();
  try {
    const creditAccountId = Number(req.params.id);
    const amount = Number(req.body?.amount);
    const paymentDate = req.body?.payment_date || null;
    const paymentMethod = String(req.body?.payment_method || 'CASH').toUpperCase();
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : null;

    if (!Number.isSafeInteger(creditAccountId) || creditAccountId <= 0) {
      return res.status(400).json({ error: 'Invalid credit record.' });
    }
    if (!isCurrencyAmount(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero and use no more than two decimal places.' });
    }
    if (!['CASH', 'CARD', 'TRANSFER', 'OTHER'].includes(paymentMethod)) {
      return res.status(400).json({ error: 'Select a valid payment method.' });
    }
    if (!req.user?.user_id) {
      return res.status(401).json({ error: 'Authenticated staff account required.' });
    }

    await client.query('BEGIN');
    const locked = await client.query(
      'SELECT * FROM credit_accounts WHERE credit_account_id = $1 FOR UPDATE',
      [creditAccountId]
    );
    if (!locked.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Credit record not found.' });
    }

    const account = locked.rows[0];
    const balance = Number(account.balance_due);
    if (amount > balance) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Payment cannot exceed the remaining balance of ETB ${balance.toFixed(2)}.` });
    }

    const newPaid = Number((Number(account.paid_amount) + amount).toFixed(2));
    const newBalance = Number((Number(account.total_amount) - newPaid).toFixed(2));
    const status = newBalance <= 0 ? 'PAID' : newPaid > 0 ? 'PARTIAL' : 'UNPAID';
    const payment = await client.query(`
      INSERT INTO credit_payments (credit_account_id, amount, payment_date, payment_method, recorded_by, notes)
      VALUES ($1, $2, COALESCE($3::timestamp, CURRENT_TIMESTAMP), $4, $5, $6)
      RETURNING *
    `, [creditAccountId, amount, paymentDate, paymentMethod, req.user.user_id, notes]);

    await client.query(`
      UPDATE credit_accounts
         SET paid_amount = $1, balance_due = $2, payment_status = $3, updated_at = CURRENT_TIMESTAMP
       WHERE credit_account_id = $4
    `, [newPaid, newBalance, status, creditAccountId]);

    if (account.sale_id) {
      await client.query('UPDATE sales SET paid_amount = $1 WHERE sale_id = $2', [newPaid, account.sale_id]);
    }
    await client.query(`
      INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, status)
      VALUES ($1, 'CREDIT_PAYMENT_RECORDED', 'FINANCE', 'credit_payments', $2, 'credit_account', $3, $4, $5::jsonb, 'SUCCESS')
    `, [
      req.user.user_id,
      payment.rows[0].credit_payment_id,
      creditAccountId,
      `Recorded ETB ${amount.toFixed(2)} installment against credit account ${creditAccountId}.`,
      JSON.stringify({ amount, payment_date: payment.rows[0].payment_date, balance_due: newBalance, payment_status: status }),
    ]);

    await client.query('COMMIT');
    emitDataUpdated('credits');
    res.status(201).json({
      payment: payment.rows[0],
      paid_amount: newPaid,
      balance_due: newBalance,
      payment_status: status,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[CREDITS] Unable to record payment:', err.message);
    res.status(500).json({ error: 'Unable to record the payment.' });
  } finally {
    client.release();
  }
};

exports.getPaymentHistory = async (req, res) => {
  try {
    const result = await db.query(`
      SELECT cp.*, u.full_name AS recorded_by_name
        FROM credit_payments cp
        LEFT JOIN users u ON u.user_id = cp.recorded_by
       WHERE cp.credit_account_id = $1
       ORDER BY cp.payment_date DESC, cp.credit_payment_id DESC
    `, [req.params.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('[CREDITS] Unable to retrieve payment history:', err.message);
    res.status(500).json({ error: 'Unable to retrieve payment history.' });
  }
};
