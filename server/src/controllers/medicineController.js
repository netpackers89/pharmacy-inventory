const db = require('../config/db');
const importService = require('../services/importService');
const medicineSetupSpreadsheet = require('../services/medicineSetupSpreadsheet');
const {
    validatePackagingInput,
    validateMedicineSetupCompatibility,
    validateAdministrationRoute,
    baseUnitFromDosageForm,
} = require('../utils/packaging');
const { enqueueMedicineCheck } = require('../services/inventoryAlertService');
const { isCurrencyAmount } = require('../utils/finance');
const { normalizeMedicineStrength } = require('../utils/medicineStrength');
const COUNTRIES_BY_CODE = new Map(
    require('../data/countries.json').map(({ code, name }) => [code, name])
);

async function resolveManufacturer(client, manufacturerId, manufacturerName, countryCode, countryName) {
    const code = countryCode === undefined || countryCode === null || countryCode === ''
        ? null
        : String(countryCode).trim().toUpperCase();
    if (code && !COUNTRIES_BY_CODE.has(code)) {
        throw new Error('Country of manufacture must use a two-letter ISO country code.');
    }
    if (manufacturerId === undefined || manufacturerId === null || manufacturerId === '') {
        const name = String(manufacturerName || '').trim();
        if (name.length > 150) throw Object.assign(new Error('Manufacturer name must be 150 characters or fewer.'), { status: 400 });
        return {
            manufacturer_id: null,
            manufacturer: name || null,
            country_code: code,
            country: code ? COUNTRIES_BY_CODE.get(code) : String(countryName || '').trim() || null,
        };
    }
    const id = Number(manufacturerId);
    if (!Number.isInteger(id) || id < 1) throw new Error('Select a valid saved manufacturer.');
    const result = await client.query(
        'SELECT manufacturer_id, name, country_code FROM manufacturers WHERE manufacturer_id = $1',
        [id]
    );
    if (!result.rows.length) throw new Error('Selected manufacturer does not exist.');
    const record = result.rows[0];
    const resolvedCountryCode = countryCode === undefined ? record.country_code || null : code;
    return {
        manufacturer_id: record.manufacturer_id,
        manufacturer: record.name,
        country_code: resolvedCountryCode,
        country: resolvedCountryCode
            ? COUNTRIES_BY_CODE.get(resolvedCountryCode) || null
            : String(countryName || '').trim() || null,
    };
}

// Get all medicines with their calculated total stock from batches.
// Supports OPTIONAL server-side pagination + filters (used by the Medicines
// page card/table views). Without `page`, the full array is returned so
// existing consumers (POS, reports, barcode lookup) keep working unchanged.
exports.getAllMedicines = async (req, res) => {
    try {
        const { search, category_id, sub_category_id, dosage_form, route, prescription_type, status, page, sortBy, sortOrder } = req.query;
        const params = [];
        const where = [];

        if (search) {
            params.push(`%${String(search).trim()}%`);
            const p = params.length;
            where.push(`(m.generic_name ILIKE $${p} OR m.brand_name ILIKE $${p} OR m.strength ILIKE $${p})`);
        }
        if (category_id) { params.push(Number(category_id)); where.push(`m.category_id = $${params.length}`); }
        if (sub_category_id) { params.push(Number(sub_category_id)); where.push(`m.sub_category_id = $${params.length}`); }
        if (dosage_form) {
            const form = String(dosage_form).toLowerCase();
            const formPatterns = {
                solid: ['%tablet%', '%capsule%', '%powder%', '%patch%', '%lozenge%'],
                liquid: ['%syrup%', '%solution%', '%suspension%', '%drops%', '%spray%'],
                'semi-solid': ['%cream%', '%ointment%', '%gel%', '%lotion%'],
            };
            if (formPatterns[form]) {
                params.push(formPatterns[form]);
                where.push(`LOWER(m.dosage_form) LIKE ANY($${params.length}::text[])`);
            } else if (form === 'other') {
                params.push(['%tablet%', '%capsule%', '%powder%', '%patch%', '%lozenge%', '%syrup%', '%solution%', '%suspension%', '%drops%', '%spray%', '%cream%', '%ointment%', '%gel%', '%lotion%']);
                where.push(`NOT (LOWER(m.dosage_form) LIKE ANY($${params.length}::text[]))`);
            } else {
                params.push(String(dosage_form));
                where.push(`LOWER(m.dosage_form) = LOWER($${params.length})`);
            }
        }
        if (route) { params.push(String(route)); where.push(`m.route = $${params.length}`); }
        if (prescription_type) { params.push(String(prescription_type)); where.push(`m.prescription_type = $${params.length}`); }
        if (status) { params.push(String(status).toUpperCase()); where.push(`m.status = $${params.length}`); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        /* Sorting configuration */
        const sortMap = {
            generic_name: 'm.generic_name',
            brand_name: 'm.brand_name',
            created_date: 'm.created_at',
            stock_on_hand: 'stock_on_hand',
            nearest_expiry: 'nearest_expiry',
        };
        const sortColumn = sortMap[sortBy] || 'm.generic_name';
        const order = sortOrder === 'desc' ? 'DESC' : 'ASC';

        /* Server-side pagination mode (Medicines page card/table view). */
        if (page) {
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 24, 1), 100);
            const pageNum = Math.max(parseInt(page, 10) || 1, 1);

            const countRes = await db.query(
                `SELECT COUNT(*)::int AS total FROM medicines m ${whereSql}`, params
            );
            const total = countRes.rows[0].total;

            const rows = await db.query(`
                SELECT m.*,
                       COALESCE(SUM(b.stock_quantity), 0) AS stock_on_hand,
                       ARRAY_REMOVE(ARRAY_AGG(DISTINCT b.barcode), NULL) AS barcodes,
                       COUNT(DISTINCT b.batch_id) FILTER (WHERE b.status = 'ACTIVE') AS active_batches,
                       MIN(b.expiry_date) FILTER (WHERE b.status = 'ACTIVE' AND b.expiry_date >= CURRENT_DATE AND b.stock_quantity > 0) AS nearest_expiry,
                       COUNT(DISTINCT b.batch_id) FILTER (
                           WHERE b.status = 'ACTIVE' AND b.stock_quantity > 0
                             AND b.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '90 days'
                       ) AS expiring_soon,
                       COUNT(DISTINCT b.batch_id) FILTER (
                           WHERE b.status = 'ACTIVE' AND b.stock_quantity > 0 AND b.expiry_date < CURRENT_DATE
                       ) AS expired_batches,
                       c.name as category_name,
                       sc.name as sub_category_name
                FROM medicines m
                LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
                LEFT JOIN categories c ON m.category_id = c.category_id
                LEFT JOIN sub_categories sc ON m.sub_category_id = sc.sub_category_id
                ${whereSql}
                GROUP BY m.medicine_id, c.name, sc.name
                ORDER BY ${sortColumn} ${order} NULLS LAST, m.generic_name ASC, m.medicine_id ASC
                LIMIT ${limit} OFFSET ${(pageNum - 1) * limit}
            `, params);

            return res.json({
                medicines: rows.rows,
                total,
                page: pageNum,
                limit,
                totalPages: Math.max(1, Math.ceil(total / limit)),
            });
        }

        /* Legacy full-list mode (unchanged response shape). */
        const result = await db.query(`
            SELECT m.*, 
                   COALESCE(SUM(b.stock_quantity), 0) AS stock_on_hand,
                   ARRAY_REMOVE(ARRAY_AGG(DISTINCT b.barcode), NULL) AS barcodes,
                   COUNT(DISTINCT b.batch_id) FILTER (WHERE b.status = 'ACTIVE') AS active_batches,
                   c.name as category_name,
                   sc.name as sub_category_name
            FROM medicines m
            LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
            LEFT JOIN categories c ON m.category_id = c.category_id
            LEFT JOIN sub_categories sc ON m.sub_category_id = sc.sub_category_id
            ${whereSql}
            GROUP BY m.medicine_id, c.name, sc.name
            ORDER BY m.generic_name ASC
        `, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Could not validate import', details: err?.message || 'Unknown server error' });
    }
};

