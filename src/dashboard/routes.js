'use strict';

/**
 * Dashboard Routes
 * 
 * REST API endpoints delivering real-time metrics, timeframe aggregations,
 * wallet balance runway, and recent call histories for merchant dashboards.
 * Security First: Protected by JWT Bearer token authentication via `authenticate` middleware.
 */

const express = require('express');
const router = express.Router();
const dashboardService = require('./service');
const { authenticate } = require('../auth/middleware');

// Apply JWT authentication to ALL dashboard endpoints
router.use(authenticate);

/**
 * GET /api/v1/dashboard/metrics
 * Returns unified dashboard metrics:
 * - timeframes: today, last_week, last_month, last_year, all_time
 * - wallet: balance, runway days, spend, avail %
 * - recent_calls: recent 5 formatted calls
 */
router.get('/metrics', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await dashboardService.getDashboardMetrics(token, req.user, req.businessId);
    return res.status(200).json(data.toJSON ? data.toJSON() : data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'DASHBOARD_METRICS_FAILED',
      message: err.message
    });
  }
});

/**
 * GET /api/v1/dashboard/summary
 * Returns quick high-level summary counts (calls, confirmations, revenue, queue).
 */
router.get('/summary', async (req, res) => {
  try {
    const summary = await dashboardService.getQuickSummary(req.businessId);
    return res.status(200).json(summary.toJSON ? summary.toJSON() : summary);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'DASHBOARD_SUMMARY_FAILED',
      message: err.message
    });
  }
});

/**
 * GET /api/v1/dashboard/recent-calls
 * Returns recent call records (defaults to 5, max 20).
 */
router.get('/recent-calls', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const calls = await dashboardService.getRecentCalls(req.businessId, limit);
    return res.status(200).json({
      success: true,
      business_id: req.businessId,
      data: calls.map(c => c.toJSON ? c.toJSON() : c)
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'RECENT_CALLS_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
