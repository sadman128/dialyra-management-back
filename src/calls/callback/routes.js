'use strict';

/**
 * Call Callback Routes
 * Receives incoming post-call webhooks from Asterisk / Main Engine Flow Webhook Node.
 */

const express = require('express');
const router = express.Router();
const callbackService = require('./service');
const { authenticateCallback } = require('../../auth/middleware');

// POST /api/v1/dialyra-callback & /api/v1/calls/callback (Protected by shared secret / HMAC signature)
router.post('/', authenticateCallback, async (req, res) => {
  console.log(`[CALLBACK] ${req.method} ${req.originalUrl}`, JSON.stringify(req.body || {}));
  try {
    const result = await callbackService.handleCallback(req.body);
    const statusCode = result.success ? 200 : (result.error === 'ORDER_NOT_FOUND' ? 404 : 400);
    return res.status(statusCode).json(result);
  } catch (err) {
    console.error('[CALLBACK ERROR]', err.message);
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALLBACK_PROCESSING_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
