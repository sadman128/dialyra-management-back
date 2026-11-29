'use strict';

/**
 * Agents Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for call-center agents.
 * Invariant: Main Engine owns SIP credentials, agent registrations, and real-time state.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class AgentsRepository {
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
   * Fetch all agents for a business.
   * Proxies to GET /api/v2/agents?business_id=...
   */
  async fetchAgents(businessId, token) {
    return this._request(`/api/v2/agents?business_id=${businessId}`, { token });
  }

  /**
   * Fetch single agent by ID.
   * Proxies to GET /api/v2/agents/:id.
   */
  async fetchAgentById(agentId, token) {
    return this._request(`/api/v2/agents/${agentId}`, { token });
  }

  /**
   * Create an agent in Main Engine.
   * Proxies to POST /api/v2/agents.
   */
  async createAgent(body, token) {
    return this._request('/api/v2/agents', {
      method: 'POST',
      body,
      token
    });
  }

  /**
   * Update an agent in Main Engine.
   * Proxies to PUT /api/v2/agents/:id.
   */
  async updateAgent(agentId, body, token) {
    return this._request(`/api/v2/agents/${agentId}`, {
      method: 'PUT',
      body,
      token
    });
  }

  /**
   * Delete an agent in Main Engine.
   * Proxies to DELETE /api/v2/agents/:id.
   */
  async deleteAgent(agentId, token) {
    return this._request(`/api/v2/agents/${agentId}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Set agent availability status in Main Engine.
   * Proxies to POST /api/v2/agents/:id/availability.
   */
  async setAvailability(agentId, body, token) {
    return this._request(`/api/v2/agents/${agentId}/availability`, {
      method: 'POST',
      body,
      token
    });
  }
}

module.exports = new AgentsRepository();
