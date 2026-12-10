'use strict';

/**
 * Cron Engaged Service
 * Enforces the 5-minute ceiling on in-flight calls, reconciles missed webhooks,
 * terminates hung Asterisk channels, increments attempt_count once, and logs history.
 */

const cronEngagedRepo = require('./repository');
const callHistoryService = require('../../callHistory/service');
const callbackService = require('../../calls/callback/service');
const logService = require('../../log/service');
const storeCallback = require('../../utils/storeCallback');
const { envInt } = require('../../config/env');

const ENGAGED_TIMEOUT_SECONDS = envInt('ENGAGED_TIMEOUT_SECONDS', 300, { min: 10 }); // 5 minutes max wait for response

class CronEngagedService {
  /**
   * Check all 'engaged' calls: reconcile completed calls or terminate >= 5-min timeouts.
   *
   * @param {number} [timeoutSeconds=300]
   * @returns {Promise<Object>}
   */
  async runEngagedCycle(timeoutSeconds = ENGAGED_TIMEOUT_SECONDS) {
    const summary = {
      checked: 0,
      reconciled: 0,
      timedOut: 0,
      stillActive: 0,
      skippedRace: 0
    };

    const engagedCalls = await cronEngagedRepo.getEngagedCalls();
    summary.checked = engagedCalls.length;

    for (const item of engagedCalls) {
      // 1. Check if Main Engine already finished the call (missed webhook recovery) using that business's dialyra_token
      if (item.call_id && item.dialyra_token) {
        try {
          const engineRecord = await cronEngagedRepo.fetchEngineCallHistory(item.call_id, item.dialyra_token);
          const recStatus = engineRecord && String(engineRecord.status || '').toLowerCase();
          if (engineRecord && ['completed', 'ended', 'finished', 'answered', 'no_answer', 'busy', 'failed', 'canceled'].includes(recStatus)) {
            const tv = engineRecord.template_values || {};
            const dtmfFromTimeline = Array.isArray(engineRecord?.timeline?.dtmf_events)
              ? engineRecord.timeline.dtmf_events.find((e) => e && e.digits !== undefined && String(e.digits).trim() !== '')?.digits
              : undefined;
            const dtmfVal = tv.dtmf_value ?? dtmfFromTimeline;
            await callbackService.handleCallback({
              ...engineRecord,
              ...(tv.order_action && !engineRecord.order_action ? { order_action: tv.order_action } : {}),
              ...(dtmfVal !== undefined && engineRecord.dtmf_value === undefined ? { dtmf_value: String(dtmfVal).trim() } : {}),
              call_session_id: item.call_id,
              order_id: item.order_id,
              business_id: item.business_id,
              internal_order_id: item.order_id
            });
            await logService.logSuccess(
              `[EngagedCron] Reconciled Call #${item.call_id} (Order #${item.order_id}) via business X-Dialyra-Access-Token (${recStatus}).`,
              { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id, status: recStatus } }
            );
            summary.reconciled++;
            continue;
          }
        } catch (lookupErr) {
          const msg = `[EngagedCron] History lookup failed for Call #${item.call_id} (Order #${item.order_id}): ${lookupErr.message}. Falling through to timeout check.`;
          console.warn(msg);
          await logService.logCaution(msg, {
            business_id: item.business_id,
            context: { queue_id: item.queue_id, call_id: item.call_id }
          });
        }
      }

      // 2. If still under 5 minutes, leave active and check on next cycle
      const elapsed = Number(item.elapsed_seconds) || 0;
      if (elapsed < timeoutSeconds) {
        summary.stillActive++;
        continue;
      }

      // 3. Atomic Semaphore Claim: prevents race with late dialyra-callback
      const claimed = await cronEngagedRepo.claimTimedOutRow(item.queue_id, timeoutSeconds);
      if (!claimed) {
        summary.skippedRace++;
        continue;
      }

      // 4. Terminate active channel on Main Engine if call_id exists (404 treated safely as ended)
      if (item.call_id) {
        try {
          await cronEngagedRepo.hangupEngineCall(item.call_id, item.dialyra_token || null);
        } catch (hangupErr) {
          await logService.logCaution(
            `[EngagedCron] Hangup warning for Order #${item.order_id} (Call #${item.call_id}): ${hangupErr.message}`,
            { business_id: item.business_id, context: { order_id: item.order_id, call_id: item.call_id } }
          );
        }
      }

      // 5. Increment attempt_count once & apply retry policy
      const newAttempt = (Number(item.attempt_count) || 0) + 1;
      const autoRetry = Boolean(item.auto_retry);
      const maxRetry = Number(item.max_retry ?? 2);
      const retryDelayMins = Math.max(0, Number(item.retry_delay_mins ?? 5));
      const shouldRetry = autoRetry && newAttempt <= maxRetry;

      // 6. Record timeout attempt in call_history (unique call_session_id rejects any stale late webhook)
      const sessionKey = item.call_id ? String(item.call_id) : `timeout_${item.order_id}_${Date.now()}`;
      let lateCallbackWon = false;
      try {
        await callHistoryService.recordCall({
          businessId: item.business_id,
          orderId: item.order_id,
          callSessionId: sessionKey,
          attemptNumber: newAttempt,
          callStatus: 'failed',
          customerResponse: 'timeout_hangup',
          dtmfKey: null,
          durationSeconds: elapsed,
          billsec: 0,
          costAmount: 0.00,
          recordingUrl: null
        });
      } catch (histErr) {
        if (histErr.code === 'ER_DUP_ENTRY') {
          lateCallbackWon = true;
        } else {
          await logService.logError(`[EngagedCron] Failed writing call_history for Order #${item.order_id}: ${histErr.message}`);
        }
      }

      if (lateCallbackWon) {
        // claimTimedOutRow moved the row 'engaged'→'retry' before the callback
        // ran, so the callback's wasEngaged check was false. Release the slot here.
        await cronEngagedRepo.releaseCapacitySlot(item.business_id);
        await logService.logCaution(
          `[EngagedCron] Late callback won race for Order #${item.order_id} (Call #${item.call_id}). Slot released by cron.`,
          { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id } }
        );
        summary.skippedRace++;
        continue;
      }

