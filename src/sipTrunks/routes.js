'use strict';

/**
 * SIP Trunks Controller / Routes
 * Exposes carrier trunk management and the high-frequency top-navbar status endpoint.
 * Protected by Bearer authentication.
 */

const express = require('express');
const router = express.Router();
const sipTrunkService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject } = require('../utils/validation');

// Helper for extracting clean Bearer token
const extractToken = (req) => req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');

/**
 * GET /api/v1/sip-trunks/health/status
 * High-frequency endpoint for the global top navigation bar status pill.
 * Uses an isolated global health check (no user token, no business context).
 */
router.get('/health/status', async (_req, res) => {
  try {
    const health = await sipTrunkService.getPublicHealthStatus();
    return res.status(200).json({
      is_online: Boolean(health.is_online),
      status: health.status,
      label: health.label,
      cached: Boolean(health.cached)
    });
  } catch (err) {
    return res.status(200).json({
      is_online: false,
      status: 'offline',
      label: 'Dialyra offline'
    });
  }
});

// Protect all management endpoints with Bearer authentication and business context
router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'SIP Trunk ID'));

// GET /api/v1/sip-trunks - List all trunks for active business
router.get('/', async (req, res) => {
  try {
    const token = extractToken(req);
    const trunks = await sipTrunkService.listTrunks(token, req.externalBusinessId || req.businessId);
    return res.status(200).json(trunks);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'SIP_TRUNKS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/sip-trunks - Create a new trunk
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const token = extractToken(req);
    const created = await sipTrunkService.createTrunk(token, req.body, req.user, req.externalBusinessId || req.businessId);
    return res.status(201).json(created);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'SIP_TRUNK_CREATE_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/sip-trunks/:id - Get single trunk
router.get('/:id', async (req, res) => {
  try {
    const token = extractToken(req);
    const trunk = await sipTrunkService.getTrunk(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(trunk);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'SIP_TRUNK_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/sip-trunks/:id - Update trunk
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const token = extractToken(req);
    const updated = await sipTrunkService.updateTrunk(token, req.params.id, req.body, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'SIP_TRUNK_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/sip-trunks/:id - Delete trunk
router.delete('/:id', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await sipTrunkService.deleteTrunk(token, req.params.id, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'SIP_TRUNK_DELETE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/sip-trunks/:id/test - Test connectivity
router.post('/:id/test', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await sipTrunkService.testTrunk(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'SIP_TRUNK_TEST_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/sip-trunks/:id/reload - Reload Asterisk PJSIP
router.post('/:id/reload', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await sipTrunkService.reloadTrunk(token, req.params.id, req.externalBusinessId || req.businessId, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'SIP_TRUNK_RELOAD_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/sip-trunks/:id/status - Realtime PJSIP status
router.get('/:id/status', async (req, res) => {
  try {
    const token = extractToken(req);
    const result = await sipTrunkService.getTrunkStatus(token, req.params.id, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'SIP_TRUNK_STATUS_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
