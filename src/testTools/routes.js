'use strict';

/**
 * Test Tools Routes
 * 
 * Exposes REST endpoints for originating live diagnostic phone calls.
 * Protected by Bearer authentication.
 */

const express = require('express');
const router = express.Router();
const testToolsService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { requirePlainObject } = require('../utils/validation');

// Protect all test tools endpoints with Bearer authentication and active business context
router.use(authenticate, requireBusinessContext);

// Helper for extracting clean Bearer token
const extractToken = (req) => req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');

/**
 * POST /api/v1/test-tools/originate
 * Dispatches a real test phone call to the destination handset.
 */
router.post('/originate', requirePlainObject, async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await testToolsService.originateTestCall(
      token,
      req.body,
      req.user,
      req.businessId
    );
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'TEST_CALL_ORIGINATE_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
