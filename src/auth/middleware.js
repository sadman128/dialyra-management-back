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
  const configuredSecrets = [
    process.env.DIALYRA_CALLBACK_SECRET,
    process.env.DIALYRA_ACCESS_TOKEN,
    process.env.DIALYRA_API_KEY
  ].filter((s) => typeof s === 'string' && s.trim().length > 0);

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
    if (headerToken && safeConstantEqual(String(headerToken).trim(), secret.trim())) {
      return next();
    }
    if (typeof sigHeader === 'string' && sigHeader.startsWith('sha256=')) {
      const expected = `sha256=${crypto.createHmac('sha256', secret.trim()).update(rawPayload).digest('hex')}`;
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
    req.token = token;
    req.user = user;

    // 2. Resolve Multi-Business Context
    // Priority: X-Business-ID header -> req.query.business_id -> req.body.business_id -> first allowed business
    const rawBizId = req.headers['x-business-id'] || req.query.business_id || (req.body && req.body.business_id);
    let targetBizId = parseInt(rawBizId, 10);
    if (isNaN(targetBizId) || targetBizId <= 0) {
      targetBizId = (user.allowed_business_ids && user.allowed_business_ids.length > 0)
        ? user.allowed_business_ids[0]
        : null;
    }

    // 3. Permission Check: Verify vendor has access to the requested business
    if (targetBizId !== null && user.role !== 'superuser' && Array.isArray(user.allowed_business_ids)) {
      if (!user.allowed_business_ids.includes(targetBizId)) {
        return res.status(403).json({
          success: false,
          error: 'ACCESS_DENIED',
          message: `Forbidden: You do not have permission to access business #${targetBizId}.`
        });
      }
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

module.exports = { authenticate, authenticateCallback };
