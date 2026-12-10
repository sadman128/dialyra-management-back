'use strict';

/**
 * Cron Concurrency Service
 * Syncs per-business `call_concurrency` against Main Engine's
 * `GET /call/active?business_id={external_business_id}` on startup and every 30 minutes.
 * Businesses without an external_business_id or dialyra_token are set to 0/0 (no calls).
 */

const cronConcurrencyRepo = require('./repository');
const logService = require('../../log/service');
const { envInt } = require('../../config/env');

const FAILURE_WAIT_MS = envInt('CONCURRENCY_FAILURE_WAIT_MS', 60 * 1000, { min: 0 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CronConcurrencyService {
  /**
   * Sync a single business's `call_concurrency` row at business creation/settings init.
   * Defaults to active_calls = 0, max_concurrent_calls = 0 if token/API unavailable.
   */
  async syncBusinessCapacity(businessId) {
    const biz = await cronConcurrencyRepo.getBusinessForSync(businessId);
    if (!biz) return { synced: false, active_calls: 0, max_concurrent_calls: 0 };

    const extId = biz.external_business_id;
    const token = typeof biz.dialyra_token === 'string' ? biz.dialyra_token.trim() : '';

    if (!extId || !token) {
      await cronConcurrencyRepo.upsertBusinessConcurrency(biz.id, extId, 0, 0, false);
      return { synced: false, active_calls: 0, max_concurrent_calls: 0 };
    }

    try {
      const cap = await cronConcurrencyRepo.fetchActiveCallCapacity(extId, token);
      await cronConcurrencyRepo.upsertBusinessConcurrency(biz.id, extId, cap.active_calls, cap.max_concurrent_calls, true);
      return { synced: true, ...cap };
    } catch (err) {
      await cronConcurrencyRepo.upsertBusinessConcurrency(biz.id, extId, 0, 0, false);
      return { synced: false, active_calls: 0, max_concurrent_calls: 0, error: err.message };
    }
  }

  /**
   * Reconcile `call_concurrency` for all businesses in `business_settings`.
   * If a request fails, waits 1 minute and continues.
   *
   * @returns {Promise<Object>}
   */
  async syncCapacity(waitOnFailureMs = FAILURE_WAIT_MS) {
    const businesses = await cronConcurrencyRepo.listBusinessesForSync();
    let syncedCount = 0;
    let zeroedCount = 0;
    let failedCount = 0;

    for (const biz of businesses) {
      const extId = biz.external_business_id;
      const token = typeof biz.dialyra_token === 'string' ? biz.dialyra_token.trim() : '';

      if (!extId || !token) {
        await cronConcurrencyRepo.upsertBusinessConcurrency(biz.id, extId, 0, 0, true);
        zeroedCount++;
        continue;
      }

      try {
        const cap = await cronConcurrencyRepo.fetchActiveCallCapacity(extId, token);
        await cronConcurrencyRepo.upsertBusinessConcurrency(biz.id, extId, cap.active_calls, cap.max_concurrent_calls, true);
        syncedCount++;
      } catch (err) {
        failedCount++;
        await logService.logCaution(
          `[ConcurrencyCron] Failed to sync business #${biz.id} (ext #${extId}): ${err.message}. Waiting ${Math.round(waitOnFailureMs / 1000)}s before continuing.`,
          { business_id: biz.id, context: { external_business_id: extId, error: err.message } }
        ).catch(() => {});
        if (waitOnFailureMs > 0) {
          await sleep(waitOnFailureMs);
        }
      }
    }

    return {
      total: businesses.length,
      synced: syncedCount,
      zeroed: zeroedCount,
      failed: failedCount
    };
  }
}

module.exports = new CronConcurrencyService();
