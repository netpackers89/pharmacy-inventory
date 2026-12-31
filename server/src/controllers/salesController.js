const db = require('../config/db');
const { getIO } = require('../socket');
const { isCurrencyAmount } = require('../utils/finance');
const {
  SELLING_UNITS, UNIT_LABELS, normalizePackaging, baseUnitsFor, configuredPriceFor,
  validateAdministrationRoute,
} = require('../utils/packaging');

const isValidDateOnly = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

exports.getAllSales = async (req, res) => {
  try {
    const salesRes = await db.query(`
      SELECT s.*, u.username as pharmacist_name,
        COUNT(si.sale_item_id) as item_count
      FROM sales s
      LEFT JOIN users u ON s.user_id = u.user_id
      LEFT JOIN sale_items si ON s.sale_id = si.sale_id
      GROUP BY s.sale_id, u.username
      ORDER BY s.sale_date DESC
    `);

    const revenueRes = await db.query('SELECT SUM(total_amount) as total_revenue FROM sales');
    const totalRevenue = revenueRes.rows[0].total_revenue || 0.0;

    res.json({
      total_revenue: parseFloat(totalRevenue).toFixed(2),
      sales: salesRes.rows
    });
  } catch (err) {
    console.error('Error fetching sales:', err);
    res.status(500).json({ error: 'Failed to retrieve sales records' });
  }
};

exports.getSaleDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const saleRes = await db.query(`
      SELECT s.*, u.username as pharmacist_name
      FROM sales s
      LEFT JOIN users u ON s.user_id = u.user_id
      WHERE s.sale_id = $1
    `, [id]);

    if (saleRes.rows.length === 0) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    const itemsRes = await db.query(`
      SELECT si.*, b.batch_number, m.brand_name, m.generic_name, m.strength
      FROM sale_items si
      JOIN batches b ON si.batch_id = b.batch_id
      JOIN medicines m ON b.medicine_id = m.medicine_id
      WHERE si.sale_id = $1
    `, [id]);

    res.json({
      sale: saleRes.rows[0],
      items: itemsRes.rows
    });
  } catch (err) {
    console.error('Error fetching sale details:', err);
    res.status(500).json({ error: 'Failed to retrieve sale details' });
  }
};

/*
 * FREQUENCY table mirrors the POS frontend so the backend can re-validate
 * prescription math independently of React.
 */
const FREQUENCY_PER_DAY = {
  QD: 1, BID: 2, TID: 3, QID: 4, QOD: 0.5, Q4H: 6, Q6H: 4,
  Q8H: 3, Q12H: 2, QW: 1 / 7, BIW: 2 / 7,
};

/*
 * Doses per day for a frequency code, including the parametric intervals:
 *   QXH = every X hours (needs frequency_interval)
 *   QXD = every X days  (needs frequency_interval)
 * Returns null for PRN/STAT/unknown codes (no per-day cadence).
 */
function frequencyPerDay(code, interval) {
  const key = String(code || '').toUpperCase();
  if (key === 'QXH') {
    const x = Number(interval);
    return Number.isFinite(x) && x > 0 ? 24 / x : null;
  }
  if (key === 'QXD') {
    const x = Number(interval);
    return Number.isFinite(x) && x > 0 ? 1 / x : null;
  }
  const perDay = FREQUENCY_PER_DAY[key];
  return perDay === undefined ? null : perDay;
}

