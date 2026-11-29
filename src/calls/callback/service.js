'use strict';

/**
 * Call Callback Service
 * Orchestrates incoming post-call webhooks from Asterisk / Main Engine.
 * 
 * Clean Architecture & SRP:
 * - Delegates call recording exclusively to `callHistoryService`.
 * - Delegates order state transition and queue management exclusively to `orderService`.
 * - Delegates flow definitions and keypad mapping to `flowService`.
 */

const orderService = require('../../orders/service');
const callHistoryService = require('../../callHistory/service');
const flowService = require('../../flows/service');
const logService = require('../../log/service');

// In-flight concurrency lock to prevent microsecond duplicate callback race conditions
const activeCallbacks = new Set();

class CallbackService {
  /**
   * Process incoming post-call webhook from Main Engine / Asterisk.
   * 
   * @param {Object} payload 
   * @returns {Promise<Object>}
   */
  async handleCallback(payload = {}) {
    // Unpack template_values if payload wraps them (Dialyra v2 runtime schema compatibility)
    const data = payload.template_values ? { ...payload.template_values, ...payload } : payload;

    const {
      call_session_id,
      call_log_uuid,
      order_id,
      dialed_number,
      hangup_cause,
      duration_sec,
      duration_seconds,
      billsec,
      recording_url,
      call_started_at,
      call_ended_at
    } = data;

    const dtmf_value = data.dtmf_value !== undefined ? data.dtmf_value : data.dtmf_key;

    if (!call_session_id) {
      const err = new Error('Missing required field: call_session_id');
      err.status = 400;
      throw err;
    }

    const sessionKey = String(call_session_id);

    // 1. In-flight concurrency lock
    if (activeCallbacks.has(sessionKey)) {
      return {
        success: true,
        duplicate: true,
        message: `Callback for call_session_id ${sessionKey} is already being processed.`
      };
    }

    activeCallbacks.add(sessionKey);

    try {
      // 2. Persistent Idempotency Check (Delegated to CallHistoryService)
      const existing = await callHistoryService.getCallBySessionId(sessionKey);
      if (existing) {
        return {
          success: true,
          duplicate: true,
          message: `Callback for call_session_id ${sessionKey} has already been processed.`,
          history_id: existing.id,
          customer_response: existing.customer_response
        };
      }

      // 3. Resolve Order (Delegated to OrderService with tenant & phone tie-breakers)
      const order = await orderService.findOrder(data.internal_order_id || order_id, dialed_number, {
        businessId: data.business_id,
        internalOrderId: data.internal_order_id
      });
      if (!order) {
        await logService.logCaution(`Received callback for unknown order '${order_id}' / phone '${dialed_number}' (Session: ${sessionKey}).`, {
          context: { call_session_id: sessionKey, payload }
        });
        return {
          success: false,
          error: 'ORDER_NOT_FOUND',
          message: `No active order found matching order_id '${order_id}' or phone '${dialed_number}'.`
        };
      }

      const businessId = order.business_id;

      // Guard against delayed/duplicate webhooks arriving with a new call_session_id for an already terminal order
      if (['confirmed', 'cancelled', 'transferred', 'dnc'].includes(order.call_status)) {
        await logService.logCaution(
          `Ignored callback (${sessionKey}) for Order #${order.id} already in terminal state '${order.call_status}'.`,
          { business_id: businessId, context: { call_session_id: sessionKey, order_id: order.id, call_status: order.call_status } }
        );
        return {
          success: true,
          duplicate: true,
          ignored_terminal: true,
          order_id: order.id,
          order_call_status: order.call_status,
          message: `Order #${order.id} is already finalized ('${order.call_status}').`
        };
      }

      // 4. Fetch Business Settings (Delegated to OrderService)
      const settings = await orderService.getBusinessSettings(businessId) || {
        auto_retry: 1,
        retry_delay_mins: 5,
        max_retry: 2
      };

      // 5. Calculate Attempt Number
      const currentAttempts = (order.retry_count || 0) + 1;

      // 6. Outcome Mapping (Dual-Path Resolution)
      // Path A: Check if Main Engine provided an explicit status or order action
      const explicitResponse = (
        data.order_action ||
        data.customer_response ||
        data.outcome ||
        (data.status && !['initiated', 'in_progress', 'completed', 'active', 'ringing', 'calling'].includes(String(data.status).toLowerCase()) ? data.status : null)
      );

      let callStatus = 'completed';
      let customerResponse = 'none';
      let orderCallStatus = 'confirmed';
      let isTerminal = false;

      const dtmf = (dtmf_value !== undefined && dtmf_value !== null) ? String(dtmf_value).trim() : null;
      const cause = (hangup_cause || '').toUpperCase();

      if (explicitResponse) {
        // --- PATH A: Direct Semantic Response from Main Engine ---
        const norm = String(explicitResponse).toLowerCase().trim();
        if (norm === 'confirmed' || norm === 'confirm' || norm === 'accept' || norm === 'accepted') {
          callStatus = 'completed';
          customerResponse = 'confirmed';
          orderCallStatus = 'confirmed';
          isTerminal = true;
        } else if (norm === 'cancelled' || norm === 'cancel' || norm === 'reject' || norm === 'rejected') {
          callStatus = 'completed';
          customerResponse = 'cancelled';
          orderCallStatus = 'cancelled';
          isTerminal = true;
        } else if (norm === 'transferred' || norm === 'transfer') {
          callStatus = 'transferred';
          customerResponse = 'transferred';
          orderCallStatus = 'transferred';
          isTerminal = true;
        } else if (norm === 'no_answer' || norm === 'timeout') {
          callStatus = 'no_answer';
          customerResponse = 'no_answer';
          orderCallStatus = 'retry_scheduled';
        } else if (norm === 'busy') {
          callStatus = 'busy';
          customerResponse = 'busy';
          orderCallStatus = 'retry_scheduled';
        } else {
          callStatus = 'failed';
          customerResponse = 'failed';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (dtmf) {
        // --- PATH B: Raw DTMF Digit - Check Active Flow Configuration Dynamically ---
        // Do NOT hardcode 1/2. Checks actual flow DTMF mappings, branch configurations, and graph transitions.
        const flowId = data.flow_id || order.resolved_flow_id || settings.default_flow_id || 101;
        const resolution = await flowService.resolveDtmfIntent(flowId, dtmf);

        customerResponse = resolution.outcome;
        isTerminal = Boolean(resolution.isTerminal);

        if (customerResponse === 'confirmed') {
          callStatus = 'completed';
          orderCallStatus = 'confirmed';
        } else if (customerResponse === 'cancelled') {
          callStatus = 'completed';
          orderCallStatus = 'cancelled';
        } else if (customerResponse === 'transferred') {
          callStatus = 'transferred';
          orderCallStatus = 'transferred';
        } else {
          callStatus = 'completed';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (cause === 'NO_ANSWER' || cause === 'TIMEOUT') {
        callStatus = 'no_answer';
        customerResponse = 'no_answer';
        orderCallStatus = 'retry_scheduled';
      } else if (cause === 'BUSY') {
        callStatus = 'busy';
        customerResponse = 'busy';
        orderCallStatus = 'retry_scheduled';
      } else if (cause.includes('CONGESTION') || cause.includes('FAILED') || cause.includes('ERROR')) {
        callStatus = 'failed';
        customerResponse = 'failed';
        orderCallStatus = 'retry_scheduled';
      } else {
        callStatus = 'completed';
        customerResponse = 'none';
        orderCallStatus = 'retry_scheduled';
      }

      // 7. Duration & Billsec Calculation
      let duration = parseInt(duration_sec || duration_seconds, 10);
      if (isNaN(duration) && call_started_at && call_ended_at) {
        const start = new Date(call_started_at).getTime();
        const end = new Date(call_ended_at).getTime();
        duration = Math.max(0, Math.round((end - start) / 1000));
      }
      duration = (!isNaN(duration) && duration >= 0) ? duration : 0;
      const finalBillsec = parseInt(billsec, 10) || 0;

      // 8. Delegate Call Record Insertion to CallHistoryService
      try {
        await callHistoryService.recordCall({
          businessId,
          orderId: order.id,
          callSessionId: sessionKey,
          attemptNumber: currentAttempts,
          callStatus,
          customerResponse,
          dtmfKey: dtmf,
          durationSeconds: duration,
          billsec: finalBillsec,
          costAmount: 0.00,
          recordingUrl: recording_url || null
        });
      } catch (commitErr) {
        if (commitErr.code === 'ER_DUP_ENTRY') {
          return {
            success: true,
            duplicate: true,
            message: `Callback for call_session_id ${sessionKey} already committed.`
          };
        }
        throw commitErr;
      }

      // 9. Delegate Order State Transition & Queue Management to OrderService
      const orderResult = await orderService.handleCallOutcome(order, {
        customerResponse,
        orderCallStatus,
        isTerminal,
        settings,
        attemptNumber: currentAttempts,
        dtmfKey: dtmf,
        durationSeconds: duration,
        billsec: finalBillsec,
        recordingUrl: recording_url || null,
        callSessionId: sessionKey
      });

      return {
        success: true,
        call_session_id: sessionKey,
        ...orderResult
      };
    } finally {
      activeCallbacks.delete(sessionKey);
    }
  }
}

module.exports = new CallbackService();