// Get single medicine details (master info + batches + suppliers + valuation).
// Used by the Medicine Details view, so it returns everything the detail
// screen needs in one round-trip.
exports.getMedicineById = async (req, res) => {
    try {
        const { id } = req.params;
        const medRes = await db.query(`
            SELECT m.*,
                   COALESCE(SUM(b.stock_quantity), 0) AS stock_on_hand,
                   COUNT(DISTINCT b.batch_id) FILTER (WHERE b.status != 'INACTIVE') AS batch_count,
                   COUNT(DISTINCT b.batch_id) FILTER (WHERE b.status = 'ACTIVE') AS active_batches,
                   MIN(b.expiry_date) FILTER (WHERE b.status = 'ACTIVE' AND b.expiry_date >= CURRENT_DATE AND b.stock_quantity > 0) AS nearest_expiry,
                   COUNT(DISTINCT b.batch_id) FILTER (
                       WHERE b.status = 'ACTIVE'
                         AND b.stock_quantity > 0
                         AND b.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '90 days'
                   ) AS expiring_soon,
                   COALESCE(SUM(b.stock_quantity * b.buy_price), 0) AS stock_value_cost,
                   COALESCE(SUM(b.stock_quantity * b.sell_price), 0) AS stock_value_retail,
                   COALESCE(AVG(b.buy_price) FILTER (WHERE b.status != 'INACTIVE' AND b.stock_quantity > 0), 0) AS avg_buy_price,
                   COALESCE(MIN(b.sell_price) FILTER (WHERE b.status != 'INACTIVE' AND b.stock_quantity > 0), 0) AS min_sell_price,
                   COALESCE(MAX(b.sell_price) FILTER (WHERE b.status != 'INACTIVE' AND b.stock_quantity > 0), 0) AS max_sell_price,
                   c.name as category_name,
                   sc.name as sub_category_name
            FROM medicines m
            LEFT JOIN batches b ON m.medicine_id = b.medicine_id AND b.status != 'INACTIVE'
            LEFT JOIN categories c ON m.category_id = c.category_id
            LEFT JOIN sub_categories sc ON m.sub_category_id = sc.sub_category_id
            WHERE m.medicine_id = $1
            GROUP BY m.medicine_id, c.name, sc.name
        `, [id]);

        if (medRes.rows.length === 0) {
            return res.status(404).json({ error: 'Medicine not found' });
        }
        const med = medRes.rows[0];

        // Batch-level detail for the inventory section of the detail view.
        const batches = await db.query(`
            SELECT b.batch_id,
                   b.batch_number,
                   b.expiry_date,
                   b.manufacture_date,
                   b.stock_quantity,
                   b.buy_price,
                   b.sell_price,
                   b.packaging_unit,
                   b.units_per_package,
                   b.status AS batch_status,
                   b.barcode,
                   b.qr_code,
                   b.abc_category,
                   b.ven_category,
                   b.bottle_size_ml,
                   b.packaging_verified,
                   b.minimum_stock,
                   b.maximum_stock,
                   b.shelf_location,
                   b.invoice_id,
                   s.supplier_id,
                   s.name AS supplier_name,
                   s.contact_person AS supplier_contact,
                   s.phone AS supplier_phone,
                   receipt.resupply_id,
                   receipt.resupply_date AS received_date,
                   receipt.invoice_number,
                   receipt.receipt_quantity,
                   receipt.free_quantity,
                   receipt.receipt_buy_price,
                   receipt.receipt_total_amount,
                   ca.paid_amount AS receipt_paid_amount,
                   ca.balance_due AS receipt_balance_due,
                   ca.payment_status AS receipt_payment_status,
                   receipt.payment_date AS receipt_payment_date,
                   receipt.payment_method AS receipt_payment_method,
                   si.fs_number
            FROM batches b
            LEFT JOIN suppliers s ON b.supplier_id = s.supplier_id
            LEFT JOIN LATERAL (
                SELECT r.resupply_id, r.resupply_date, r.invoice_number,
                       ri.quantity AS receipt_quantity, ri.free_quantity,
                       ri.buy_price AS receipt_buy_price, ri.total_price AS receipt_total_amount,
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
            ORDER BY b.expiry_date ASC NULLS LAST, b.batch_id DESC
        `, [id]);

        const suppliersRaw = await db.query(`
            SELECT DISTINCT s.supplier_id, s.name, s.contact_person, s.phone, s.email
            FROM batches b
            JOIN suppliers s ON b.supplier_id = s.supplier_id
            WHERE b.medicine_id = $1 AND b.status != 'INACTIVE'
            ORDER BY s.name ASC
        `, [id]);

        med.batches = batches.rows;
        med.suppliers = suppliersRaw.rows.map((s) => ({
            supplier_id: s.supplier_id,
            name: s.name,
            contact_person: s.contact_person,
            phone: s.phone,
            email: s.email,
        }));

        res.json(med);
    } catch (err) {
        console.error(err);
        res.status(400).json({ error: 'Could not load medicine details', details: err?.message || 'Unknown import error' });
    }
};

// Add new medicine (with optional initial stock inside a transaction)
exports.addMedicine = async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');

        const {
            category_id,
            sub_category_id,
            generic_name,
            brand_name,
            strength,
            dosage_form,
            drug_class,
            manufacturer,
            country,
            route,
            prescription_type,
            description,
            indications,
            contraindications,
            side_effects,
            warnings,
            storage_conditions,
                        reorder_level,
            max_level,
            mass,
            mass_unit,
            initial_stock,
            user_id,
            // Packaging / dispensing master data (all optional, validated below)
            base_unit,
            units_per_strip,
            strips_per_inner_box,
            inner_boxes_per_outer_box,
            allow_open_package,
            sell_price_unit,
            sell_price_strip,
            sell_price_inner_box,
            sell_price_outer_box,
            dispense_dose,
            dispense_frequency,
            dispense_frequency_interval,
            dispense_duration_days,
            dispense_route,
            puff_capacity
        } = req.body;

        const current_user_id = req.user && req.user.user_id;

        if (!current_user_id) {
            return res.status(401).json({ error: 'Authenticated staff account required' });
        }
        if (!['OTC', 'PRESCRIPTION', 'CONTROLLED'].includes(String(prescription_type || '').toUpperCase())) {
            throw new Error('Choose an explicit OTC, PRESCRIPTION, or CONTROLLED classification.');
        }
        const normalizedStrength = normalizeMedicineStrength(strength);

        // Validations
        if (generic_name) {
            const existing = await client.query('SELECT medicine_id FROM medicines WHERE LOWER(generic_name) = LOWER($1)', [generic_name]);
            if (existing.rows.length > 0) {
                throw new Error('Generic Name must be unique in the database.');
            }
        }
        
        if (category_id && sub_category_id) {
            const validSub = await client.query('SELECT 1 FROM sub_categories WHERE category_id = $1 AND sub_category_id = $2', [category_id, sub_category_id]);
            if (validSub.rows.length === 0) {
                throw new Error('Subcategory does not match the selected Main Category.');
            }
        }