exports.createSale = async (req, res) => {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    /*
     * IDENTITY: the selling user ALWAYS comes from the authenticated token.
     * A user_id in the request body is ignored — the frontend is never
     * trusted to declare who performed a transaction.
     */
    const current_user_id = req.user && req.user.user_id;
    if (!current_user_id) {
      throw new Error('Authenticated staff account required for sales');
    }

    const {
      items, payment_method, payment_type, paid_amount, due_date,
      customer_name, customer_phone, override_reason, operation_id, discount, tax, cash_received,
    } = req.body;

    // ── Idempotency: retrying the same checkout can never double-sell ──────
    let existingSale = null;
    if (operation_id) {
      const dup = await client.query(
        `SELECT sale_id, total_amount FROM sales WHERE operation_id = $1 LIMIT 1`,
        [String(operation_id)]
      );
      if (dup.rows.length > 0) {
        existingSale = dup.rows[0];
      }
    }

    if (existingSale) {
      // Roll back nothing — we have not written anything yet.
      await client.query('ROLLBACK');
      return res.status(200).json({
        message: 'Sale already processed (idempotent replay)',
        sale_id: existingSale.sale_id,
        total_amount: parseFloat(existingSale.total_amount),
        duplicate: true,
      });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new Error('Cart must contain at least one medicine');
    }

    let calculatedTotal = 0.0;
    const saleItemsRecords = [];
    const stockMovementsRecords = [];
    const batchUpdates = [];
    const controlledMedicines = [];
    const auditItemDetails = [];

    for (const item of items) {
      const medId = item.medicine_id;
      if (!medId || !Number.isInteger(Number(medId))) {
        throw new Error('Each cart item needs a valid medicine_id');
      }
      if (item.prescription_date && !isValidDateOnly(item.prescription_date)) {
        throw new Error('Invalid prescription date. Use YYYY-MM-DD.');
      }

      /*
       * QUANTITY: single doses to dispense. Validated as a positive integer —
       * negative or zero quantities can never create stock.
       */
       /* The medicine record is authoritative for OTC/PRESCRIPTION/CONTROLLED.
       */
      const medRes = await client.query(
        `SELECT medicine_id, generic_name, brand_name, strength, prescription_type, status,
                dosage_form, base_unit, units_per_strip, strips_per_inner_box,
                inner_boxes_per_outer_box, allow_open_package,
             packaging_verified,
             sell_price_unit, sell_price_strip, sell_price_inner_box, sell_price_outer_box
        FROM medicines WHERE medicine_id = $1`,
        [medId]
      );
      if (medRes.rows.length === 0) {
        throw new Error(`Medicine ID ${medId} does not exist`);
      }
      const medicine = medRes.rows[0];
      validateAdministrationRoute(medicine.dosage_form, item.route_of_admin);
      if (medicine.status !== 'ACTIVE') {
        throw new Error(
          `Inactive medicine "${medicine.generic_name}" cannot be sold. This medicine is deactivated — please contact an administrator to activate it.`
        );
      }
      const rxType = String(medicine.prescription_type || '').toUpperCase();
      if (!['OTC', 'PRESCRIPTION', 'CONTROLLED'].includes(rxType)) {
        throw new Error(
          `Medicine "${medicine.generic_name}" has no valid prescription classification. Correct its master record before checkout.`
        );
      }

      const preferredBatchId = item.batch_id == null ? null : Number(item.batch_id);
      if (preferredBatchId !== null && (!Number.isSafeInteger(preferredBatchId) || preferredBatchId <= 0)) {
        throw new Error(`Invalid batch selection for "${medicine.generic_name}"`);
      }
      const batchesRes = await client.query(`
        SELECT batch_id, stock_quantity, sell_price, units_per_package,
               packaging_unit, packaging_verified AS batch_packaging_verified
        FROM batches
        WHERE medicine_id = $1 AND stock_quantity > 0 AND status = 'ACTIVE'
        ORDER BY CASE WHEN batch_id = $2 THEN 0 ELSE 1 END, expiry_date ASC NULLS LAST, batch_id ASC
        FOR UPDATE
      `, [medId, preferredBatchId]);

      if (preferredBatchId !== null && !batchesRes.rows.some((batch) => Number(batch.batch_id) === preferredBatchId)) {
        throw new Error(`Selected batch for "${medicine.generic_name}" is no longer available`);
      }

      /*
       * UNIT CONVERSION — performed HERE on the server from the medicine's own
       * packaging configuration. The frontend may suggest a dispensing unit
       * and package quantity, but the base-unit impact of every sale is
       * recomputed from the database (the client is never trusted):
       *
       *   quantity_sold = package_qty x base units per dispensing unit
       *
       * A legacy client that still sends only `quantity` (single doses)
       * keeps working unchanged.
       */
      const preferredBatch = preferredBatchId === null
        ? null
        : batchesRes.rows.find((batch) => Number(batch.batch_id) === preferredBatchId);
      const packaging = normalizePackaging(preferredBatch
        ? { ...medicine, ...preferredBatch }
        : medicine);
      if (item.bottle_size_ml !== undefined && item.bottle_size_ml !== null && item.bottle_size_ml !== '') {
        const bottleSize = Number(item.bottle_size_ml);
        if (!Number.isFinite(bottleSize) || bottleSize <= 0) {
          throw new Error(`Invalid bottle capacity for "${medicine.generic_name}"`);
        }
      }
      const dispensingUnit = String(item.dispensing_unit || 'SINGLE_DOSE').toUpperCase();
      if (!SELLING_UNITS.includes(dispensingUnit)) {
        throw new Error(`Invalid dispensing unit for medicine ID ${medId}`);
      }
      const unitsPerPackage = baseUnitsFor(packaging, dispensingUnit);
      if (unitsPerPackage === null) {
        throw new Error(
          `"${medicine.generic_name}" has no ${UNIT_LABELS[dispensingUnit]} packaging configured — set up its packaging to sell in that unit`
        );
      }
      let packageQty;
      let qtyNeeded;
      if (item.package_qty !== undefined && item.package_qty !== null && item.package_qty !== '') {
        packageQty = Number(item.package_qty);
        if (!Number.isInteger(packageQty) || packageQty <= 0) {
          throw new Error(`Invalid package quantity for medicine ID ${medId}`);
        }
        qtyNeeded = packageQty * unitsPerPackage;
      } else {
        /*
         * Legacy payload: `quantity` holds single doses (base units).
         * Validated as a positive integer — negative or zero quantities can
         * never create stock.
         */
        qtyNeeded = parseInt(item.quantity, 10);
        if (!Number.isFinite(qtyNeeded) || qtyNeeded <= 0) {
          throw new Error(`Invalid quantity for medicine ID ${medId}`);
        }
        packageQty = qtyNeeded; // recorded as N single doses
      }

      if (rxType === 'CONTROLLED') {
        // Controlled substances require documented authorization at checkout.
        if (!override_reason || !String(override_reason).trim()) {
          throw new Error(
            `Controlled medicine "${medicine.generic_name}" requires an authorization/prescription reference before dispensing`
          );
        }
        controlledMedicines.push(medicine);
      }

      const needsTabletDoseMath =
        ['TABLET', 'CAPSULE'].includes(String(medicine.base_unit || '').toUpperCase()) ||
        /\b(tablet|capsule|cap)s?\b/i.test(String(medicine.dosage_form || ''));
      if ((rxType === 'PRESCRIPTION' || rxType === 'CONTROLLED') && needsTabletDoseMath) {
        const dosePerIntake = Number(item.dose_per_admin);
        const durationDays = Number(item.duration_days);
        const frequencyCode = String(item.frequency_code || '').toUpperCase();
        const knownFrequency = Object.prototype.hasOwnProperty.call(FREQUENCY_PER_DAY, frequencyCode) ||
          ['PRN', 'STAT'].includes(frequencyCode);
        const perDay = knownFrequency
          ? frequencyPerDay(frequencyCode, item.frequency_interval)
          : null;
        const hasDuration = perDay === null ||
          (Number.isInteger(durationDays) && durationDays >= 1);
        const hasDoseInfo =
          Number.isFinite(dosePerIntake) && dosePerIntake > 0 &&
          knownFrequency && hasDuration;
        const manualOverride = item.is_manual_override === true;
        if (!hasDoseInfo && !manualOverride) {
          throw new Error(
            `${medicine.prescription_type === 'CONTROLLED' ? 'Controlled' : 'Prescription'} medicine "${medicine.generic_name}" needs dose, frequency and duration, or a pharmacist-entered manual quantity`
          );
        }
        if (hasDoseInfo) {
          const expectedQty = perDay === null
            ? Math.ceil(dosePerIntake)
            : Math.ceil(dosePerIntake * perDay * durationDays);
          if (item.required_qty != null && Number(item.required_qty) !== expectedQty) {
            throw new Error(`Calculated required quantity for "${medicine.generic_name}" did not match the dosage inputs`);
          }
        }
      }

      // Find eligible batches for this medicine (FEFO order — first-expired-
      // first-out). Stock can NEVER go below zero: allocation stops at what
      // exists and any shortfall aborts the whole transaction.
      let remaining = qtyNeeded;
      for (const batch of batchesRes.rows) {
        if (remaining <= 0) break;

        let qtyToTake = 0;
        let previous_stock = batch.stock_quantity;
        let new_stock = 0;

        if (batch.stock_quantity >= remaining) {
          qtyToTake = remaining;
          new_stock = batch.stock_quantity - remaining;
          remaining = 0;
        } else {
          qtyToTake = batch.stock_quantity;
          new_stock = 0;
          remaining -= batch.stock_quantity;
        }

        /*
         * Batch prices are stored per base unit. The client never supplies
         * the sale price; only the selected quantity is used here.
         */
        const unitPrice = parseFloat(batch.sell_price);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
          throw new Error(`Batch ${batch.batch_id} has an invalid price`);
        }
        const batchPerDosePrice = unitPrice;
        /*
         * PRICE PER DISPENSING UNIT: the medicine's configured commercial
         * price wins when the pharmacist set one (a strip may intentionally
         * cost more or less than dose-size x N). Otherwise the price is
         * derived from the batch per-dose price and stays proportional.
         * `sell_price` stays PER SINGLE DOSE so qty x price = total always.
         */
        const configuredPrice = configuredPriceFor(medicine, dispensingUnit);
        if (configuredPrice !== null && configuredPrice <= 0) {
          throw new Error(`The configured ${dispensingUnit} selling price for "${medicine.generic_name}" must be greater than zero.`);
        }
        const perBasePrice = configuredPrice !== null
          ? configuredPrice / unitsPerPackage
          : batchPerDosePrice;
        const itemTotal = perBasePrice * qtyToTake;
        calculatedTotal += itemTotal;

        batchUpdates.push({
          batch_id: batch.batch_id,
          new_stock: new_stock,
          status: new_stock === 0 ? 'DEPLETED' : 'ACTIVE'
        });

        saleItemsRecords.push({
          batch_id: batch.batch_id,
          quantity: qtyToTake,
          sell_price: perBasePrice,   // per SINGLE DOSE so qty × price = total
          total_price: itemTotal,
          package_qty: packageQty,    // how many of dispensing_unit were sold
          dispensing_unit: dispensingUnit,
          dose_per_admin: item.dose_per_admin || null,
          frequency_code: item.frequency_code || null,
          frequency_interval: item.frequency_interval || null,
          duration_days: item.duration_days || null,
          route_of_admin: item.route_of_admin || null,
          prescription_date: item.prescription_date || null,
          required_qty: item.required_qty || null,
          counseling_note: item.counseling_note || null,
          is_manual_override: Boolean(item.is_manual_override),
          bottle_size_ml: item.bottle_size_ml ? Number(item.bottle_size_ml) : null,
        });

        stockMovementsRecords.push({
          batch_id: batch.batch_id,
          quantity: -qtyToTake,
          previous_stock: previous_stock,
          new_stock: new_stock
        });

        auditItemDetails.push({
          medicine_id: medId,
          name: `${medicine.generic_name}${medicine.strength ? ` ${medicine.strength}` : ''}`,
          prescription_type: rxType,
          quantity: qtyToTake,
          dispensed_as: `${packageQty} x ${UNIT_LABELS[dispensingUnit]} (= ${qtyToTake} single doses)`,
          price: itemTotal.toFixed(2),
        });
      }

      if (remaining > 0) {
        throw new Error(`Insufficient stock for ${medicine.generic_name} — requested ${qtyNeeded}, available ${qtyNeeded - remaining}. Stock cannot go negative.`);
      }
    }

    const subtotal = Number(calculatedTotal.toFixed(2));
    const discountAmount = Number(discount || 0);
    const taxAmount = Number(tax || 0);
    if (!isCurrencyAmount(discountAmount) || discountAmount < 0 || discountAmount > subtotal) {
      throw new Error('Discount must be a nonnegative amount no greater than the subtotal.');
    }
    if (!isCurrencyAmount(taxAmount) || taxAmount < 0) {
      throw new Error('Additional charges must be a nonnegative amount with no more than two decimal places.');
    }
    const saleTotal = Number((subtotal - discountAmount + taxAmount).toFixed(2));
    const paymentType = String(payment_type || 'FULL_CASH').toUpperCase();
    if (!['FULL_CASH', 'CREDIT'].includes(paymentType)) {
      throw new Error('Invalid payment type. Choose FULL_CASH or CREDIT.');
    }
    const initialPaid = paymentType === 'FULL_CASH' ? saleTotal : Number(paid_amount);
    if (!isCurrencyAmount(initialPaid) || initialPaid < 0 || initialPaid > saleTotal) {
      throw new Error('Paid amount must be between zero and the sale total, using no more than two decimal places.');
    }
    const roundedPaid = Number(initialPaid.toFixed(2));
    const cashReceived = paymentType === 'FULL_CASH' && String(payment_method || 'CASH').toUpperCase() === 'CASH'
      ? cash_received === undefined || cash_received === null || cash_received === '' ? saleTotal : Number(cash_received)
      : null;
    if (cashReceived !== null && (!isCurrencyAmount(cashReceived) || cashReceived < saleTotal)) {
      throw new Error('Cash received must be a valid amount at least equal to the sale total.');
    }
    const changeDue = cashReceived === null ? 0 : Number((cashReceived - saleTotal).toFixed(2));
    const balanceDue = Number((saleTotal - roundedPaid).toFixed(2));
    if (paymentType === 'CREDIT' && balanceDue > 0 && !due_date) {
      throw new Error('A due date is required when the sale has an unpaid balance.');
    }
    if (paymentType === 'CREDIT' && balanceDue > 0 && !String(customer_name || '').trim()) {
      throw new Error('Customer name is required for a credit sale.');
    }
    const paymentStatus = balanceDue === 0 ? 'PAID' : roundedPaid > 0 ? 'PARTIAL' : 'UNPAID';

    // Insert sale header — timestamp is generated by PostgreSQL itself.
    const saleResult = await client.query(`
      INSERT INTO sales (
        user_id, total_amount, subtotal, discount, tax, paid_amount, cash_received, payment_method,
        customer_name, customer_phone, due_date, override_reason, operation_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING sale_id, sale_date
    `, [
      current_user_id,
      saleTotal,
      subtotal,
      discountAmount,
      taxAmount,
      roundedPaid,
      cashReceived,
      ['CASH', 'CARD', 'TRANSFER', 'OTHER'].includes(payment_method) ? payment_method : 'CASH',
      String(customer_name || '').trim() || null,
      String(customer_phone || '').trim() || null,
      balanceDue > 0 ? due_date : null,
      override_reason || null,
      operation_id ? String(operation_id) : null
    ]);

    const saleId = saleResult.rows[0].sale_id;

    const creditResult = await client.query(`
      INSERT INTO credit_accounts (
        transaction_type, sale_id, total_amount, paid_amount, balance_due,
        payment_status, payment_method, party_name, phone_number, due_date, created_by
      )
      VALUES ('SALE', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING credit_account_id
    `, [
      saleId, saleTotal, roundedPaid, balanceDue, paymentStatus, paymentType,
      String(customer_name || '').trim() || 'Walk-in customer',
      String(customer_phone || '').trim() || null,
      balanceDue > 0 ? due_date : null,
      current_user_id,
    ]);

    if (roundedPaid > 0) {
      await client.query(`
        INSERT INTO credit_payments (credit_account_id, amount, payment_method, recorded_by, notes)
        VALUES ($1, $2, $3, $4, $5)
      `, [
        creditResult.rows[0].credit_account_id,
        roundedPaid,
        paymentType === 'FULL_CASH' ? (payment_method || 'CASH') : (payment_method || 'CASH'),
        current_user_id,
        paymentType === 'FULL_CASH' ? 'Payment at sale checkout' : 'Initial payment at credit sale checkout',
      ]);
    }

    // Apply batch updates and insert sale_items and stock_movements
    for (const bu of batchUpdates) {
        await client.query(
          `UPDATE batches SET stock_quantity = $1, status = $2, updated_at=NOW() WHERE batch_id = $3`,
          [bu.new_stock, bu.status, bu.batch_id]
        );
    }

    for (const si of saleItemsRecords) {
        await client.query(`
            INSERT INTO sale_items (sale_id, batch_id, quantity, sell_price, total_price, package_qty, dispensing_unit, dose_per_admin, frequency_code, frequency_interval, duration_days, route_of_admin, prescription_date, required_qty, counseling_note, is_manual_override, bottle_size_ml)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        `, [
            saleId, si.batch_id, si.quantity, si.sell_price, si.total_price,
            si.package_qty, si.dispensing_unit, si.dose_per_admin, si.frequency_code,
            si.frequency_interval, si.duration_days, si.route_of_admin, si.prescription_date,
            si.required_qty, si.counseling_note, si.is_manual_override, si.bottle_size_ml
        ]);
    }

    for (const sm of stockMovementsRecords) {
        // Fetch medicine_id for this batch to enrich stock_movements
        const medRow = await client.query(`SELECT medicine_id FROM batches WHERE batch_id=$1`, [sm.batch_id]);
        const medicine_id = medRow.rows[0]?.medicine_id || null;
        await client.query(`
            INSERT INTO stock_movements (medicine_id, batch_id, user_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes)
            VALUES ($1, $2, $3, 'SALE', $4, $5, $6, 'SALE', $7, 'POS Sale')
        `, [medicine_id, sm.batch_id, current_user_id, sm.quantity, sm.previous_stock, sm.new_stock, saleId]);
    }

    /*
     * AUDIT: real user, real database timestamp, full transaction detail.
     * Controlled medicines additionally raise a SECURITY event each.
     */
    await client.query(`
      INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, ip_address, user_agent, session_id, status)
      VALUES ($1, 'SALE_CREATED', 'SALES', 'sales', $2, 'sale', $2, $3, $4, $5, $6, $7, 'SUCCESS')
    `, [
      current_user_id,
      saleId,
      `Sale #${saleId} completed by ${req.user.full_name || req.user.username} — ${saleItemsRecords.length} item(s), total ETB ${saleTotal.toFixed(2)}${controlledMedicines.length ? ` (includes ${controlledMedicines.length} controlled medicine(s))` : ''}`,
      JSON.stringify({
        operation_id: operation_id || null,
        subtotal: subtotal.toFixed(2),
        discount: discountAmount.toFixed(2),
        tax: taxAmount.toFixed(2),
        total_amount: saleTotal.toFixed(2),
        cash_received: cashReceived,
        change_due: changeDue,
        payment_method: payment_method || 'CASH',
        payment_type: paymentType,
        paid_amount: roundedPaid,
        balance_due: balanceDue,
        items: auditItemDetails,
        override_reason: override_reason || null,
      }),
      req.ipAddress || null,
      req.userAgent || null,
      req.sessionId || null
    ]);

    for (const cm of controlledMedicines) {
      await client.query(`
        INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, metadata, ip_address, user_agent, session_id, status)
        VALUES ($1, 'CONTROLLED_SALE', 'SECURITY', 'sales', $2, 'medicine', $3, $4, $5, $6, $7, $8, 'SUCCESS')
      `, [
        current_user_id,
        saleId,
        cm.medicine_id,
        `Controlled medicine dispensed: ${cm.generic_name}${cm.strength ? ` ${cm.strength}` : ''} (authorization documented)`,
        JSON.stringify({ medicine: cm.generic_name, sale_id: saleId }),
        req.ipAddress || null,
        req.userAgent || null,
        req.sessionId || null
      ]);
    }

    await client.query('COMMIT');

    // Real-time: every other connected client refreshes stock/reports.
    try { getIO().emit('data_updated', { topic: 'sale', sale_id: saleId }); } catch (_) {}

    res.status(201).json({
      message: 'Sale completed successfully',
      sale_id: saleId,
      subtotal,
      discount: discountAmount,
      tax: taxAmount,
      total_amount: saleTotal,
      paid_amount: roundedPaid,
      cash_received: cashReceived,
      change_due: changeDue,
      balance_due: balanceDue,
      payment_status: paymentStatus,
      sale_date: saleResult.rows[0].sale_date,
      operation_id: operation_id || null
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error creating sale:', err.message);
    const isClientError = /^(Insufficient stock|Cart must|Invalid |Controlled medicine|Prescription medicine|Each cart|Authenticated staff|Inactive medicine|Paid amount|Cash received|Discount |Additional charges|A due date|Customer name|Choose FULL_CASH|Payment type|Calculated required quantity)/.test(err.message || '');
    try {
      await db.query(`
        INSERT INTO audit_logs (user_id, action, module, table_name, description, ip_address, user_agent, session_id, status)
        VALUES ($1, 'SALE_FAILED', 'SALES', 'sales', $2, $3, $4, $5, 'FAILED')
      `, [
        (req.user && req.user.user_id) || null,
        `Sale failed: ${err.message}`,
        req.ipAddress || null,
        req.userAgent || null,
        req.sessionId || null
      ]);
    } catch (_) {}
    res.status(isClientError ? 400 : 500).json({ error: err.message || 'Failed to process sale' });
  } finally {
    client.release();
  }
};

