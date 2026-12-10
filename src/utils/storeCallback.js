'use strict';

/**
 * Store Callback Dispatcher
 *
 * Sends non-blocking lifecycle updates (order received, updated, call engaged,
 * retry scheduled, failed, confirmed, cancelled, transferred) to the merchant's
 * configured `business_settings.callback_url`.
 *
 * Authentication headers:
 * - X-Dialyra-Callback-Token: raw token from `business_settings.callback_secret`
 * - X-Dialyra-Signature: `sha256=<hmac>` for backward compatibility
 */

const crypto = require('crypto');
const { envInt } = require('../config/env');
const STORE_CALLBACK_TIMEOUT_MS = envInt('STORE_CALLBACK_TIMEOUT_MS', 5000, { min: 500 });
const STORE_DISPATCH_TIMEOUT_MS = envInt('STORE_DISPATCH_TIMEOUT_MS', 8000, { min: 500 });
const db = require('../config/database');
const orderRepository = require('../orders/repository');
const { assertPublicWebhookTarget } = require('./urlSecurity');

/**
 * Format a Date as ISO-8601 in Bangladesh Standard Time (GMT+6 / +06:00).
 *
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
function formatBdIsoTimestamp(date = new Date()) {
  const bdMs = date.getTime() + 6 * 60 * 60 * 1000;
  return new Date(bdMs).toISOString().replace(/\.\d{3}Z$/, '+06:00');
}

class StoreCallbackDispatcher {
  /**
   * Resolve callback_url and callback_secret from a business object or businessId.
   *
   * @param {Object|number|string} businessOrId
   * @returns {Promise<{businessId: number|null, url: string|null, secret: string|null}>}
   */
  async resolveTarget(businessOrId) {
    if (!businessOrId) return { businessId: null, url: null, secret: null };

    if (typeof businessOrId === 'object') {
      const businessId = Number(businessOrId.business_id || businessOrId.id) || null;
      if (businessOrId.callback_url !== undefined) {
        return {
          businessId,
          url: businessOrId.callback_url || null,
          secret: businessOrId.callback_secret || null
        };
      }
      if (!businessId) return { businessId: null, url: null, secret: null };
      businessOrId = businessId;
    }

    const bizId = Number(businessOrId);
    if (!bizId) return { businessId: null, url: null, secret: null };

    const [rows] = await db.query(
      'SELECT callback_url, callback_secret FROM `business_settings` WHERE `id` = ? LIMIT 1',
      [bizId]
    );
    const row = rows && rows[0];
    return {
      businessId: bizId,
      url: row?.callback_url || null,
      secret: row?.callback_secret || null
    };
  }

  /**
   * Fire-and-forget dispatch of a lifecycle event to the store's callback_url.
   * Never throws; updates `orders.merchant_callback_status` when internalOrderId is provided.
   *
   * @param {Object|number|string} businessOrId
   * @param {Object} data
   * @param {number|null} [internalOrderId=null]
   * @returns {Promise<{sent: boolean, statusCode?: number, skipped?: boolean, error?: string}>}
   */
  async dispatch(businessOrId, data, internalOrderId = null) {
    try {
      const target = await this.resolveTarget(businessOrId);
      if (!target.url) {
        return { sent: false, skipped: true };
      }

      await assertPublicWebhookTarget(target.url);

      const payload = {
        ...data,
        timestamp: data.timestamp || formatBdIsoTimestamp()
      };
      const payloadString = JSON.stringify(payload);

      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'Dialyra-Voice-Engine/1.0'
      };

      if (target.secret) {
        const token = String(target.secret).trim();
        if (token) {
          headers['X-Dialyra-Callback-Token'] = token;
          const signature = crypto.createHmac('sha256', token).update(payloadString).digest('hex');
          headers['X-Dialyra-Signature'] = `sha256=${signature}`;
        }
      }

      const res = await fetch(target.url, {
        method: 'POST',
        headers,
        body: payloadString,
        signal: AbortSignal.timeout(STORE_CALLBACK_TIMEOUT_MS)
      });

      if (internalOrderId) {
        await orderRepository.updateMerchantCallbackStatus(internalOrderId, res.ok ? 'sent' : 'failed').catch(() => {});
      }

      return { sent: res.ok, statusCode: res.status };
    } catch (err) {
      if (internalOrderId) {
        await orderRepository.updateMerchantCallbackStatus(internalOrderId, 'failed').catch(() => {});
      }
      console.warn(`[STORE_CALLBACK_ERROR] ${data?.event || 'event'} failed:`, err.message);
      return { sent: false, error: err.message };
    }
  }

  /**
   * Synchronously POST a payload to an explicit URL with Dialyra auth headers.
   * Used for direct store actions (e.g., updating WooCommerce order status).
   *
   * @param {string} url
   * @param {string|null} secret
   * @param {Object} data
   * @returns {Promise<{ok: boolean, statusCode?: number, error?: string}>}
   */
  async dispatchToUrl(url, secret, data) {
    try {
      await assertPublicWebhookTarget(url);
      const payloadString = JSON.stringify({
        ...data,
        timestamp: data.timestamp || formatBdIsoTimestamp()
      });

      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'Dialyra-Voice-Engine/1.0'
      };

      if (secret) {
        const token = String(secret).trim();
        if (token) {
          headers['X-Dialyra-Callback-Token'] = token;
          const signature = crypto.createHmac('sha256', token).update(payloadString).digest('hex');
          headers['X-Dialyra-Signature'] = `sha256=${signature}`;
        }
      }

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: payloadString,
        signal: AbortSignal.timeout(STORE_DISPATCH_TIMEOUT_MS)
      });

      return { ok: res.ok, statusCode: res.status };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = new StoreCallbackDispatcher();
