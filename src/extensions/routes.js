'use strict';

/**
 * Extensions Routes
 * REST API for managing SIP extension endpoints and agent assignments.
 */

const express = require('express');
const router = express.Router();
const extensionsService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject } = require('../utils/validation');

router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'Extension ID'));

// GET /api/v1/extensions - List all extensions
router.get('/', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await extensionsService.listExtensions(req.externalBusinessId || req.businessId, token);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'EXTENSIONS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/extensions - Create extension
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const created = await extensionsService.createExtension(req.externalBusinessId || req.businessId, req.body, token, req.user);
    return res.status(201).json(created);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'EXTENSION_CREATION_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/extensions/:id - Get extension details
router.get('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const ext = await extensionsService.getExtension(req.params.id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(ext);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'EXTENSION_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/extensions/:id - Update extension
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const updated = await extensionsService.updateExtension(req.params.id, req.body, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'EXTENSION_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/extensions/:id - Delete extension
router.delete('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await extensionsService.deleteExtension(req.params.id, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'EXTENSION_DELETION_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/extensions/:id/bind - Bind extension to an agent
router.post('/:id/bind', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await extensionsService.bindExtensionToAgent(req.params.id, req.body.user_id ?? req.body.agent_id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'EXTENSION_BIND_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
