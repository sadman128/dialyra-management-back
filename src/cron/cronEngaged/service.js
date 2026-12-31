'use strict';

/**
 * Cron Engaged Service
 * Enforces the 5-minute ceiling on in-flight calls, reconciles missed webhooks,
 * terminates hung Asterisk channels, increments attempt_count once, and logs history.
 */

const cronEngagedRepo = require('./repository');
const callHistoryService = require('../../callHistory/service');
const callbackService = require('../../calls/callback/service');
const orderService = require('../../orders/service');
const logService = require('../../log/service');
const storeCallback = require('../../utils/storeCallback');
const { isAiCallMode } = require('../../config/aiCalls');
const { mapAiResultToOutcome } = require('../../utils/aiCallContext');
const { envInt } = require('../../config/env');

const ENGAGED_TIMEOUT_SECONDS = envInt('ENGAGED_TIMEOUT_SECONDS', 300, { min: 10 }); // 5 minutes max wait for response
const TIMELINE_SETTLE_MS = envInt('ENGAGED_TIMELINE_SETTLE_MS', 12000, { min: 0 }); // Wait 12s after timeline-only end for late DTMF/CDR events

// Track when we first saw a timeline-only end event per call_id (timezone-safe settle window)
const firstSeenTimelineEndAt = new Map();

class CronEngagedService {
  /**
   * Build callback payload from a Main Engine call history record.
   * Leaves DTMF extraction exclusively to callbackService.extractDtmfSteps().
   */
  _buildCallbackPayload(engineRecord, item) {
    const tv = engineRecord.template_values || {};
    return {
      ...engineRecord,
      ...(tv.order_action && !engineRecord.order_action ? { order_action: tv.order_action } : {}),
      call_session_id: item.call_id,
      order_id: item.order_id,
      business_id: item.business_id,
      internal_order_id: item.order_id
    };
  }

  /**
   * True if a record has enough real call progress that timeout must NOT overwrite it with timeout_hangup.
   */
  _hasRecoverableEvidence(engineRecord) {
    if (!engineRecord || typeof engineRecord !== 'object') return false;
    const rawStatus = String(engineRecord.status || '').toLowerCase().trim();
    const rawCallStatus = String(engineRecord.call_status || '').toLowerCase().trim();
    const tv = engineRecord.template_values || {};
    if (callbackService.isCallFinalized(engineRecord)) return true;
    if (['answer', 'answered'].includes(rawCallStatus) || ['answer', 'answered'].includes(rawStatus)) return true;
    if (engineRecord.answered_at || tv.call_answered_at || tv.order_action) return true;
    return callbackService.extractDtmfSequence({ ...tv, ...engineRecord }).length > 0;
  }

  /**
   * Process a polled AI Agent call result (`/api/v3/runtime/ai/calls/:id/result`).
   * Upserts call_history live on every update, and updates orders/queue/concurrency ONLY when finalized.
   */
  async _handleAiCallPoll(aiResult, item, { forceFinalize = false } = {}) {
    const mapped = mapAiResultToOutcome(aiResult);
    const sessionKey = String(item.call_id);
    const existing = await callHistoryService.getCallBySessionId(sessionKey);
    const attemptNumber = existing ? (Number(existing.attempt_number) || 1) : ((Number(item.attempt_count) || 0) + 1);

    const recordData = {
      businessId: item.business_id,
      orderId: item.order_id,
      callSessionId: sessionKey,
      attemptNumber,
      callStatus: mapped.callStatus,
      customerResponse: mapped.customerResponse,
      dtmfKey: null,
      durationSeconds: mapped.durationSeconds,
      billsec: mapped.billsec,
      costAmount: 0.00,
      recordingUrl: null,
      callMode: 'ai_agent',
      aiSummary: mapped.aiSummary,
      aiRequests: mapped.aiRequests
    };

    if (!existing) {
      await callHistoryService.recordCall(recordData);
    } else {
      await callHistoryService.updateCall(existing.id, recordData);
    }

    if (!mapped.finalized && !forceFinalize) {
      return { finalized: false, mapped };
    }

    const order = await orderService.findOrder(item.order_id, item.customer_phone, {
      businessId: item.business_id,
      internalOrderId: item.order_id
    });
    if (order) {
      const settings = await orderService.getBusinessSettings(item.business_id) || {
        auto_retry: item.auto_retry,
        retry_delay_mins: item.retry_delay_mins,
        max_retry: item.max_retry
      };
      await orderService.handleCallOutcome(order, {
        customerResponse: mapped.customerResponse,
        orderCallStatus: mapped.orderCallStatus,
        isTerminal: mapped.isTerminal,
        settings,
        attemptNumber,
        dtmfKey: null,
        durationSeconds: mapped.durationSeconds,
        billsec: mapped.billsec,
        recordingUrl: null,
        callSessionId: sessionKey,
        aiSummary: mapped.aiSummary,
        aiRequests: mapped.aiRequests
      });
    }
    return { finalized: true, mapped };
  }