      // 7. Commit final retry/fail state & release -1 active_calls slot
      await cronEngagedRepo.finalizeTimedOutCallAndReleaseSlot({
        queueId: item.queue_id,
        businessId: item.business_id,
        orderId: item.order_id,
        newAttempt,
        shouldRetry,
        retryDelayMins
      });

      await logService.logCaution(
        `[EngagedCron] Call timed out after ${elapsed}s for Order #${item.order_id} (Attempt #${newAttempt}). ` +
        (shouldRetry ? `Scheduled retry in ${retryDelayMins}m.` : 'Max retries exhausted; marked failed.'),
        {
          business_id: item.business_id,
          context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id, attempt: newAttempt, should_retry: shouldRetry }
        }
      );

      storeCallback.dispatch(item.business_id, {
        event: shouldRetry ? 'dialyra.retry_scheduled' : 'dialyra.call_failed',
        order_id: item.external_order_id || String(item.order_id),
        dialyra_order_id: item.order_id,
        call_session_id: sessionKey,
        call_status: shouldRetry ? 'retry_scheduled' : 'failed',
        customer_response: 'timeout_hangup',
        attempt_number: newAttempt,
        should_retry: shouldRetry,
        retry_delay_mins: shouldRetry ? retryDelayMins : null,
        duration_seconds: elapsed,
        message: shouldRetry
          ? `Call timed out after ${elapsed}s (Attempt #${newAttempt}). Retry scheduled in ${retryDelayMins}m.`
          : `Call timed out after ${elapsed}s (Attempt #${newAttempt}). Max retries exhausted; marked failed.`
      }, item.order_id).catch(() => {});

      summary.timedOut++;
    }

    return summary;
  }
}

module.exports = new CronEngagedService();
