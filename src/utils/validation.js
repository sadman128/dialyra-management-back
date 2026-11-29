'use strict';

/**
 * Shared Request, Path Param & Field Allowlist Validation Layer
 * Prevents mass assignment, path traversal via route params, JSON array body confusion,
 * and malformed date/query injection across all controllers and services.
 */

const VALID_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function sanitizeId(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const n = parseInt(str, 10);
  return (n > 0 && Number.isSafeInteger(n)) ? n : null;
}

/**
 * Express middleware factory enforcing strict positive-integer path parameters.
 * Prevents path traversal payloads like `..%2F..%2F` from reaching Main Engine proxy URLs.
 */
function validateIntParam(paramName = 'id', label = 'Resource ID') {
  return (req, res, next) => {
    const id = sanitizeId(req.params[paramName]);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_ID',
        message: `${label} must be a positive integer.`
      });
    }
    req.params[paramName] = String(id);
    next();
  };
}

/**
 * Express middleware ensuring request body is a non-null plain JSON object (rejects Arrays & primitives).
 */
function requirePlainObject(req, res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({
      success: false,
      error: 'INVALID_PAYLOAD',
      message: 'Request body must be a valid JSON object.'
    });
  }
  next();
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Whitelist object fields to prevent mass-assignment (`business_id`, `id`, `role`, etc.).
 */
function pickAllowed(payload, allowedKeys = []) {
  if (!isPlainObject(payload)) return {};
  const result = {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) {
      result[key] = payload[key];
    }
  }
  return result;
}

/**
 * Safely coerce non-empty strings while rejecting arrays/objects with a clean 400 error.
 */
function parseOptionalIsoDate(val, fieldName = 'date') {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const trimmed = String(val).trim();
  if (!VALID_ISO_DATE_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
    const err = new Error(`Invalid ${fieldName} format. Expected ISO date (YYYY-MM-DD or YYYY-MM-DDTHH:mm:ssZ).`);
    err.status = 400;
    throw err;
  }
  return trimmed;
}

module.exports = {
  sanitizeId,
  validateIntParam,
  requirePlainObject,
  isPlainObject,
  pickAllowed,
  parseOptionalIsoDate
};
