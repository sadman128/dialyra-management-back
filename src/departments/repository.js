'use strict';

/**
 * Departments Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for departments.
 * Invariant: Main Engine is the single source of truth for telephony call queues and departments.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const { MAIN_ENGINE_URL } = require('../config/env');
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class DepartmentsRepository {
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
      // Dev resilience fallback when Main Engine is offline
      if (err.message && (err.message.includes('fetch failed') || err.message.includes('ECONNREFUSED'))) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Fetch all departments for business.
   * Proxies to GET /departments?business_id=...
   */
  async fetchDepartments(businessId, token) {
    return this._request(`/departments?business_id=${businessId}`, { token });
  }

  /**
   * Fetch single department by ID.
   * Proxies to GET /departments/:id.
   */
  async fetchDepartmentById(departmentId, token) {
    return this._request(`/departments/${departmentId}`, { token });
  }

  /**
   * Create department in Main Engine.
   * Proxies to POST /departments.
   */
  async createDepartment(body, token) {
    return this._request('/departments', {
      method: 'POST',
      body,
      token
    });
  }

  /**
   * Update department in Main Engine.
   * Proxies to PUT /departments/:id.
   */
  async updateDepartment(departmentId, body, token) {
    return this._request(`/departments/${departmentId}`, {
      method: 'PUT',
      body,
      token
    });
  }

  /**
   * Delete department in Main Engine.
   * Proxies to DELETE /departments/:id.
   */
  async deleteDepartment(departmentId, token) {
    return this._request(`/departments/${departmentId}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * List agents mapped to a department.
   * Proxies to GET /departments/:id/agents.
   */
  async fetchDepartmentAgents(departmentId, token) {
    return this._request(`/departments/${departmentId}/agents`, { token });
  }

  /**
   * Assign agent to department.
   * Proxies to POST /departments/:id/agents.
   */
  async addAgentToDepartment(departmentId, body, token) {
    return this._request(`/departments/${departmentId}/agents`, {
      method: 'POST',
      body,
      token
    });
  }

  /**
   * Remove agent from department.
   * Proxies to DELETE /departments/:id/agents/:agentId.
   */
  async removeAgentFromDepartment(departmentId, agentId, token) {
    return this._request(`/departments/${departmentId}/agents/${agentId}`, {
      method: 'DELETE',
      token
    });
  }
}

module.exports = new DepartmentsRepository();
