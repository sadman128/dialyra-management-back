'use strict';

/**
 * Extensions Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for SIP extensions.
 * Invariant: Main Engine owns Asterisk PJSIP extension endpoints and credentials.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';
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
   * Proxies to GET /api/v2/agents/extensions?business_id=...
   */
  async fetchExtensions(businessId, token) {
    return this._request(`/api/v2/agents/extensions?business_id=${businessId}`, { token });
  }

  /**
   * Fetch single extension by ID.
   * Proxies to GET /api/v2/agents/extensions/:id.
   */
  async fetchExtensionById(id, token) {
    return this._request(`/api/v2/agents/extensions/${id}`, { token });
  }

  /**
   * Provision a new SIP extension in Main Engine.
   * Proxies to POST /api/v2/agents/extensions.
   */
  async createExtension(body, token) {
    return this._request('/api/v2/agents/extensions', {
      method: 'POST',
      body,
      token
    });
  }

  /**
   * Update SIP extension in Main Engine.
   * Proxies to PUT /api/v2/agents/extensions/:id.
   */
  async updateExtension(id, body, token) {
    return this._request(`/api/v2/agents/extensions/${id}`, {
      method: 'PUT',
      body,
      token
    });
  }

  /**
   * Delete SIP extension from Asterisk / Main Engine.
   * Proxies to DELETE /api/v2/agents/extensions/:id.
   */
  async deleteExtension(id, token) {
    return this._request(`/api/v2/agents/extensions/${id}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Bind SIP extension to an Agent.
   * Proxies to POST /api/v2/agents/extensions/:id/bind.
   */
  async bindExtensionToAgent(id, agentId, token) {
    return this._request(`/api/v2/agents/extensions/${id}/bind`, {
      method: 'POST',
      body: { agent_id: Number(agentId) },
      token
    });
  }
}

module.exports = new ExtensionsRepository();
