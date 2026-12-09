'use strict';

/**
 * Auth Routes
 * Exposes login, token refresh, and active session inspection.
 * Strict Rule: Registration is disabled (managed by Main Engine administrators).
 */

const express = require('express');
const router = express.Router();
const authService = require('./service');
const registrationService = require('../registration/service');
const { authenticate, parseCookieValue, getAuthCookieOptions } = require('./middleware');
const { requirePlainObject } = require('../utils/validation');

// POST /api/v1/auth/login - Authenticate vendor with Main Engine
router.post('/login', requirePlainObject, async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await authService.login(email, password);
    if (result?.access_token) {
      res.cookie('access_token', result.access_token, getAuthCookieOptions(req));
    }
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

// POST /api/v1/auth/register - Register new user via Main Engine with DEFAULT_REGISTRATION_ROLE
router.post('/register', requirePlainObject, async (req, res) => {
  try {
    const { full_name, email, password } = req.body;
    const result = await registrationService.register({ full_name, email, password });
    if (result?.access_token) {
      res.cookie('access_token', result.access_token, getAuthCookieOptions(req));
    }
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'REGISTRATION_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/auth/me - Inspect current session and authorized businesses
router.get('/me', authenticate, async (req, res) => {
  return res.status(200).json({
    success: true,
    user: req.user,
    active_business_id: req.businessId
  });
});

// POST /api/v1/auth/logout - Revoke session & invalidate Bearer token / HttpOnly cookie
router.post('/logout', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const headerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
  const token = headerToken || parseCookieValue(req.headers['cookie'], 'access_token');
  const result = await authService.logout(token);
  const { maxAge: _unused, ...clearOpts } = getAuthCookieOptions(req);
  res.clearCookie('access_token', clearOpts);
  return res.status(200).json(result);
});

module.exports = router;