exports.getDashboardStats = async (req, res) => {
  try {
    const salesRes = await db.query(`SELECT s.*, u.username as pharmacist_name FROM sales s LEFT JOIN users u ON s.user_id = u.user_id ORDER BY s.sale_date DESC`);
    const sales = salesRes.rows || [];

    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const chartData = days.map(day => ({ day, sales: 0 }));

    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);

    sales.forEach(sale => {
      const saleDate = new Date(sale.sale_date);
      if (saleDate >= oneWeekAgo) {
        const dayName = days[saleDate.getDay()];
        const dayData = chartData.find(d => d.day === dayName);
        if (dayData) {
          dayData.sales += parseFloat(sale.total_amount || 0);
        }
      }
    });
    
    // Quick summary stats
    const totalMedsRes = await db.query('SELECT COUNT(*) as count FROM medicines');
    const outOfStockRes = await db.query("SELECT COUNT(*) as count FROM (SELECT medicine_id FROM batches GROUP BY medicine_id HAVING SUM(stock_quantity) = 0) as sub");
    const expiringSoonRes = await db.query("SELECT COUNT(*) as count FROM batches WHERE expiry_date <= CURRENT_DATE + INTERVAL '30 days' AND expiry_date >= CURRENT_DATE AND stock_quantity > 0");
    
    res.json({
      chartData,
      totalMeds: totalMedsRes.rows[0].count,
      outOfStock: outOfStockRes.rows[0].count,
      expiringSoon: expiringSoonRes.rows[0].count
    });
  } catch (err) {
    console.error('Error fetching dashboard stats:', err);
    res.status(500).json({ error: 'Failed to get dashboard stats' });
  }
};
