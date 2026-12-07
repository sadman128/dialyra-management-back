'use strict';

/**
 * Inbound Webhook Duplicate Checker
 *
 * Centralizes:
 * 1. In-flight deduplication (concurrent identical webhooks).
 * 2. Per-business phone-number TTL cooldown for `order.create` (e.g. customer double-tap at checkout).
 */

const DEFAULT_PHONE_TTL_MS = 60 * 1000; // 1 minute

const inFlightOrders = new Set();
const recentPhoneOrders = new Map(); // key: `${businessId}:${normalizedPhone}` -> expiresAt (ms)

function isInFlight(key) {
  return inFlightOrders.has(key);
}

function markInFlight(key) {
  inFlightOrders.add(key);
}

function clearInFlight(key) {
  inFlightOrders.delete(key);
}

/**
 * Check whether an `order.create` for (businessId, normalizedPhone) was already
 * seen within `ttlMs`. If not, records it until `Date.now() + ttlMs`.
 *
 * @param {number|string} businessId
 * @param {string} normalizedPhone
 * @param {number} [ttlMs=60000]
 * @returns {{ duplicate: boolean, retryAfterMs?: number }}
 */
function checkRecentPhoneOrder(businessId, normalizedPhone, ttlMs = DEFAULT_PHONE_TTL_MS) {
  if (!businessId || !normalizedPhone) {
    return { duplicate: false };
  }

  const now = Date.now();
  // Lazy cleanup of expired entries
  for (const [k, exp] of recentPhoneOrders.entries()) {
    if (exp <= now) {
      recentPhoneOrders.delete(k);
    }
  }

  const key = `${businessId}:${normalizedPhone}`;
  const existingExp = recentPhoneOrders.get(key);
  if (existingExp && existingExp > now) {
    return { duplicate: true, retryAfterMs: existingExp - now };
  }

  recentPhoneOrders.set(key, now + ttlMs);
  return { duplicate: false };
}

module.exports = {
  DEFAULT_PHONE_TTL_MS,
  isInFlight,
  markInFlight,
  clearInFlight,
  checkRecentPhoneOrder
};
