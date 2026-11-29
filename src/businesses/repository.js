'use strict';

/**
 * Businesses Repository
 * Proxies Business CRUD to Dialyra Main Engine API v3 and syncs local business_settings.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');

const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL
  || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '')
  || 'http://127.0.0.1:5001';
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class BusinessesRepository {
  async _request(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(options.token
        ? { Authorization: `Bearer ${options.token}` }
        : (MAIN_ENGINE_TOKEN ? { Authorization: `Bearer ${MAIN_ENGINE_TOKEN}` } : {})),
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
        const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
        const err = new Error(`Main Engine error: ${msg}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } catch (err) {
      if (err.status) throw err;
      throw new Error(`Main Engine businesses repository error: ${err.message}`);
    }
  }

  async listBusinesses(token, userId) {
    const query = userId ? `?user_id=${encodeURIComponent(userId)}` : '';
    return this._request(`/api/v3/businesses${query}`, { token });
  }

  async getBusiness(token, id) {
    return this._request(`/api/v3/businesses/${encodeURIComponent(id)}`, { token });
  }

  async createBusiness(token, payload) {
    return this._request('/api/v3/businesses', {
      token,
      method: 'POST',
      body: payload
    });
  }

  async updateBusiness(token, id, payload) {
    return this._request(`/api/v3/businesses/${encodeURIComponent(id)}`, {
      token,
      method: 'PUT',
      body: payload
    });
  }

  async deleteBusiness(token, id) {
    return this._request(`/api/v3/businesses/${encodeURIComponent(id)}`, {
      token,
      method: 'DELETE'
    });
  }
}

module.exports = new BusinessesRepository();
