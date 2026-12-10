'use strict';

/**
 * Cron Concurrency Repository
 * Reconciles `call_concurrency` per business against Main Engine's
 * `GET /call/active?business_id={external_business_id}` endpoint.
 */

const db = require('../../config/database');
const { MAIN_ENGINE_URL, envInt } = require('../../config/env');
const { safeParseJsonResponse } = require('../../utils/engineClient');

const CONCURRENCY_ENGINE_TIMEOUT_MS = envInt('CONCURRENCY_ENGINE_TIMEOUT_MS', 15000, { min: 1000 });

class CronConcurrencyRepository {
  async listBusinessesForSync() {
    const [rows] = await db.query(
      'SELECT `id`, `external_business_id`, `dialyra_token` FROM `business_settings` ORDER BY `id` ASC'
    );
    return rows;
  }

  async getBusinessForSync(businessId) {
    const [rows] = await db.query(
      'SELECT `id`, `external_business_id`, `dialyra_token` FROM `business_settings` WHERE `id` = ? LIMIT 1',
      [businessId]
    );
    return rows[0] || null;
  }

  async fetchActiveCallCapacity(externalBusinessId, dialyraToken) {
    const baseUrl = String(MAIN_ENGINE_URL || '').replace(/\/+$/, '');
    const url = `${baseUrl}/call/active?business_id=${encodeURIComponent(externalBusinessId)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Dialyra-Access-Token': String(dialyraToken).trim()
      },
      signal: AbortSignal.timeout(CONCURRENCY_ENGINE_TIMEOUT_MS)
    });

    const data = await safeParseJsonResponse(res);
    if (!res.ok) {
      const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
      const err = new Error(`Main Engine /call/active error: ${msg}`);
      err.status = res.status;
      throw err;
    }

    return {
      active_calls: Math.max(0, Number(data?.active_calls ?? 0) || 0),
      max_concurrent_calls: Math.max(0, Number(data?.max_concurrent_calls ?? 0) || 0)
    };
  }

  async upsertBusinessConcurrency(businessId, externalBusinessId, activeCalls, maxConcurrentCalls, synced = true) {
    await db.query(
      `INSERT INTO \`call_concurrency\`
         (\`business_id\`, \`external_business_id\`, \`active_calls\`, \`max_concurrent_calls\`, \`last_synced_at\`, \`updated_at\`)
       VALUES (?, ?, ?, ?, ${synced ? 'NOW()' : 'NULL'}, NOW())
       ON DUPLICATE KEY UPDATE
         \`external_business_id\` = VALUES(\`external_business_id\`),
         \`active_calls\` = VALUES(\`active_calls\`),
         \`max_concurrent_calls\` = VALUES(\`max_concurrent_calls\`),
         \`last_synced_at\` = ${synced ? 'NOW()' : '`last_synced_at`'},
         \`updated_at\` = NOW()`,
      [businessId, externalBusinessId || null, Math.max(0, Number(activeCalls) || 0), Math.max(0, Number(maxConcurrentCalls) || 0)]
    );
  }
}

module.exports = new CronConcurrencyRepository();
