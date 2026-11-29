'use strict';

/**
 * Auth Routes
 * Exposes login, token refresh, and active session inspection.
 * Strict Rule: Registration is disabled (managed by Main Engine administrators).
 */

const express = require('express');
const router = express.Router();
const authService = require('./service');
const { authenticate } = require('./middleware');
const { requirePlainObject } = require('../utils/validation');

// POST /api/v1/auth/login - Authenticate vendor with Main Engine
router.post('/login', requirePlainObject, async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await authService.login(email, password);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 401).json({
      success: false,
      error: 'LOGIN_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/auth/refresh - Refresh access token using refresh_token
router.post('/refresh', requirePlainObject, async (req, res) => {
  try {
    const refreshToken = req.body.refresh_token;
    const result = await authService.refreshToken(refreshToken);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 401).json({
      success: false,
      error: 'REFRESH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/auth/register - Forbidden (Managed by Main Engine Admins)
router.post('/register', (_req, res) => {
  return res.status(403).json({
    success: false,
    error: 'REGISTRATION_DISABLED',
    message: 'User registration is managed directly by Main Engine administrators. Please contact your system administrator.'
  });
});

// GET /api/v1/auth/me - Inspect current session and authorized businesses
router.get('/me', authenticate, async (req, res) => {
  return res.status(200).json({
    success: true,
    user: req.user,
    active_business_id: req.businessId
  });
});

// POST /api/v1/auth/logout - Revoke session & invalidate Bearer token
router.post('/logout', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
  const result = await authService.logout(token);
  return res.status(200).json(result);
});

module.exports = router;
