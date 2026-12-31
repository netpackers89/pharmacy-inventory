const db = require('../config/db');
const { getIO } = require('../socket');
const { isCurrencyAmount } = require('../utils/finance');
const isValidIsoDate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
/* New receipts use base units or a verified strip conversion only. */
const PACKAGING_UNITS = {
  SINGLE_DOSE: 'Single Dose',
  STRIP:       'Strip',
};

// Receive one shipment for an existing medicine as a new batch and movement.
exports.addStock = async (req, res) => {
    const client = await db.getClient();
    let transactionOpen = false;
    try {
        await client.query('BEGIN');
        transactionOpen = true;
        const {
            medicine_id,
            supplier_id,
            batch_number,
            manufacture_date,
            expiry_date,
            quantity,
            user_id,
            barcode,
            qr_code,
            abc_category,
            ven_category,
            bottle_size_ml,
            // Packaging system:
            packaging_unit = 'SINGLE_DOSE',
            units_per_package,      // single doses contained in ONE selected unit
            packaging_verified = false,
            buy_price,              // purchase price PER SELECTED UNIT
            sell_price,             // selling price PER SELECTED UNIT
            payment_type = 'FULL_CASH',
            paid_amount,
            due_date,
            received_date,
            invoice_number,
            bonus_quantity = 0,
            minimum_stock = 0,
            shelf_location,
        } = req.body;

        const current_user_id = req.user && req.user.user_id;

        if (!current_user_id) {
            throw Object.assign(new Error('Authenticated staff account required'), { status: 401 });
        }

        /* ── Validation: never save ambiguous stock ── */
        const unitKey = String(packaging_unit || '').toUpperCase();
        if (!PACKAGING_UNITS[unitKey]) {
            throw Object.assign(new Error('Packaging unit is missing or not supported.'), { status: 400 });
        }
        const medicineId = Number(medicine_id);
        const supplierId = Number(supplier_id);
        const unitsReceived = Number(quantity);
        const bonusQuantity = Number(bonus_quantity);
        const minimumStock = Number(minimum_stock);
        const batchNumber = String(batch_number || '').trim();
        const barcodeValue = String(barcode || '').trim() || null;
        if (!Number.isInteger(medicineId) || medicineId < 1) {
            throw Object.assign(new Error('Select a valid medicine.'), { status: 400 });
        }
        if (!Number.isInteger(supplierId) || supplierId < 1) {
            throw Object.assign(new Error('Select a valid supplier.'), { status: 400 });
        }
        if (!Number.isInteger(unitsReceived) || unitsReceived <= 0) {
            throw Object.assign(new Error('Units received must be a positive whole number.'), { status: 400 });
        }
        if (!batchNumber) {
            throw Object.assign(new Error('Batch number is required.'), { status: 400 });
        }
        const dosesPerUnit = Number(units_per_package);
        if (!Number.isInteger(dosesPerUnit) || dosesPerUnit < 1) {
            throw Object.assign(new Error('Single doses per selected unit must be at least 1.'), { status: 400 });
        }
        if (!Number.isInteger(bonusQuantity) || bonusQuantity < 0) {
            throw Object.assign(new Error('Bonus quantity must be a non-negative whole number.'), { status: 400 });
        }
        if (!Number.isInteger(minimumStock) || minimumStock < 0) {
            throw Object.assign(new Error('Low-stock threshold must be a non-negative whole number.'), { status: 400 });
        }
        const receivedDate = received_date || new Date().toISOString().slice(0, 10);
        if (!isValidIsoDate(receivedDate)) {
            throw Object.assign(new Error('Received date must be a valid calendar date.'), { status: 400 });
        }
        if (!isValidIsoDate(expiry_date)) {
            throw Object.assign(new Error('Enter a valid batch expiry date.'), { status: 400 });
        }
        if (String(expiry_date) < new Date().toISOString().slice(0, 10)) {
            throw Object.assign(new Error('Expired stock cannot be received.'), { status: 400 });
        }
        const invoiceNumber = String(invoice_number || '').trim() || null;
        const shelfLocation = String(shelf_location || '').trim() || null;
        if (invoiceNumber && invoiceNumber.length > 100) {
            throw Object.assign(new Error('Invoice/reference number must be 100 characters or fewer.'), { status: 400 });
        }
        if (shelfLocation && shelfLocation.length > 100) {
            throw Object.assign(new Error('Shelf location must be 100 characters or fewer.'), { status: 400 });
        }
        const bottleSizeMl = bottle_size_ml === undefined || bottle_size_ml === null || bottle_size_ml === ''
            ? null
            : Number(bottle_size_ml);
        if (bottleSizeMl !== null && (!Number.isFinite(bottleSizeMl) || bottleSizeMl <= 0)) {
            throw Object.assign(new Error('Bottle capacity must be a positive number of mL.'), { status: 400 });
        }
        const buyPerUnit = Number(buy_price);
        const sellPerUnit = Number(sell_price);
        if (!isCurrencyAmount(buyPerUnit) || buyPerUnit <= 0) {
            throw Object.assign(new Error('Purchase price per selected unit is required.'), { status: 400 });
        }
        if (!isCurrencyAmount(sellPerUnit) || sellPerUnit <= 0) {
            throw Object.assign(new Error('Selling price per selected unit is required.'), { status: 400 });
        }
        if (sellPerUnit < buyPerUnit * 0.2) {
            // soft sanity guard against obvious data entry errors
            throw Object.assign(new Error('Selling price looks unrealistically low compared to the purchase price. Please review.'), { status: 400 });
        }

        const totalSingleDoses = unitsReceived * dosesPerUnit + bonusQuantity;
        // Stock is tracked in SINGLE DOSES so existing FEFO deduction logic stays correct.
        const stockDelta = totalSingleDoses;
        const sellPriceStored = sellPerUnit / dosesPerUnit;
        const paymentTypeAliases = { PAID: 'FULL_CASH', CASH: 'FULL_CASH', CREDIT: 'UNPAID' };
        const submittedPaymentType = String(payment_type).trim().toUpperCase();
        const selectedPaymentType = paymentTypeAliases[submittedPaymentType] || submittedPaymentType;
        if (!['FULL_CASH', 'CREDIT', 'PARTIAL', 'UNPAID'].includes(selectedPaymentType)) {
            throw Object.assign(new Error('Choose paid in full, partial payment, or unpaid/credit.'), { status: 400 });
        }
        const purchaseTotal = Number((unitsReceived * buyPerUnit).toFixed(2));
        const paymentType = selectedPaymentType === 'FULL_CASH' ? 'FULL_CASH' : 'CREDIT';
        const paidAmount = selectedPaymentType === 'FULL_CASH' ? purchaseTotal : Number(paid_amount);
        if (!isCurrencyAmount(paidAmount) || paidAmount < 0 || paidAmount > purchaseTotal) {
            throw Object.assign(new Error('Paid amount must be between zero and the purchase total, using no more than two decimal places.'), { status: 400 });
        }
        if (selectedPaymentType === 'PARTIAL' && (paidAmount <= 0 || paidAmount >= purchaseTotal)) {
            throw Object.assign(new Error('Partial payment must be greater than zero and less than the purchase total.'), { status: 400 });
        }
        if (selectedPaymentType === 'UNPAID' && paidAmount !== 0) {
            throw Object.assign(new Error('Amount paid must be zero when the purchase is unpaid.'), { status: 400 });
        }
        // Include free units in the batch's effective unit cost; shipment bill
        // and resupply item prices remain based only on the paid quantity.
        const buyPriceStored = purchaseTotal / stockDelta;
        const roundedPaid = Number(paidAmount.toFixed(2));
        const balanceDue = Number((purchaseTotal - roundedPaid).toFixed(2));
        if (due_date && !isValidIsoDate(due_date)) {
            throw Object.assign(new Error('Enter a valid due date for the remaining supplier balance.'), { status: 400 });
        }
        const paymentStatus = balanceDue === 0 ? 'PAID' : roundedPaid > 0 ? 'PARTIAL' : 'UNPAID';

        // Verify Medicine exists
        const medResult = await client.query(`SELECT medicine_id, generic_name, brand_name FROM medicines WHERE medicine_id = $1`, [medicineId]);
        if (medResult.rows.length === 0) {
            throw Object.assign(new Error('Medicine not found.'), { status: 404 });
        }
        const supplierResult = await client.query(
            'SELECT name, phone FROM suppliers WHERE supplier_id = $1 AND status = $2',
            [supplierId, 'ACTIVE']
        );
        if (supplierResult.rows.length === 0) {
            throw Object.assign(new Error('Supplier not found or inactive. Select an active supplier.'), { status: 400 });
        }

        const previous_stock = 0;
        const new_stock = stockDelta;
        const insertBatch = `
            INSERT INTO batches (
                medicine_id, supplier_id, batch_number, manufacture_date,
                expiry_date, buy_price, sell_price, stock_quantity, barcode, qr_code, abc_category, ven_category,
                packaging_unit, units_per_package, single_doses_received, bottle_size_ml, packaging_verified,
                minimum_stock, shelf_location
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
            RETURNING batch_id
        `;
        const newBatch = await client.query(insertBatch, [
            medicineId, supplierId, batchNumber, manufacture_date || null,
            expiry_date, buyPriceStored, sellPriceStored, stockDelta, barcodeValue, qr_code || null, abc_category || null, ven_category || null,
            unitKey, dosesPerUnit, stockDelta, bottleSizeMl,
            packaging_verified === true || packaging_verified === 'true',
            minimumStock, shelfLocation
        ]);
        const batch_id = newBatch.rows[0].batch_id;

        const resupplyResult = await client.query(`
            INSERT INTO resupplies (supplier_id, user_id, invoice_number, resupply_date, total_amount, status)
            VALUES ($1, $2, $3, $4, $5, 'COMPLETED')
            RETURNING resupply_id
        `, [supplierId, current_user_id, invoiceNumber || batchNumber, receivedDate, purchaseTotal]);
        const resupplyId = resupplyResult.rows[0].resupply_id;

        await client.query(`
            INSERT INTO resupply_items (resupply_id, batch_id, quantity, free_quantity, buy_price, total_price)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [resupplyId, batch_id, unitsReceived, bonusQuantity, buyPerUnit, purchaseTotal]);
        const creditResult = await client.query(`
            INSERT INTO credit_accounts (
                transaction_type, resupply_id, total_amount, paid_amount, balance_due,
                payment_status, payment_method, party_name, phone_number, due_date, created_by
            )
            VALUES ('PURCHASE', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING credit_account_id
        `, [
            resupplyId, purchaseTotal, roundedPaid, balanceDue, paymentStatus,
            paymentType, supplierResult.rows[0]?.name || 'Supplier',
            supplierResult.rows[0]?.phone || null, balanceDue > 0 ? due_date : null,
            current_user_id,
        ]);
        if (roundedPaid > 0) {
            await client.query(`
                INSERT INTO credit_payments (credit_account_id, amount, payment_method, recorded_by, notes)
                VALUES ($1, $2, 'CASH', $3, $4)
            `, [
                creditResult.rows[0].credit_account_id,
                roundedPaid,
                current_user_id,
                paymentType === 'FULL_CASH' ? 'Payment at stock receipt' : 'Initial payment at supplier credit receipt',
            ]);
        }
        await client.query(`
            INSERT INTO audit_logs (
                user_id, action, module, table_name, record_id, entity_type,
                entity_id, description, new_values, ip_address, user_agent, status
            )
            VALUES ($1, 'RESUPPLY_PAYMENT_RECORDED', 'FINANCE', 'resupplies', $2, 'purchase', $2, $3, $4::jsonb, $5, $6, 'SUCCESS')
        `, [
            current_user_id, resupplyId,
            `Purchase of ${medResult.rows[0].generic_name}: total ETB ${purchaseTotal.toFixed(2)}, paid ETB ${roundedPaid.toFixed(2)}, balance ETB ${balanceDue.toFixed(2)}.`,
            JSON.stringify({ payment_type: paymentType, total_amount: purchaseTotal, paid_amount: roundedPaid, balance_due: balanceDue, due_date: balanceDue > 0 ? due_date : null }),
            req.ipAddress || null, req.userAgent || null,
        ]);

        // Create Stock Movement with enriched columns
        await client.query(`
            INSERT INTO stock_movements (
                medicine_id, batch_id, user_id, movement_type, quantity,
                previous_stock, new_stock, reference_type, notes
            ) VALUES ($1, $2, $3, 'RESUPPLY', $4, $5, $6, 'RESUPPLY', $7)
        `, [
            medicineId, batch_id, current_user_id, stockDelta, previous_stock, new_stock,
            `Resupply: ${unitsReceived} ${PACKAGING_UNITS[unitKey]}${unitsReceived > 1 ? 's' : ''} × ${dosesPerUnit} dose(s) = ${totalSingleDoses} single doses added`
        ]);

        // Audit log inside the transaction
        await client.query(`
          INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, ip_address, user_agent, status)
          VALUES ($1, 'STOCK_RECEIVED', 'INVENTORY', 'batches', $2, 'batch', $2, $3, $4, $5, $6, 'SUCCESS')
        `, [
          current_user_id,
          batch_id,
          `Resupply: Added ${unitsReceived} ${PACKAGING_UNITS[unitKey]}(s) of ${medResult.rows[0].generic_name} (${totalSingleDoses} single doses, Batch: ${batchNumber})`,
          JSON.stringify({
            medicine_id: medicineId, batch_id, packaging_unit: unitKey,
            units_received: unitsReceived, doses_per_unit: dosesPerUnit,
            single_doses_added: totalSingleDoses,
            purchase_price_per_unit: buyPerUnit, selling_price_per_unit: sellPerUnit,
            purchase_price_per_dose: parseFloat(buyPriceStored.toFixed(4)),
            selling_price_per_dose: parseFloat(sellPriceStored.toFixed(4)),
            previous_stock, new_stock
          }),
          req.ipAddress || null,
          req.userAgent || null
        ]);

        await client.query('COMMIT');
        transactionOpen = false;
        // Real-time: refresh stock everywhere (POS, dashboard, reports).
        try { getIO().emit('data_updated', { topic: 'stock' }); } catch (_) {}
        res.status(201).json({
            message: 'Stock added successfully',
            batch_id,
            resupply_id: resupplyId,
            payment_status: paymentStatus,
            balance_due: balanceDue,
            packaging: {
                unit: unitKey,
                units_received: unitsReceived,
                doses_per_unit: dosesPerUnit,
                total_single_doses: totalSingleDoses,
                purchase_price_per_unit: buyPerUnit,
                selling_price_per_unit: sellPerUnit,
                purchase_price_per_dose: parseFloat(buyPriceStored.toFixed(4)),
                selling_price_per_dose: parseFloat(sellPriceStored.toFixed(4)),
            },
        });
    } catch (err) {
        if (transactionOpen) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('[ADD_STOCK] Rollback failed:', rollbackError.message);
            }
        }
        console.error('[ADD_STOCK]', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Failed to add stock' });
    } finally {
        client.release();
    }
};

// Get medicine-level total stock
// Supports server-side pagination and sorting
exports.getStock = async (req, res) => {
    try {
        const { search, page, limit, sortBy, sortOrder, pos } = req.query;

        /* Sorting configuration */
        const sortMap = {
            generic_name: 'm.generic_name',
            brand_name: 'm.brand_name',
            stock_on_hand: 'stock_on_hand',
            nearest_expiry: 'nearest_expiry',
            last_received: 'last_received',
            created_date: 'm.created_at',
        };
        const sortColumn = sortMap[sortBy] || 'm.generic_name';
        const order = sortOrder === 'desc' ? 'DESC' : 'ASC';

        if (pos === 'true' && !search) {
            const result = await db.query(`
                SELECT
                    b.batch_id,
                    m.medicine_id,
                    m.generic_name,
                    m.brand_name,
                    m.strength,
                    m.manufacturer,
                    m.image_url,
                    m.dosage_form,
                    m.base_unit,
                    m.route,
                    m.bottle_size_ml,
                    m.tube_capacity_g,
                    m.packaging_verified,
                    m.puff_capacity,
                    m.dispense_dose,
                    m.dispense_frequency,
                    m.dispense_duration_days,
                    m.description,
                    m.indications,
                    m.prescription_type,
                    m.sell_price_unit,
                    m.sell_price_strip,
                    m.sell_price_inner_box,
                    m.sell_price_outer_box,
                    m.units_per_strip,
                    m.strips_per_inner_box,
                    m.inner_boxes_per_outer_box,
                    m.allow_open_package,
                    m.status,
                    b.batch_number,
                    b.expiry_date,
                    b.barcode,
                    b.qr_code,
                    b.stock_quantity AS stock_on_hand,
                                        (
                                                SELECT COALESCE(SUM(alert_batch.stock_quantity), 0)
                                                FROM batches alert_batch
                                                WHERE alert_batch.medicine_id = m.medicine_id
                                                    AND alert_batch.status = 'ACTIVE'
                                                    AND (alert_batch.expiry_date IS NULL OR alert_batch.expiry_date >= CURRENT_DATE)
                                        ) AS usable_stock,
                                        (
                                                SELECT CEIL(GREATEST(
                                                        COALESCE(MAX(alert_batch.minimum_stock), 0),
                                                        /* Use the active shipment's received quantity as
                                                           the 5% reference.  Using the remaining balance
                                                           would make the warning threshold shrink with every
                                                           sale and could hide a genuine low-stock alert. */
                                                        CEIL(COALESCE(SUM(COALESCE(NULLIF(alert_batch.single_doses_received, 0), alert_batch.stock_quantity)), 0) * 0.05),
                                                        2 * GREATEST(1, COALESCE(MAX(alert_batch.units_per_package), 1))
                                                ) / GREATEST(1, COALESCE(MAX(alert_batch.units_per_package), 1)))
                                                * GREATEST(1, COALESCE(MAX(alert_batch.units_per_package), 1))
                                                FROM batches alert_batch
                                                WHERE alert_batch.medicine_id = m.medicine_id
                                                    AND alert_batch.status = 'ACTIVE'
                                                    AND (alert_batch.expiry_date IS NULL OR alert_batch.expiry_date >= CURRENT_DATE)
                                        ) AS low_stock_threshold,
                    (b.sell_price * GREATEST(b.units_per_package, 1)) AS current_price,
                    b.packaging_unit,
                    GREATEST(b.units_per_package, 1) AS strip_size,
                    b.bottle_size_ml AS batch_bottle_size_ml,
                    b.packaging_verified AS batch_packaging_verified,
                    b.status AS batch_status
                FROM batches b
                JOIN medicines m ON m.medicine_id = b.medicine_id
                WHERE m.status = 'ACTIVE'
                  AND b.status = 'ACTIVE'
                  AND b.stock_quantity > 0
                ORDER BY b.expiry_date ASC NULLS LAST, m.generic_name ASC, b.batch_id ASC
            `);
            return res.json(result.rows);
        }

        if (search) {
            const normalized = String(search).trim();
            const likeValue = `%${normalized}%`;
            const searchSortColumn = sortColumn === 'nearest_expiry'
                ? 'b.expiry_date'
                : sortColumn === 'last_received' ? 'b.created_at' : sortColumn;

            const result = await db.query(`
                SELECT
                    b.batch_id,
                    m.medicine_id,
                    m.generic_name,
                    m.brand_name,
                    m.strength,
                    m.manufacturer,
                    m.image_url,
                    m.dosage_form,
                    m.base_unit,
                    m.route,
                    m.bottle_size_ml,
                    m.tube_capacity_g,
                    m.packaging_verified,
                    m.puff_capacity,
                    m.dispense_dose,
                    m.dispense_frequency,
                    m.dispense_duration_days,
                    m.description,
                    m.indications,
                    m.prescription_type,
                    m.sell_price_unit,
                    m.sell_price_strip,
                    m.sell_price_inner_box,
                    m.sell_price_outer_box,
                    m.units_per_strip,
                    m.strips_per_inner_box,
                    m.inner_boxes_per_outer_box,
                    m.allow_open_package,
                    m.status,
                    b.batch_number,
                    b.expiry_date,
                    s.name AS supplier_name,
                    s.contact_info AS supplier_phone,
                    b.barcode,
                    b.qr_code,
                    b.stock_quantity AS stock_on_hand,
                    (b.sell_price * GREATEST(b.units_per_package, 1)) AS current_price,
                    b.packaging_unit,
                    b.units_per_package AS strip_size,
                    b.bottle_size_ml AS batch_bottle_size_ml,
                    b.packaging_verified AS batch_packaging_verified,
                    (b.stock_quantity / GREATEST(b.units_per_package, 1)) AS units_available,
                    b.status AS batch_status
                FROM batches b
                JOIN medicines m ON m.medicine_id = b.medicine_id
                LEFT JOIN suppliers s ON s.supplier_id = b.supplier_id
                WHERE b.status != 'INACTIVE'
                  AND ($3::boolean = FALSE OR (b.status = 'ACTIVE' AND b.stock_quantity > 0))
                  AND (
                    REPLACE(REPLACE(LOWER(CAST(b.barcode AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                    OR REPLACE(REPLACE(LOWER(CAST(b.qr_code AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                    OR REPLACE(REPLACE(LOWER(CAST(b.batch_number AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                    OR LOWER(COALESCE(b.barcode, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(b.qr_code, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.generic_name, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.brand_name, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.strength, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.manufacturer, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.description, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(m.indications, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(s.name, '')) LIKE LOWER($2)
                    OR LOWER(COALESCE(s.contact_info, '')) LIKE LOWER($2)
                    OR TO_CHAR(b.expiry_date, 'YYYY-MM-DD') LIKE LOWER($2)
                    OR REPLACE(REPLACE(LOWER(CAST(b.batch_number AS TEXT)), ' ', ''), '-', '') LIKE REPLACE(REPLACE(LOWER($2), ' ', ''), '-', '')
                  )
                ORDER BY
                    CASE
                        WHEN REPLACE(REPLACE(LOWER(CAST(b.barcode AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                          OR REPLACE(REPLACE(LOWER(CAST(b.qr_code AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                          OR REPLACE(REPLACE(LOWER(CAST(b.batch_number AS TEXT)), ' ', ''), '-', '') = REPLACE(REPLACE(LOWER($1), ' ', ''), '-', '')
                        THEN 0
                        ELSE 1
                    END,
                    ${searchSortColumn} ${order}
                LIMIT 50
            `, [normalized, likeValue, pos === 'true']);

            return res.json(result.rows);
        }

        /* Pagination mode */
        if (page && limit) {
            const limitNum = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 100);
            const pageNum = Math.max(parseInt(page, 10) || 1, 1);
            const offset = (pageNum - 1) * limitNum;

            const countRes = await db.query(
                `SELECT COUNT(*)::int AS total FROM medicines m`,
                []
            );
            const total = countRes.rows[0]?.total || 0;

            const result = await db.query(`
                SELECT
                    m.medicine_id,
                    m.generic_name,
                    m.brand_name,
                    m.strength,
                    m.image_url,
                    m.dosage_form,
                    m.base_unit,
                    m.created_at,
                    m.prescription_type,
                    COALESCE(SUM(b.stock_quantity), 0) AS stock_on_hand,
                    COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE' AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)), 0) AS usable_stock,
                    CEIL(GREATEST(
                        COALESCE(MAX(b.minimum_stock), 0),
                        CEIL(COALESCE(SUM(COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity)) FILTER (WHERE b.status = 'ACTIVE' AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)), 0) * 0.05),
                        2 * COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)
                    ) / GREATEST(1, COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)))
                    * GREATEST(1, COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)) AS low_stock_threshold,
                    MIN(b.expiry_date) FILTER (WHERE b.status = 'ACTIVE' AND b.expiry_date >= CURRENT_DATE) AS nearest_expiry,
                    MAX(b.created_at) AS last_received,
                    (
                        SELECT b2.sell_price * GREATEST(b2.units_per_package, 1)
                        FROM batches b2
                        WHERE b2.medicine_id = m.medicine_id
                          AND b2.stock_quantity > 0
                          AND b2.status = 'ACTIVE'
                        ORDER BY b2.expiry_date ASC
                        LIMIT 1
                    ) AS current_price,
                    (
                        SELECT b3.packaging_unit
                        FROM batches b3
                        WHERE b3.medicine_id = m.medicine_id
                          AND b3.stock_quantity > 0
                          AND b3.status = 'ACTIVE'
                        ORDER BY b3.expiry_date ASC
                        LIMIT 1
                    ) AS packaging_unit,
                    (
                        SELECT GREATEST(b4.units_per_package, 1)
                        FROM batches b4
                        WHERE b4.medicine_id = m.medicine_id
                          AND b4.stock_quantity > 0
                          AND b4.status = 'ACTIVE'
                        ORDER BY b4.expiry_date ASC
                        LIMIT 1
                    ) AS strip_size,
                    m.status
                FROM medicines m
                LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
                GROUP BY m.medicine_id, m.generic_name, m.brand_name, m.strength, m.created_at, m.prescription_type, m.status, m.image_url, m.dosage_form, m.base_unit
                ORDER BY ${sortColumn} ${order} NULLS LAST, m.generic_name ASC, m.medicine_id ASC
                LIMIT ${limitNum} OFFSET ${offset}
            `);

            return res.json({
                success: true,
                data: result.rows,
                pagination: {
                    page: pageNum,
                    limit: limitNum,
                    total,
                    totalPages: Math.max(1, Math.ceil(total / limitNum)),
                },
            });
        }

        /* Legacy full-list mode */
        const result = await db.query(`
            SELECT
                m.medicine_id,
                m.generic_name,
                m.brand_name,
                m.strength,
                m.created_at,
                m.base_unit,
                m.prescription_type,
                COALESCE(SUM(b.stock_quantity), 0) AS stock_on_hand,
                COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE' AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)), 0) AS usable_stock,
                CEIL(GREATEST(
                    COALESCE(MAX(b.minimum_stock), 0),
                    CEIL(COALESCE(SUM(COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity)) FILTER (WHERE b.status = 'ACTIVE' AND (b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE)), 0) * 0.05),
                    2 * COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)
                ) / GREATEST(1, COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)))
                * GREATEST(1, COALESCE(MAX(b.units_per_package) FILTER (WHERE b.status = 'ACTIVE'), 1)) AS low_stock_threshold,
                (
                    SELECT b2.sell_price * GREATEST(b2.units_per_package, 1)
                    FROM batches b2
                    WHERE b2.medicine_id = m.medicine_id
                      AND b2.stock_quantity > 0
                      AND b2.status = 'ACTIVE'
                    ORDER BY b2.expiry_date ASC
                    LIMIT 1
                ) AS current_price,
                (
                    SELECT b3.packaging_unit
                    FROM batches b3
                    WHERE b3.medicine_id = m.medicine_id
                      AND b3.stock_quantity > 0
                      AND b3.status = 'ACTIVE'
                    ORDER BY b3.expiry_date ASC
                    LIMIT 1
                ) AS packaging_unit,
                (
                    SELECT GREATEST(b4.units_per_package, 1)
                    FROM batches b4
                    WHERE b4.medicine_id = m.medicine_id
                      AND b4.stock_quantity > 0
                      AND b4.status = 'ACTIVE'
                    ORDER BY b4.expiry_date ASC
                    LIMIT 1
                ) AS strip_size,
                m.status
            FROM medicines m
            LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
            WHERE m.status = 'ACTIVE'
            GROUP BY m.medicine_id, m.generic_name, m.brand_name, m.strength, m.created_at, m.prescription_type, m.status, m.base_unit
            ORDER BY ${sortColumn} ${order} NULLS LAST, m.generic_name ASC, m.medicine_id ASC
        `);

        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};
// Get batch-level physical stock (Bin Card)
exports.getBinCard = async (req, res) => {
    try {
        const result = await db.query(`
            SELECT b.batch_id, m.generic_name as drug_name, b.batch_number,
                   s.name as supplier, b.expiry_date, b.stock_quantity,
                   b.buy_price, b.sell_price,
                   (b.stock_quantity * b.sell_price) as valuation,
                   b.packaging_unit, b.units_per_package,
                   (b.stock_quantity / GREATEST(b.units_per_package, 1)) as units_available
            FROM batches b
            JOIN medicines m ON b.medicine_id = m.medicine_id
            JOIN suppliers s ON b.supplier_id = s.supplier_id
            WHERE b.status != 'INACTIVE'
            ORDER BY b.expiry_date ASC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};

// Get complete stock movement history
// Supports server-side pagination
exports.getMovements = async (req, res) => {
    try {
        const { page, limit } = req.query;

        /* Pagination mode */
        if (page && limit) {
            const limitNum = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 100);
            const pageNum = Math.max(parseInt(page, 10) || 1, 1);
            const offset = (pageNum - 1) * limitNum;

            const countRes = await db.query(
                `SELECT COUNT(*)::int AS total FROM stock_movements`,
                []
            );
            const total = countRes.rows[0]?.total || 0;

            const result = await db.query(`
                SELECT sm.movement_id, sm.movement_date, m.generic_name as drug_name, b.batch_number,
                       sm.movement_type, sm.quantity, sm.previous_stock, sm.new_stock,
                       u.full_name as user_name, sm.notes as reference
                FROM stock_movements sm
                JOIN batches b ON sm.batch_id = b.batch_id
                JOIN medicines m ON b.medicine_id = m.medicine_id
                JOIN users u ON sm.user_id = u.user_id
                ORDER BY sm.movement_date DESC
                LIMIT ${limitNum} OFFSET ${offset}
            `);

            return res.json({
                success: true,
                data: result.rows,
                pagination: {
                    page: pageNum,
                    limit: limitNum,
                    total,
                    totalPages: Math.max(1, Math.ceil(total / limitNum)),
                },
            });
        }

        /* Legacy full-list mode */
        const result = await db.query(`
            SELECT sm.movement_id, sm.movement_date, m.generic_name as drug_name, b.batch_number,
                   sm.movement_type, sm.quantity, sm.previous_stock, sm.new_stock,
                   u.full_name as user_name, sm.notes as reference
            FROM stock_movements sm
            JOIN batches b ON sm.batch_id = b.batch_id
            JOIN medicines m ON b.medicine_id = m.medicine_id
            JOIN users u ON sm.user_id = u.user_id
            ORDER BY sm.movement_date DESC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};

// Get inventory alerts (near expiry, out of stock) and fast moving items
exports.getAlerts = async (req, res) => {
    try {
        // 1. Near Expiry (within 90 days)
        const nearExpiryResult = await db.query(`
            SELECT b.batch_id, m.generic_name, m.brand_name, b.batch_number, b.expiry_date, b.stock_quantity
            FROM batches b
            JOIN medicines m ON b.medicine_id = m.medicine_id
            WHERE b.expiry_date <= CURRENT_DATE + INTERVAL '90 days'
            AND b.expiry_date > CURRENT_DATE
            AND b.status = 'ACTIVE'
            ORDER BY b.expiry_date ASC
        `);

        // 2. Out of Stock / Low Stock. The threshold is package aware: a
        // configurable batch minimum, 5% of active received stock, or two
        // complete packages — whichever is safest. Expired stock is never
        // treated as available for this alert.
        const outOfStockResult = await db.query(`
            SELECT m.medicine_id, m.generic_name, m.brand_name,
                   COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
                     THEN b.stock_quantity ELSE 0 END), 0) AS usable_stock,
                   COALESCE(MAX(b.minimum_stock), 0) AS configured_minimum,
                   GREATEST(1, COALESCE(MAX(b.units_per_package), 1)) AS package_size,
                   CEIL(GREATEST(
                     COALESCE(MAX(b.minimum_stock), 0),
                     CEIL(COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
                       THEN COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity) ELSE 0 END), 0) * 0.05),
                     2 * GREATEST(1, COALESCE(MAX(b.units_per_package), 1))
                   ) / GREATEST(1, COALESCE(MAX(b.units_per_package), 1)))
                   * GREATEST(1, COALESCE(MAX(b.units_per_package), 1)) AS low_stock_threshold
            FROM medicines m
            LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status = 'ACTIVE'
            WHERE m.status = 'ACTIVE'
            GROUP BY m.medicine_id, m.generic_name, m.brand_name
            HAVING COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
              THEN b.stock_quantity ELSE 0 END), 0) <= CEIL(GREATEST(
                COALESCE(MAX(b.minimum_stock), 0),
                CEIL(COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
                  THEN COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity) ELSE 0 END), 0) * 0.05),
                2 * GREATEST(1, COALESCE(MAX(b.units_per_package), 1))
              ) / GREATEST(1, COALESCE(MAX(b.units_per_package), 1)))
              * GREATEST(1, COALESCE(MAX(b.units_per_package), 1))
        `);

        // 3. Fast Moving Items (Top 5)
        const fastMovingResult = await db.query(`
            SELECT m.brand_name, c.name as category, SUM(si.quantity) as total_sold
            FROM sale_items si
            JOIN batches b ON si.batch_id = b.batch_id
            JOIN medicines m ON b.medicine_id = m.medicine_id
            LEFT JOIN categories c ON m.category_id = c.category_id
            GROUP BY m.medicine_id, m.brand_name, c.name
            ORDER BY total_sold DESC
            LIMIT 5
        `);

        res.json({
            nearExpiryItems: nearExpiryResult.rows,
            nearExpiryCount: nearExpiryResult.rows.length,
            outOfStockItems: outOfStockResult.rows,
            outOfStockCount: outOfStockResult.rows.length,
            fastMoving: fastMovingResult.rows
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};

exports.getBinCardIndex = async (req, res) => {
    try {
        const { search, status } = req.query;
        let searchParam = search ? `%${search.toLowerCase()}%` : null;
        const result = await db.query(`
            SELECT 
              m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form,
              COALESCE(m.reorder_level, 0) as reorder_level, m.status,
              COUNT(DISTINCT b.batch_id) as batch_count,
              COALESCE(SUM(b.stock_quantity), 0) as total_stock,
              MIN(b.expiry_date) as earliest_expiry,
              c.name as category_name,
              CASE 
                WHEN COUNT(DISTINCT b.batch_id) = 0 THEN 'NO STOCK YET'
                WHEN COALESCE(SUM(b.stock_quantity), 0) = 0 THEN 'OUT'
                WHEN COALESCE(SUM(b.stock_quantity), 0) <= COALESCE(m.reorder_level, 0) THEN 'LOW'
                ELSE 'OK'
              END as stock_status
            FROM medicines m
            LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
            LEFT JOIN categories c ON m.category_id = c.category_id
            WHERE ($1::text IS NULL OR LOWER(m.generic_name) LIKE $1 OR LOWER(m.brand_name) LIKE $1)
            GROUP BY m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form, m.reorder_level, m.status, c.name
            ORDER BY m.generic_name ASC
        `, [searchParam]);
        
        let filtered = result.rows;
        if (status && status !== 'ALL') {
            filtered = filtered.filter(row => row.stock_status === status);
        }
        res.json(filtered);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};

exports.getBinCardDetail = async (req, res) => {
    try {
        const { medicine_id } = req.params;
        // Filters from query string
        const { batch_id, from_date, to_date, movement_type, user_id, order = 'ASC', page, limit } = req.query;
        const sortDir = order.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

        const medResult = await db.query(`
            SELECT m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form, m.route,
                   m.prescription_type, m.image_url, m.reorder_level, m.max_level, m.status,
                   c.name as category_name,
                   COALESCE(SUM(b.stock_quantity),0) as total_stock,
                   COUNT(DISTINCT b.batch_id) as batch_count,
                   MIN(b.expiry_date) FILTER (WHERE b.status != 'INACTIVE' AND b.expiry_date >= CURRENT_DATE AND b.stock_quantity > 0) as nearest_expiry,
                   SUM(CASE WHEN b.expiry_date <= CURRENT_DATE + INTERVAL '90 days' THEN 1 ELSE 0 END) as expiring_soon_count,
                   COALESCE(AVG(b.buy_price), 0) as avg_purchase_price,
                   COALESCE(SUM(b.stock_quantity * b.buy_price), 0) as stock_value
            FROM medicines m
            LEFT JOIN batches b ON b.medicine_id = m.medicine_id AND b.status = 'ACTIVE'
            LEFT JOIN categories c ON m.category_id = c.category_id
            WHERE m.medicine_id = $1
            GROUP BY m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form, m.route,
                     m.prescription_type, m.image_url, m.reorder_level, m.max_level, m.status, c.name
        `, [medicine_id]);

        if (medResult.rows.length === 0) {
            return res.status(404).json({ error: 'Medicine not found' });
        }

        /* Consumption analytics: AMC (Average Monthly Consumption) is derived
           from units sold over the last 90 days ÷ 3 — batch-level sales are
           aggregated up to the medicine, never mixed into medicine master data. */
        const usageRes = await db.query(`
            SELECT
                COALESCE(SUM(si.quantity), 0)::int AS units_90d,
                (SELECT COALESCE(SUM(si2.quantity), 0)::int
                   FROM sale_items si2
                   JOIN batches b2 ON si2.batch_id = b2.batch_id
                   JOIN sales s2 ON si2.sale_id = s2.sale_id
                  WHERE b2.medicine_id = $1 AND s2.status = 'COMPLETED'
                ) AS units_all_time,
                (SELECT MAX(s3.sale_date)
                   FROM sale_items si3
                   JOIN batches b3 ON si3.batch_id = b3.batch_id
                   JOIN sales s3 ON si3.sale_id = s3.sale_id
                  WHERE b3.medicine_id = $1 AND s3.status = 'COMPLETED'
                ) AS last_sold_at
            FROM sale_items si
            JOIN batches b ON si.batch_id = b.batch_id
            JOIN sales s ON si.sale_id = s.sale_id
            WHERE b.medicine_id = $1 AND s.status = 'COMPLETED'
              AND s.sale_date >= CURRENT_DATE - INTERVAL '90 days'
        `, [medicine_id]);
        const usage = usageRes.rows[0] || {};
        const amc = Math.round(((parseInt(usage.units_90d) || 0) / 3) * 10) / 10; // units/month
        const totalStock = parseInt(medResult.rows[0].total_stock) || 0;
        const reorderLevel = parseInt(medResult.rows[0].reorder_level) || 0;
        const monthsOfCover = amc > 0 ? Math.round((totalStock / amc) * 10) / 10 : null;
        
        // Build dynamic WHERE clauses for ledger filters
        const conditions = ['b.medicine_id = $1'];
        const params = [medicine_id];
        let i = 2;
        if (batch_id) { conditions.push(`sm.batch_id = $${i++}`); params.push(batch_id); }
        if (from_date) { conditions.push(`sm.movement_date >= $${i++}`); params.push(from_date); }
        if (to_date) { conditions.push(`sm.movement_date <= $${i++} + INTERVAL '1 day'`); params.push(to_date); }
        if (movement_type) { conditions.push(`sm.movement_type = $${i++}`); params.push(movement_type); }
        if (user_id) { conditions.push(`sm.user_id = $${i++}`); params.push(user_id); }

        /* Pagination for the ledger */
        const limitNum = page && limit
            ? Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500)
            : 500;
        const ledgerPageNum = page && limit
            ? Math.max(parseInt(page, 10) || 1, 1)
            : 1;
        const ledgerOffset = (ledgerPageNum - 1) * limitNum;

        /* Count total ledger rows when paginating */
        let ledgerTotal = null;
        if (page && limit) {
            const countRes = await db.query(
                `SELECT COUNT(*)::int AS total FROM stock_movements sm
                 JOIN batches b ON sm.batch_id = b.batch_id
                 WHERE ${conditions.join(' AND ')}`,
                params
            );
            ledgerTotal = countRes.rows[0]?.total || 0;
        }

        const ledgerResult = await db.query(`
            SELECT 
              sm.movement_id,
              sm.movement_date,
              sm.movement_type,
              sm.reference_type,
              sm.reference_id,
              sm.reason,
              sm.batch_id,
              b.batch_number,
              b.expiry_date as batch_expiry,
              CASE WHEN sm.quantity > 0 AND sm.movement_type NOT IN ('ADJUSTMENT','PHYSICAL_COUNT') THEN sm.quantity ELSE 0 END as stock_in,
              CASE WHEN sm.quantity < 0 AND sm.movement_type NOT IN ('ADJUSTMENT','PHYSICAL_COUNT') THEN ABS(sm.quantity) ELSE 0 END as stock_out,
              CASE WHEN sm.movement_type IN ('ADJUSTMENT','PHYSICAL_COUNT') THEN sm.quantity ELSE 0 END as adjustment,
              sm.previous_stock as balance_before,
              sm.new_stock as balance,
              s.name as source,
              u.full_name as user_name,
              u.username,
              sm.notes
            FROM stock_movements sm
            JOIN batches b ON sm.batch_id = b.batch_id
            LEFT JOIN suppliers s ON b.supplier_id = s.supplier_id
            LEFT JOIN users u ON sm.user_id = u.user_id
            WHERE ${conditions.join(' AND ')}
            ORDER BY sm.movement_date ${sortDir}, sm.movement_id ${sortDir}
            LIMIT ${limitNum} OFFSET ${ledgerOffset}
        `, params);


        const batchesResult = await db.query(`
            SELECT b.batch_id, b.medicine_id, b.batch_number, b.stock_quantity, b.expiry_date,
                   b.supplier_id, b.buy_price, b.sell_price, b.minimum_stock, b.maximum_stock,
                   b.shelf_location, b.manufacture_date, b.packaging_verified, b.bottle_size_ml,
                   b.invoice_id,
                   s.name as supplier_name,
                   b.barcode, b.qr_code, b.abc_category, b.ven_category,
                   b.packaging_unit, b.units_per_package,
                   (b.stock_quantity / GREATEST(b.units_per_package, 1)) as units_available,
                   receipt.resupply_id, receipt.receipt_quantity,
                   receipt.free_quantity, receipt.receipt_buy_price,
                   receipt.resupply_date, receipt.invoice_number,
                   ca.total_amount AS receipt_total_amount,
                   ca.paid_amount AS receipt_paid_amount,
                   ca.balance_due AS receipt_balance_due,
                   ca.payment_status AS receipt_payment_status,
                   receipt.payment_date AS receipt_payment_date,
                   receipt.payment_method AS receipt_payment_method,
                   si.total_amount AS invoice_total_amount,
                   si.paid_amount AS invoice_paid_amount,
                   si.balance_due AS invoice_balance_due
            FROM batches b
            LEFT JOIN suppliers s ON b.supplier_id = s.supplier_id
            LEFT JOIN LATERAL (
                SELECT ri.quantity AS receipt_quantity,
                       ri.free_quantity, ri.buy_price AS receipt_buy_price,
                       r.resupply_id, r.resupply_date, r.invoice_number,
                       COALESCE(
                           (SELECT MAX(sip.payment_date)
                            FROM supplier_invoice_payments sip
                            WHERE sip.receipt_batch_id = b.batch_id),
                           (SELECT MAX(cp.payment_date)::date
                            FROM credit_payments cp
                            JOIN credit_accounts paid_account
                              ON paid_account.credit_account_id = cp.credit_account_id
                            WHERE paid_account.resupply_id = r.resupply_id
                              AND paid_account.transaction_type = 'PURCHASE')
                       ) AS payment_date,
                       COALESCE(
                           (SELECT sip.payment_method
                            FROM supplier_invoice_payments sip
                            WHERE sip.receipt_batch_id = b.batch_id
                            ORDER BY sip.payment_date DESC, sip.payment_id DESC
                            LIMIT 1),
                           (SELECT cp.payment_method
                            FROM credit_payments cp
                            JOIN credit_accounts paid_account
                              ON paid_account.credit_account_id = cp.credit_account_id
                            WHERE paid_account.resupply_id = r.resupply_id
                              AND paid_account.transaction_type = 'PURCHASE'
                            ORDER BY cp.payment_date DESC, cp.credit_payment_id DESC
                            LIMIT 1)
                       ) AS payment_method
                FROM resupply_items ri
                JOIN resupplies r ON r.resupply_id = ri.resupply_id
                WHERE ri.batch_id = b.batch_id
                ORDER BY r.created_at DESC, ri.resupply_item_id DESC
                LIMIT 1
            ) receipt ON TRUE
            LEFT JOIN credit_accounts ca
              ON ca.resupply_id = receipt.resupply_id AND ca.transaction_type = 'PURCHASE'
            LEFT JOIN supplier_invoices si ON si.invoice_id = b.invoice_id
            WHERE b.medicine_id = $1 AND b.status != 'INACTIVE'
            ORDER BY b.expiry_date ASC
        `, [medicine_id]);

                                                res.json({
                    medicine: { ...medResult.rows[0], amc, months_of_cover: monthsOfCover, units_sold_all_time: parseInt(usage.units_all_time) || 0, last_sold_at: usage.last_sold_at || null },
                    ledger: ledgerResult.rows,
                    ledgerPagination: ledgerTotal !== null ? {
                        total: ledgerTotal,
                        totalPages: Math.max(1, Math.ceil(ledgerTotal / limitNum)),
                    } : null,
                    batches: batchesResult.rows
                });
    } catch (err) {
        console.error('BinCardDetail Error:', err);
        res.status(500).json({ error: 'Database error in getBinCardDetail' });
    }
};

exports.getDataQuality = async (_req, res) => {
    try {
        const [medicines, batches] = await Promise.all([
            db.query(`
                SELECT m.*, c.name AS category_name, sc.name AS sub_category_name,
                       COALESCE(SUM(b.stock_quantity) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS stock_on_hand,
                       COUNT(b.batch_id) FILTER (WHERE b.status <> 'INACTIVE')::int AS batch_count
                FROM medicines m
                LEFT JOIN batches b ON b.medicine_id = m.medicine_id AND b.status <> 'INACTIVE'
                LEFT JOIN categories c ON c.category_id = m.category_id
                LEFT JOIN sub_categories sc ON sc.sub_category_id = m.sub_category_id
                GROUP BY m.medicine_id, c.name, sc.name
                ORDER BY m.generic_name ASC, m.medicine_id ASC
            `),
            db.query(`
                SELECT b.batch_id, b.medicine_id, b.supplier_id, b.batch_number,
                       b.manufacture_date, b.expiry_date, b.buy_price, b.sell_price,
                       b.stock_quantity, b.barcode, b.qr_code, b.packaging_unit,
                       b.units_per_package, b.single_doses_received, b.bottle_size_ml, b.packaging_verified,
                       b.status AS batch_status, s.name AS supplier_name,
                       m.generic_name, m.brand_name, m.strength, m.dosage_form,
                       m.base_unit, m.status AS medicine_status
                FROM batches b
                JOIN medicines m ON m.medicine_id = b.medicine_id
                LEFT JOIN suppliers s ON s.supplier_id = b.supplier_id
                WHERE b.status <> 'INACTIVE'
                ORDER BY m.generic_name ASC, b.expiry_date ASC NULLS LAST, b.batch_id ASC
            `),
        ]);
        res.json({ medicines: medicines.rows, batches: batches.rows });
    } catch (err) {
        console.error('[INVENTORY_DATA_QUALITY]', err.message);
        res.status(500).json({ error: 'Could not load inventory data quality records.' });
    }
};

exports.updateBatchMetadata = async (req, res) => {
    const client = await db.getClient();
    try {
        const batchId = Number.parseInt(req.params.batch_id, 10);
        const userId = req.user?.user_id;
        if (!Number.isInteger(batchId) || batchId <= 0) {
            throw Object.assign(new Error('Invalid batch ID.'), { status: 400 });
        }
        if (!userId) {
            throw Object.assign(new Error('Authenticated staff account required.'), { status: 401 });
        }

        await client.query('BEGIN');
        const current = await client.query(
            `SELECT batch_id, medicine_id, supplier_id, batch_number, manufacture_date,
                    expiry_date, buy_price, sell_price, minimum_stock, maximum_stock,
                    shelf_location, packaging_unit, units_per_package, bottle_size_ml,
                    abc_category, ven_category, barcode, qr_code, packaging_verified,
                    invoice_id
               FROM batches WHERE batch_id = $1 FOR UPDATE`,
            [batchId]
        );
        if (!current.rows.length) {
            throw Object.assign(new Error('Batch not found.'), { status: 404 });
        }

        const set = [];
        const values = [];
        const push = (column, value) => {
            values.push(value);
            set.push(`${column} = $${values.length}`);
        };
        const body = req.body || {};
        const protectedField = ['stock_quantity', 'quantity']
            .find((field) => Object.prototype.hasOwnProperty.call(body, field));
        if (protectedField) {
            throw Object.assign(new Error(`${protectedField} cannot be changed through batch metadata editing.`), { status: 400 });
        }

        if (body.batch_number !== undefined) {
            const batchNumber = String(body.batch_number || '').trim();
            if (!batchNumber) throw Object.assign(new Error('Batch number is required.'), { status: 400 });
            push('batch_number', batchNumber);
        }
        if (body.expiry_date !== undefined) {
            const expiry = String(body.expiry_date || '').trim();
            if (!isValidIsoDate(expiry)) {
                throw Object.assign(new Error('Enter a valid batch expiry date.'), { status: 400 });
            }
            push('expiry_date', expiry);
        }
        if (body.manufacture_date !== undefined) {
            const manufactureDate = String(body.manufacture_date || '').trim();
            if (manufactureDate && !isValidIsoDate(manufactureDate)) {
                throw Object.assign(new Error('Enter a valid manufacture date.'), { status: 400 });
            }
            push('manufacture_date', manufactureDate || null);
        }
        if (body.supplier_id !== undefined) {
            const supplierId = Number(body.supplier_id);
            if (!Number.isInteger(supplierId) || supplierId <= 0) {
                throw Object.assign(new Error('Select a valid supplier.'), { status: 400 });
            }
            const supplier = await client.query(
                'SELECT supplier_id, status FROM suppliers WHERE supplier_id = $1',
                [supplierId]
            );
            const unchangedInactiveSupplier = Number(current.rows[0].supplier_id) === supplierId && supplier.rows[0]?.status === 'INACTIVE';
            if (!supplier.rows.length || (supplier.rows[0].status !== 'ACTIVE' && !unchangedInactiveSupplier)) {
                throw Object.assign(new Error('Selected supplier is unavailable.'), { status: 400 });
            }
            if (supplierId !== Number(current.rows[0].supplier_id)) {
                const receipt = await client.query(
                    'SELECT 1 FROM resupply_items WHERE batch_id = $1 LIMIT 1',
                    [batchId]
                );
                if (current.rows[0].invoice_id || receipt.rows.length > 0) {
                    throw Object.assign(new Error('Supplier cannot be changed for a batch linked to an invoice or stock receipt. Edit the linked supplier account or receipt instead.'), { status: 409 });
                }
            }
            push('supplier_id', supplierId);
        }
        if (body.barcode !== undefined) {
            const barcode = String(body.barcode || '').trim();
            if (barcode.length > 100) throw Object.assign(new Error('Barcode must be 100 characters or fewer.'), { status: 400 });
            push('barcode', barcode || null);
        }
        if (body.qr_code !== undefined) {
            const qrCode = String(body.qr_code || '').trim();
            if (qrCode.length > 4000) throw Object.assign(new Error('QR code must be 4,000 characters or fewer.'), { status: 400 });
            push('qr_code', qrCode || null);
        }
        for (const field of ['buy_price', 'sell_price']) {
            if (body[field] !== undefined) {
                const price = Number(body[field]);
                if (!isCurrencyAmount(price) || price <= 0) {
                    throw Object.assign(new Error(`${field === 'buy_price' ? 'Purchase' : 'Selling'} price per base unit must be greater than zero.`), { status: 400 });
                }
                push(field, price);
            }
        }
        if (body.packaging_unit !== undefined) {
            const packagingUnit = String(body.packaging_unit || '').toUpperCase();
            if (!['SINGLE_DOSE', 'STRIP'].includes(packagingUnit)) {
                throw Object.assign(new Error('Packaging unit must be Single Dose or Strip.'), { status: 400 });
            }
            push('packaging_unit', packagingUnit);
        }
        if (body.units_per_package !== undefined) {
            const units = Number(body.units_per_package);
            if (!Number.isSafeInteger(units) || units < 1 || units > 2147483647) {
                throw Object.assign(new Error('Units per package must be a positive whole number.'), { status: 400 });
            }
            push('units_per_package', units);
        }
        if (body.bottle_size_ml !== undefined) {
            const size = body.bottle_size_ml === null || body.bottle_size_ml === '' ? null : Number(body.bottle_size_ml);
            if (size !== null && (!Number.isFinite(size) || size <= 0)) {
                throw Object.assign(new Error('Bottle size must be greater than zero mL.'), { status: 400 });
            }
            push('bottle_size_ml', size);
        }
        for (const field of ['minimum_stock', 'maximum_stock']) {
            if (body[field] !== undefined) {
                const quantity = body[field] === null || body[field] === '' ? null : Number(body[field]);
                if (quantity !== null && (!Number.isSafeInteger(quantity) || quantity < 0)) {
                    throw Object.assign(new Error(`${field === 'minimum_stock' ? 'Minimum' : 'Maximum'} stock must be a non-negative whole number.`), { status: 400 });
                }
                push(field, quantity);
            }
        }
        const effectiveMinimum = body.minimum_stock === undefined
            ? Number(current.rows[0].minimum_stock || 0)
            : Number(body.minimum_stock || 0);
        const effectiveMaximum = body.maximum_stock === undefined
            ? current.rows[0].maximum_stock
            : body.maximum_stock === null || body.maximum_stock === '' ? null : Number(body.maximum_stock);
        if (effectiveMaximum !== null && Number(effectiveMaximum) < effectiveMinimum) {
            throw Object.assign(new Error('Maximum stock must be greater than or equal to minimum stock.'), { status: 400 });
        }
        if (body.shelf_location !== undefined) {
            const location = String(body.shelf_location || '').trim();
            if (location.length > 100) throw Object.assign(new Error('Shelf location must be 100 characters or fewer.'), { status: 400 });
            push('shelf_location', location || null);
        }
        for (const [field, allowed] of [
            ['abc_category', ['A', 'B', 'C']],
            ['ven_category', ['V', 'E', 'N']],
        ]) {
            if (body[field] !== undefined) {
                const value = String(body[field] || '').toUpperCase() || null;
                if (value && !allowed.includes(value)) {
                    throw Object.assign(new Error(`Invalid ${field === 'abc_category' ? 'ABC' : 'VEN'} category.`), { status: 400 });
                }
                push(field, value);
            }
        }
        if (body.packaging_verified !== undefined) {
            push('packaging_verified', body.packaging_verified === true || body.packaging_verified === 'true');
        }
        const effectivePackagingUnit = String(body.packaging_unit ?? current.rows[0].packaging_unit).toUpperCase();
        const effectiveUnitsPerPackage = Number(body.units_per_package ?? current.rows[0].units_per_package);
        if (effectivePackagingUnit === 'STRIP' && effectiveUnitsPerPackage < 2) {
            throw Object.assign(new Error('A strip must contain at least two base units.'), { status: 400 });
        }
        if (!set.length) throw Object.assign(new Error('No editable batch metadata was provided.'), { status: 400 });

        values.push(batchId);
        const updated = await client.query(`
            UPDATE batches SET ${set.join(', ')}, updated_at = CURRENT_TIMESTAMP
            WHERE batch_id = $${values.length}
            RETURNING batch_id, medicine_id, supplier_id, batch_number, expiry_date,
                      buy_price, sell_price, stock_quantity, barcode, qr_code,
                      packaging_unit, units_per_package, bottle_size_ml,
                      minimum_stock, maximum_stock, shelf_location, manufacture_date,
                      abc_category, ven_category, packaging_verified
        `, values);
        await client.query(`
            INSERT INTO audit_logs (user_id, action, module, table_name, record_id, old_values, new_values, ip_address, user_agent, session_id)
            VALUES ($1, 'BATCH_METADATA_UPDATED', 'INVENTORY', 'batches', $2, $3, $4, $5, $6, $7)
        `, [userId, batchId, JSON.stringify(current.rows[0]), JSON.stringify(body),
            req.ipAddress || null, req.userAgent || null, req.sessionId || null]);
        await client.query('COMMIT');
        try { getIO().emit('data_updated', { topic: 'inventory' }); } catch (_) {}
        res.json(updated.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(err.status || 400).json({ error: err.message || 'Could not update batch metadata.' });
    } finally {
        client.release();
    }
};

exports.updateResupplyForBatch = async (req, res) => {
    const client = await db.getClient();
    let transactionOpen = false;
    try {
        const batchId = Number.parseInt(req.params.batch_id, 10);
        const userId = req.user?.user_id;
        const quantity = Number(req.body?.quantity);
        const freeQuantity = Number(req.body?.free_quantity ?? 0);
        const buyPrice = Number(req.body?.buy_price);
        const sellPrice = Number(req.body?.sell_price);
        const batchNumber = String(req.body?.batch_number || '').trim();
        const expiryDate = String(req.body?.expiry_date || '').trim();
        const receivedDate = String(req.body?.received_date || '').trim();

        if (!Number.isSafeInteger(batchId) || batchId <= 0) {
            throw Object.assign(new Error('Invalid batch ID.'), { status: 400 });
        }
        if (!userId) throw Object.assign(new Error('Authenticated staff account required.'), { status: 401 });
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) {
            throw Object.assign(new Error('Received quantity must be a positive whole number.'), { status: 400 });
        }
        if (!Number.isSafeInteger(freeQuantity) || freeQuantity < 0 || freeQuantity > 2147483647) {
            throw Object.assign(new Error('Free quantity must be a non-negative whole number.'), { status: 400 });
        }
        if (!isCurrencyAmount(buyPrice) || buyPrice <= 0 ||
            !isCurrencyAmount(sellPrice) || sellPrice <= 0) {
            throw Object.assign(new Error('Enter valid purchase and selling prices.'), { status: 400 });
        }
        if (!batchNumber || batchNumber.length > 100) {
            throw Object.assign(new Error('Batch number is required and must be 100 characters or fewer.'), { status: 400 });
        }
        if (!isValidIsoDate(expiryDate) || !isValidIsoDate(receivedDate)) {
            throw Object.assign(new Error('Enter valid expiry and receipt dates.'), { status: 400 });
        }

        await client.query('BEGIN');
        transactionOpen = true;
        const receiptResult = await client.query(`
            SELECT b.batch_id, b.medicine_id, b.supplier_id, b.batch_number,
                   b.stock_quantity, b.single_doses_received, b.units_per_package,
                   b.packaging_unit, b.buy_price, b.sell_price, b.expiry_date,
                   b.barcode, b.qr_code, b.abc_category, b.ven_category,
                   b.minimum_stock, b.shelf_location, b.bottle_size_ml,
                   ri.resupply_item_id, ri.resupply_id, ri.quantity AS old_quantity,
                   ri.free_quantity AS old_free_quantity, ri.buy_price AS old_buy_price,
                   ri.total_price AS old_total_price, r.resupply_date,
                   r.invoice_number, r.total_amount AS old_resupply_total, r.status AS resupply_status,
                   b.invoice_id
            FROM batches b
            JOIN resupply_items ri ON ri.batch_id = b.batch_id
            JOIN resupplies r ON r.resupply_id = ri.resupply_id
            WHERE b.batch_id = $1
            FOR UPDATE OF b, ri, r
        `, [batchId]);
        const receipt = receiptResult.rows[0];
        if (!receipt) throw Object.assign(new Error('Resupply record not found for this batch.'), { status: 404 });
        if (receipt.resupply_status !== 'COMPLETED') {
            throw Object.assign(new Error('Only completed stock receipts can be edited.'), { status: 409 });
        }

        const oldPackageSize = Math.max(1, Number(receipt.units_per_package) || 1);
        const packageSize = req.body?.units_per_package === undefined
            ? oldPackageSize
            : Number(req.body.units_per_package);
        const packagingUnit = String(req.body?.packaging_unit ?? receipt.packaging_unit ?? 'SINGLE_DOSE').toUpperCase();
        if (!Number.isSafeInteger(packageSize) || packageSize < 1 || packageSize > 2147483647) {
            throw Object.assign(new Error('Units per package must be a positive whole number.'), { status: 400 });
        }
        if (!['SINGLE_DOSE', 'STRIP'].includes(packagingUnit) || (packagingUnit === 'STRIP' && packageSize < 2)) {
            throw Object.assign(new Error('Choose a supported package type and conversion.'), { status: 400 });
        }
        const oldStock = Number(receipt.stock_quantity);
        const oldReceived = Number(receipt.single_doses_received ?? oldStock);
        const oldReceiptUnits = Number(receipt.old_quantity) * oldPackageSize + Number(receipt.old_free_quantity);
        const correctedReceiptUnits = quantity * packageSize + freeQuantity;
        const stockDifference = correctedReceiptUnits - oldReceiptUnits;
        const newStock = oldStock + stockDifference;
        const newReceived = oldReceived + stockDifference;
        if (!Number.isSafeInteger(newStock) || newStock < 0 || newStock > 2147483647 ||
            !Number.isSafeInteger(newReceived) || newReceived < 0 || newReceived > 2147483647) {
            throw Object.assign(new Error('The corrected receipt would make stock negative or invalid. Check whether units from this receipt have already been sold or adjusted.'), { status: 409 });
        }

        const newReceiptTotal = Number((quantity * buyPrice).toFixed(2));
        const oldReceiptTotal = Number(receipt.old_total_price);
        const newResupplyTotal = Number((
            Number(receipt.old_resupply_total) - oldReceiptTotal + newReceiptTotal
        ).toFixed(2));
        const invoice = receipt.invoice_id
            ? (await client.query('SELECT * FROM supplier_invoices WHERE invoice_id = $1 FOR UPDATE', [receipt.invoice_id])).rows[0]
            : null;
        const newInvoiceTotal = invoice
            ? Number((Number(invoice.total_amount) - oldReceiptTotal + newReceiptTotal).toFixed(2))
            : null;
        if (invoice && newInvoiceTotal < Number(invoice.paid_amount)) {
            throw Object.assign(new Error('The corrected invoice total cannot be less than payments already recorded.'), { status: 409 });
        }
        const creditResult = await client.query(`
            SELECT credit_account_id, paid_amount
            FROM credit_accounts
            WHERE resupply_id = $1 AND transaction_type = 'PURCHASE'
            FOR UPDATE
        `, [receipt.resupply_id]);
        const creditAccount = creditResult.rows[0] || null;
        const paidOnReceipt = Number(creditAccount?.paid_amount || 0);
        if (creditAccount && newResupplyTotal < paidOnReceipt) {
            throw Object.assign(new Error('The corrected receipt total cannot be less than payments already allocated to this receipt.'), { status: 409 });
        }
        const bottleSize = req.body?.bottle_size_ml === undefined
            ? receipt.bottle_size_ml : req.body.bottle_size_ml === null || req.body.bottle_size_ml === ''
                ? null : Number(req.body.bottle_size_ml);
        if (bottleSize !== undefined && bottleSize !== null && (!Number.isFinite(bottleSize) || bottleSize <= 0)) {
            throw Object.assign(new Error('Bottle size must be greater than zero mL.'), { status: 400 });
        }
        const minimumStock = req.body?.minimum_stock === undefined ? Number(receipt.minimum_stock || 0) : Number(req.body.minimum_stock);
        if (minimumStock !== undefined && (!Number.isSafeInteger(minimumStock) || minimumStock < 0)) {
            throw Object.assign(new Error('Minimum stock must be a non-negative whole number.'), { status: 400 });
        }
        const barcode = req.body?.barcode === undefined ? receipt.barcode : String(req.body.barcode || '').trim() || null;
        const qrCode = req.body?.qr_code === undefined ? receipt.qr_code : String(req.body.qr_code || '').trim() || null;
        if (barcode && barcode.length > 100) {
            throw Object.assign(new Error('Barcode must be 100 characters or fewer.'), { status: 400 });
        }
        if (qrCode && qrCode.length > 4000) {
            throw Object.assign(new Error('QR code must be 4,000 characters or fewer.'), { status: 400 });
        }
        const abcCategory = req.body?.abc_category === undefined ? receipt.abc_category : String(req.body.abc_category || '').toUpperCase() || null;
        const venCategory = req.body?.ven_category === undefined ? receipt.ven_category : String(req.body.ven_category || '').toUpperCase() || null;
        if (abcCategory && !['A', 'B', 'C'].includes(abcCategory)) {
            throw Object.assign(new Error('Invalid ABC category.'), { status: 400 });
        }
        if (venCategory && !['V', 'E', 'N'].includes(venCategory)) {
            throw Object.assign(new Error('Invalid VEN category.'), { status: 400 });
        }
        const shelfLocation = req.body?.shelf_location === undefined
            ? receipt.shelf_location : String(req.body.shelf_location || '').trim() || null;
        if (shelfLocation && shelfLocation.length > 100) {
            throw Object.assign(new Error('Shelf location must be 100 characters or fewer.'), { status: 400 });
        }
        const invoiceNumber = req.body?.invoice_number === undefined
            ? receipt.invoice_number : String(req.body.invoice_number || '').trim() || null;
        if (invoiceNumber && invoiceNumber.length > 100) {
            throw Object.assign(new Error('Invoice/reference number must be 100 characters or fewer.'), { status: 400 });
        }
        if (receipt.invoice_id && invoiceNumber !== receipt.invoice_number) {
            throw Object.assign(new Error('The FS number belongs to the shared supplier invoice and cannot be changed while editing this receipt.'), { status: 409 });
        }

        await client.query(`
            UPDATE batches
            SET batch_number = $1, expiry_date = $2,
                buy_price = $3 / $4, sell_price = $5 / $6,
                stock_quantity = $7, single_doses_received = $8,
                units_per_package = $9, packaging_unit = $10,
                barcode = $11, qr_code = $12, abc_category = $13,
                ven_category = $14, minimum_stock = $15,
                shelf_location = $16, bottle_size_ml = $17,
                status = CASE WHEN $7 = 0 AND status = 'ACTIVE' THEN 'DEPLETED'
                              WHEN $7 > 0 AND status = 'DEPLETED' THEN 'ACTIVE'
                              ELSE status END,
                updated_at = CURRENT_TIMESTAMP
            WHERE batch_id = $18
        `, [
            batchNumber, expiryDate, newReceiptTotal, correctedReceiptUnits,
            sellPrice, packageSize, newStock, newReceived, packageSize, packagingUnit,
            barcode, qrCode, abcCategory, venCategory, minimumStock, shelfLocation,
            bottleSize, batchId,
        ]);
        await client.query(`
            UPDATE resupply_items
            SET quantity = $1, free_quantity = $2, buy_price = $3, total_price = $4
            WHERE resupply_item_id = $5
        `, [quantity, freeQuantity, buyPrice, newReceiptTotal, receipt.resupply_item_id]);
        await client.query(`
            UPDATE resupplies
            SET resupply_date = $1, total_amount = $2, invoice_number = $3
            WHERE resupply_id = $4
        `, [receivedDate, newResupplyTotal, invoiceNumber, receipt.resupply_id]);

        if (creditAccount) {
            const creditBalance = Number((newResupplyTotal - paidOnReceipt).toFixed(2));
            const creditStatus = creditBalance === 0 ? 'PAID' : paidOnReceipt > 0 ? 'PARTIAL' : 'UNPAID';
            await client.query(`
                UPDATE credit_accounts
                SET total_amount = $1, balance_due = $2, payment_status = $3,
                    updated_at = CURRENT_TIMESTAMP
                WHERE credit_account_id = $4
            `, [newResupplyTotal, creditBalance, creditStatus, creditAccount.credit_account_id]);
        }
        if (invoice) {
            const invoicePaid = Number(invoice.paid_amount);
            const invoiceBalance = Number((newInvoiceTotal - invoicePaid).toFixed(2));
            const invoiceStatus = invoiceBalance === 0 ? 'PAID' : invoicePaid > 0 ? 'PARTIAL' : 'UNPAID';
            await client.query(`
                UPDATE supplier_invoices
                SET total_amount = $1, balance_due = $2, payment_status = $3,
                    updated_at = CURRENT_TIMESTAMP
                WHERE invoice_id = $4
            `, [newInvoiceTotal, invoiceBalance, invoiceStatus, receipt.invoice_id]);
        }
        if (stockDifference !== 0) {
            await client.query(`
                INSERT INTO stock_movements
                    (medicine_id, batch_id, user_id, movement_type, quantity, previous_stock,
                     new_stock, reference_type, reason, notes)
                VALUES ($1, $2, $3, 'ADJUSTMENT', $4, $5, $6, 'RESUPPLY_EDIT',
                        'RESUPPLY_CORRECTION', $7)
            `, [receipt.medicine_id, batchId, userId, stockDifference, oldStock, newStock,
                `Receipt correction ${receipt.resupply_id}: stock ${oldStock} → ${newStock}`]);
        }
        await client.query(`
            INSERT INTO audit_logs
                (user_id, action, module, table_name, record_id, entity_type, entity_id,
                 description, old_values, new_values, ip_address, user_agent, session_id, status)
            VALUES ($1, 'RESUPPLY_EDITED', 'INVENTORY', 'resupplies', $2, 'resupply', $2,
                    $3, $4::jsonb, $5::jsonb, $6, $7, $8, 'SUCCESS')
        `, [
            userId, receipt.resupply_id, `Corrected receipt ${receipt.resupply_id} for batch ${batchNumber}.`,
            JSON.stringify({
                batch_number: receipt.batch_number, expiry_date: receipt.expiry_date,
                sell_price_per_dose: Number(receipt.sell_price),
                quantity: Number(receipt.old_quantity), free_quantity: Number(receipt.old_free_quantity),
                buy_price: Number(receipt.old_buy_price), total: oldReceiptTotal,
                stock_quantity: oldStock, received_date: receipt.resupply_date,
                units_per_package: oldPackageSize, packaging_unit: receipt.packaging_unit,
                barcode: receipt.barcode, qr_code: receipt.qr_code,
                abc_category: receipt.abc_category, ven_category: receipt.ven_category,
                minimum_stock: Number(receipt.minimum_stock || 0),
                shelf_location: receipt.shelf_location, bottle_size_ml: receipt.bottle_size_ml,
                invoice_number: receipt.invoice_number,
            }),
            JSON.stringify({
                batch_number: batchNumber, expiry_date: expiryDate, quantity, free_quantity: freeQuantity,
                sell_price_per_dose: Number((sellPrice / packageSize).toFixed(4)),
                buy_price: buyPrice, total: newReceiptTotal, stock_quantity: newStock,
                received_date: receivedDate, stock_difference: stockDifference,
                units_per_package: packageSize, packaging_unit: packagingUnit,
                barcode, qr_code: qrCode, abc_category: abcCategory, ven_category: venCategory,
                minimum_stock: minimumStock, shelf_location: shelfLocation,
                bottle_size_ml: bottleSize, invoice_number: invoiceNumber,
            }),
            req.ipAddress || null, req.userAgent || null, req.sessionId || null,
        ]);

        await client.query('COMMIT');
        transactionOpen = false;
        try { getIO().emit('data_updated', { topic: 'stock' }); } catch (_) {}
        return res.json({
            resupply_id: Number(receipt.resupply_id),
            batch_id: batchId,
            previous_stock: oldStock,
            stock_difference: stockDifference,
            new_stock: newStock,
            receipt_total: newReceiptTotal,
            resupply_total: newResupplyTotal,
            invoice_total: newInvoiceTotal,
        });
    } catch (err) {
        if (transactionOpen) {
            try { await client.query('ROLLBACK'); } catch (_) {}
        }
        console.error('[INVENTORY] update resupply:', err.message);
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That batch number is already used for this medicine.' });
        }
        return res.status(err.status || 500).json({
            error: err.status ? err.message : 'Failed to update the resupply record.',
        });
    } finally {
        client.release();
    }
};

exports.adjustSingleBatch = async (req, res) => {
    const client = await db.getClient();
    try {
        const batchId = Number.parseInt(req.params.batch_id, 10);
        const userId = req.user?.user_id;
        const type = String(req.body?.adjustment_type || '').toUpperCase();
        const quantity = Number(req.body?.quantity);
        const expectedStock = Number(req.body?.expected_stock);
        const reason = String(req.body?.reason || '').trim();
        const remarks = String(req.body?.remarks || '').trim();
        if (!Number.isSafeInteger(batchId) || batchId <= 0) {
            throw Object.assign(new Error('Invalid batch ID.'), { status: 400 });
        }
        if (!userId) throw Object.assign(new Error('Authenticated staff account required.'), { status: 401 });
        if (!['INCREASE', 'DECREASE'].includes(type)) {
            throw Object.assign(new Error('Choose an increase or decrease adjustment.'), { status: 400 });
        }
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2147483647) {
            throw Object.assign(new Error('Adjustment quantity must be a positive whole number.'), { status: 400 });
        }
        if (!Number.isSafeInteger(expectedStock) || expectedStock < 0) {
            throw Object.assign(new Error('Refresh the batch stock before adjusting it.'), { status: 400 });
        }
        if (!reason || reason.length > 100) {
            throw Object.assign(new Error('Provide an adjustment reason of 100 characters or fewer.'), { status: 400 });
        }
        if (remarks.length > 2000) {
            throw Object.assign(new Error('Remarks must be 2,000 characters or fewer.'), { status: 400 });
        }

        await client.query('BEGIN');
        const batchResult = await client.query(
            `SELECT batch_id, medicine_id, stock_quantity, status
               FROM batches WHERE batch_id = $1 FOR UPDATE`, [batchId]);
        const batch = batchResult.rows[0];
        if (!batch) throw Object.assign(new Error('Batch not found.'), { status: 404 });
        if (batch.status === 'INACTIVE') throw Object.assign(new Error('Inactive batches cannot be adjusted.'), { status: 409 });
        const previousStock = Number(batch.stock_quantity);
        if (previousStock !== expectedStock) {
            throw Object.assign(new Error('Batch stock changed since the preview. Refresh and review the new quantity.'), { status: 409 });
        }
        const difference = type === 'INCREASE' ? quantity : -quantity;
        const newStock = previousStock + difference;
        if (!Number.isSafeInteger(newStock) || newStock < 0 || newStock > 2147483647) {
            throw Object.assign(new Error('Adjustment would create an invalid stock quantity.'), { status: 400 });
        }

        await client.query(
            `UPDATE batches SET stock_quantity = $1,
                    status = CASE WHEN $1 = 0 AND status = 'ACTIVE' THEN 'DEPLETED'
                                  WHEN $1 > 0 AND status = 'DEPLETED' THEN 'ACTIVE'
                                  ELSE status END,
                    updated_at = NOW() WHERE batch_id = $2`,
            [newStock, batchId]);
        await client.query(
            `INSERT INTO stock_movements
                (medicine_id, batch_id, user_id, movement_type, quantity, previous_stock,
                 new_stock, reference_type, reason, notes)
             VALUES ($1,$2,$3,'ADJUSTMENT',$4,$5,$6,'MANUAL_ADJUSTMENT',$7,$8)`,
            [batch.medicine_id, batchId, userId, difference, previousStock, newStock,
                reason, remarks || `Manual stock adjustment: ${reason}`]);
        await client.query(
            `INSERT INTO audit_logs
                (user_id, action, module, table_name, record_id, entity_type, entity_id,
                 description, old_values, new_values, ip_address, user_agent, session_id, status)
             VALUES ($1,'STOCK_ADJUSTED','INVENTORY','batches',$2,'batch',$2,$3,$4,$5,$6,$7,$8,'SUCCESS')`,
            [userId, batchId, `Batch stock ${type === 'INCREASE' ? 'increased' : 'decreased'} by ${quantity}; ${previousStock} to ${newStock}. Reason: ${reason}`,
                JSON.stringify({ stock_quantity: previousStock }),
                JSON.stringify({ stock_quantity: newStock, adjustment_type: type, quantity, reason, remarks }),
                req.ipAddress || null, req.userAgent || null, req.sessionId || null]);

        await client.query('COMMIT');
        try { getIO().emit('data_updated', { topic: 'stock' }); } catch (_) {}
        return res.json({ batch_id: batchId, previous_stock: previousStock, difference, new_stock: newStock });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to adjust batch stock.' });
    } finally {
        client.release();
    }
};

exports.getWhatToBuy = async (req, res) => {
    try {
        const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 18, 1), 100);

        /*
         * Supply-chain parameters (Ethiopian private pharmacy defaults):
         *   lead_time_days — supplier delivery delay (local default 7 days)
         *   safety_days    — demand cover against delays/shortages
         *   coverage_days  — target stock horizon an order replenishes
         * All sanitized integers — safe to inline into the SQL text.
         */
        const leadTimeDays = Math.min(Math.max(Number.parseInt(req.query.lead_time_days, 10) || 7, 1), 60);
        const safetyDays = Math.min(Math.max(Number.parseInt(req.query.safety_days, 10) || 5, 1), 30);
        const coverageDays = Math.min(Math.max(Number.parseInt(req.query.coverage_days, 10) || 30, 7), 120);

        /* Demand window aliases (single-dose units from REAL dispensing history) */
        const ADS_90 = `COALESCE((SELECT SUM(si.quantity) / 90.0 FROM sale_items si JOIN sales s ON s.sale_id = si.sale_id JOIN batches sb ON sb.batch_id = si.batch_id WHERE sb.medicine_id = m.medicine_id AND s.status = 'COMPLETED' AND s.sale_date >= CURRENT_DATE - INTERVAL '90 days'), 0)`;
        const ADS_30 = `COALESCE((SELECT SUM(si.quantity) / 30.0 FROM sale_items si JOIN sales s ON s.sale_id = si.sale_id JOIN batches sb ON sb.batch_id = si.batch_id WHERE sb.medicine_id = m.medicine_id AND s.status = 'COMPLETED' AND s.sale_date >= CURRENT_DATE - INTERVAL '30 days'), 0)`;

        const result = await db.query(`
            SELECT
              m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form,
              COALESCE(MAX(b.minimum_stock), 0) as reorder_level,
              COALESCE(MAX(b.minimum_stock), 0) as min_level,
              COALESCE(m.max_level, COALESCE(MAX(b.minimum_stock), 0) + 10) as max_level,
              COALESCE(MAX(b.minimum_stock), 0) as configured_minimum,
              GREATEST(1, COALESCE(MAX(b.units_per_package), 1)) as package_size,
              MAX(b.abc_category) as abc_category, MAX(b.ven_category) as ven_category,
              COALESCE(SUM(b.stock_quantity), 0) as current_stock,
              COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE THEN b.stock_quantity ELSE 0 END), 0) as usable_stock,
              COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
                THEN COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity) ELSE 0 END), 0) as usable_stock_baseline,
              MIN(CASE WHEN b.expiry_date >= CURRENT_DATE THEN b.expiry_date END) as earliest_valid_expiry,
              c.name as category_name,
              ${ADS_90} as ads_90,
              ${ADS_30} as ads_30,
              COALESCE((SELECT SUM(si.quantity) / 60.0 FROM sale_items si JOIN sales s ON s.sale_id = si.sale_id JOIN batches sb ON sb.batch_id = si.batch_id WHERE sb.medicine_id = m.medicine_id AND s.status = 'COMPLETED' AND s.sale_date >= CURRENT_DATE - INTERVAL '90 days' AND s.sale_date < CURRENT_DATE - INTERVAL '30 days'), 0) as ads_prev_60,
              COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.sale_id = si.sale_id JOIN batches sb ON sb.batch_id = si.batch_id WHERE sb.medicine_id = m.medicine_id AND s.sale_date >= CURRENT_DATE - INTERVAL '6 months' AND s.status = 'COMPLETED'), 0) as issued_last_6_months,
              (SELECT MIN(s.sale_date) FROM sale_items si JOIN sales s ON s.sale_id = si.sale_id JOIN batches sb ON sb.batch_id = si.batch_id WHERE sb.medicine_id = m.medicine_id AND s.status = 'COMPLETED' AND s.sale_date >= CURRENT_DATE - INTERVAL '1 year') as first_sale_date,
              COALESCE((SELECT b4.units_per_package FROM batches b4 WHERE b4.medicine_id = m.medicine_id ORDER BY b4.created_at DESC LIMIT 1), 1) as units_per_package,
              (SELECT s.name FROM suppliers s JOIN batches b2 ON b2.supplier_id = s.supplier_id WHERE b2.medicine_id = m.medicine_id ORDER BY b2.created_at DESC LIMIT 1) as last_supplier,
              (SELECT b3.buy_price FROM batches b3 WHERE b3.medicine_id = m.medicine_id ORDER BY b3.created_at DESC LIMIT 1) as last_buy_price
              ,(SELECT b3.sell_price FROM batches b3 WHERE b3.medicine_id = m.medicine_id ORDER BY b3.created_at DESC LIMIT 1) as last_sell_price
            FROM medicines m
            LEFT JOIN batches b ON b.medicine_id = m.medicine_id AND b.status = 'ACTIVE'
            LEFT JOIN categories c ON m.category_id = c.category_id
            WHERE m.status = 'ACTIVE'
            GROUP BY m.medicine_id, m.generic_name, m.brand_name, m.strength, m.dosage_form, m.max_level, c.name
            /* Actionable list: at/below the manual min level, OR usable stock at/below
               the calculated reorder point (ADS x lead time + safety stock) */
            HAVING
                COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE THEN b.stock_quantity ELSE 0 END), 0) <= CEIL(GREATEST(
                    COALESCE(MAX(b.minimum_stock), 0),
                    CEIL(COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE
                      THEN COALESCE(NULLIF(b.single_doses_received, 0), b.stock_quantity) ELSE 0 END), 0) * 0.05),
                    2 * GREATEST(1, COALESCE(MAX(b.units_per_package), 1))
                ) / GREATEST(1, COALESCE(MAX(b.units_per_package), 1)))
                * GREATEST(1, COALESCE(MAX(b.units_per_package), 1))
                OR ${ADS_90} * ${leadTimeDays + safetyDays} >= COALESCE(SUM(CASE WHEN b.expiry_date IS NULL OR b.expiry_date >= CURRENT_DATE THEN b.stock_quantity ELSE 0 END), 0)
        `);

        const today = new Date();
        const rows = result.rows.map(row => {
            const stock = Number(row.current_stock) || 0;
            const usable = Number(row.usable_stock) || 0;
            const usableStockBaseline = Number(row.usable_stock_baseline) || usable;
            const minLevel = Number(row.min_level) || 0;
            const maxLevel = Number(row.max_level) || minLevel + 10;
            const configuredMinimum = Math.max(0, Number(row.configured_minimum) || 0);
            const packageSize = Math.max(1, Number(row.package_size) || 1);
            const ads = Math.max(0, Number(row.ads_90) || 0);
            const adsRecent = Math.max(0, Number(row.ads_30) || 0);
            const adsPrev = Math.max(0, Number(row.ads_prev_60) || 0);
            const total90 = Math.round(ads * 90);

            const firstSale = row.first_sale_date ? new Date(row.first_sale_date) : null;
            const historyDays = firstSale ? Math.max(1, Math.min(90, Math.ceil((today - firstSale) / 86400000))) : 0;
            const hasSales = total90 > 0;

            /* Confidence in the demand estimate = how much REAL history exists */
            const confidence = !hasSales ? 'NO_DATA' : historyDays >= 60 ? 'HIGH' : historyDays >= 14 ? 'MEDIUM' : 'LOW';

            /* Recent trend — prevents buying based on stale demand */
            let trend = 'NO_DATA';
            if (hasSales) {
                const ratio = adsPrev > 0 ? adsRecent / adsPrev : 1.5;
                trend = ratio >= 1.15 ? 'INCREASING' : ratio <= 0.85 ? 'DECREASING' : 'STABLE';
            }

            /* Stock coverage in days at current demand (never divide by zero) */
            const coverage = hasSales && ads > 0 ? Math.floor(usable / ads) : null;

            /* Movement speed from actual sales velocity */
            const movement = !hasSales ? 'NO DATA' : ads >= 5 ? 'FAST' : ads >= 1 ? 'MEDIUM' : 'SLOW';

            /* Safety stock = extra demand cover (ADS x safety days) */
            const safetyStock = Math.ceil(ads * safetyDays);

            /* Reorder point = demand during lead time + safety stock.
               No sales data → fall back to the manual reorder level. */
            const reorderPoint = hasSales ? Math.ceil(ads * leadTimeDays + safetyStock) : minLevel;

            const adaptiveThreshold = Math.ceil(Math.max(
                configuredMinimum,
                usableStockBaseline * 0.05,
                packageSize * 2
            ) / packageSize) * packageSize;
            const lowStock = usable <= adaptiveThreshold || (hasSales && usable <= reorderPoint);

            /* Days until the reorder point is crossed at current demand */
            const daysToReorder = hasSales && ads > 0 ? Math.floor((usable - reorderPoint) / ads) : null;

            /* Order quantity = target stock − on-hand usable stock (never negative).
               Target = demand over the coverage horizon + safety stock. */
            const targetStock = hasSales ? Math.ceil(ads * coverageDays + safetyStock) : maxLevel;
            let orderQty = Math.max(0, targetStock - usable);
            /* Slow movers: low demand + low stock does NOT mean a big buy */
            if (movement === 'SLOW') orderQty = Math.min(orderQty, safetyStock);

            /* Expiry risk — a batch that will likely expire before it sells */
            let expiryRisk = false;
            if (row.earliest_valid_expiry) {
                const daysToExpiry = Math.ceil((new Date(row.earliest_valid_expiry) - today) / 86400000);
                expiryRisk = daysToExpiry <= 60 && (coverage === null || coverage > daysToExpiry);
            }
            const writeOffUnits = Math.max(0, stock - usable);

            /* Priority — urgency first, boosted (never overridden) by ABC/VEN */
            const venBoost = row.ven_category === 'V' ? 2 : row.ven_category === 'E' ? 1 : 0;
            const abcBoost = row.abc_category === 'A' ? 2 : row.abc_category === 'B' ? 1 : 0;
            const important = venBoost > 0 || abcBoost > 0;
            const profitContribution = ads * Math.max(0,
                ((Number(row.last_sell_price) || 0) - (Number(row.last_buy_price) || 0)) / packageSize
            );
            const priority = usable <= 0 ? 'URGENT'
                : lowStock && movement === 'FAST' ? 'HIGH'
                    : lowStock && important ? 'PLAN'
                        : lowStock ? 'MONITOR'
                            : (coverage !== null && coverage <= leadTimeDays) || (daysToReorder !== null && daysToReorder <= 14) ? 'PLAN'
                                : 'MONITOR';

            /* When to buy */
            let whenToBuy = 'Monitor';
            if (priority === 'URGENT') whenToBuy = 'Order now';
            else if (priority === 'HIGH') whenToBuy = 'Order within 3 days';
            else if (priority === 'PLAN') whenToBuy = `Order within ${Math.max(1, daysToReorder ?? 7)} days`;

            /* Why — plain-language explanation for the pharmacist */
            const parts = [];
            if (hasSales) {
                parts.push(`sells about ${ads < 10 ? ads.toFixed(1) : Math.round(ads)} units/day (${trend.toLowerCase()} demand)`);
                parts.push(`current stock covers ${coverage} day${coverage === 1 ? '' : 's'}`);
            } else {
                parts.push('no recent sales recorded');
            }
            parts.push(`supplier lead time ${leadTimeDays} days, safety stock ${safetyStock} units, reorder point ${reorderPoint} units`);
            if (expiryRisk) parts.push('existing stock is at expiry risk — sell it down before receiving more');
            if (writeOffUnits > 0) parts.push(`${writeOffUnits} units in expired batches must be written off`);
            const why = `${row.generic_name} ${parts.join('; ')}.`;

            return {
                ...row,
                min_level: minLevel, max_level: maxLevel, reorder_level: minLevel,
                current_stock: stock, usable_stock: usable, usable_stock_baseline: usableStockBaseline,
                low_stock_threshold: adaptiveThreshold, low_stock: lowStock, stock_out: usable <= 0,
                ads, ads_recent: adsRecent, ads_prev: adsPrev,
                trend, confidence, movement,
                coverage_days: coverage, days_to_reorder: daysToReorder,
                lead_time_days: leadTimeDays, safety_stock: safetyStock, reorder_point: reorderPoint,
                target_stock: targetStock, suggested_qty: orderQty, order_qty: orderQty,
                profit_contribution: Math.round(profitContribution * 100) / 100,
                expiry_risk: expiryRisk, write_off_units: writeOffUnits,
                history_days: historyDays, priority, when_to_buy: whenToBuy, why,
                estimated_cost: Math.round(orderQty * (Number(row.last_buy_price) || 0) * 100) / 100,
            };
        });

        /* Stock-outs first, then fast-moving / important low stock, then other low stock. */
        const PRIORITY_ORDER = { URGENT: 0, HIGH: 1, PLAN: 2, MONITOR: 3 };
        rows.sort((a, b) =>
            (PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]) ||
            (Number(b.profit_contribution) - Number(a.profit_contribution)) ||
            ((a.coverage_days ?? 9999) - (b.coverage_days ?? 9999)) ||
            (b.ads - a.ads)
        );

        const priorityCounts = rows.reduce((counts, row) => {
            counts[row.priority] = (counts[row.priority] || 0) + 1;
            return counts;
        }, {});
        const start = (page - 1) * limit;
        res.json({
            data: rows.slice(start, start + limit),
            pagination: { page, limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / limit)) },
            priorityCounts,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};
