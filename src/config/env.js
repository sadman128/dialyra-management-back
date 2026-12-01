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

    const accessTok = env.DIALYRA_ACCESS_TOKEN || env.DIALYRA_API_KEY || '';
    if (!accessTok || accessTok === 'tok_calls_originate_local_dev') {
      throw new Error('Production deployment requires a real DIALYRA_ACCESS_TOKEN (dev placeholder forbidden).');
    }

    if (!env.DIALYRA_CALLBACK_SECRET || !String(env.DIALYRA_CALLBACK_SECRET).trim()) {
      throw new Error('Production deployment requires DIALYRA_CALLBACK_SECRET for signed post-call callbacks.');
    }
  }
}

const MAIN_ENGINE_URL = process.env.DIALYRA_API_BASE_URL || '';

module.exports = { validateEnv, MAIN_ENGINE_URL };
