'use strict';

/**
 * Cron Concurrency Service
 * Queries Main Engine SIP trunks to verify true active call capacity (sum across trunks).
 * Acts as an automatic Circuit Breaker: sets available_calls = 0 if Main Engine is offline.
 */

const cronConcurrencyRepo = require('./repository');
const logService = require('../../log/service');

const DEFAULT_FALLBACK_MAX = 20;

class CronConcurrencyService {
  /**
   * Reconcile engine_capacity with live Main Engine SIP Trunk active call counts.
   *
   * @returns {Promise<Object>}
   */
  async syncCapacity() {
    const current = await cronConcurrencyRepo.getCurrentCapacity();

    try {
      const data = await cronConcurrencyRepo.fetchMainEngineTrunks();
      const trunks = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);

      let totalMax = 0;
      let totalActive = 0;

      for (const t of trunks) {
        if (t.is_active === false || t.status === 'inactive') continue;
        totalMax += Number(t.max_concurrent_calls || 0);
        totalActive += Number(t.active_calls || 0);
      }

      if (totalMax <= 0) {
        totalMax = DEFAULT_FALLBACK_MAX;
      }

      const realAvailable = Math.max(0, totalMax - totalActive);
      const drifted = Number(current.available_calls) !== realAvailable || Number(current.max_concurrent_calls) !== totalMax;

      await cronConcurrencyRepo.updateCapacity(totalMax, realAvailable);

      if (drifted) {
        await logService.logCaution(
          `[ConcurrencyCron] Synced Main Engine capacity: Available=${realAvailable}/${totalMax} (was ${current.available_calls}/${current.max_concurrent_calls}).`,
          { context: { totalMax, totalActive, realAvailable, previousAvailable: current.available_calls } }
        );
      }

      return {
        online: true,
        max: totalMax,
        active: totalActive,
        available: realAvailable,
        drifted
      };
    } catch (err) {
      // Main Engine genuinely offline / unreachable -> set capacity to 0 (circuit breaker)
      if (Number(current.available_calls) !== 0) {
        await cronConcurrencyRepo.setCapacityZero();
        await logService.logError(
          `[ConcurrencyCron] Main Engine unreachable (${err.message}). Available calls set to 0 to pause outbound dialing.`,
          { context: { error: err.message } }
        );
      } else {
        // Engine still offline — capacity already 0, suppress repeat error log but keep a caution trail
        await cronConcurrencyRepo.setCapacityZero();
        await logService.logCaution(
          `[ConcurrencyCron] Main Engine still unreachable (${err.message}). Outbound dialing remains paused.`,
          { context: { error: err.message } }
        );
      }

      return {
        online: false,
        max: current.max_concurrent_calls,
        active: null,
        available: 0,
        error: err.message
      };
    }
  }
}

module.exports = new CronConcurrencyService();
