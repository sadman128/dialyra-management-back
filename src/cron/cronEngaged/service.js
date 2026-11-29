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

const ENGAGED_TIMEOUT_SECONDS = 300; // 5 minutes max wait for response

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
      // 1. Check if Main Engine already finished the call (missed webhook recovery)
      if (item.call_id) {
        try {
          const engineRecord = await cronEngagedRepo.fetchEngineCallHistory(item.call_id);
          const recStatus = engineRecord && String(engineRecord.status || '').toLowerCase();
          if (engineRecord && ['completed', 'ended', 'finished', 'answered', 'no_answer', 'busy', 'failed'].includes(recStatus)) {
            await callbackService.handleCallback({
              ...engineRecord,
              call_session_id: item.call_id,
              order_id: item.order_id,
              business_id: item.business_id,
              internal_order_id: item.order_id
            });
            summary.reconciled++;
            continue;
          }
        } catch (lookupErr) {
          // Engine offline or lookup error — fall through cleanly to timeout check
          await logService.logCaution(
            `[EngagedCron] Engine history lookup failed for Call #${item.call_id} (Order #${item.order_id}): ${lookupErr.message}. Falling through to timeout check.`,
            { business_id: item.business_id, context: { queue_id: item.queue_id, call_id: item.call_id } }
          );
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
          await cronEngagedRepo.hangupEngineCall(item.call_id);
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
        await cronEngagedRepo.releaseCapacitySlot();
        await logService.logCaution(
          `[EngagedCron] Late callback won race for Order #${item.order_id} (Call #${item.call_id}). Slot released by cron.`,
          { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id } }
        );
        summary.skippedRace++;
        continue;
      }

      // 7. Commit final retry/fail state & release +1 capacity slot
      await cronEngagedRepo.finalizeTimedOutCallAndReleaseSlot({
        queueId: item.queue_id,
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

      summary.timedOut++;
    }

    return summary;
  }
}

module.exports = new CronEngagedService();
