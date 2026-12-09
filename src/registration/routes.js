'use strict';

/**
 * Registration Routes
 * Exposes POST /api/v1/registration (and shared handler for /api/v1/auth/register).
 */

const express = require('express');
const router = express.Router();
const registrationService = require('./service');
const { getAuthCookieOptions } = require('../auth/middleware');
const { requirePlainObject } = require('../utils/validation');

router.post('/', requirePlainObject, async (req, res) => {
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

module.exports = router;
