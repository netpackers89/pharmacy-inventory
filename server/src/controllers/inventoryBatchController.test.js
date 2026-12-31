'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const db = require('../config/db');
const controller = require('./inventoryController');

const response = () => ({
  statusCode: null,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const mockDatabase = ({ failAudit = false, batch = {} } = {}) => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ statement, values });
      if (statement === 'BEGIN' || statement === 'COMMIT' || statement === 'ROLLBACK') return { rows: [] };
      if (statement.includes('FROM batches WHERE batch_id = $1 FOR UPDATE')) {
        return { rows: [{
          batch_id: 14, medicine_id: 7, supplier_id: 8, stock_quantity: 100, status: 'ACTIVE',
          minimum_stock: 10, maximum_stock: null, packaging_unit: 'SINGLE_DOSE', units_per_package: 1,
          ...batch,
        }] };
      }
      if (statement.startsWith('SELECT supplier_id, status FROM suppliers')) {
        return { rows: [{ supplier_id: Number(values[0]), status: 'ACTIVE' }] };
      }
      if (statement.startsWith('UPDATE batches')) return { rows: [{ batch_id: 14, stock_quantity: values[0] }] };
      if (failAudit && statement.startsWith('INSERT INTO audit_logs')) throw new Error('audit write failed');
      return { rows: [] };
    },
    release() {},
  };
  return { calls, client };
};

test('batch metadata update preserves stock while allowing barcode and QR updates', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase();
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.updateBatchMetadata({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: {
      batch_number: 'LOT-14', expiry_date: '2099-12-31', supplier_id: 8,
      buy_price: 2, sell_price: 3, barcode: 'CODE-14', qr_code: 'QR-14',
    },
  }, res);

  assert.equal(res.statusCode, null);
  assert.equal(res.body.batch_id, 14);
  const update = mock.calls.find((call) => call.statement.startsWith('UPDATE batches'));
  assert.ok(update);
  assert.doesNotMatch(update.statement.split('RETURNING')[0], /stock_quantity/);
  assert.match(update.statement, /barcode =/);
  assert.match(update.statement, /qr_code =/);
  assert.ok(mock.calls.some((call) => call.statement === 'COMMIT'));
});

test('batch metadata endpoint rejects stock quantity changes', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase();
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.updateBatchMetadata({
    params: { batch_id: '14' }, user: { user_id: 5 }, body: { stock_quantity: 0 },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
  assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('batch metadata cannot reassign the supplier of an invoice-linked batch', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase({ batch: { invoice_id: 22 } });
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.updateBatchMetadata({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: { supplier_id: 9 },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /linked to an invoice/i);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
  assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('single-batch stock adjustment updates only the selected batch and audits atomically', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase();
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.adjustSingleBatch({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: { adjustment_type: 'INCREASE', quantity: 20, expected_stock: 100, reason: 'FOUND', remarks: 'Verified shelf stock' },
  }, res);

  assert.equal(res.statusCode, null);
  assert.deepEqual(res.body, { batch_id: 14, previous_stock: 100, difference: 20, new_stock: 120 });
  assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')));
  assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO audit_logs')));
  assert.ok(mock.calls.some((call) => call.statement === 'COMMIT'));
  assert.equal(mock.calls.some((call) => call.statement === 'ROLLBACK'), false);
});

test('single-batch adjustment rejects negative stock without writing a movement', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase();
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.adjustSingleBatch({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: { adjustment_type: 'DECREASE', quantity: 101, expected_stock: 100, reason: 'LOST' },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')), false);
  assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('single-batch adjustment rejects a stale stock preview', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase({ batch: { stock_quantity: 108 } });
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.adjustSingleBatch({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: { adjustment_type: 'INCREASE', quantity: 5, expected_stock: 100, reason: 'FOUND' },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')), false);
  assert.equal(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')), false);
  assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
});

test('single-batch adjustment rolls back stock when audit persistence fails', async (t) => {
  const originalGetClient = db.getClient;
  const mock = mockDatabase({ failAudit: true });
  db.getClient = async () => mock.client;
  t.after(() => { db.getClient = originalGetClient; });
  const res = response();

  await controller.adjustSingleBatch({
    params: { batch_id: '14' }, user: { user_id: 5 },
    body: { adjustment_type: 'DECREASE', quantity: 5, expected_stock: 100, reason: 'DAMAGED' },
  }, res);

  assert.equal(res.statusCode, 500);
  assert.ok(mock.calls.some((call) => call.statement.startsWith('UPDATE batches')));
  assert.ok(mock.calls.some((call) => call.statement.startsWith('INSERT INTO stock_movements')));
  assert.ok(mock.calls.some((call) => call.statement === 'ROLLBACK'));
  assert.equal(mock.calls.some((call) => call.statement === 'COMMIT'), false);
});