'use strict';

/**
 * Authentication & Multi-Business Context Middleware
 * Enforces JWT Bearer token authentication and isolates data to the vendor's active business.
 * 
 * Expectations:
 * - Header: `Authorization: Bearer <access_token>`
 * - Header (optional): `X-Business-ID: <id>` (or query/body `business_id`)
 */

const crypto = require('crypto');
const authService = require('./service');

function safeConstantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Authenticate server-to-server callbacks from Dialyra Main Engine / Asterisk.
 * Accepts either HMAC-SHA256 signature (`X-Dialyra-Signature: sha256=...`)
 * or shared secret token (`X-Dialyra-Access-Token` / `Authorization: Bearer ...`).
 */
function authenticateCallback(req, res, next) {
  const primarySecret = typeof process.env.DIALYRA_CALLBACK_SECRET === 'string' && process.env.DIALYRA_CALLBACK_SECRET.trim()
    ? process.env.DIALYRA_CALLBACK_SECRET.trim()
    : null;

  // Enforce strict key separation whenever DIALYRA_CALLBACK_SECRET is configured;
  // only fall back to outbound API keys in non-production setups lacking a dedicated secret.
  const configuredSecrets = primarySecret
    ? [primarySecret]
    : (process.env.NODE_ENV === 'production'
      ? []
      : [process.env.DIALYRA_ACCESS_TOKEN, process.env.DIALYRA_API_KEY]
        .filter((s) => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim()));

  if (configuredSecrets.length === 0) {
    return res.status(503).json({
      success: false,
      error: 'CALLBACK_AUTH_NOT_CONFIGURED',
      message: 'Callback secret is not configured on server.'
    });
  }

  const headerToken = req.headers['x-dialyra-access-token']
    || (req.headers['authorization']?.startsWith('Bearer ') ? req.headers['authorization'].substring(7).trim() : null);
  const sigHeader = req.headers['x-dialyra-signature'];
  const rawPayload = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});

  for (const secret of configuredSecrets) {
    if (headerToken && safeConstantEqual(String(headerToken).trim(), secret)) {
      return next();
    }
    if (typeof sigHeader === 'string' && sigHeader.startsWith('sha256=')) {
      const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawPayload).digest('hex')}`;
      if (safeConstantEqual(sigHeader.trim(), expected)) {
        return next();
      }
    }
  }

  return res.status(401).json({
    success: false,
    error: 'CALLBACK_UNAUTHORIZED',
    message: 'Missing or invalid callback authentication credentials.'
  });
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Missing or malformed Authorization header. Expected "Bearer <token>".'
      });
    }

    const token = authHeader.substring(7).trim();
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Empty Bearer token provided.'
      });
    }

    // 1. Verify token with Auth Service
    const user = await authService.verifyToken(token);
    if (!user || typeof user !== 'object') {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Invalid authentication principal.'
      });
    }
    req.token = token;
    req.user = user;

    const allowedIds = Array.isArray(user.allowed_business_ids)
      ? user.allowed_business_ids.map((id) => parseInt(id, 10)).filter((id) => Number.isInteger(id) && id > 0)
      : [];

    // 2. Resolve Multi-Business Context
    // Priority: X-Business-ID header -> req.query.business_id -> req.body.business_id -> first allowed business
    const rawBizId = req.headers['x-business-id'] || req.query.business_id || (req.body && req.body.business_id);
    let targetBizId = null;
    if (rawBizId !== undefined && rawBizId !== null && String(rawBizId).trim() !== '') {
      if (!/^\d+$/.test(String(rawBizId).trim())) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_BUSINESS_ID',
          message: 'business_id must be a positive integer.'
        });
      }
      const parsed = parseInt(String(rawBizId).trim(), 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_BUSINESS_ID',
          message: 'business_id must be a positive integer.'
        });
      }
      targetBizId = parsed;
    } else if (allowedIds.length > 0) {
      targetBizId = allowedIds[0];
    }

    // 3. Fail-closed Permission Check: Non-superusers MUST hold explicit ownership of targetBizId
    if (user.role !== 'superuser' && targetBizId !== null && !allowedIds.includes(targetBizId)) {
      return res.status(403).json({
        success: false,
        error: 'ACCESS_DENIED',
        message: `Forbidden: You do not have permission to access business #${targetBizId}.`
      });
    }

    req.businessId = targetBizId;
    next();
  } catch (err) {
    return res.status(err.status || 401).json({
      success: false,
      error: 'AUTHENTICATION_FAILED',
      message: err.message
    });
  }
}

/**
 * Enforces that a valid positive req.businessId context exists on tenant-scoped routes.
 * Prevents silent fallback to business #1 when a user has zero allowed businesses or omits X-Business-ID.
 */
function requireBusinessContext(req, res, next) {
  if (!Number.isInteger(req.businessId) || req.businessId <= 0) {
    return res.status(403).json({
      success: false,
      error: 'BUSINESS_CONTEXT_REQUIRED',
      message: 'A valid authorized business context (X-Business-ID) is required.'
    });
  }
  next();
}

module.exports = { authenticate, authenticateCallback, requireBusinessContext };
