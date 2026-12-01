'use strict';

/**
 * Business Event Webhooks Routes
 * 
 * Exposes REST endpoints for outbound business event webhooks.
 * Protected by Bearer authentication.
 */

const express = require('express');
const router = express.Router();
const webhookService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject } = require('../utils/validation');

// Protect ALL business webhook endpoints with Bearer authentication and business context
router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'Webhook ID'));

// Helper for extracting clean Bearer token
const extractToken = (req) => req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');

// GET /api/v1/business-webhooks - List webhook subscriptions for business
router.get('/', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.listWebhooks(token, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOKS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-webhooks - Create a new webhook subscription
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.createWebhook(token, req.body, req.user, req.externalBusinessId || req.businessId);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'WEBHOOK_CREATE_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/business-webhooks/:id - Get single webhook subscription
router.get('/:id', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.getWebhook(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'WEBHOOK_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/business-webhooks/:id - Update webhook subscription
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.updateWebhook(token, req.params.id, req.body, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'WEBHOOK_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/business-webhooks/:id - Delete/disable webhook subscription
router.delete('/:id', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.deleteWebhook(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOK_DELETE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-webhooks/:id/pause - Pause webhook subscription
router.post('/:id/pause', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.pauseWebhook(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOK_PAUSE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-webhooks/:id/resume - Resume webhook subscription
router.post('/:id/resume', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.resumeWebhook(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOK_RESUME_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-webhooks/:id/test - Send test delivery
router.post('/:id/test', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.testWebhook(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(202).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOK_TEST_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/business-webhooks/:id/deliveries - Get deliveries history
router.get('/:id/deliveries', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await webhookService.getDeliveries(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'WEBHOOK_DELIVERIES_FETCH_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
