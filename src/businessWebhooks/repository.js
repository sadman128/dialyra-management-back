'use strict';

/**
 * Business Webhooks Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for outbound event webhooks.
 * Invariant: Main Engine is the exclusive source of truth for webhook delivery workers, HMAC verification, and delivery queues.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';

class BusinessWebhookRepository {
  /**
   * Internal HTTP client for Main Engine webhook endpoints.
   */
  async _requestMainEngine(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(options.token ? { 'Authorization': `Bearer ${options.token}` } : {}),
      ...(options.headers || {})
    };

    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined
      });

      const data = await safeParseJsonResponse(res);

      if (!res.ok) {
        const errorMsg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
        const error = new Error(errorMsg);
        error.status = res.status;
        error.data = data;
        throw error;
      }

      return data;
    } catch (err) {
      if (err.status) throw err;
      throw new Error(`Main Engine webhook error: ${err.message}`);
    }
  }

  /**
   * List webhook subscriptions for a business.
   * Proxies to GET /api/v2/business-webhooks?business_id=...
   */
  async fetchWebhooks(token, businessId) {
    return this._requestMainEngine(`/api/v2/business-webhooks?business_id=${businessId}`, { token });
  }

  /**
   * Fetch single webhook subscription.
   * Proxies to GET /api/v2/business-webhooks/:id.
   */
  async fetchWebhookById(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}`, { token });
  }

  /**
   * Create a new webhook subscription in Main Engine.
   * Proxies to POST /api/v2/business-webhooks.
   */
  async createWebhook(token, payload) {
    return this._requestMainEngine('/api/v2/business-webhooks', {
      token,
      method: 'POST',
      body: payload
    });
  }

  /**
   * Update an existing webhook subscription.
   * Proxies to PUT /api/v2/business-webhooks/:id.
   */
  async updateWebhook(token, id, payload) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}`, {
      token,
      method: 'PUT',
      body: payload
    });
  }

  /**
   * Delete / disable a webhook subscription.
   * Proxies to DELETE /api/v2/business-webhooks/:id.
   */
  async deleteWebhook(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}`, {
      token,
      method: 'DELETE'
    });
  }

  /**
   * Pause a webhook subscription.
   * Proxies to POST /api/v2/business-webhooks/:id/pause.
   */
  async pauseWebhook(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}/pause`, {
      token,
      method: 'POST'
    });
  }

  /**
   * Resume a webhook subscription.
   * Proxies to POST /api/v2/business-webhooks/:id/resume.
   */
  async resumeWebhook(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}/resume`, {
      token,
      method: 'POST'
    });
  }

  /**
   * Trigger test ping for a webhook subscription.
   * Proxies to POST /api/v2/business-webhooks/:id/test.
   */
  async testWebhook(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}/test`, {
      token,
      method: 'POST'
    });
  }

  /**
   * Fetch deliveries history for a webhook subscription.
   * Proxies to GET /api/v2/business-webhooks/:id/deliveries.
   */
  async fetchDeliveries(token, id) {
    return this._requestMainEngine(`/api/v2/business-webhooks/${id}/deliveries`, { token });
  }
}

module.exports = new BusinessWebhookRepository();
