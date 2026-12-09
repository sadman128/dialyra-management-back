'use strict';

/**
 * Registration Service
 * Validates registration fields, applies DEFAULT_REGISTRATION_ROLE,
 * and delegates account creation to Main Engine.
 */

const registrationRepository = require('./repository');
const authService = require('../auth/service');
const logService = require('../log/service');

class RegistrationService {
  async register({ full_name, email, password }) {
    const cleanName = typeof full_name === 'string' ? full_name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanPassword = typeof password === 'string' ? password : '';

    if (!cleanName || !cleanEmail || !cleanPassword) {
      const err = new Error('full_name, email, and password are required.');
      err.status = 400;
      throw err;
    }

    if (!cleanEmail.includes('@') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const err = new Error('Valid email address containing @ is required.');
      err.status = 400;
      throw err;
    }

    if (
      cleanPassword.length < 8 ||
      !/[a-zA-Z]/.test(cleanPassword) ||
      !/[0-9]/.test(cleanPassword) ||
      !/[^a-zA-Z0-9\s]/.test(cleanPassword)
    ) {
      const err = new Error('Password must be at least 8 characters and include at least 1 letter, 1 number, and 1 symbol.');
      err.status = 400;
      throw err;
    }

    const role = String(process.env.DEFAULT_REGISTRATION_ROLE || 'stuff').trim() || 'stuff';
    const data = await registrationRepository.registerUser({
      full_name: cleanName,
      email: cleanEmail,
      password: cleanPassword,
      role
    });

    await logService.logSuccess(
      `New user registered: ${cleanEmail} (Role: ${data.user?.role || role}).`,
      { context: { user_id: data.user?.id || null, email: cleanEmail, role: data.user?.role || role } }
    ).catch(() => {});

    if (!data.access_token) {
      return await authService.login(cleanEmail, cleanPassword);
    }

    const businesses = data.business ? [data.business] : [];
    if (businesses.length === 0 && data.access_token && data.user) {
      authService.cacheFreshUserSession(data.access_token, data.user);
    }

    return {
      success: true,
      message: data.message || 'Registration successful',
      access_token: data.access_token || null,
      refresh_token: data.refresh_token || null,
      user: data.user || null,
      business: data.business || null,
      businesses,
      active_business: businesses[0] || null
    };
  }
}

module.exports = new RegistrationService();
