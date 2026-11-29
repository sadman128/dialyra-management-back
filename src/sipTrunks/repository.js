'use strict';

/**
 * SIP Trunks Repository
 * 
 * Handles all external HTTP communication with Dialyra Main Engine API v3 for carrier trunks.
 * Invariant: Main Engine owns Asterisk PJSIP configuration, AMI sockets, and carrier registrations.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';

class SipTrunkRepository {
  /**
   * Internal HTTP client for Main Engine SIP Trunk endpoints.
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
      throw new Error(`Main Engine SIP Trunk error: ${err.message}`);
    }
  }

  /**
   * Fetch all SIP trunks from Main Engine.
   * Proxies to GET /api/v3/sip-trunks.
   */
  async fetchTrunks(token, businessId = null) {
    const qs = businessId ? `?business_id=${encodeURIComponent(businessId)}` : '';
    return this._requestMainEngine(`/api/v3/sip-trunks${qs}`, { token });
  }

  /**
   * Fetch single SIP trunk details.
   * Proxies to GET /api/v3/sip-trunks/:id.
   */
  async fetchTrunkById(token, trunkId) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}`, { token });
  }

  /**
   * Create a new SIP trunk in Main Engine.
   * Proxies to POST /api/v3/sip-trunks.
   */
  async createTrunk(token, payload) {
    return this._requestMainEngine('/api/v3/sip-trunks', {
      token,
      method: 'POST',
      body: payload
    });
  }

  /**
   * Update an existing SIP trunk.
   * Proxies to PUT /api/v3/sip-trunks/:id.
   */
  async updateTrunk(token, trunkId, payload) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}`, {
      token,
      method: 'PUT',
      body: payload
    });
  }

  /**
   * Delete a SIP trunk.
   * Proxies to DELETE /api/v3/sip-trunks/:id.
   */
  async deleteTrunk(token, trunkId) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}`, {
      token,
      method: 'DELETE'
    });
  }

  /**
   * Test connectivity of a SIP trunk via PJSIP OPTIONS ping.
   * Proxies to POST /api/v3/sip-trunks/:id/test.
   */
  async testTrunk(token, trunkId) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}/test`, {
      token,
      method: 'POST'
    });
  }

  /**
   * Trigger PJSIP reload for a SIP trunk.
   * Proxies to POST /api/v3/sip-trunks/:id/reload.
   */
  async reloadTrunk(token, trunkId) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}/reload`, {
      token,
      method: 'POST'
    });
  }

  /**
   * Fetch runtime status of a SIP trunk.
   * Proxies to GET /api/v3/sip-trunks/:id/status.
   */
  async fetchTrunkStatus(token, trunkId) {
    return this._requestMainEngine(`/api/v3/sip-trunks/${trunkId}/status`, { token });
  }

  /**
   * Fetch realtime AMI health for all trunks.
   * Proxies to GET /api/v3/sip-trunks/realtime/health.
   */
  async fetchRealtimeHealth(token) {
    return this._requestMainEngine('/api/v3/sip-trunks/realtime/health', { token });
  }
}

module.exports = new SipTrunkRepository();
