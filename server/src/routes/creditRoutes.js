const express = require('express');
const router = express.Router();
const creditController = require('../controllers/creditController');

router.get('/', creditController.listCredits);
router.get('/:id/payments', creditController.getPaymentHistory);
router.post('/:id/payments', creditController.addPayment);

module.exports = router;
