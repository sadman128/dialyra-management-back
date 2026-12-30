'use strict';

/**
 * Order Management Routes
 * Exposes REST APIs for listing orders, inspecting details, and manual call retries (Frontend Alignment).
 * Hardened against adversarial inputs and malformed queries.
 */

const express = require('express');
const router = express.Router();
const orderService = require('./service');
const { authenticate } = require('../auth/middleware');

// Apply authentication to ALL order management endpoints
router.use(authenticate);

// Sanitizer helpers - Enforces strict integer string format (guards against parseInt leading-digit bypass)
const sanitizeId = (val) => {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const n = parseInt(str, 10);
  return (n > 0 && Number.isSafeInteger(n)) ? n : null;
};

// GET /api/v1/orders - List paginated orders
router.get('/', async (req, res) => {
  try {
    const businessId = req.businessId;
    const { page, limit, status, search } = req.query;
    const orders = await orderService.listOrders(businessId, { page, limit, status, search });
    return res.status(200).json(orders);
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'ORDERS_FETCH_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/orders/queue - List all call_queue rows (all statuses) for business
router.get('/queue', async (req, res) => {
  try {
    const items = await orderService.listCallQueue(req.businessId);
    return res.status(200).json({ success: true, items, total: items.length });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'CALL_QUEUE_FETCH_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/orders/:id - Get order details with line items
router.get('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Order ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const order = await orderService.getOrderDetails(businessId, id);
    return res.status(200).json(order);
  } catch (err) {
    return res.status(404).json({
      success: false,
      error: 'ORDER_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/orders/:id/flow - Update order's assigned IVR flow
router.put('/:id/flow', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Order ID must be a positive integer.' });
    }
    const flowId = req.body?.flow_id !== undefined ? req.body.flow_id : req.body?.flowId;
    const callMode = req.body?.call_mode !== undefined ? req.body.call_mode : req.body?.callMode;
    const result = await orderService.updateOrderFlow(req.businessId, id, flowId, callMode);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'ORDER_FLOW_UPDATE_FAILED',
      message: err.message
    });
  }
});

// PATCH /api/v1/orders/:id/external-status - Push external status update to connected store
router.patch('/:id/external-status', async (req, res, next) => {
  try {
    const result = await orderService.updateExternalOrderStatus(
      req.businessId,
      req.params.id,
      req.body?.external_order_status
    );
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/orders/:id/call - Enqueue a 'no_auto_call' order into call_queue
router.post('/:id/call', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Order ID must be a positive integer.' });
    }
    const result = await orderService.enqueueManualCall(req.businessId, id);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'MANUAL_CALL_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/orders/:id/queue - Remove order from call_queue and mark as no_auto_call
router.delete('/:id/queue', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Order ID must be a positive integer.' });
    }
    const result = await orderService.removeFromQueue(req.businessId, id);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'REMOVE_FROM_QUEUE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/orders/:id/hangup - Hang up an engaged/calling order call and release slot
router.post('/:id/hangup', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Order ID must be a positive integer.' });
    }
    const result = await orderService.hangupOrderCall(req.businessId, id);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'HANGUP_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/orders/:id/retry - Trigger manual call retry
router.post('/:id/retry', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Order ID must be a positive integer.'
      });
    }

    const businessId = req.businessId;
    const result = await orderService.retryOrderCall(businessId, id);
    return res.status(200).json(result);
  } catch (err) {
    const status = err.status || (err.message && err.message.includes('not found') ? 404 : 400);
    return res.status(status).json({
      success: false,
      error: 'RETRY_ORDER_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
