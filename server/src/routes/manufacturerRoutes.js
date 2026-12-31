const express = require('express');
const router = express.Router();
const manufacturerController = require('../controllers/manufacturerController');
const { requireAdmin } = require('../middleware/auth');

router.get('/', manufacturerController.getAllManufacturers);
router.post('/', manufacturerController.createManufacturer);
router.put('/:id', requireAdmin, manufacturerController.updateManufacturer);

module.exports = router;
