'use strict';

/**
 * Business Settings Routes
 * REST endpoints for managing store settings, calling hours, default flow, and password updates.
 * Security First: All routes require Bearer token authentication via `authenticate` middleware.
 */

const express = require('express');
const router = express.Router();
const settingsService = require('./service');
const { authenticate } = require('../auth/middleware');

// Apply authentication to ALL business settings endpoints
router.use(authenticate);

// GET /api/v1/business-settings - Get settings for active business
router.get('/', async (req, res) => {
  try {
    const settings = await settingsService.getSettings(req.businessId, req.token);
    return res.status(200).json(settings);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'SETTINGS_FETCH_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/business-settings - Update settings for active business
router.put('/', async (req, res) => {
  try {
    const updated = await settingsService.updateSettings(req.businessId, req.body, req.user, req.token);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'SETTINGS_UPDATE_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/business-settings/calling-hours - List all calling schedules
router.get('/calling-hours', async (req, res) => {
  try {
    const schedules = await settingsService.listCallingSchedules(req.businessId);
    return res.status(200).json({ success: true, calling_schedules: schedules });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALLING_HOURS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-settings/calling-hours - Add a new schedule (rejects overlaps)
router.post('/calling-hours', async (req, res) => {
  try {
    const result = await settingsService.addCallingSchedule(req.businessId, req.body, req.user);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: err.code || 'CALLING_HOURS_CREATE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/business-settings/calling-hours - Bulk replace or update calling hours schedule
router.put('/calling-hours', async (req, res) => {
  try {
    const result = await settingsService.updateCallingHours(req.businessId, req.body, req.user, req.token);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: err.code || 'CALLING_HOURS_UPDATE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/business-settings/calling-hours/:id - Update a single schedule (rejects overlaps)
router.put('/calling-hours/:id', async (req, res) => {
  try {
    const result = await settingsService.updateCallingSchedule(req.businessId, req.params.id, req.body, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: err.code || 'CALLING_HOURS_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/business-settings/calling-hours/:id - Delete a calling schedule
router.delete('/calling-hours/:id', async (req, res) => {
  try {
    const result = await settingsService.deleteCallingSchedule(req.businessId, req.params.id, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'CALLING_HOURS_DELETE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/business-settings/default-flow - Update store default IVR flow
router.put('/default-flow', async (req, res) => {
  try {
    const flowId = req.body.default_flow_id !== undefined ? req.body.default_flow_id : req.body.flowId;
    const result = await settingsService.changeDefaultFlow(req.businessId, flowId, req.user, req.token);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DEFAULT_FLOW_UPDATE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-settings/dnc - Add a number to Do-Not-Call suppression list
router.post('/dnc', async (req, res) => {
  try {
    const { phone, reason } = req.body;
    const result = await settingsService.addDnc(req.businessId, { phone, reason }, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DNC_ADD_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/business-settings/dnc/:phone - Remove a number from Do-Not-Call suppression list
router.delete('/dnc/:phone', async (req, res) => {
  try {
    const result = await settingsService.removeDnc(req.businessId, req.params.phone, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DNC_REMOVE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-settings/regenerate-code - Regenerate webhook secret code
router.post('/regenerate-code', async (req, res) => {
  try {
    const result = await settingsService.regenerateBusinessCode(req.businessId, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CODE_REGENERATE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/business-settings/profile - Update authenticated user's full_name / email via Main Engine
router.put('/profile', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await settingsService.updateProfile(token, req.body, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'PROFILE_UPDATE_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-settings/regenerate-dialyra-token - Generate & save per-business Main Engine token
router.post('/regenerate-dialyra-token', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await settingsService.regenerateDialyraToken(token, req.businessId, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DIALYRA_TOKEN_REGENERATION_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/business-settings/change-password - Change user password via Main Engine
router.post('/change-password', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await settingsService.changePassword(token, req.body, req.user);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'PASSWORD_CHANGE_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
