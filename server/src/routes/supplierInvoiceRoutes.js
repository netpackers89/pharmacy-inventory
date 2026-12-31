const express = require('express');
const router = express.Router();
const supplierInvoiceController = require('../controllers/supplierInvoiceController');
const { requireAdmin } = require('../middleware/auth');

/*
 * SUPPLIER INVOICES — FS Number based shared financial record.
 *
 * GET    /api/suppliers/invoices                    — list invoices (with optional supplier_id, status, search filters)
 * GET    /api/suppliers/invoices/:id                — get invoice + batches
 * POST   /api/suppliers/invoices                    — create new or link stock to existing FS invoice
 * POST   /api/suppliers/invoices/:id/payments       — record payment against invoice (no stock change)
 * GET    /api/suppliers/invoices/supplier/:id/account — supplier account history
 */

router.get('/', supplierInvoiceController.listInvoices);
router.get('/:id', supplierInvoiceController.getInvoiceById);
router.post('/', supplierInvoiceController.createOrLinkInvoice);
router.post('/:id/payments', supplierInvoiceController.addPaymentToInvoice);
router.get('/supplier/:supplierId/account', supplierInvoiceController.getSupplierAccount);

module.exports = router;