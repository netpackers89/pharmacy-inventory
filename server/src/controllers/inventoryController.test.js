const assert = require('node:assert/strict');
const test = require('node:test');
const db = require('../config/db');
const inventoryController = require('./inventoryController');

const createMockDatabase = ({ failOnAudit = false } = {}) => {
    const calls = [];
    let nextBatchId = 20;
    const client = {
        async query(sql, values = []) {
            const statement = String(sql).replace(/\s+/g, ' ').trim();
            calls.push({ statement, values });
            if (statement === 'BEGIN' || statement === 'COMMIT' || statement === 'ROLLBACK') return { rows: [] };
            if (statement.startsWith('SELECT medicine_id, generic_name')) {
                return { rows: [{ medicine_id: 7, generic_name: 'Amoxicillin', brand_name: 'Example' }] };
            }
            if (statement.startsWith('SELECT name, phone FROM suppliers')) {
                return { rows: [{ name: 'Supplier', phone: '123' }] };
            }
            if (statement.startsWith('INSERT INTO batches')) return { rows: [{ batch_id: ++nextBatchId }] };
            if (statement.startsWith('INSERT INTO resupplies')) return { rows: [{ resupply_id: 31 }] };
            if (statement.startsWith('INSERT INTO credit_accounts')) return { rows: [{ credit_account_id: 41 }] };
            if (failOnAudit && statement.startsWith('INSERT INTO audit_logs')) {
                throw new Error('test audit failure');
            }
            return { rows: [] };
        },
        release() {},
    };
    return { calls, client };
};

const createResponse = () => ({
    statusCode: null,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    },
});

const receiptRequest = (overrides = {}) => ({
    user: { user_id: 5 },
    body: {
        medicine_id: 7,
        supplier_id: 8,
        batch_number: 'LOT-001',
        expiry_date: '2099-12-31',
        quantity: 3,
        packaging_unit: 'STRIP',
        units_per_package: 10,
        buy_price: 100,
        sell_price: 150,
        payment_type: 'PARTIAL',
        paid_amount: 100,
        due_date: '2099-12-31',
        bonus_quantity: 2,
        ...overrides,
    },
});

const createResupplyMock = ({
    stockQuantity = 32,
    invoiceTotal = 1000,
    invoicePaid = 200,
    creditPaid = 100,
} = {}) => {
    const calls = [];
    const client = {
        async query(sql, values = []) {
            const statement = String(sql).replace(/\s+/g, ' ').trim();
            calls.push({ statement, values });
            if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(statement)) return { rows: [] };
            if (statement.startsWith('SELECT b.batch_id, b.medicine_id, b.supplier_id')) {
                return { rows: [{
                    batch_id: 14, medicine_id: 7, supplier_id: 8, batch_number: 'LOT-OLD',
                    stock_quantity: stockQuantity, single_doses_received: stockQuantity,
                    units_per_package: 10, packaging_unit: 'STRIP',
                    buy_price: 9.375, sell_price: 15, expiry_date: '2099-12-31',
                    barcode: '12345', qr_code: 'LOT-QR', abc_category: 'A', ven_category: 'V',
                    minimum_stock: 5, shelf_location: 'A-1', bottle_size_ml: null,
                    resupply_item_id: 24, resupply_id: 31, old_quantity: 3, old_free_quantity: 2,
                    old_buy_price: 100, old_total_price: 300, resupply_date: '2026-01-01',
                    invoice_number: 'FS-1', old_resupply_total: 300, resupply_status: 'COMPLETED',
                    invoice_id: 41,
                }] };
            }
            if (statement.startsWith('SELECT * FROM supplier_invoices')) {
                return { rows: [{
                    invoice_id: 41, total_amount: invoiceTotal, paid_amount: invoicePaid,
                    balance_due: invoiceTotal - invoicePaid, payment_status: invoicePaid ? 'PARTIAL' : 'UNPAID',
                }] };
            }
            if (statement.includes('FROM credit_accounts') && statement.includes('FOR UPDATE')) {
                return { rows: [{ credit_account_id: 51, paid_amount: creditPaid }] };
            }
            return { rows: [] };
        },
        release() {},
    };
    return { calls, client };
};

const resupplyEditRequest = (overrides = {}) => ({
    params: { batch_id: '14' },
    user: { user_id: 5 },
    body: {
        batch_number: 'LOT-NEW',
        expiry_date: '2099-12-31',
        received_date: '2026-02-01',
        quantity: 4,
        free_quantity: 2,
        buy_price: 100,
        sell_price: 150,
        ...overrides,
    },
});