// Category/subcategory integrity: on CREATE the record is brand new, so
        // every assigned master record must exist AND be ACTIVE — inactive
        // categories/subcategories cannot be selected for new medicines.
        if (category_id) {
            const cat = await client.query('SELECT status FROM categories WHERE category_id = $1', [category_id]);
            if (cat.rows.length === 0) {
                throw new Error('Selected Category does not exist.');
            }
            if (cat.rows[0].status !== 'ACTIVE') {
                throw new Error('This category is inactive. Reactivate it before assigning new medicines to it.');
            }
        }
        if (sub_category_id) {
            const sub = await client.query('SELECT status FROM sub_categories WHERE sub_category_id = $1', [sub_category_id]);
            if (sub.rows.length === 0) {
                throw new Error('Selected Subcategory does not exist.');
            }
            if (sub.rows[0].status !== 'ACTIVE') {
                throw new Error('This subcategory is inactive. Reactivate it before assigning new medicines to it.');
            }
        }

        const clinicalFields = { description, indications, contraindications, side_effects, warnings, storage_conditions };
        for (const [key, value] of Object.entries(clinicalFields)) {
            if (value && value.trim().length > 0 && value.trim().length < 10) {
                throw new Error(`Clinical Text (${key}) must be at least 10 characters long.`);
            }
        }

        const MASS_UNITS = ['mg', 'g', 'kg', 'mcg', 'μg', 'ug'];
        const bottleSizeMl = req.body.bottle_size_ml === undefined || req.body.bottle_size_ml === null || req.body.bottle_size_ml === ''
            ? null
            : Number(req.body.bottle_size_ml);
        if (bottleSizeMl !== null && (!Number.isFinite(bottleSizeMl) || bottleSizeMl <= 0)) {
            throw new Error('Bottle capacity must be a positive number of mL.');
        }
        const tubeCapacityG = req.body.tube_capacity_g === undefined || req.body.tube_capacity_g === null || req.body.tube_capacity_g === ''
            ? null
            : Number(req.body.tube_capacity_g);
        if (tubeCapacityG !== null && (!Number.isFinite(tubeCapacityG) || tubeCapacityG <= 0)) {
            throw new Error('Tube capacity must be a positive number of grams.');
        }
        let massValue = null;
        let massUnitValue = null;
        if (mass !== undefined && mass !== null && mass !== '') {
            massValue = Number(mass);
            if (!Number.isFinite(massValue) || massValue <= 0) {
                throw new Error('Mass must be a positive number.');
            }
            massUnitValue = (mass_unit || 'mg').toLowerCase();
            if (!MASS_UNITS.includes(massUnitValue)) {
                throw new Error('Mass unit must be one of: mg, g, kg, mcg, ug.');
            }
        }

                // 1. Validate packaging / dispensing master data via the shared utility.
        //    Throws a client-safe message on invalid input.
        const packaging = validatePackagingInput({
            base_unit, units_per_strip, strips_per_inner_box,
            inner_boxes_per_outer_box, allow_open_package,
            sell_price_unit, sell_price_strip, sell_price_inner_box,
            sell_price_outer_box, dispense_dose, dispense_frequency,
            dispense_frequency_interval, dispense_duration_days, dispense_route,
            packaging_verified: req.body.packaging_verified,
        });
        validateAdministrationRoute(dosage_form, packaging.dispense_route);
        /*
         * base_unit is NOT NULL and every stock / POS calculation counts in ONE
         * base unit (see utils/packaging.js). The Add/Edit form therefore does
         * not have to send it: when it is absent we derive it from the dosage
         * form using the SAME helper the sales/POS layer uses, so the stored
         * value can never disagree with what the app computes at read time.
         *
         * Passing an explicit NULL here used to bypass the column DEFAULT and
         * produce: null value in column "base_unit" (Postgres code 23502).
         */
        const resolvedBaseUnit = packaging.base_unit || baseUnitFromDosageForm(dosage_form);
        validateMedicineSetupCompatibility({
            dosage_form,
            base_unit: resolvedBaseUnit,
            units_per_strip: packaging.units_per_strip,
            strips_per_inner_box: packaging.strips_per_inner_box,
            inner_boxes_per_outer_box: packaging.inner_boxes_per_outer_box,
        });
        const manufacturerData = await resolveManufacturer(
            client,
            req.body.manufacturer_id,
            manufacturer,
            req.body.country_code,
            country
        );
        if (!manufacturerData.manufacturer) {
            throw new Error('Manufacturer name is required.');
        }

        // 1. Create Medicine
        const insertMed = `
            INSERT INTO medicines (
                category_id, sub_category_id, generic_name, brand_name,
                strength, dosage_form, drug_class, manufacturer, country, route, prescription_type,
                description, indications, contraindications, side_effects,
                warnings, storage_conditions, reorder_level, max_level,
                mass, mass_unit, image_url,
                pronunciation_english, pronunciation_amharic,
                base_unit, units_per_strip, strips_per_inner_box,
                inner_boxes_per_outer_box, allow_open_package,
                sell_price_unit, sell_price_strip, sell_price_inner_box,
                sell_price_outer_box,
                dispense_dose, dispense_frequency, dispense_frequency_interval,
                dispense_duration_days, dispense_route, bottle_size_ml, puff_capacity,
                tube_capacity_g, packaging_verified, manufacturer_id, country_code
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44)
            RETURNING medicine_id
        `;
        const medValues = [
            category_id || null, sub_category_id || null, generic_name, brand_name,
            normalizedStrength, dosage_form, String(drug_class || '').trim() || null, manufacturerData.manufacturer, manufacturerData.country, route, String(prescription_type).toUpperCase(),
            description, indications, contraindications, side_effects,
            warnings, storage_conditions, reorder_level || 50, max_level || 500,
            massValue, massUnitValue, req.body.image_url || null,
            // Optional pronunciation guides (empty string → NULL, keeps DB clean)
            (req.body.pronunciation_english || '').trim() || null,
            (req.body.pronunciation_amharic || '').trim() || null,
            // Packaging / dispensing master data (validated above)
            // base_unit is ALWAYS a real value — derived from the dosage form
            // when the client did not send one (NOT NULL column).
            resolvedBaseUnit,
            packaging.units_per_strip || null,
            packaging.strips_per_inner_box || null,
            packaging.inner_boxes_per_outer_box || null,
            packaging.allow_open_package !== undefined ? packaging.allow_open_package : false,
            packaging.sell_price_unit || null,
            packaging.sell_price_strip || null,
            packaging.sell_price_inner_box || null,
            packaging.sell_price_outer_box || null,
            packaging.dispense_dose || null,
            packaging.dispense_frequency || null,
            packaging.dispense_frequency_interval || null,
            packaging.dispense_duration_days || null,
            packaging.dispense_route || null,
            bottleSizeMl,
            puff_capacity ? Number(puff_capacity) : null,
            tubeCapacityG,
            packaging.packaging_verified === true,
            manufacturerData.manufacturer_id,
            manufacturerData.country_code,
        ];

        const medResult = await client.query(insertMed, medValues);
        const medicine_id = medResult.rows[0].medicine_id;

        await client.query(`INSERT INTO audit_logs (user_id, action, module, table_name, record_id, new_values, ip_address, user_agent, session_id) VALUES ($1,$2,'MEDICINES',$3,$4,$5,$6,$7,$8)`, [current_user_id, 'MEDICINE_CREATED', 'medicines', medicine_id, JSON.stringify({ generic_name, brand_name, description: `Registered ${generic_name} ${brand_name || ''}` }), req.ipAddress || null, req.userAgent || null, req.sessionId || null]);

        // 2. If Initial Stock is provided, create Batch and Stock Movement
        if (initial_stock) {
            const {
                supplier_id,
                batch_number,
                manufacture_date,
                expiry_date,
                buy_price,
                sell_price,
                quantity,
                packaging_unit = 'SINGLE_DOSE',
                units_per_package = 1,
                barcode,
                qr_code,
                abc_category,
                ven_category,
                bottle_size_ml,
                payment_type = 'FULL_CASH',
                paid_amount,
                due_date,
            } = initial_stock;

            const unitsReceived = Number(quantity);
            const dosesPerPackage = Number(units_per_package);
            const buyPerUnit = Number(buy_price);
            const sellPerUnit = Number(sell_price);
            const unitKey = String(packaging_unit).toUpperCase();
            const batchBottleSizeMl = bottle_size_ml === undefined || bottle_size_ml === null || bottle_size_ml === ''
                ? bottleSizeMl
                : Number(bottle_size_ml);
            if (!['SINGLE_DOSE', 'STRIP', 'INNER_BOX', 'OUTER_BOX'].includes(unitKey) ||
                !Number.isInteger(unitsReceived) || unitsReceived < 1 ||
                !Number.isInteger(dosesPerPackage) || dosesPerPackage < 1 ||
                !isCurrencyAmount(buyPerUnit) || buyPerUnit <= 0 ||
                !isCurrencyAmount(sellPerUnit) || sellPerUnit <= 0 ||
                !String(barcode || '').trim() ||
                (batchBottleSizeMl !== null && (!Number.isFinite(batchBottleSizeMl) || batchBottleSizeMl <= 0))) {
                throw new Error('Initial stock needs a valid package, quantities, prices, and barcode.');
            }
            const purchaseTotal = Number((unitsReceived * buyPerUnit).toFixed(2));
            const paymentType = String(payment_type).toUpperCase();
            if (!['FULL_CASH', 'CREDIT'].includes(paymentType)) {
                throw new Error('Initial stock payment method must be FULL_CASH or CREDIT.');
            }
            const initialPaid = paymentType === 'FULL_CASH' ? purchaseTotal : Number(paid_amount);
            if (!isCurrencyAmount(initialPaid) || initialPaid < 0 || initialPaid > purchaseTotal) {
                throw new Error('Initial stock paid amount must be between zero and the purchase total, using no more than two decimal places.');
            }
            const paidAmount = Number(initialPaid.toFixed(2));
            const balanceDue = Number((purchaseTotal - paidAmount).toFixed(2));
            if (paymentType === 'CREDIT' && balanceDue > 0 && !due_date) {
                throw new Error('A due date is required for initial stock credit.');
            }
            const paymentStatus = balanceDue === 0 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'UNPAID';
            const stockReceived = unitsReceived * dosesPerPackage;

            const insertBatch = `
                INSERT INTO batches (
                    medicine_id, supplier_id, batch_number, manufacture_date,
                    expiry_date, buy_price, sell_price, stock_quantity, barcode, qr_code, abc_category, ven_category,
                    packaging_unit, units_per_package, single_doses_received, bottle_size_ml, packaging_verified
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                RETURNING batch_id
            `;
            const batchValues = [
                medicine_id, supplier_id, batch_number, manufacture_date || null,
                expiry_date, buyPerUnit / dosesPerPackage, sellPerUnit / dosesPerPackage, stockReceived, barcode.trim(), qr_code || null,
                abc_category || null, ven_category || null, unitKey, dosesPerPackage, stockReceived,
                batchBottleSizeMl, initial_stock.packaging_verified === true
            ];
            
            const batchResult = await client.query(insertBatch, batchValues);
            const batch_id = batchResult.rows[0].batch_id;

            // 3. Create Stock Movement for Initial Stock (RESUPPLY)
            const insertMovement = `
                INSERT INTO stock_movements (
                    batch_id, user_id, movement_type, quantity, 
                    previous_stock, new_stock, notes
                ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            `;
            await client.query(insertMovement, [
                batch_id, current_user_id, 'RESUPPLY', stockReceived, 0, stockReceived, 'Initial stock entry'
            ]);

            const resupply = await client.query(`
                INSERT INTO resupplies (supplier_id, user_id, invoice_number, total_amount, status)
                VALUES ($1, $2, $3, $4, 'COMPLETED')
                RETURNING resupply_id
            `, [supplier_id, current_user_id, batch_number || null, purchaseTotal]);
            await client.query(`
                INSERT INTO resupply_items (resupply_id, batch_id, quantity, buy_price, total_price)
                VALUES ($1, $2, $3, $4, $5)
            `, [resupply.rows[0].resupply_id, batch_id, unitsReceived, buyPerUnit, purchaseTotal]);

            const supplier = await client.query(
                'SELECT name, phone FROM suppliers WHERE supplier_id = $1',
                [supplier_id]
            );
            const credit = await client.query(`
                INSERT INTO credit_accounts (
                    transaction_type, resupply_id, total_amount, paid_amount, balance_due,
                    payment_status, payment_method, party_name, phone_number, due_date, created_by
                )
                VALUES ('PURCHASE', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                RETURNING credit_account_id
            `, [
                resupply.rows[0].resupply_id, purchaseTotal, paidAmount, balanceDue,
                paymentStatus, paymentType, supplier.rows[0]?.name || 'Supplier',
                supplier.rows[0]?.phone || null, balanceDue > 0 ? due_date : null, current_user_id,
            ]);
            if (paidAmount > 0) {
                await client.query(`
                    INSERT INTO credit_payments (credit_account_id, amount, recorded_by, notes)
                    VALUES ($1, $2, $3, $4)
                `, [
                    credit.rows[0].credit_account_id, paidAmount, current_user_id,
                    paymentType === 'FULL_CASH' ? 'Payment at initial stock receipt' : 'Initial payment at supplier credit receipt',
                ]);
            }
            await client.query(`
                INSERT INTO audit_logs (
                    user_id, action, module, table_name, record_id, entity_type,
                    entity_id, description, new_values, ip_address, user_agent, status
                )
                VALUES ($1, 'INITIAL_STOCK_PAYMENT_RECORDED', 'FINANCE', 'resupplies', $2, 'purchase', $2, $3, $4::jsonb, $5, $6, 'SUCCESS')
            `, [
                current_user_id, resupply.rows[0].resupply_id,
                `Initial stock for medicine ${medicine_id}: total ETB ${purchaseTotal.toFixed(2)}, paid ETB ${paidAmount.toFixed(2)}, balance ETB ${balanceDue.toFixed(2)}.`,
                JSON.stringify({ payment_type: paymentType, total_amount: purchaseTotal, paid_amount: paidAmount, balance_due: balanceDue, due_date: balanceDue > 0 ? due_date : null }),
                req.ipAddress || null, req.userAgent || null,
            ]);
        }

        await client.query('COMMIT');

        try {
            require('../socket').getIO().emit('data_updated', {
                topic: 'medicines',
                medicine_id,
                stock_added: Boolean(initial_stock),
            });
        } catch (_) {}

        /*
         * Telegram alert check — AFTER the transaction is committed and the
         * response below has been prepared. Debounced (2s) and fire-and-forget:
         * a notification problem can never slow down or fail a registration.
         */
        enqueueMedicineCheck(medicine_id);

        res.status(201).json({ message: 'Medicine registered successfully', medicine_id });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        const msg = err?.message || '';
        if (msg.includes('must be unique') || msg.includes('Strength must match') || msg.includes('must be atleast') || msg.includes('does not match') || msg.includes('Mass must be') || msg.includes('Mass unit must be') || msg.includes('Clinical Text') || msg.startsWith('Verified ') || msg.startsWith('Partial dispensing') || msg.startsWith('Country of manufacture') || msg.startsWith('Manufacturer name') || msg.startsWith('Select a valid saved manufacturer') || msg.startsWith('Selected manufacturer') || msg === 'Strength is required' || msg.startsWith('Initial stock') || msg.startsWith('A due date is required') || msg.startsWith('Paid amount')) {
            res.status(400).json({ error: msg, details: msg });
        } else {
            res.status(500).json({ error: 'Failed to create medicine', details: msg });
        }
    } finally {
        client.release();
    }
};

