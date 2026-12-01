'use strict';

/**
 * Billing Routes
 * Exposes authenticated endpoints for checking prepaid wallet balances and credit limits.
 * Single Responsibility: Protocol handling, token extraction, and response formatting.
 */

const express = require('express');
const router = express.Router();
const billingService = require('./service');
const { authenticate } = require('../auth/middleware');

// Protect ALL billing endpoints with Bearer authentication
router.use(authenticate);

/**
 * GET /api/v1/billing/balance
 * GET /api/v1/billing/my-credits (Alias)
 * Returns current user's visible wallet balance.
 */
const handleGetBalance = async (req, res) => {
  try {
    const token = req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await billingService.getBalance(token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'BILLING_FETCH_FAILED',
      message: err.message
    });
  }
};

router.get('/balance', handleGetBalance);
router.get('/my-credits', handleGetBalance);

module.exports = router;
