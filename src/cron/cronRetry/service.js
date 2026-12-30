'use strict';

/**
 * Cron Retry Service
 * Non-blocking dispatcher for due 'retry' calls. Marks engaged without incrementing attempt_count prematurely.
 */

const cronRetryRepo = require('./repository');
const businessSettingsService = require('../../businessSettings/service');
const logService = require('../../log/service');
const storeCallback = require('../../utils/storeCallback');
const { isAiCallMode } = require('../../config/aiCalls');
const { buildAiCallPayload } = require('../../utils/aiCallContext');
const { envInt } = require('../../config/env');

const CRON_ORIGINATE_TIMEOUT_MS = envInt('CRON_ORIGINATE_TIMEOUT_MS', 60000, { min: 1000 });

const BACKEND_CALLBACK_BASE = process.env.BACKEND_PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 5000}`;
const pendingDispatches = new Set();

class CronRetryService {
  /**
   * Process all due 'retry' calls without blocking on Main Engine responses.
   *
   * @returns {Promise<Object>}
   */
  async runRetryCycle() {
    const summary = { checked: 0, dispatched: 0, skippedSchedule: 0, skippedCapacity: 0 };
    const dueCalls = await cronRetryRepo.getDueRetryCalls();
    summary.checked = dueCalls.length;

    const scheduleCache = new Map();

    for (const item of dueCalls) {
      let schedule = scheduleCache.get(item.business_id);
      if (!schedule) {
        schedule = await businessSettingsService.isStoreScheduleOpen(item.business_id);
        scheduleCache.set(item.business_id, schedule);
      }
      if (!schedule.allowed) {
        summary.skippedSchedule++;
        continue;
      }

      const claim = await cronRetryRepo.claimAndReserveSlot(item.queue_id, item.business_id);
      if (!claim.acquired) {
        summary.skippedCapacity++;
        if (claim.reason === 'ENGINE_CAPACITY_FULL') {
          break;
        }
        continue;
      }

      summary.dispatched++;

      const fallbackSessionId = `r_${item.business_id}_${item.order_id}_${Date.now()}`;
      const extOrderId = String(item.external_order_id || item.order_id);
      const isAiCall = isAiCallMode(item.call_mode);

      let originPromise;
      if (isAiCall) {
        const orderItems = await cronRetryRepo.getOrderItems(item.order_id).catch(() => []);
        const aiPayload = buildAiCallPayload(item, orderItems);
        originPromise = cronRetryRepo.originateAiCall(aiPayload, CRON_ORIGINATE_TIMEOUT_MS, item.dialyra_token || null);
      } else {
        const payload = {
          call_session_id: fallbackSessionId,
          order_id: extOrderId,
          external_order_id: extOrderId,
          flow_id: item.resolved_flow_id || item.flow_id || item.default_flow_id || 101,
          phone: item.customer_phone,
          to: item.customer_phone,
          callback_url: `${BACKEND_CALLBACK_BASE}/api/v1/dialyra-callback`,
          webhook_variables: {
            order_id: extOrderId,
            external_order_id: extOrderId,
            internal_order_id: String(item.order_id),
            customer_name: String(item.customer_name || 'Customer'),
            order_total: String(item.order_total || '0')
          }
        };
        originPromise = cronRetryRepo.originateCall(payload, CRON_ORIGINATE_TIMEOUT_MS, item.dialyra_token || null);
      }

      const dispatchPromise = originPromise
        .then(async (ack) => {
          const callId = ack.call_session_id || ack.call_id || fallbackSessionId;
          await cronRetryRepo.saveEngagedCallId(item.queue_id, item.order_id, callId);
          await logService.logSuccess(
            `[RetryCron] Dispatched retry call (Attempt #${item.attempt_count + 1}) for Order #${item.order_id} -> Call ID #${callId}.`,
            {
              business_id: item.business_id,
              context: { queue_id: item.queue_id, order_id: item.order_id, call_id: callId, prior_attempts: item.attempt_count }
            }
          );
          await storeCallback.dispatch(item.business_id, {
            event: 'dialyra.call_engaged',
            order_id: extOrderId,
            dialyra_order_id: item.order_id,
            call_session_id: callId,
            call_status: 'engaged',
            attempt_number: item.attempt_count + 1,
            message: `Retry confirmation call initiated (Attempt #${item.attempt_count + 1}).`
          }, item.order_id).catch(() => {});
        })
        .catch(async (err) => {
          await cronRetryRepo.rollbackRetryCall(item.queue_id).catch(() => {});
          await logService.logError(
            `[RetryCron] Retry origination failed for Order #${item.order_id}: ${err.message}. Rolled back to retry.`,
            {
              business_id: item.business_id,
              context: { queue_id: item.queue_id, order_id: item.order_id, error: err.message }
            }
          );
          await storeCallback.dispatch(item.business_id, {
            event: 'dialyra.call_origination_failed',
            order_id: extOrderId,
            dialyra_order_id: item.order_id,
            call_status: 'retry_scheduled',
            attempt_number: item.attempt_count + 1,
            message: `Retry call origination failed (${err.message}). Re-queued for retry.`
          }, item.order_id).catch(() => {});
        })
        .finally(() => {
          pendingDispatches.delete(dispatchPromise);
        });

      pendingDispatches.add(dispatchPromise);
    }

    return summary;
  }

  async drainPendingDispatches() {
    if (pendingDispatches.size > 0) {
      await Promise.allSettled(Array.from(pendingDispatches));
    }
  }
}

module.exports = new CronRetryService();