// Update existing medicine master details
exports.updateMedicine = async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const medicineId = Number.parseInt(req.params.id, 10);
        if (!Number.isInteger(medicineId) || medicineId <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Invalid medicine ID.' });
        }
                const {
            category_id, sub_category_id, generic_name, brand_name,
                    strength, dosage_form, drug_class, manufacturer, manufacturer_id, country, country_code, route, prescription_type,
            description, indications, contraindications, side_effects,
            warnings, storage_conditions, status, reorder_level, max_level, mass, mass_unit, user_id
            , image_url,
            // Packaging / dispensing master data
            base_unit,
            units_per_strip,
            strips_per_inner_box,
            inner_boxes_per_outer_box,
            allow_open_package,
            sell_price_unit,
            sell_price_strip,
            sell_price_inner_box,
            sell_price_outer_box,
            dispense_dose,
            dispense_frequency,
            dispense_frequency_interval,
            dispense_duration_days,
            dispense_route,
            puff_capacity
        } = req.body;

        const current_user_id = req.user && req.user.user_id;

        if (!current_user_id) {
            return res.status(401).json({ error: 'Authenticated staff account required' });
        }
        if (prescription_type !== undefined && prescription_type !== null && prescription_type !== '' &&
            !['OTC', 'PRESCRIPTION', 'CONTROLLED'].includes(String(prescription_type).toUpperCase())) {
            throw new Error('Prescription classification must be OTC, PRESCRIPTION, or CONTROLLED.');
        }

        const target = await client.query(
                `SELECT medicine_id, generic_name, category_id, sub_category_id, dosage_form, base_unit,
                        manufacturer, manufacturer_id, country_code,
                        units_per_strip, strips_per_inner_box, inner_boxes_per_outer_box,
                        bottle_size_ml, tube_capacity_g, puff_capacity,
                        allow_open_package, packaging_verified
                     FROM medicines WHERE medicine_id = $1 FOR UPDATE`,
            [medicineId]
        );
        if (target.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Medicine not found' });
        }
        const hasManufacturerChanges =
            manufacturer !== undefined || manufacturer_id !== undefined || country_code !== undefined;
        const manufacturerData = hasManufacturerChanges
            ? await resolveManufacturer(
                client,
                manufacturer_id === undefined ? target.rows[0].manufacturer_id : manufacturer_id,
                manufacturer === undefined ? target.rows[0].manufacturer : manufacturer,
                country_code === undefined ? target.rows[0].country_code : country_code,
                country === undefined ? target.rows[0].country : country
            )
            : null;

        // Create rejects any matching generic name; update ignores only the
        // row being edited. Existing databases may already contain duplicate
        // legacy records, so unchanged names must remain editable.
        const normalizedCurrentName = String(target.rows[0].generic_name || '').trim();
        const normalizedName = generic_name === undefined || generic_name === null
            ? normalizedCurrentName
            : String(generic_name).trim();
        if (generic_name !== undefined && !normalizedName) {
            throw new Error('Generic name is required.');
        }
        const genericNameChanged = normalizedName.toLowerCase() !== normalizedCurrentName.toLowerCase();
        if (genericNameChanged && normalizedName) {
            const existing = await client.query(
                `SELECT medicine_id
                 FROM medicines
                 WHERE LOWER(TRIM(generic_name)) = LOWER(TRIM($1::text))
                   AND medicine_id <> $2::bigint`,
                [normalizedName, medicineId]
            );
            if (existing.rows.length > 0) {
                throw new Error('Generic Name must be unique in the database.');
            }
        }

        const normalizedStrength = strength === undefined ? undefined : normalizeMedicineStrength(strength);

        if (category_id && sub_category_id) {
            const validSub = await client.query('SELECT 1 FROM sub_categories WHERE category_id = $1 AND sub_category_id = $2', [category_id, sub_category_id]);
            if (validSub.rows.length === 0) {
                throw new Error('Subcategory does not match the selected Main Category.');
            }
        }
