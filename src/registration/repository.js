'use strict';

/**
 * Registration Repository
 * Proxies user registration to Dialyra Main Engine POST /auth/register.
 */

const { MAIN_ENGINE_URL } = require('../config/env');
const { safeParseJsonResponse } = require('../utils/engineClient');

class RegistrationRepository {
  async registerUser({ full_name, email, password, role }) {
    const res = await fetch(`${MAIN_ENGINE_URL}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name, email, password, role })
    });

    const data = await safeParseJsonResponse(res);
    if (!res.ok) {
      const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return data || {};
  }
}

module.exports = new RegistrationRepository();
