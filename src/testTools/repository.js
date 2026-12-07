'use strict';

/**
 * Test Tools Repository
 * 
 * Handles all external network communication with Dialyra Main Engine for test call origination.
 * Invariant: Main Engine owns Asterisk channel origination, SIP INVITE generation, and media playback.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const { MAIN_ENGINE_URL } = require('../config/env');
const DIALYRA_ACCESS_TOKEN = process.env.DIALYRA_ACCESS_TOKEN || process.env.DIALYRA_API_KEY || '';

class TestToolsRepository {
  /**
   * Internal HTTP client for Main Engine call origination endpoints.
   */
  async _requestMainEngine(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const accessTok = options.token || DIALYRA_ACCESS_TOKEN || '';
    const headers = {
      'Content-Type': 'application/json',
      ...(accessTok ? {
        ...(accessTok.split('.').length === 3 ? { 'Authorization': `Bearer ${accessTok}` } : {}),
        'X-Dialyra-Access-Token': accessTok
      } : {}),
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
      throw new Error(`Main Engine test call error: ${err.message}`);
    }
  }

  /**
   * Originate test phone call via Main Engine.
   * Proxies to POST /call or POST /runtime/calls/originate.
   * 
   * @param {string} token - Authenticated Bearer JWT
   * @param {Object} payload - { phone, flow_id, sip_trunk_id, variables }
   * @returns {Promise<Object>}
   */
  async originateCall(token, payload) {
    try {
      return await this._requestMainEngine('/runtime/calls/originate', {
        token,
        method: 'POST',
        body: payload
      });
    } catch (v3Err) {
      if (v3Err.status && v3Err.status !== 404) {
        throw v3Err;
      }
      // Fallback attempt to v2 /call only when /runtime/calls/originate does not exist (404)
      return await this._requestMainEngine('/call', {
        token,
        method: 'POST',
        body: payload
      });
    }
  }
}

module.exports = new TestToolsRepository();