// Inactive master records cannot be newly ASSIGNED on update. A medicine
        // that already keeps a historical (now-inactive) category/subcategory
        // may be re-saved unchanged — only genuinely new assignments must be ACTIVE.
        const currentCategory = target.rows[0].category_id !== null ? Number(target.rows[0].category_id) : null;
        const currentSubcategory = target.rows[0].sub_category_id !== null ? Number(target.rows[0].sub_category_id) : null;
        const nextCategory = category_id === undefined || category_id === null || category_id === ''
            ? currentCategory
            : Number(category_id);
        const nextSubcategory = sub_category_id === undefined
            ? currentSubcategory
            : sub_category_id === null || sub_category_id === '' ? null : Number(sub_category_id);

        if (nextCategory !== currentCategory && nextCategory) {
            const cat = await client.query('SELECT status FROM categories WHERE category_id = $1', [nextCategory]);
            if (cat.rows.length === 0) {
                throw new Error('Selected Category does not exist.');
            }
            if (cat.rows[0].status !== 'ACTIVE') {
                throw new Error('This category is inactive. Reactivate it before assigning new medicines to it.');
            }
        }
        if (nextSubcategory !== currentSubcategory && nextSubcategory) {
            const sub = await client.query('SELECT status FROM sub_categories WHERE sub_category_id = $1', [nextSubcategory]);
            if (sub.rows.length === 0) {
                throw new Error('Selected Subcategory does not exist.');
            }
            if (sub.rows[0].status !== 'ACTIVE') {
                throw new Error('This subcategory is inactive. Reactivate it before assigning new medicines to it.');
            }
            const validSub = await client.query('SELECT 1 FROM sub_categories WHERE category_id = $1 AND sub_category_id = $2', [nextCategory, nextSubcategory]);
            if (validSub.rows.length === 0) {
                throw new Error('Subcategory does not match the selected Main Category.');
            }
        }

        const clinicalFields = { description, indications, contraindications, side_effects, warnings, storage_conditions };
        for (const [key, value] of Object.entries(clinicalFields)) {
            if (value && value.trim().length > 0 && value.trim().length < 10) {
                throw new Error(`Clinical Text (${key}) must be at least 10 characters long.`);
            }
        }

        const MASS_UNITS = ['mg', 'g', 'kg', 'mcg', 'μg', 'ug'];
        let massValue = null;
        let massUnitValue = null;
        if (mass !== undefined && mass !== null && mass !== '') {
            massValue = Number(mass);
            if (!Number.isFinite(massValue) || massValue <= 0) {
                throw new Error('Mass must be a positive number.');
            }
            massUnitValue = (mass_unit || 'mg').toLowerCase();
            if (!MASS_UNITS.includes(massUnitValue)) {
                throw new Error('Mass unit must be one of: mg, g, kg, mcg, ug.');
            }
                }

        // 2. Validate packaging / dispensing master data via the shared utility.
        //    Only processes fields that are actually present in the request.
        const packaging = validatePackagingInput(req.body);
        const effectiveMedicine = {
            ...target.rows[0],
            ...req.body,
            ...packaging,
            dosage_form: req.body.dosage_form || target.rows[0].dosage_form,
            base_unit: packaging.base_unit || target.rows[0].base_unit,
            units_per_strip: packaging.units_per_strip === undefined ? target.rows[0].units_per_strip : packaging.units_per_strip,
            strips_per_inner_box: packaging.strips_per_inner_box === undefined ? target.rows[0].strips_per_inner_box : packaging.strips_per_inner_box,
            inner_boxes_per_outer_box: packaging.inner_boxes_per_outer_box === undefined ? target.rows[0].inner_boxes_per_outer_box : packaging.inner_boxes_per_outer_box,
            allow_open_package: packaging.allow_open_package === undefined ? target.rows[0].allow_open_package : packaging.allow_open_package,
            packaging_verified: packaging.packaging_verified === undefined ? target.rows[0].packaging_verified : packaging.packaging_verified,
            bottle_size_ml: req.body.bottle_size_ml === undefined ? target.rows[0].bottle_size_ml : req.body.bottle_size_ml,
            tube_capacity_g: req.body.tube_capacity_g === undefined ? target.rows[0].tube_capacity_g : req.body.tube_capacity_g,
            puff_capacity: req.body.puff_capacity === undefined ? target.rows[0].puff_capacity : req.body.puff_capacity,
        };
        validateAdministrationRoute(effectiveMedicine.dosage_form, packaging.dispense_route);
        const setupFields = [
            'dosage_form', 'base_unit', 'units_per_strip', 'strips_per_inner_box',
            'inner_boxes_per_outer_box', 'bottle_size_ml', 'tube_capacity_g', 'puff_capacity',
            'dispense_dose', 'dispense_frequency', 'dispense_duration_days',
        ];
        if (setupFields.some((field) => req.body[field] !== undefined)) {
            validateMedicineSetupCompatibility(effectiveMedicine);
        }
        // Build UPDATE dynamically — only send the fields actually provided.
        // This avoids NOT NULL conflicts on columns the client didn't touch, and
        // keeps parameter indices in sync with the SET clause.
        const setClauses = [];
        const values = [];
        let idx = 1;

        const push = (sql, val) => { setClauses.push(`${sql} = $${idx}`); values.push(val); idx++; };

        if (category_id !== undefined && category_id !== null && category_id !== '') push('category_id', Number(category_id));
        if (sub_category_id !== undefined) push('sub_category_id', sub_category_id === null || sub_category_id === '' ? null : Number(sub_category_id));
        if (generic_name !== undefined && generic_name !== null) push('generic_name', normalizedName);
        if (brand_name !== undefined) push('brand_name', String(brand_name || '').trim() || null);
        if (normalizedStrength !== undefined) push('strength', normalizedStrength);
        if (dosage_form !== undefined && dosage_form !== null && dosage_form !== '') push('dosage_form', dosage_form);
        if (drug_class !== undefined) push('drug_class', String(drug_class || '').trim() || null);
        if (hasManufacturerChanges) {
            push('manufacturer_id', manufacturerData.manufacturer_id);
            push('manufacturer', manufacturerData.manufacturer);
            push('country_code', manufacturerData.country_code);
            push('country', manufacturerData.country);
        }
        if (country !== undefined && country !== null && country !== '') push('country', country);
        if (route !== undefined && route !== null && route !== '') push('route', route);
        if (prescription_type !== undefined && prescription_type !== null && prescription_type !== '') push('prescription_type', prescription_type);
        if (description !== undefined) push('description', description || null);
        if (indications !== undefined) push('indications', indications || null);
        if (contraindications !== undefined) push('contraindications', contraindications || null);
        if (side_effects !== undefined) push('side_effects', side_effects || null);
        if (warnings !== undefined) push('warnings', warnings || null);
        if (storage_conditions !== undefined) push('storage_conditions', storage_conditions || null);
        if (status !== undefined && status !== null && status !== '') push('status', String(status).toUpperCase());
        if (reorder_level !== undefined && reorder_level !== null && reorder_level !== '') push('reorder_level', Number(reorder_level));
        if (max_level !== undefined && max_level !== null && max_level !== '') push('max_level', Number(max_level));
        if (massValue !== null) push('mass', massValue);
        if (massUnitValue !== null) push('mass_unit', massUnitValue);
        if (image_url !== undefined) push('image_url', image_url || null);
        if (req.body.bottle_size_ml !== undefined) {
            const value = req.body.bottle_size_ml === null || req.body.bottle_size_ml === '' ? null : Number(req.body.bottle_size_ml);
            if (value !== null && (!Number.isFinite(value) || value <= 0)) {
                throw new Error('Bottle capacity must be a positive number of mL.');
            }
            push('bottle_size_ml', value);
        }
        if (req.body.tube_capacity_g !== undefined) {
            const value = req.body.tube_capacity_g === null || req.body.tube_capacity_g === '' ? null : Number(req.body.tube_capacity_g);
            if (value !== null && (!Number.isFinite(value) || value <= 0)) {
                throw new Error('Tube capacity must be a positive number of grams.');
            }
            push('tube_capacity_g', value);
        }
        if (req.body.puff_capacity !== undefined) {
            const value = req.body.puff_capacity === null || req.body.puff_capacity === '' ? null : Number(req.body.puff_capacity);
            if (value !== null && (!Number.isInteger(value) || value <= 0)) {
                throw new Error('Puff capacity must be a positive whole number.');
            }
            push('puff_capacity', value);
        }
                if (req.body.pronunciation_english !== undefined) push('pronunciation_english', (req.body.pronunciation_english || '').trim() || null);
        if (req.body.pronunciation_amharic !== undefined) push('pronunciation_amharic', (req.body.pronunciation_amharic || '').trim() || null);

        // Packaging / dispensing master data (validated above — only present fields)
        /*
         * base_unit is NOT NULL, so an empty value must never reach the UPDATE.
         * If the client clears it (or the dosage form changes), the value is
         * re-derived from the effective dosage form — the same rule the POS
         * layer applies at read time, so nothing drifts.
         */
        if (packaging.base_unit !== undefined) {
            const effectiveDosageForm = (dosage_form !== undefined && dosage_form !== null && dosage_form !== '')
                ? dosage_form
                : target.rows[0].dosage_form;
            push('base_unit', packaging.base_unit || baseUnitFromDosageForm(effectiveDosageForm));
        }
        if (packaging.units_per_strip !== undefined) push('units_per_strip', packaging.units_per_strip || null);
        if (packaging.strips_per_inner_box !== undefined) push('strips_per_inner_box', packaging.strips_per_inner_box || null);
        if (packaging.inner_boxes_per_outer_box !== undefined) push('inner_boxes_per_outer_box', packaging.inner_boxes_per_outer_box || null);
        if (packaging.allow_open_package !== undefined) push('allow_open_package', packaging.allow_open_package);
        if (packaging.packaging_verified !== undefined) push('packaging_verified', packaging.packaging_verified);
        if (packaging.sell_price_unit !== undefined) push('sell_price_unit', packaging.sell_price_unit || null);
        if (packaging.sell_price_strip !== undefined) push('sell_price_strip', packaging.sell_price_strip || null);
        if (packaging.sell_price_inner_box !== undefined) push('sell_price_inner_box', packaging.sell_price_inner_box || null);
        if (packaging.sell_price_outer_box !== undefined) push('sell_price_outer_box', packaging.sell_price_outer_box || null);
        if (packaging.dispense_dose !== undefined) push('dispense_dose', packaging.dispense_dose || null);
        if (packaging.dispense_frequency !== undefined) push('dispense_frequency', packaging.dispense_frequency || null);
        if (packaging.dispense_frequency_interval !== undefined) push('dispense_frequency_interval', packaging.dispense_frequency_interval || null);
        if (packaging.dispense_duration_days !== undefined) push('dispense_duration_days', packaging.dispense_duration_days || null);
        if (packaging.dispense_route !== undefined) push('dispense_route', packaging.dispense_route || null);

        if (setClauses.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No fields to update. Provide at least one field to change.' });
        }

        setClauses.push(`updated_at = CURRENT_TIMESTAMP`);
        const updateMed = `
            UPDATE medicines
            SET ${setClauses.join(', ')}
            WHERE medicine_id = $${idx}
            RETURNING *
        `;
        values.push(medicineId);

        const result = await client.query(updateMed, values);
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Medicine not found' });
        }
        
        const auditedSetup = Object.fromEntries(
            setupFields.filter((field) => req.body[field] !== undefined).map((field) => [field, req.body[field]])
        );
        await client.query(
            `INSERT INTO audit_logs (user_id, action, module, table_name, record_id, new_values, ip_address, user_agent, session_id)
             VALUES ($1,$2,'MEDICINES',$3,$4,$5,$6,$7,$8)`,
            [
                current_user_id,
                req.body.packaging_verified === true || req.body.packaging_verified === 'true'
                    ? 'MEDICINE_SETUP_VERIFIED' : 'MEDICINE_UPDATED',
                'medicines',
                medicineId,
                JSON.stringify({
                    ...auditedSetup,
                    generic_name: normalizedName,
                    brand_name: brand_name === undefined ? undefined : String(brand_name || '').trim() || null,
                    strength: normalizedStrength,
                    description: `Updated ${normalizedName || 'unknown'} ${brand_name || ''}`,
                }),
                req.ipAddress || null,
                req.userAgent || null,
                req.sessionId || null,
            ]
        );

        await client.query('COMMIT');

        // Alert service re-evaluates stock/expiry shortly after this change
        // (debounced, fire-and-forget — Telegram never delays this response).
        enqueueMedicineCheck(medicineId);

        res.json(result.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);

        // Validation errors (thrown intentionally) → 400 with details.
        // Database / unexpected errors → 500.
        const msg = err?.message || '';
        if (msg.includes('must be unique') || msg.includes('Strength must match') || msg.includes('must be atleast') || msg.includes('does not match') || msg.includes('must be a whole number') || msg.startsWith('base_unit must be') || msg.startsWith('strips_per_inner_box requires') || msg.startsWith('inner_boxes_per_outer_box requires') || msg.includes('Mass must be') || msg.includes('Mass unit must be') || msg.includes('Clinical Text') || msg.startsWith('Verified ') || msg.startsWith('Partial dispensing') || msg.startsWith('Generic name is required') || msg.startsWith('Stock base unit') || msg.startsWith('Inner box conversion') || msg.startsWith('Outer box conversion') || msg.startsWith('Package strip and box conversions') || msg.startsWith('Bottle capacity') || msg.startsWith('Tube capacity') || msg.startsWith('Puff capacity') || msg.startsWith('Country of manufacture') || msg.startsWith('Select a valid saved manufacturer') || msg.startsWith('Selected manufacturer') || msg === 'Strength is required' || msg === 'No fields to update.') {
            res.status(400).json({ error: msg, details: msg });
        } else {
            res.status(500).json({ error: 'Server Error', details: msg });
        }
    } finally {
        client.release();
    }
};

