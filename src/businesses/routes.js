'use strict';

/**
 * Businesses Management Routes
 * Proxies Business CRUD to Dialyra Main Engine and syncs local business_settings.
 */

const express = require('express');
const router = express.Router();
const authService = require('../auth/service');
const { parseCookieValue } = require('../auth/middleware');
const businessesService = require('./service');
const { validateIntParam } = require('../utils/validation');

// User-level authentication (does not require an existing X-Business-Id)
async function requireUserAuth(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    let token = authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.substring(7).trim()
      : null;
    if (!token) {
      token = parseCookieValue(req.headers['cookie'], 'access_token');
    }
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Missing authentication token.'
      });
    }
    const user = await authService.verifyToken(token);
    req.token = token;
    req.user = user;
    next();
  } catch (err) {
    const status = (err.status === 422 || !err.status) ? 401 : err.status;
    return res.status(status).json({
      success: false,
      error: 'AUTHENTICATION_FAILED',
      message: err.message
    });
  }
}

router.use(requireUserAuth);
router.param('id', validateIntParam('id', 'Business ID'));

router.get('/', async (req, res) => {
  try {
    const result = await businessesService.listBusinesses(req.token, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, error: 'BUSINESSES_FETCH_FAILED', message: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const result = await businessesService.getBusiness(req.token, req.params.id, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 404).json({ success: false, error: 'BUSINESS_NOT_FOUND', message: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const result = await businessesService.createBusiness(req.token, req.body, req.user);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ success: false, error: 'BUSINESS_CREATE_FAILED', message: err.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const result = await businessesService.updateBusiness(req.token, req.params.id, req.body, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ success: false, error: 'BUSINESS_UPDATE_FAILED', message: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const result = await businessesService.deleteBusiness(req.token, req.params.id, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({ success: false, error: 'BUSINESS_DELETE_FAILED', message: err.message });
  }
});

module.exports = router;
