const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');

router.get('/stock', inventoryController.getStock);
router.post('/stock', inventoryController.addStock);
router.get('/bincard', inventoryController.getBinCard);
router.get('/movements', inventoryController.getMovements);
router.get('/alerts', inventoryController.getAlerts);

router.get('/bincard-index', inventoryController.getBinCardIndex);
router.get('/bincard/:medicine_id', inventoryController.getBinCardDetail);
router.get('/what-to-buy', inventoryController.getWhatToBuy);
router.get('/data-quality', inventoryController.getDataQuality);
router.patch('/batches/:batch_id', inventoryController.updateBatchMetadata);
router.patch('/batches/:batch_id/resupply', inventoryController.updateResupplyForBatch);
router.post('/batches/:batch_id/adjust', inventoryController.adjustSingleBatch);

module.exports = router;