/*
 * Set medicine status — PATCH /api/medicines/:id/status  { status }
 *
 * ADMIN-ONLY (route-level requireAdmin). Flips ACTIVE ↔ INACTIVE and keeps
 * the row, batches, sales, movements and audit history fully intact. An
 * INACTIVE medicine stays visible everywhere for management/reporting but is
 * excluded from every sellable surface (POS list, scan/QR lookups and sale
 * validation).
 */
exports.setMedicineStatus = async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const { id } = req.params;
        const requested = String(req.body?.status || '').toUpperCase();
        if (!['ACTIVE', 'INACTIVE'].includes(requested)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Status must be ACTIVE or INACTIVE.' });
        }

        const current = await client.query(
            `SELECT medicine_id, generic_name, brand_name, strength, status
             FROM medicines WHERE medicine_id = $1 FOR UPDATE`,
            [id]
        );
        if (current.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Medicine not found' });
        }

        if (current.rows[0].status === requested) {
            await client.query('ROLLBACK');
            return res.json({ medicine_id: id, status: requested, message: `Medicine is already ${requested}` });
        }

        const result = await client.query(
            `UPDATE medicines SET status = $1, updated_at = CURRENT_TIMESTAMP
             WHERE medicine_id = $2
             RETURNING medicine_id, generic_name, status`,
            [requested, id]
        );

        const current_user_id = req.user && req.user.user_id;
        const medicineName = `${current.rows[0].generic_name || 'Unknown'}${current.rows[0].strength ? ` ${current.rows[0].strength}` : ''}`.trim();
        if (current_user_id) {
            await client.query(
                `INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, old_values, new_values, ip_address, user_agent, session_id, status)
                 VALUES ($1, $2, 'MEDICINES', 'medicines', $3, 'medicine', $3, $4, $5, $6, $7, $8, $9, 'SUCCESS')`,
                [
                    current_user_id,
                    requested === 'ACTIVE' ? 'MEDICINE_ACTIVATED' : 'MEDICINE_DEACTIVATED',
                    id,
                    `Medicine "${medicineName}" ${requested === 'ACTIVE' ? 'activated' : 'deactivated'}`,
                    JSON.stringify({ status: current.rows[0].status }),
                    JSON.stringify({ status: requested, medicine_name: medicineName }),
                    req.ipAddress || null,
                    req.userAgent || null,
                    req.sessionId || null,
                ]
            );
        }

        await client.query('COMMIT');
        try { require('../socket').getIO().emit('data_updated', { topic: 'medicine', medicine_id: id }); } catch (_) {}
        res.json(result.rows[0]);
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(err);
        res.status(500).json({ error: 'Failed to update medicine status', details: err?.message || '' });
    } finally {
        client.release();
    }
};
/*
 * Permanent delete — DELETE /api/medicines/:id  (ADMIN-ONLY)
 *
 * REAL delete, never a UI hide:
 *   1. BEGIN
 *   2. Lock the medicine row
 *   3. Check every historical record that must survive for pharmacy
 *      accountability (sales, resupplies and stock movements).
 *   4. If any exist → ROLLBACK + 409 explaining the medicine must be
 *      deactivated instead of deleted.
 *   5. Safety allows deletion → remove the medicine's batches (which carries
 *      current inventory away with it — no orphan stock) then the medicine.
 *   6. Audit log records the performer, the medicine name and the action.
 *   7. COMMIT / ROLLBACK on failure — never a half-deleted inventory.
 */
