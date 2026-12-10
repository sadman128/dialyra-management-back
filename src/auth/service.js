'use strict';

/**
 * Authentication Service
 * Proxies vendor authentication to the Main Engine (v3 / v2).
 * Handles Dual-Token lifecycle (access_token + refresh_token) and Multi-Business context resolution.
 * 
 * Rules:
 * 1. Registration is strictly forbidden/disabled — done manually by Main Engine administrators.
 * 2. Authenticates credentials against Main Engine API v3/v2.
 * 3. Fetches all businesses owned/managed by the vendor.
 * 4. Ensures local business_settings exist for each associated business.
 */

const crypto = require('crypto');
const db = require('../config/database');
const logService = require('../log/service');

const { safeParseJsonResponse } = require('../utils/engineClient');
const { MAIN_ENGINE_URL, envInt } = require('../config/env');
const DEFAULT_REVOCATION_TTL_MS = envInt('AUTH_REVOCATION_TTL_MS', 24 * 60 * 60 * 1000, { min: 1000 });
const MAX_REVOKED_TOKENS = envInt('AUTH_MAX_REVOKED_TOKENS', 50000, { min: 100 });
const AUTH_ENGINE_TIMEOUT_MS = envInt('AUTH_ENGINE_TIMEOUT_MS', 15000, { min: 1000 });
const revokedTokens = new Map();
const freshUserSessions = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function extractJwtExpiryMs(token) {
  const parts = String(token).split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (payload && typeof payload.exp === 'number' && payload.exp > 0) {
        return payload.exp * 1000;
      }
    } catch (_) {}
  }
  return Date.now() + DEFAULT_REVOCATION_TTL_MS;
}

class AuthService {
  /**
   * Explicit non-production opt-in gate for offline mock tokens.
   * Never enabled in production or when ALLOW_DEV_MOCK_AUTH is unset.
   */
  _allowDevMockAuth() {
    return process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_MOCK_AUTH === 'true';
  }

  _getMainEngineUrl() {
    return MAIN_ENGINE_URL;
  }

