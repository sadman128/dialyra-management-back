'use strict';

/**
 * Startup Environment Validation
 * Enforces required DB config everywhere and fails fast in production on missing/placeholder secrets.
 */

function validateEnv(env = process.env) {
  const isProd = env.NODE_ENV === 'production';

  if (env.DB_PORT !== undefined) {
    const p = parseInt(env.DB_PORT, 10);
    if (Number.isNaN(p) || p <= 0 || p > 65535) {
      throw new Error(`Invalid DB_PORT configuration: '${env.DB_PORT}'`);
    }
  }

  if (env.PORT !== undefined) {
    const p = parseInt(env.PORT, 10);
    if (Number.isNaN(p) || p <= 0 || p > 65535) {
      throw new Error(`Invalid PORT configuration: '${env.PORT}'`);
    }
  }

  if (!env.DIALYRA_API_BASE_URL || !String(env.DIALYRA_API_BASE_URL).trim()) {
    throw new Error('Missing required environment variable: DIALYRA_API_BASE_URL');
  }

  if (!env.CORS_ORIGINS || !String(env.CORS_ORIGINS).trim()) {
    throw new Error('Missing required environment variable: CORS_ORIGINS');
  }

  if (isProd) {
    const required = ['DB_HOST', 'DB_NAME', 'DB_USER'];
    for (const key of required) {
      if (!env[key] || !String(env[key]).trim()) {
        throw new Error(`Missing required production environment variable: ${key}`);
      }
    }

    if (!env.DIALYRA_CALLBACK_SECRET || !String(env.DIALYRA_CALLBACK_SECRET).trim()) {
      throw new Error('Production deployment requires DIALYRA_CALLBACK_SECRET for signed post-call callbacks.');
    }
  }
}

function envInt(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = parseInt(String(raw), 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function envStr(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  return String(raw).trim();
}

const MAIN_ENGINE_URL = process.env.DIALYRA_API_BASE_URL || '';

module.exports = { validateEnv, MAIN_ENGINE_URL, envInt, envStr };
