'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { validateEnv } = require('./config/env');

validateEnv();

const app = express();
const PORT = process.env.PORT || 5000;

app.disable('x-powered-by');
if (process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY !== '') {
  const tp = process.env.TRUST_PROXY === 'true'
    ? true
    : (process.env.TRUST_PROXY === 'false' ? false : (parseInt(process.env.TRUST_PROXY, 10) || false));
  app.set('trust proxy', tp);
}

// Security headers (equivalent to baseline Helmet protections with zero dependency overhead)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Scoped CORS allowlist (never responds with wildcard *)
const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, false);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    const err = new Error('Origin not allowed by CORS policy.');
    err.status = 403;
    return callback(err);
  },
  credentials: true
}));

// Lightweight bounded sliding-window rate limiter
function createRateLimiter({ windowMs = 60000, max = 120, keyPrefix = 'rl' } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = `${keyPrefix}:${req.ip || 'unknown'}`;
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (hits.size > 10000) {
        for (const [k, v] of hits.entries()) {
          if (v.resetAt <= now) hits.delete(k);
        }
        if (hits.size > 10000) {
          const oldestKey = hits.keys().next().value;
          if (oldestKey) hits.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: 'Too many requests. Please slow down and try again.'
      });
    }
    next();
  };
}

const authLimiter = createRateLimiter({
  windowMs: 60000,
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10) || 60,
  keyPrefix: 'auth'
});
const webhookLimiter = createRateLimiter({
  windowMs: 60000,
  max: parseInt(process.env.WEBHOOK_RATE_LIMIT_MAX, 10) || 600,
  keyPrefix: 'webhook'
});

app.use('/api/v1/auth/login', authLimiter);
app.use('/api/v1/auth/register', authLimiter);
app.use('/api/v1/registration', authLimiter);
app.use('/api/v1/auth/refresh', authLimiter);
app.use('/api/v1/auth/logout', authLimiter);
app.use('/api/v1/inbound', webhookLimiter);
app.use('/api/v1/dialyra-callback', webhookLimiter);
app.use('/api/v1/calls/callback', webhookLimiter);

app.use(express.json({
  limit: '2mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Routes
const authRoutes = require('./auth/routes');
const inboundRoutes = require('./calls/inbound/routes');
const callbackRoutes = require('./calls/callback/routes');
const callHistoryRoutes = require('./callHistory/routes');
const businessSettingsRoutes = require('./businessSettings/routes');
const productRoutes = require('./products/routes');
const orderRoutes = require('./orders/routes');
const flowRoutes = require('./flows/routes');
const departmentRoutes = require('./departments/routes');
const agentRoutes = require('./agents/routes');
const extensionRoutes = require('./extensions/routes');
const audioRoutes = require('./audio/routes');
const billingRoutes = require('./billing/routes');
const sipTrunkRoutes = require('./sipTrunks/routes');
const businessWebhookRoutes = require('./businessWebhooks/routes');
const businessRoutes = require('./businesses/routes');
const testToolsRoutes = require('./testTools/routes');
const dashboardRoutes = require('./dashboard/routes');
const registrationRoutes = require('./registration/routes');

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/registration', registrationRoutes);
app.use('/api/v1/businesses', businessRoutes);
app.use('/api/v1/inbound', inboundRoutes);
app.use('/api/v1/dialyra-callback', callbackRoutes);
app.use('/api/v1/calls/callback', callbackRoutes);
app.use('/api/v1/call-history', callHistoryRoutes);
app.use('/api/v1/calls', callHistoryRoutes);
app.use('/api/v1/business-settings', businessSettingsRoutes);
app.use('/api/v1/settings', businessSettingsRoutes);
app.use('/api/v1/products', productRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/v1/flows', flowRoutes);
app.use('/api/v1/flow-nodes', (req, res, next) => {
  req.url = `/nodes${req.url}`;
  return flowRoutes(req, res, next);
});
app.use('/api/v1/flow-edges', (req, res, next) => {
  req.url = `/edges${req.url}`;
  return flowRoutes(req, res, next);
});
app.use('/api/v1/departments', departmentRoutes);
app.use('/api/v1/agents', agentRoutes);
app.use('/api/v1/extensions', extensionRoutes);
app.use('/api/v1/audio', audioRoutes);
app.use('/api/v1/billing', billingRoutes);
app.use('/api/v1/sip-trunks', sipTrunkRoutes);
app.use('/api/v1/business-webhooks', businessWebhookRoutes);
app.use('/api/v1/test-tools', testToolsRoutes);
app.use('/api/v1/dashboard', dashboardRoutes);

// Single health/help check endpoint
app.get('/help', (req, res) => {
  res.status(200).json({
    status: 'ok',
    message: 'Dialyra Voice AI Middleware is active'
  });
});

// Alias endpoint for health checks
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// 404 Fallback for undefined routes
app.use((req, res, next) => {
  const rawUrl = req.originalUrl || req.path || '';
  if (rawUrl.startsWith('/api/') || req.path.startsWith('/api/') || req.path === '/help' || req.path === '/health') {
    return res.status(404).json({
      success: false,
      error: 'ROUTE_NOT_FOUND',
      message: `Endpoint ${req.method} ${req.originalUrl} not found.`
    });
  }
  next();
});

// Global Error Handler (Handles malformed JSON, Multer limit errors, unhandled rejections)
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      error: 'MALFORMED_JSON',
      message: 'Invalid JSON payload received in request body.'
    });
  }

  if (err.name === 'MulterError') {
    return res.status(400).json({
      success: false,
      error: 'FILE_UPLOAD_ERROR',
      message: err.message
    });
  }

  const status = err.status || 500;
  console.error('[UNCAUGHT ERROR]', err);
  const safeMessage = (status >= 500 && process.env.NODE_ENV === 'production')
    ? 'An unexpected internal error occurred.'
    : (err.message || 'An unexpected error occurred.');

  return res.status(status).json({
    success: false,
    error: err.code || 'INTERNAL_SERVER_ERROR',
    message: safeMessage
  });
});

// Start Server
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🚀 Dialyra Backend Middleware running on http://localhost:${PORT}`);
    console.log(`📡 Health endpoint available at: http://localhost:${PORT}/help`);
  });
}

module.exports = app;
