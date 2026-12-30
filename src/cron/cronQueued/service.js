'use strict';

/**
 * Cron Queued Service
 * Non-blocking dispatcher for first-time 'queued' calls.
 */

const cronQueuedRepo = require('./repository');
const businessSettingsService = require('../../businessSettings/service');
const logService = require('../../log/service');
const storeCallback = require('../../utils/storeCallback');
const { isAiCallMode } = require('../../config/aiCalls');
const { buildAiCallPayload } = require('../../utils/aiCallContext');
const { envInt } = require('../../config/env');

const CRON_ORIGINATE_TIMEOUT_MS = envInt('CRON_ORIGINATE_TIMEOUT_MS', 60000, { min: 1000 });

const BACKEND_CALLBACK_BASE = process.env.BACKEND_PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 5000}`;

// Tracks background HTTP originations so graceful shutdown can drain without dropping acknowledgements
const pendingDispatches = new Set();

class CronQueuedService {
  /**
   * Process all due 'queued' calls without blocking the loop on Main Engine HTTP responses.
   *
   * @returns {Promise<Object>}
   */
  async runQueuedCycle() {
    const summary = { checked: 0, dispatched: 0, skippedSchedule: 0, skippedCapacity: 0 };
    const dueCalls = await cronQueuedRepo.getDueQueuedCalls();
    summary.checked = dueCalls.length;

    const scheduleCache = new Map();

    for (const item of dueCalls) {
      // 1. Check store calling schedule (cached per business within single cycle)
      let schedule = scheduleCache.get(item.business_id);
      if (!schedule) {
        schedule = await businessSettingsService.isStoreScheduleOpen(item.business_id);
        scheduleCache.set(item.business_id, schedule);
      }
      if (!schedule.allowed) {
        summary.skippedSchedule++;
        const msg = `[QueuedCron] Skipped Order #${item.order_id} (Business #${item.business_id}): schedule closed (${schedule.reason || 'outside hours'}).`;
        console.warn(msg);
        await logService.logCaution(msg, {
          business_id: item.business_id,
          context: { queue_id: item.queue_id, order_id: item.order_id, reason: schedule.reason }
        }).catch(() => {});
        continue;
      }

      // 2. Atomically acquire store & global concurrency slots and lock row to 'engaged'
      const claim = await cronQueuedRepo.claimAndReserveSlot(item.queue_id, item.business_id);
      if (!claim.acquired) {
        summary.skippedCapacity++;
        const msg = `[QueuedCron] Skipped Order #${item.order_id} (Business #${item.business_id}): ${claim.reason || 'CAPACITY_FULL'}.`;
        console.warn(msg);
        await logService.logCaution(msg, {
          business_id: item.business_id,
          context: { queue_id: item.queue_id, order_id: item.order_id, reason: claim.reason }
        }).catch(() => {});
        if (claim.reason === 'ENGINE_CAPACITY_FULL') {
          break; // Global engine capacity exhausted; remaining items cannot be placed right now
        }
        continue;
      }

      summary.dispatched++;

      // 3. Fire Main Engine call asynchronously without blocking loop (moves to next call immediately)
      const fallbackSessionId = `q_${item.business_id}_${item.order_id}_${Date.now()}`;
      const extOrderId = String(item.external_order_id || item.order_id);
      const isAiCall = isAiCallMode(item.call_mode);

      let originPromise;
      if (isAiCall) {
        const orderItems = await cronQueuedRepo.getOrderItems(item.order_id).catch(() => []);
        const aiPayload = buildAiCallPayload(item, orderItems);
        void logService.log('info', `[QueuedCron] Originating AI Agent call for Order #${item.order_id}`, {
          business_id: item.business_id,
          context: { queue_id: item.queue_id, order_id: item.order_id, phone: item.customer_phone, call_mode: 'ai_agent', voice: aiPayload.voice, has_token: Boolean(item.dialyra_token) }
        });
        originPromise = cronQueuedRepo.originateAiCall(aiPayload, CRON_ORIGINATE_TIMEOUT_MS, item.dialyra_token || null);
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

        void logService.log('info', `[QueuedCron] Originating call for Order #${item.order_id}`, {
          business_id: item.business_id,
          context: { queue_id: item.queue_id, order_id: item.order_id, phone: item.customer_phone, flow_id: payload.flow_id, has_token: Boolean(item.dialyra_token) }
        });
        originPromise = cronQueuedRepo.originateCall(payload, CRON_ORIGINATE_TIMEOUT_MS, item.dialyra_token || null);
      }

      const dispatchPromise = originPromise
        .then(async (ack) => {
          const callId = ack.call_session_id || ack.call_id || fallbackSessionId;
          await cronQueuedRepo.saveEngagedCallId(item.queue_id, item.order_id, callId);
          const okMsg = `[QueuedCron] Dispatched first call for Order #${item.order_id} (${item.external_order_id}) -> Call ID #${callId}.`;
          await logService.logSuccess(
            okMsg,
            {
              business_id: item.business_id,
              context: { queue_id: item.queue_id, order_id: item.order_id, call_id: callId }
            }
          );
          await storeCallback.dispatch(item.business_id, {
            event: 'dialyra.call_engaged',
            order_id: extOrderId,
            dialyra_order_id: item.order_id,
            call_session_id: callId,
            call_status: 'engaged',
            attempt_number: 1,
            message: 'Confirmation call initiated (Attempt #1).'
          }, item.order_id).catch(() => {});
        })
        .catch(async (err) => {
          await cronQueuedRepo.rollbackQueuedCall(item.queue_id).catch(() => {});
          const errMsg = `[QueuedCron] Main Engine origination failed for Order #${item.order_id} (HTTP ${err.status || 'ERR'}): ${err.message}. Rolled back to queued.`;
          console.error(errMsg, err.data || '');
          await logService.logError(
            errMsg,
            {
              business_id: item.business_id,
              context: { queue_id: item.queue_id, order_id: item.order_id, status: err.status, error: err.message, data: err.data }
            }
          );
          await storeCallback.dispatch(item.business_id, {
            event: 'dialyra.call_origination_failed',
            order_id: extOrderId,
            dialyra_order_id: item.order_id,
            call_status: 'queued',
            attempt_number: 1,
            message: `Call origination failed (${err.message}). Re-queued for next cycle.`
          }, item.order_id).catch(() => {});
        })
        .finally(() => {
          pendingDispatches.delete(dispatchPromise);
        });

      pendingDispatches.add(dispatchPromise);
    }

    return summary;
  }

  /**
   * Wait for any in-flight HTTP originations to finish settling (used during shutdown or tests).
   */
  async drainPendingDispatches() {
    if (pendingDispatches.size > 0) {
      await Promise.allSettled(Array.from(pendingDispatches));
    }
  }
}

module.exports = new CronQueuedService();