  /**
   * Check all 'engaged' calls: update call_history live, finalize ended calls, or handle >= 5-min timeouts.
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
      const elapsed = Number(item.elapsed_seconds) || 0;
      const sessionKey = item.call_id ? String(item.call_id) : null;
      const isAiCall = isAiCallMode(item.call_mode);

      // 1A. AI Agent Call: poll dedicated v3 result endpoint
      if (isAiCall && item.call_id && item.dialyra_token) {
        try {
          const aiResult = await cronEngagedRepo.fetchAiCallResult(item.call_id, item.dialyra_token);
          if (aiResult) {
            const outcome = await this._handleAiCallPoll(aiResult, item);
            if (outcome.finalized) {
              await logService.logSuccess(
                `[EngagedCron] Reconciled AI Call #${item.call_id} (Order #${item.order_id}): ${outcome.mapped.customerResponse} (status:${aiResult.status || 'unknown'}, outcome:${aiResult.outcome || 'none'}).`,
                { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id, call_mode: 'ai_agent', engine_status: aiResult.status || null, engine_outcome: aiResult.outcome || null, outcome: outcome.mapped.customerResponse, summary: outcome.mapped.aiSummary } }
              );
              summary.reconciled++;
              continue;
            }
          }
        } catch (lookupErr) {
          await logService.logCaution(`[EngagedCron] AI result lookup failed for Call #${item.call_id} (Order #${item.order_id}): ${lookupErr.message}.`, {
            business_id: item.business_id,
            context: { queue_id: item.queue_id, call_id: item.call_id, call_mode: 'ai_agent' }
          });
        }
      }

      // 1B. Standard Flow Call: poll call history endpoint
      if (!isAiCall && item.call_id && item.dialyra_token) {
        try {
          const engineRecord = await cronEngagedRepo.fetchEngineCallHistory(item.call_id, item.dialyra_token);
          if (engineRecord) {
            const finState = callbackService.getCallFinalizationState(engineRecord);
            const payload = this._buildCallbackPayload(engineRecord, item);

            // Wait one settle window (~12s) for timeline-only endings (not instant transfers, not past timeout)
            let waitForSettle = false;
            if (finState.finalized && finState.viaTimelineOnly && !finState.isTransferConnected && elapsed < timeoutSeconds) {
              const seenAt = firstSeenTimelineEndAt.get(sessionKey);
              if (!seenAt) {
                firstSeenTimelineEndAt.set(sessionKey, Date.now());
                waitForSettle = TIMELINE_SETTLE_MS > 0;
              } else if (Date.now() - seenAt < TIMELINE_SETTLE_MS) {
                waitForSettle = true;
              }
            }

            if (finState.finalized && !waitForSettle) {
              await callbackService.handleCallback(payload);
              firstSeenTimelineEndAt.delete(sessionKey);
              await logService.logSuccess(
                `[EngagedCron] Reconciled Call #${item.call_id} (Order #${item.order_id}) via business X-Dialyra-Access-Token (${finState.reason}).`,
                { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id, status: engineRecord.status, reason: finState.reason } }
              );
              summary.reconciled++;
              continue;
            }

            // Still in progress or settling: live-update call_history only (do NOT touch order/queue/concurrency)
            await callbackService.handleCallback({ ...payload, status: 'answered', ended_at: null, timeline: waitForSettle ? { ...(engineRecord.timeline || {}), actions: (engineRecord.timeline?.actions || []).filter((a) => {
              const t = String(a?.event_type || a?.payload?.event_type || '').toLowerCase().trim();
              const rt = String(a?.payload?.runtime_action_type || '').toLowerCase().trim();
              return !['hangup', 'hangup_detected', 'call.ended', 'call.completed', 'call.failed', 'flow.completed', 'flow.ended', 'flow.failed'].includes(t) && rt !== 'runtime_hangup_action';
            }) } : engineRecord.timeline });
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
      if (sessionKey) firstSeenTimelineEndAt.delete(sessionKey);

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

      // 4b. Final re-fetch after hangup so we NEVER discard a real confirmation / DTMF sequence / AI outcome
      if (item.call_id && item.dialyra_token) {
        try {
          if (isAiCall) {
            const finalAi = await cronEngagedRepo.fetchAiCallResult(item.call_id, item.dialyra_token);
            if (finalAi) {
              await this._handleAiCallPoll(finalAi, item, { forceFinalize: true });
              await cronEngagedRepo.releaseCapacitySlot(item.business_id);
              summary.reconciled++;
              continue;
            }
          } else {
            const finalRecord = await cronEngagedRepo.fetchEngineCallHistory(item.call_id, item.dialyra_token);
            if (this._hasRecoverableEvidence(finalRecord)) {
              await callbackService.handleCallback(this._buildCallbackPayload(finalRecord, item), { forceFinalize: true });
              // claimTimedOutRow already moved 'engaged' -> 'retry', so callback's wasEngaged was false
              await cronEngagedRepo.releaseCapacitySlot(item.business_id);
              await logService.logSuccess(
                `[EngagedCron] Timeout recovered real outcome for Call #${item.call_id} (Order #${item.order_id}) via final history snapshot.`,
                { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id, elapsed } }
              );
              summary.reconciled++;
              continue;
            }
          }
        } catch (refetchErr) {
          await logService.logCaution(
            `[EngagedCron] Final timeout refetch failed for Call #${item.call_id} (Order #${item.order_id}): ${refetchErr.message}. Proceeding with timeout_hangup.`,
            { business_id: item.business_id, context: { queue_id: item.queue_id, order_id: item.order_id, call_id: item.call_id } }
          );
        }
      }

      // 5. Increment attempt_count once & apply retry policy
      const newAttempt = (Number(item.attempt_count) || 0) + 1;
      const autoRetry = Boolean(item.auto_retry);
      const maxRetry = Number(item.max_retry ?? 2);
      const retryDelayMins = Math.max(0, Number(item.retry_delay_mins ?? 5));
      const shouldRetry = autoRetry && newAttempt <= maxRetry;

      // 6. Record timeout attempt in call_history (or upgrade an existing live row if one already exists)
      const fallbackSessionKey = item.call_id ? String(item.call_id) : `timeout_${item.order_id}_${Date.now()}`;
      let lateCallbackWon = false;
      try {
        const existingHist = await callHistoryService.getCallBySessionId(fallbackSessionKey);
        if (existingHist) {
          // Live row existed with no recoverable outcome; finalize it as timeout_hangup unless already terminal
          if (!['confirmed', 'cancelled', 'transferred'].includes(String(existingHist.customer_response || '').toLowerCase())) {
            await callHistoryService.updateCall(existingHist.id, {
              callSessionId: fallbackSessionKey,
              callStatus: existingHist.call_status || 'failed',
              customerResponse: 'timeout_hangup',
              dtmfKey: existingHist.dtmf_key || null,
              durationSeconds: Math.max(Number(existingHist.duration_seconds) || 0, elapsed),
              billsec: Number(existingHist.billsec) || 0,
              recordingUrl: existingHist.recording_url || null
            });
          } else {
            lateCallbackWon = true;
          }
        } else {
          await callHistoryService.recordCall({
            businessId: item.business_id,
            orderId: item.order_id,
            callSessionId: fallbackSessionKey,
            attemptNumber: newAttempt,
            callStatus: 'failed',
            customerResponse: 'timeout_hangup',
            dtmfKey: null,
            durationSeconds: elapsed,
            billsec: 0,
            costAmount: 0.00,
            recordingUrl: null
          });
        }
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
        call_session_id: fallbackSessionKey,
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