exports.hardDeleteMedicine = async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const { id } = req.params;

        const med = await client.query(
            `SELECT medicine_id, generic_name, brand_name, strength, status
             FROM medicines WHERE medicine_id = $1 FOR UPDATE`,
            [id]
        );
        if (med.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Medicine not found' });
        }

        const medicineName = `${med.rows[0].generic_name || 'Unknown'}${med.rows[0].strength ? ` ${med.rows[0].strength}` : ''}`.trim();

        /*
         * DEPENDENCY CHECK — historical business records that MUST survive:
         * completed sales, sale items, resupply history, stock movement
         * history. Any reference through a batch of
         * this medicine blocks the permanent delete.
         */
        const depResult = await client.query(`
            SELECT
              (SELECT COUNT(*)::int FROM sale_items si JOIN batches b ON si.batch_id = b.batch_id WHERE b.medicine_id = $1) AS sales,
              (SELECT COUNT(*)::int FROM resupply_items ri JOIN batches b ON ri.batch_id = b.batch_id WHERE b.medicine_id = $1) AS resupplies,
              (SELECT COUNT(*)::int FROM stock_movements sm JOIN batches b ON sm.batch_id = b.batch_id WHERE b.medicine_id = $1) AS stock_movements
        `, [id]);
        const deps = depResult.rows[0] || {};
        const protectedDeps = [
            { key: 'sales', label: 'sales records' },
            { key: 'resupplies', label: 'resupply history' },
            { key: 'stock_movements', label: 'stock movement history' },
        ].filter((d) => Number(deps[d.key] || 0) > 0);

        if (protectedDeps.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                error: `Cannot permanently delete this medicine. This medicine has historical ${protectedDeps.map((d) => d.label).join(', ')}. Deactivate it instead to preserve pharmacy history.`,
                code: 'HISTORICAL_RECORDS_EXIST',
                protected: protectedDeps.map((d) => d.key),
            });
        }

        // Delete current inventory/batches first (explicit — any unexpected FK
        // reference fails the transaction here, before the medicine is gone).
        await client.query('DELETE FROM batches WHERE medicine_id = $1', [id]);
        const result = await client.query('DELETE FROM medicines WHERE medicine_id = $1 RETURNING medicine_id', [id]);

        const current_user_id = req.user && req.user.user_id;
        if (current_user_id) {
            await client.query(
                `INSERT INTO audit_logs (user_id, action, module, table_name, record_id, entity_type, entity_id, description, new_values, ip_address, user_agent, session_id, status)
                 VALUES ($1, $2, 'MEDICINES', 'medicines', $3, 'medicine', $3, $4, $5, $6, $7, $8, 'SUCCESS')`,
                [
                    current_user_id,
                    'MEDICINE_DELETED_PERMANENT',
                    id,
                    `Medicine "${medicineName}" permanently deleted by ${req.user?.full_name || req.user?.username || `user #${current_user_id}`}`,
                    JSON.stringify({
                        medicine_name: medicineName,
                        generic_name: med.rows[0].generic_name,
                        brand_name: med.rows[0].brand_name,
                        strength: med.rows[0].strength,
                        status_before: med.rows[0].status,
                        performed_by: current_user_id,
                    }),
                    req.ipAddress || null,
                    req.userAgent || null,
                    req.sessionId || null,
                ]
            );
        }

        await client.query('COMMIT');
        try { require('../socket').getIO().emit('data_updated', { topic: 'medicine_deleted', medicine_id: id }); } catch (_) {}
        res.json({ message: `Medicine "${medicineName}" permanently deleted.`, medicine_id: id });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error(err);
        // FK violation could mean a relation we did not check still blocks the
        // deletion — report it as an unsafe delete rather than a 500.
        if (err.code === '23503') {
            return res.status(409).json({
                error: 'Cannot permanently delete this medicine. It is still referenced by historical pharmacy records. Deactivate it instead to preserve pharmacy history.',
                code: 'HISTORICAL_RECORDS_EXIST',
            });
        }
        res.status(500).json({ error: 'Failed to permanently delete medicine', details: err?.message || '' });
    } finally {
        client.release();
    }
};