test('receives a shipment without a barcode and records stock, bonus units, cost, and partial payment atomically', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createMockDatabase();
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.addStock(receiptRequest(), response);

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.payment_status, 'PARTIAL');
    assert.equal(response.body.balance_due, 200);
    assert.equal(response.body.packaging.total_single_doses, 32);
    const batch = mock.calls.find((call) => call.statement.startsWith('INSERT INTO batches'));
    assert.equal(batch.values[7], 32);
    assert.equal(batch.values[8], null);
    assert.equal(batch.values[5], 9.375);
    const receiptItem = mock.calls.find((call) => call.statement.startsWith('INSERT INTO resupply_items'));
    assert.deepEqual(receiptItem.values.slice(2), [3, 2, 100, 300]);
    assert.ok(mock.calls.some((call) => call.statement === 'COMMIT'));
    assert.ok(!mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('records each shipment as its own batch even when the supplier lot number repeats', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createMockDatabase();
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const firstResponse = createResponse();
    const nextResponse = createResponse();
    await inventoryController.addStock(receiptRequest(), firstResponse);
    await inventoryController.addStock(receiptRequest(), nextResponse);

    const insertedBatches = mock.calls.filter((call) => call.statement.startsWith('INSERT INTO batches'));
    assert.equal(firstResponse.statusCode, 201);
    assert.equal(nextResponse.statusCode, 201);
    assert.equal(insertedBatches.length, 2);
    assert.notEqual(firstResponse.body.batch_id, nextResponse.body.batch_id);
    assert.equal(insertedBatches[0].values[2], 'LOT-001');
    assert.equal(insertedBatches[1].values[2], 'LOT-001');
    assert.equal(mock.calls.filter((call) => call.statement === 'COMMIT').length, 2);
    assert.ok(!mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('rolls back the batch when a later receipt record fails', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createMockDatabase({ failOnAudit: true });
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.addStock(receiptRequest(), response);

    assert.equal(response.statusCode, 500);
    assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO batches')));
    assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
    assert.ok(!mock.calls.some((call) => call.statement === 'COMMIT'));
});

test('editing a resupply changes stock by the receipt difference and preserves invoice payments', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createResupplyMock();
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.updateResupplyForBatch(
        resupplyEditRequest({
            barcode: 'NEW-CODE', abc_category: 'B', minimum_stock: 12,
            shelf_location: 'B-2', bottle_size_ml: 30, sell_price: 1500,
        }),
        response
    );

    assert.equal(response.statusCode, null);
    assert.deepEqual(response.body, {
        resupply_id: 31, batch_id: 14, previous_stock: 32,
        stock_difference: 10, new_stock: 42,
        receipt_total: 400, resupply_total: 400, invoice_total: 1100,
    });
    const batchUpdate = mock.calls.find((call) => call.statement.startsWith('UPDATE batches'));
    assert.ok(batchUpdate);
    assert.equal(batchUpdate.values[6], 42);
    assert.equal(batchUpdate.values[7], 42);
    assert.equal(batchUpdate.values[8], 10);
    assert.equal(batchUpdate.values[9], 'STRIP');
    assert.equal(batchUpdate.values[4], 1500);
    assert.equal(batchUpdate.values[5], 10);
    assert.equal(batchUpdate.values[10], 'NEW-CODE');
    assert.equal(batchUpdate.values[12], 'B');
    assert.equal(batchUpdate.values[14], 12);
    assert.equal(batchUpdate.values[15], 'B-2');
    assert.equal(batchUpdate.values[16], 30);
    const invoiceUpdate = mock.calls.find((call) => call.statement.startsWith('UPDATE supplier_invoices'));
    assert.deepEqual(invoiceUpdate.values.slice(0, 3), [1100, 900, 'PARTIAL']);
    assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')));
    assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO audit_logs')));
    assert.ok(mock.calls.some((call) => call.statement === 'COMMIT'));
});

test('resupply correction cannot reassign a shared invoice FS number', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createResupplyMock();
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.updateResupplyForBatch(
        resupplyEditRequest({ invoice_number: 'FS-CHANGED' }),
        response
    );

    assert.equal(response.statusCode, 409);
    assert.match(response.body.error, /shared supplier invoice/i);
    assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
    assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('resupply correction rejects stock reductions that would make the batch negative', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createResupplyMock({ stockQuantity: 5 });
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.updateResupplyForBatch(
        resupplyEditRequest({ quantity: 2, free_quantity: 2 }),
        response
    );

    assert.equal(response.statusCode, 409);
    assert.match(response.body.error, /negative/i);
    assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
    assert.equal(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')), false);
    assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('resupply correction cannot reduce invoice total below existing payments', async (t) => {
    const originalGetClient = db.getClient;
    const mock = createResupplyMock({ invoiceTotal: 300, invoicePaid: 300 });
    db.getClient = async () => mock.client;
    t.after(() => { db.getClient = originalGetClient; });

    const response = createResponse();
    await inventoryController.updateResupplyForBatch(
        resupplyEditRequest({ quantity: 2, buy_price: 100 }),
        response
    );

    assert.equal(response.statusCode, 409);
    assert.match(response.body.error, /payments already recorded/i);
    assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
    assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});