  cacheFreshUserSession(token, user) {
    if (!token || !user || !user.id) return;
    if (freshUserSessions.size >= MAX_REVOKED_TOKENS) {
      const oldestKey = freshUserSessions.keys().next().value;
      if (oldestKey) freshUserSessions.delete(oldestKey);
    }
    freshUserSessions.set(hashToken(String(token).trim()), {
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        allowed_business_ids: Array.isArray(user.allowed_business_ids) ? user.allowed_business_ids : []
      },
      expiresAt: extractJwtExpiryMs(String(token).trim())
    });
  }

  getFreshUserSession(token) {
    if (!token || typeof token !== 'string') return null;
    const key = hashToken(token.trim());
    const entry = freshUserSessions.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      freshUserSessions.delete(key);
      return null;
    }
    return entry.user;
  }

  revokeToken(token) {
    if (!token || typeof token !== 'string') return;
    freshUserSessions.delete(hashToken(token.trim()));
    const now = Date.now();
    // Prune expired entries if cache grows
    if (revokedTokens.size >= MAX_REVOKED_TOKENS) {
      for (const [k, exp] of revokedTokens.entries()) {
        if (exp <= now) revokedTokens.delete(k);
      }
      if (revokedTokens.size >= MAX_REVOKED_TOKENS) {
        const oldestKey = revokedTokens.keys().next().value;
        if (oldestKey) revokedTokens.delete(oldestKey);
      }
    }
    revokedTokens.set(hashToken(token.trim()), extractJwtExpiryMs(token.trim()));
  }

  isTokenRevoked(token) {
    if (!token || typeof token !== 'string') return false;
    const key = hashToken(token.trim());
    const exp = revokedTokens.get(key);
    if (!exp) return false;
    if (exp <= Date.now()) {
      revokedTokens.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Helper to make HTTP requests to the Main Engine Auth & Business endpoints.
   */
  async _requestMainEngine(path, options = {}) {
    const url = `${this._getMainEngineUrl()}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(options.token ? { 'Authorization': `Bearer ${options.token}` } : {}),
      ...(options.headers || {})
    };

    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs || AUTH_ENGINE_TIMEOUT_MS)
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
      throw new Error(`Main Engine connection error: ${err.message}`);
    }
  }

  /**
   * Authenticate vendor with Main Engine.
   * Returns access_token, refresh_token, user, and list of owned businesses.
   * 
   * @param {string} email
   * @param {string} password
   * @returns {Promise<Object>}
   */
  async login(email, password) {
    if (typeof email !== 'string' || !email.trim()) {
      const err = new Error('Email is required.');
      err.status = 400;
      throw err;
    }
    if (typeof password !== 'string' || !password) {
      const err = new Error('Password is required.');
      err.status = 400;
      throw err;
    }

    const normalizedEmail = email.trim().toLowerCase();
    let mainEngineAuth;

    try {
      // 1. Authenticate against Main Engine v3 / v2
      mainEngineAuth = await this._requestMainEngine('/auth/login', {
        method: 'POST',
        body: { email: normalizedEmail, password }
      });
    } catch (err) {
      // Fail-closed unless developer explicitly enables offline mock mode outside production
      if (this._allowDevMockAuth() && err.message && err.message.includes('Main Engine connection error')) {
        console.warn(`[AUTH] Main Engine offline at ${this._getMainEngineUrl()}. Emitting opted-in dev token.`);
        mainEngineAuth = {
          access_token: `mock_jwt_dev_${Date.now()}`,
          refresh_token: `mock_refresh_dev_${Date.now()}`,
          user: {
            id: 1,
            full_name: 'Apex Mart Vendor',
            email: normalizedEmail,
            role: 'general',
            status: 'active'
          },
          business: {
            id: 1,
            name: 'Apex Mart BD',
            slug: 'apexmartbd'
          }
        };
      } else if (err.status) {
        throw err;
      } else {
        const authErr = new Error('Authentication service temporarily unavailable.');
        authErr.status = 503;
        throw authErr;
      }
    }

    const user = mainEngineAuth.user;
    const accessToken = mainEngineAuth.access_token;
    const refreshToken = mainEngineAuth.refresh_token;

    // 2. Fetch all businesses associated with this vendor (Multi-Business context)
    const fetchedBusinesses = await this.fetchVendorBusinesses(user.id, accessToken, mainEngineAuth.business);
    const loginBiz = mainEngineAuth.business;
    const businesses = loginBiz?.id
      ? [
          fetchedBusinesses.find((b) => String(b.id) === String(loginBiz.id)) || loginBiz,
          ...fetchedBusinesses.filter((b) => String(b.id) !== String(loginBiz.id))
        ]
      : fetchedBusinesses;

    if (businesses.length === 0) {
      this.cacheFreshUserSession(accessToken, user);
    }

    // 3. Ensure local business_settings exist for each business in the background
    setImmediate(() => {
      this.ensureLocalBusinessSettings(businesses, user?.id || null).catch((err) => {
        console.error('[AUTH] Background business_settings sync error:', err.message);
      });
    });

    await logService.logSuccess(`Vendor logged in: ${normalizedEmail} (User #${user.id}) with access to ${businesses.length} store(s).`, {
      context: { user_id: user.id, email: normalizedEmail, business_count: businesses.length }
    });

    return {
      success: true,
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: 86400, // 24 hours
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role
      },
      businesses,
      active_business: businesses[0] || null
    };
  }

  /**
   * Refresh expired access token using refresh_token.
   * 
   * @param {string} refreshToken 
   * @returns {Promise<Object>}
   */
  async refreshToken(refreshToken) {
    if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
      const err = new Error('refresh_token is required.');
      err.status = 400;
      throw err;
    }

    try {
      const result = await this._requestMainEngine('/auth/refresh', {
        method: 'POST',
        body: { refresh_token: refreshToken.trim() }
      });

      return {
        success: true,
        access_token: result.access_token,
        refresh_token: result.refresh_token || refreshToken,
        token_type: 'Bearer',
        expires_in: 86400,
        user: result.user
      };
    } catch (err) {
      if (this._allowDevMockAuth() && err.message && err.message.includes('Main Engine connection error')) {
        return {
          success: true,
          access_token: `mock_jwt_refreshed_${Date.now()}`,
          refresh_token: refreshToken,
          token_type: 'Bearer',
          expires_in: 86400
        };
      }
      if (err.status) throw err;
      const authErr = new Error('Authentication refresh service unavailable.');
      authErr.status = 503;
      throw authErr;
    }
  }

  /**
   * Fetch all businesses owned or managed by the user from Main Engine.
   * 
   * @param {number} userId 
   * @param {string} token 
   * @param {Object} [fallbackBusiness]
   * @returns {Promise<Array<Object>>}
   */
  async fetchVendorBusinesses(userId, token, fallbackBusiness) {
    try {
      const res = await this._requestMainEngine(`/businesses?user_id=${encodeURIComponent(userId)}`, {
        token
      });

      if (res && Array.isArray(res.items)) {
        return res.items.map(b => ({
          id: b.id,
          name: b.name,
          slug: b.slug,
          domain: b.domain || `${b.slug}.com`,
          status: b.status || 'active',
          role: b.owner_user_id === userId ? 'owner' : 'member'
        }));
      }
    } catch (err) {
      if (err.status === 404 || err.status === 403) {
        return [];
      }
      // Only permit login-payload fallback when explicitly authorized by Main Engine's login response or dev offline mode
      if (!fallbackBusiness && !this._allowDevMockAuth()) {
        if (err.status) throw err;
        const serviceErr = new Error('Unable to load authorized businesses from Main Engine.');
        serviceErr.status = 503;
        throw serviceErr;
      }
    }

    if (fallbackBusiness && fallbackBusiness.id) {
      return [{
        id: fallbackBusiness.id,
        name: fallbackBusiness.name || 'Default Store',
        slug: fallbackBusiness.slug || `store-${fallbackBusiness.id}`,
        domain: fallbackBusiness.domain || `${fallbackBusiness.slug || 'default'}.com`,
        status: fallbackBusiness.status || 'active',
        role: 'owner'
      }];
    }

    return [];
  }

  /**
   * Ensure local database settings exist for each business returned from Main Engine.
   * 
   * @param {Array<Object>} businesses
   */
  async ensureLocalBusinessSettings(businesses, userId = null) {
    for (const b of businesses) {
      try {
        const [existing] = await db.query('SELECT id FROM business_settings WHERE external_business_id = ? LIMIT 1', [b.id]);
        if (existing.length === 0) {
          let secretCode;
          for (let attempts = 0; attempts < 5; attempts++) {
            secretCode = crypto.randomBytes(4).toString('hex');
            const [dup] = await db.query('SELECT id FROM business_settings WHERE business_code = ? LIMIT 1', [secretCode]);
            if (dup.length === 0) break;
          }
          const [insertRes] = await db.query(`
            INSERT INTO business_settings (
              external_business_id, user_id, business_code, domain, default_country_code, default_flow_id, call_enabled
            ) VALUES (?, ?, ?, ?, '+880', 0, 1)
          `, [b.id, userId, secretCode, b.domain || `${b.slug}.com`]);
          if (insertRes?.insertId) {
            const cronConcurrencyService = require('../cron/cronConcurrency/service');
            await cronConcurrencyService.syncBusinessCapacity(insertRes.insertId).catch(() => {});
          }
        }
      } catch (err) {
        console.error(`[AUTH] Failed to sync local business_settings for external_business_id #${b.id}:`, err.message);
      }
    }
  }

  /**
   * Revoke current access token locally and propagate logout best-effort to Main Engine.
   *
   * @param {string|null} token
   */
  async logout(token) {
    if (token) {
      this.revokeToken(token);
      try {
        await this._requestMainEngine('/auth/logout', { method: 'POST', token });
      } catch (_) {
        // Local denylist still invalidates token immediately even if upstream endpoint differs
      }
    }
    return { success: true, message: 'Logged out successfully.' };
  }

  /**
   * Validate a Bearer token.
   * Extracts user and authorized businesses.
   * 
   * @param {string} token 
   * @returns {Promise<Object>}
   */
  async verifyToken(token) {
    if (!token || typeof token !== 'string') {
      const err = new Error('No authorization token provided.');
      err.status = 401;
      throw err;
    }

    if (this.isTokenRevoked(token)) {
      const err = new Error('Session token has been revoked. Please sign in again.');
      err.status = 401;
      throw err;
    }

    // Explicit non-production opt-in dev tokens only
    if (this._allowDevMockAuth() && token.startsWith('mock_jwt_')) {
      if (token.includes('_biz2_')) {
        return {
          id: 2,
          email: 'vendor2@store2.com',
          role: 'general',
          allowed_business_ids: [2]
        };
      }
      if (token.includes('_superuser_')) {
        return {
          id: 99,
          email: 'admin@dialyra.com',
          role: 'superuser',
          allowed_business_ids: [1, 2]
        };
      }
      return {
        id: 1,
        email: 'vendor@apexmartbd.com',
        role: 'general',
        allowed_business_ids: [1]
      };
    }

    // Attempt token verification against Main Engine if online
    try {
      const res = await this._requestMainEngine('/auth/me', { token });
      const user = res && res.user && typeof res.user === 'object' ? res.user : res;
      return user;
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        const cachedFreshUser = this.getFreshUserSession(token);
        if (cachedFreshUser) {
          return cachedFreshUser;
        }
      }
      if (err.status) {
        // Main Engine explicitly rejected the token (e.g., 401 Unauthorized, 403 Forbidden)
        throw err;
      }
      // Main Engine offline or unreachable — reject unverified non-dev token
      const authErr = new Error('Invalid or unverified token. Main Engine authorization required.');
      authErr.status = 401;
      throw authErr;
    }
  }
}

module.exports = new AuthService();
