'use strict';

/**
 * Extensions Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for SIP extensions.
 * Invariant: Main Engine owns Asterisk PJSIP extension endpoints and credentials.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const { MAIN_ENGINE_URL } = require('../config/env');
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class ExtensionsRepository {
  /**
   * Helper to make HTTP requests to the Main Engine.
   */
  async _request(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(options.token ? { 'Authorization': `Bearer ${options.token}` } : (MAIN_ENGINE_TOKEN ? { 'Authorization': `Bearer ${MAIN_ENGINE_TOKEN}` } : {})),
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
        const error = new Error(`Main Engine error: ${errorMsg}`);
        error.status = res.status;
        error.data = data;
        throw error;
      }

      return data;
    } catch (err) {
      if (err.status) throw err;
      if (err.message && (err.message.includes('fetch failed') || err.message.includes('ECONNREFUSED'))) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Fetch all SIP extensions for business.
   * Proxies to GET /agents/extensions?business_id=...
   */
  async fetchExtensions(businessId, token) {
    return this._request(`/agents/extensions?business_id=${businessId}`, { token });
  }

  /**
   * Fetch single extension by ID.
   * Proxies to GET /agents/extensions/:id.
   */
  async fetchExtensionById(id, token) {
    return this._request(`/agents/extensions/${id}`, { token });
  }

  /**
   * Provision a new SIP extension in Main Engine.
   * Proxies to POST /agents/extensions.
   */
  async createExtension(body, token) {
    return this._request('/agents/extensions', {
      method: 'POST',
      body,
      token
    });
  }

  /**
   * Update SIP extension in Main Engine.
   * Proxies to PUT /agents/extensions/:id.
   */
  async updateExtension(id, body, token) {
    return this._request(`/agents/extensions/${id}`, {
      method: 'PUT',
      body,
      token
    });
  }

  /**
   * Delete SIP extension from Asterisk / Main Engine.
   * Proxies to DELETE /agents/extensions/:id.
   */
  async deleteExtension(id, token) {
    return this._request(`/agents/extensions/${id}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Bind SIP extension to an Agent.
   * Proxies to POST /agents/extensions/:id/bind.
   */
  async bindExtensionToAgent(id, userId, token) {
    return this._request(`/agents/extensions/${id}/bind`, {
      method: 'POST',
      body: { user_id: Number(userId), is_primary: true },
      token
    });
  }

  /**
   * Assign or transfer an extension to an Agent by agent_id.
   * Proxies to PUT /agents/:agent_id/extensions.
   */
  async assignExtensionToAgent(agentId, extension, token, transfer = true) {
    return this._request(`/agents/${agentId}/extensions`, {
      method: 'PUT',
      body: { extension: String(extension), transfer: Boolean(transfer) },
      token
    });
  }
}

module.exports = new ExtensionsRepository();
