'use strict';

/**
 * Billing Repository
 * 
 * Handles all external network communication with Dialyra Main Engine for Billing.
 * Invariant: The Main Engine is the exclusive source of truth for prepaid wallets and ledger balances.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';

class BillingRepository {
  /**
   * Internal HTTP client for Main Engine billing endpoints.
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
      throw new Error(`Main Engine billing repository error: ${err.message}`);
    }
  }

  /**
   * Fetch merchant's own wallet credits from Main Engine.
   * Proxies to GET /api/v2/billing/me/credits.
   * 
   * @param {string} token - Authenticated Bearer JWT
   * @returns {Promise<Object>}
   */
  async fetchMyCredits(token) {
    return this._requestMainEngine('/api/v2/billing/me/credits', { token });
  }
}

module.exports = new BillingRepository();