// Bulk Import Preview — delegated to the shared import service
// (normalized duplicate detection, batch-field validation, supplier matching).
exports.previewImport = async (req, res) => {
    try {
        const { medicines, rows } = req.body;
        const payload = Array.isArray(rows) ? rows : medicines;
        if (!payload || !Array.isArray(payload)) {
            return res.status(400).json({ error: 'Invalid payload' });
        }
        const preview = await importService.previewImport(payload, req.body.mode || 'batch');
        res.json(preview);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server Error' });
    }
};

// Bulk Import Confirm — single bulk database transaction + realtime broadcast.
exports.confirmImport = async (req, res) => {
    try {
        const { medicines, rows } = req.body;
        const payload = Array.isArray(rows) ? rows : medicines;
        if (!payload || !Array.isArray(payload)) {
            return res.status(400).json({ error: 'Invalid payload' });
        }
        const current_user_id = req.user && req.user.user_id;
        if (!current_user_id) {
            return res.status(401).json({ error: 'Authenticated staff account required' });
        }
        const stats = await importService.confirmImport(payload, current_user_id, req.body.mode || 'batch');
        res.json(stats);
    } catch (err) {
        console.error(err);
        res.status(400).json({ error: 'Could not confirm import', details: err?.message || 'Unknown import error' });
    }
};

// Downloadable import template row set (CSV/JSON template generation).
// `type` selects the template: medicine | batch (default batch).
exports.importTemplate = async (req, res) => {
    const type = String(req.query.type || 'batch').toLowerCase();
    res.json(importService.templateRows[type] || importService.templateRows.batch);
};

exports.setupTemplate = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT medicine_id, generic_name, brand_name, strength, dosage_form, base_unit,
                    units_per_strip, strips_per_inner_box, inner_boxes_per_outer_box,
                    allow_open_package, bottle_size_ml, dispense_dose, dispense_frequency,
                    dispense_duration_days, tube_capacity_g, puff_capacity, packaging_verified
             FROM medicines
             ORDER BY generic_name, medicine_id`
        );
        const incomplete = result.rows.filter((medicine) => medicineSetupSpreadsheet.setupIssues(medicine).length > 0);
        const workbook = await medicineSetupSpreadsheet.buildSetupWorkbook(incomplete);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="medicine-setup-corrections.xlsx"');
        res.send(Buffer.from(workbook));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not generate the medicine setup template.' });
    }
};

const checkSetupImportRows = async (rows, executor, lockRows = false) => {
    const previewRows = [];
    const errors = [];
    for (const row of rows) {
        const currentResult = await executor.query(
            `SELECT medicine_id, generic_name, brand_name, strength, dosage_form, base_unit,
                    units_per_strip, strips_per_inner_box, inner_boxes_per_outer_box,
                    allow_open_package, bottle_size_ml, dispense_dose, dispense_frequency,
                    dispense_duration_days, tube_capacity_g, puff_capacity, packaging_verified
             FROM medicines WHERE medicine_id = $1${lockRows ? ' FOR UPDATE' : ''}`,
            [row.medicine_id]
        );
        const current = currentResult.rows[0];
        if (!current) {
            errors.push({ row: row.rowNumber, message: `Medicine ID ${row.medicine_id} does not exist.` });
            continue;
        }
        let changes;
        try {
            ({ changes } = medicineSetupSpreadsheet.validateChanges(current, row.values));
        } catch (error) {
            errors.push({ row: row.rowNumber, message: error.message });
            continue;
        }
        if (changes.generic_name !== undefined &&
            changes.generic_name.toLowerCase() !== String(current.generic_name || '').toLowerCase()) {
            const duplicate = await executor.query(
                `SELECT medicine_id FROM medicines
                 WHERE LOWER(TRIM(generic_name)) = LOWER(TRIM($1::text)) AND medicine_id <> $2`,
                [changes.generic_name, row.medicine_id]
            );
            if (duplicate.rows.length) {
                errors.push({ row: row.rowNumber, message: 'Generic name already belongs to another medicine.' });
                continue;
            }
        }
        previewRows.push({
            row: row.rowNumber,
            medicine_id: row.medicine_id,
            medicine_name: `${current.generic_name || 'Unnamed'} ${current.strength || ''}`.trim(),
            changes: Object.keys(changes),
        });
    }
    return { rows: previewRows, errors };
};

exports.previewSetupImport = async (req, res) => {
    let rows;
    try {
        rows = await medicineSetupSpreadsheet.readSetupWorkbook(req.body);
    } catch (error) {
        return res.status(400).json({ error: error.message || 'Upload a valid Excel .xlsx file.' });
    }
    try {
        const preview = await checkSetupImportRows(rows, db);
        res.json(preview);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not validate this spreadsheet.' });
    }
};

exports.confirmSetupImport = async (req, res) => {
    const client = await db.getClient();
    let transactionStarted = false;
    try {
        const rows = await medicineSetupSpreadsheet.readSetupWorkbook(req.body);
        const userId = req.user?.user_id;
        if (!userId) {
            return res.status(401).json({ error: 'Authenticated staff account required.' });
        }
        await client.query('BEGIN');
        transactionStarted = true;
        const preview = await checkSetupImportRows(rows, client, true);
        if (preview.errors.length) {
            await client.query('ROLLBACK');
            transactionStarted = false;
            return res.status(400).json({ error: 'Fix spreadsheet validation issues before applying.', errors: preview.errors });
        }

        for (const row of rows) {
            const currentResult = await client.query(
                `SELECT medicine_id, generic_name, brand_name, strength, dosage_form, base_unit,
                        units_per_strip, strips_per_inner_box, inner_boxes_per_outer_box,
                        allow_open_package, bottle_size_ml, dispense_dose, dispense_frequency,
                        dispense_duration_days, tube_capacity_g, puff_capacity, packaging_verified
                 FROM medicines WHERE medicine_id = $1 FOR UPDATE`,
                [row.medicine_id]
            );
            const current = currentResult.rows[0];
            const { changes } = medicineSetupSpreadsheet.validateChanges(current, row.values);
            if (changes.generic_name !== undefined &&
                changes.generic_name.toLowerCase() !== String(current.generic_name || '').toLowerCase()) {
                const duplicate = await client.query(
                    `SELECT medicine_id FROM medicines
                     WHERE LOWER(TRIM(generic_name)) = LOWER(TRIM($1::text)) AND medicine_id <> $2`,
                    [changes.generic_name, row.medicine_id]
                );
                if (duplicate.rows.length) throw new Error(`Medicine ID ${row.medicine_id}: generic name already belongs to another medicine.`);
            }
            const fields = Object.keys(changes).filter((field) => medicineSetupSpreadsheet.EDITABLE_FIELDS.includes(field));
            const values = fields.map((field) => changes[field]);
            const assignments = fields.map((field, index) => `${field} = $${index + 1}`);
            assignments.push('updated_at = CURRENT_TIMESTAMP');
            values.push(row.medicine_id);
            await client.query(
                `UPDATE medicines SET ${assignments.join(', ')} WHERE medicine_id = $${values.length}`,
                values
            );
            await client.query(
                `INSERT INTO audit_logs (user_id, action, module, table_name, record_id, new_values, ip_address, user_agent, session_id)
                 VALUES ($1, $2, 'MEDICINES', 'medicines', $3, $4, $5, $6, $7)`,
                [
                    userId,
                    changes.packaging_verified === true ? 'MEDICINE_SETUP_VERIFIED' : 'MEDICINE_UPDATED',
                    row.medicine_id,
                    JSON.stringify(changes),
                    req.ipAddress || null,
                    req.userAgent || null,
                    req.sessionId || null,
                ]
            );
        }
        await client.query('COMMIT');
        transactionStarted = false;
        rows.forEach((row) => enqueueMedicineCheck(row.medicine_id));
        res.json({ updated: rows.length });
    } catch (error) {
        if (transactionStarted) {
            try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error(rollbackError); }
        }
        console.error(error);
        const status = error.code ? 500 : 400;
        res.status(status).json({
            error: status === 400 ? 'Could not apply medicine corrections.' : 'Medicine corrections could not be saved.',
            details: status === 400 ? error.message || 'Unknown spreadsheet error.' : undefined,
        });
    } finally {
        client.release();
    }
};
