'use strict';

/**
 * Inbound Webhook Duplicate Checker
 *
 * Centralizes:
 * 1. Payload SHA-256 hash deduplication keyed by `${businessCode}:${entity}:${externalId}` with TTL.
 * 2. Per-order async serialization queue (prevents create/update race on the same order).
 * 3. Per-phone async mutex so active-call checks against `orders` are race-free for concurrent orders.
 */

const crypto = require('crypto');
const { envInt } = require('../../config/env');

const PAYLOAD_HASH_TTL_MS = envInt('INBOUND_PAYLOAD_HASH_TTL_MS', 5 * 60 * 1000, { min: 1000 });
const PAYLOAD_HASH_MAX_KEYS = envInt('INBOUND_PAYLOAD_HASH_MAX_KEYS', 10000, { min: 100 });

const orderChains = new Map();        // key: `${businessCode}:${entity}:${externalId}` -> tail Promise
const phoneChains = new Map();        // key: `${scopeKey}:${normalizedPhone}` -> tail Promise
const recentPayloadHashes = new Map(); // key: `${businessCode}:${entity}:${externalId}` -> { hash, expiresAt }

function buildOrderKey(businessCode, entity, externalId) {
  return `${String(businessCode).trim()}:${entity || 'order'}:${String(externalId).trim()}`;
}

/**
 * Compute deterministic SHA-256 hash of the canonical fields Dialyra actually uses.
 */
function computePayloadHash({ businessCode, entity = 'order', action = 'create', dto = {} }) {
  const op = (action === 'delete' || action === 'restore') ? action : 'upsert';
  let relevant;

  if (entity === 'product') {
    relevant = {
      businessCode: String(businessCode || '').trim(),
      entity: 'product',
      op,
      external_id: String(dto?.external_product_id || ''),
      name: String(dto?.name || ''),
      price: String(dto?.price ?? ''),
      is_active: dto?.is_active !== undefined ? Boolean(dto.is_active) : true
    };
  } else {
    const items = Array.isArray(dto?.items)
      ? dto.items.map((it) => ({
          pid: it?.product_id !== undefined && it?.product_id !== null ? String(it.product_id) : '',
          qty: Number(it?.quantity || 1),
          price: String(it?.price ?? '')
        }))
      : [];

    relevant = {
      businessCode: String(businessCode || '').trim(),
      entity: 'order',
      op,
      external_id: String(dto?.external_order_id || ''),
      status: String(dto?.external_order_status || dto?.order?.status || '').trim().toLowerCase(),
      phone: String(dto?.customer_phone || '').trim(),
      name: String(dto?.customer_name || '').trim(),
      address: String(dto?.delivery_address || '').trim(),
      total: String(dto?.order_total ?? ''),
      items
    };
  }

  return crypto.createHash('sha256').update(JSON.stringify(relevant)).digest('hex');
}

function isOrderBusy(orderKey) {
  return orderChains.has(orderKey);
}

function isUnchangedDuplicate(orderKey, payloadHash, now = Date.now()) {
  const entry = recentPayloadHashes.get(orderKey);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    recentPayloadHashes.delete(orderKey);
    return false;
  }
  return entry.hash === payloadHash;
}

function recordPayloadHash(orderKey, payloadHash, ttlMs = PAYLOAD_HASH_TTL_MS, now = Date.now()) {
  if (!orderKey || !payloadHash) return;
  if (recentPayloadHashes.size >= PAYLOAD_HASH_MAX_KEYS) {
    for (const [k, v] of recentPayloadHashes.entries()) {
      if (v.expiresAt <= now) recentPayloadHashes.delete(k);
    }
    if (recentPayloadHashes.size >= PAYLOAD_HASH_MAX_KEYS) {
      const oldestKey = recentPayloadHashes.keys().next().value;
      if (oldestKey) recentPayloadHashes.delete(oldestKey);
    }
  }
  recentPayloadHashes.set(orderKey, { hash: payloadHash, expiresAt: now + ttlMs });
}

/**
 * Serialize async tasks per order key (`${businessCode}:${entity}:${externalId}`)
 * so concurrent `create` and `update` webhooks never race out of order.
 */
function enqueueOrderTask(orderKey, taskFn) {
  const prev = orderChains.get(orderKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(taskFn);
  const tail = next.finally(() => {
    if (orderChains.get(orderKey) === tail) {
      orderChains.delete(orderKey);
    }
  });
  orderChains.set(orderKey, tail);
  return tail;
}

/**
 * Serialize auto-call eligibility check + DB insert per `(businessCode/businessId, normalizedPhone)`
 * so two simultaneous orders for the same phone never race past the `orders` active-call check.
 */
function runSerializedPhone(scopeKey, normalizedPhone, fn) {
  if (!scopeKey || !normalizedPhone) return fn();
  const key = `${scopeKey}:${normalizedPhone}`;
  const prev = phoneChains.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const cleanup = run.finally(() => {
    if (phoneChains.get(key) === cleanup) {
      phoneChains.delete(key);
    }
  });
  phoneChains.set(key, cleanup);
  return run;
}

function _resetForTests() {
  orderChains.clear();
  phoneChains.clear();
  recentPayloadHashes.clear();
}

module.exports = {
  PAYLOAD_HASH_TTL_MS,
  buildOrderKey,
  computePayloadHash,
  isOrderBusy,
  isUnchangedDuplicate,
  recordPayloadHash,
  enqueueOrderTask,
  runSerializedPhone,
  _resetForTests
};
