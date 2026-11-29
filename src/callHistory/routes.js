'use strict';

/**
 * Call History Routes
 * REST endpoints for viewing call logs, audio recordings, and aggregated metrics.
 * Security First: All routes require Bearer token authentication via `authenticate` middleware.
 */

const express = require('express');
const router = express.Router();
const callService = require('./service');
const { authenticate } = require('../auth/middleware');

// Apply authentication to ALL call history endpoints
router.use(authenticate);

// Sanitizer helpers - Enforces strict integer string format (guards against parseInt leading-digit bypass)
const sanitizeId = (val) => {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const n = parseInt(str, 10);
  return (n > 0 && Number.isSafeInteger(n)) ? n : null;
};

// GET /api/v1/call-history/stats - Aggregated metrics
router.get('/stats', async (req, res) => {
  try {
    const stats = await callService.getCallStats(req.businessId);
    return res.status(200).json(stats);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALL_STATS_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/call-history - List paginated calls
router.get('/', async (req, res) => {
  try {
    const result = await callService.listCalls(req.businessId, req.query);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALL_HISTORY_FAILED',
      message: err.message
    });
  }
});

// Alias: GET /api/v1/calls/history
router.get('/history', async (req, res) => {
  try {
    const result = await callService.listCalls(req.businessId, req.query);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALL_HISTORY_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/call-history/:id/recording - Audio recording status (Coming Soon)
router.get('/:id/recording', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Call history ID must be a positive integer.'
      });
    }

    const recording = await callService.getCallRecording(req.businessId, id);
    return res.status(200).json(recording);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'CALL_RECORDING_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/call-history/:id - Detailed call record with recording URL
router.get('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: 'Call history ID must be a positive integer.'
      });
    }

    const call = await callService.getCallDetails(req.businessId, id);
    return res.status(200).json(call);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'CALL_NOT_FOUND',
      message: err.message
    });
  }
});

module.exports = router;
