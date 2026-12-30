'use strict';

/**
 * Product Management Routes
 * Exposes REST APIs for managing products, flow overrides, preview, and bulk CSV/Excel imports.
 * Hardened for adversarial and edge-case inputs.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const productService = require('./service');
const { authenticate } = require('../auth/middleware');
const { sanitizeId, requirePlainObject } = require('../utils/validation');

// Apply authentication to ALL product management endpoints
router.use(authenticate);

// Configure Multer for memory buffered uploads (up to 10MB)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

// Helper sanitizeId & requirePlainObject imported from ../utils/validation

// GET /api/v1/products - List products for business
router.get('/', async (req, res) => {
  try {
    const businessId = req.businessId;
    const products = await productService.listProducts(businessId);
    return res.status(200).json(products);
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'PRODUCTS_FETCH_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/products/:id - Get single product
router.get('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Product ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const product = await productService.getProduct(businessId, id);
    return res.status(200).json(product);
  } catch (err) {
    return res.status(404).json({
      success: false,
      error: 'PRODUCT_NOT_FOUND',
      message: err.message
    });
  }
});

// POST /api/v1/products - Create product (Auto-selects default flow if flowId not provided)
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const businessId = req.businessId;
    const product = await productService.createProduct(businessId, req.body);
    return res.status(201).json(product);
  } catch (err) {
    return res.status(400).json({
      success: false,
      error: 'PRODUCT_CREATION_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/products/:id - Update product
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Product ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const product = await productService.updateProduct(businessId, id, req.body);
    return res.status(200).json(product);
  } catch (err) {
    const status = err.message && err.message.includes('not found') ? 404 : 400;
    return res.status(status).json({
      success: false,
      error: 'PRODUCT_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/products/:id - Delete product
router.delete('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Product ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const result = await productService.deleteProduct(businessId, id);
    return res.status(200).json(result);
  } catch (err) {
    const status = err.message && err.message.includes('not found') ? 404 : 400;
    return res.status(status).json({
      success: false,
      error: 'PRODUCT_DELETE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/products/:id/flow - Update product IVR flow override
router.put('/:id/flow', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Product ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const flowId = req.body?.flow_id !== undefined ? req.body.flow_id : req.body?.flowId;
    const callMode = req.body?.call_mode !== undefined ? req.body.call_mode : req.body?.callMode;
    const result = await productService.assignProductFlow(businessId, id, flowId, callMode);
    return res.status(200).json(result);
  } catch (err) {
    const status = err.message && err.message.includes('not found') ? 404 : 400;
    return res.status(status).json({
      success: false,
      error: 'PRODUCT_FLOW_UPDATE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/products/preview - Inspect and preview CSV/Excel upload (Top 5 rows glimpse) without saving to DB
router.post('/preview', upload.single('file'), async (req, res) => {
  try {
    const businessId = req.businessId;
    const text = req.body && (req.body.csv_text || req.body.text);
    const products = Array.isArray(req.body) ? req.body : (req.body && req.body.products);

    const preview = await productService.previewProductsFile(businessId, {
      file: req.file,
      text,
      products
    });

    return res.status(200).json(preview);
  } catch (err) {
    return res.status(400).json({
      success: false,
      error: 'PRODUCT_PREVIEW_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/products/import - Bulk import products (Supports CSV, Excel .xlsx/.xls, pasted CSV text, and JSON)
router.post('/import', upload.single('file'), async (req, res) => {
  try {
    const businessId = req.businessId;
    const text = req.body && (req.body.csv_text || req.body.text);
    const products = Array.isArray(req.body) ? req.body : (req.body && req.body.products);

    const result = await productService.importProductsFile(businessId, {
      file: req.file,
      text,
      products
    });

    return res.status(200).json(result);
  } catch (err) {
    return res.status(400).json({
      success: false,
      error: 'PRODUCT_IMPORT_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
