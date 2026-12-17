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
   * Extract ordered, deduplicated DTMF sequence from Main Engine timeline/template_values.
   * Within a single gather prompt window (dtmf.wait_started / node_id), repeated taps
   * are collapsed: prefers dtmf.completed, otherwise takes the first non-empty dtmf.received.
   *
   * @param {Object} data
   * @returns {Array<string>}
   */
  extractDtmfSequence(data = {}) {
    const rawEvents = Array.isArray(data?.timeline?.dtmf_events)
      ? data.timeline.dtmf_events
      : (Array.isArray(data?.dtmf_events) ? data.dtmf_events : null);

    if (rawEvents && rawEvents.length > 0) {
      const windows = [];
      let currentWindow = null;

      for (const ev of rawEvents) {
        if (!ev || typeof ev !== 'object') continue;
        const evType = String(ev.event_type || '').toLowerCase();
        const nodeId = ev.node_id != null ? String(ev.node_id) : '';
        const digits = ev.digits !== undefined && ev.digits !== null ? String(ev.digits).trim() : '';

        if (evType === 'dtmf.wait_started') {
          currentWindow = { nodeId, completed: null, firstReceived: null };
          windows.push(currentWindow);
          continue;
        }

        if (!currentWindow || (nodeId && currentWindow.nodeId && nodeId !== currentWindow.nodeId)) {
          currentWindow = { nodeId, completed: null, firstReceived: null };
          windows.push(currentWindow);
        }

        if (evType === 'dtmf.completed' && digits) {
          if (!currentWindow.completed) currentWindow.completed = digits;
        } else if (digits && !currentWindow.firstReceived) {
          currentWindow.firstReceived = digits;
        }
      }

      const seq = windows
        .map((w) => w.completed || w.firstReceived)
        .filter(Boolean);
      if (seq.length > 0) return seq;
    }

    if (Array.isArray(data?.dtmf_history) && data.dtmf_history.length > 0) {
      const seq = [];
      let lastNodeKey = null;
      for (const entry of data.dtmf_history) {
        if (!entry || typeof entry !== 'object') continue;
        const val = entry.value !== undefined && entry.value !== null ? String(entry.value).trim() : '';
        if (!val) continue;
        const nodeMarker = entry.node_id != null ? `id:${entry.node_id}` : (entry.node_key ? `key:${entry.node_key}` : '');
        if (nodeMarker && nodeMarker === lastNodeKey) continue;
        lastNodeKey = nodeMarker || null;
        seq.push(val);
      }
      if (seq.length > 0) return seq;
    }

    if (Array.isArray(data?.dtmf_sequence) && data.dtmf_sequence.length > 0) {
      const seq = data.dtmf_sequence.map((d) => String(d ?? '').trim()).filter(Boolean);
      if (seq.length > 0) return seq;
    }

    const single = data.dtmf_value !== undefined ? data.dtmf_value : data.dtmf_key;
    if (single !== undefined && single !== null && String(single).trim() !== '') {
      return [String(single).trim()];
    }

    return [];
  }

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

      // 6. Outcome Mapping (Main Engine v2: call_status + status + DTMF sequence)
      const explicitResponse = (
        data.order_action ||
        data.customer_response ||
        data.outcome ||
        null
      );

      let callStatus = 'completed';
      let customerResponse = 'none';
      let orderCallStatus = 'confirmed';
      let isTerminal = false;

      const rawCallStatus = String(data?.call_status || '').toLowerCase().trim();
      const rawStatus = String(data?.status || '').toLowerCase().trim();
      const dtmfSequence = this.extractDtmfSequence(data);
      const dtmf = dtmfSequence.length > 0
        ? dtmfSequence.join(',').slice(0, 32)
        : ((dtmf_value !== undefined && dtmf_value !== null && String(dtmf_value).trim() !== '') ? String(dtmf_value).trim() : null);
      const cause = (hangup_cause || '').toUpperCase();
      const timelineActions = Array.isArray(data?.timeline?.actions) ? data.timeline.actions : [];
      const hasTransferConnected = timelineActions.some(
        (a) => a && (a.event_type === 'transfer_connected' || a.payload?.event_type === 'transfer_connected')
      );
      const hasHangupDetected = timelineActions.some((a) => a && a.event_type === 'hangup_detected');
      const hasFlowFailed = timelineActions.some(
        (a) => a && (a.event_type === 'flow.failed' || a.event_type === 'call.failed')
      );
      const wasAnswered = Boolean(
        data?.answered_at ||
        data?.call_answered_at ||
        ['answer', 'answered'].includes(rawCallStatus) ||
        ['answer', 'answered'].includes(rawStatus) ||
        dtmfSequence.length > 0
      );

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
        } else if (norm === 'hangup' || norm === 'no_input' || norm === 'no_answer') {
          callStatus = 'no_answer';
          customerResponse = norm;
          orderCallStatus = 'retry_scheduled';
        } else if (norm === 'busy') {
          callStatus = 'busy';
          customerResponse = 'busy';
          orderCallStatus = 'retry_scheduled';
        } else {
          callStatus = 'failed';
          customerResponse = norm || 'failed';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (rawCallStatus === 'no_answer' && !data?.answered_at && dtmfSequence.length === 0 && !hasTransferConnected) {
        // --- PATH B1: Main Engine call_status === 'no_answer' (inspect `status` for no_answer vs busy vs failed) ---
        if (rawStatus === 'busy' || cause === 'BUSY') {
          callStatus = 'busy';
          customerResponse = 'busy';
          orderCallStatus = 'retry_scheduled';
        } else if (rawStatus === 'failed' || rawStatus === 'canceled' || rawStatus === 'cancelled' || hasFlowFailed) {
          callStatus = 'failed';
          customerResponse = rawStatus === 'canceled' || rawStatus === 'cancelled' ? rawStatus : 'failed';
          orderCallStatus = 'retry_scheduled';
        } else {
          callStatus = 'no_answer';
          customerResponse = 'no_answer';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (rawCallStatus === 'busy') {
        callStatus = 'busy';
        customerResponse = 'busy';
        orderCallStatus = 'retry_scheduled';
      } else if (rawCallStatus === 'failed') {
        callStatus = 'failed';
        customerResponse = 'failed';
        orderCallStatus = 'retry_scheduled';
      } else if (dtmfSequence.length > 0) {
        // --- PATH B2: Ordered DTMF Sequence - Walk Flow Graph Dynamically ---
        const flowId = data.flow_id || order.resolved_flow_id || settings.default_flow_id || 101;
        const resolution = await flowService.resolveDtmfSequence(flowId, dtmfSequence, {
          timeline: data.timeline || null,
          token: settings?.dialyra_token || null,
          businessId
        });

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
        } else if (customerResponse === 'failed') {
          callStatus = 'failed';
          orderCallStatus = 'retry_scheduled';
        } else {
          // Answered, but job not completed (e.g., hangup, no_input, transfer_failed, unrecognized)
          callStatus = 'no_answer';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (hasTransferConnected) {
        callStatus = 'transferred';
        customerResponse = 'transferred';
        orderCallStatus = 'transferred';
        isTerminal = true;
      } else if (cause === 'BUSY') {
        callStatus = 'busy';
        customerResponse = 'busy';
        orderCallStatus = 'retry_scheduled';
      } else if (cause === 'NO_ANSWER') {
        callStatus = 'no_answer';
        customerResponse = 'no_answer';
        orderCallStatus = 'retry_scheduled';
      } else if (cause === 'TIMEOUT') {
        callStatus = 'failed';
        customerResponse = 'timeout';
        orderCallStatus = 'retry_scheduled';
      } else if (cause.includes('CONGESTION') || cause.includes('FAILED') || cause.includes('ERROR') || cause.includes('CHANUNAVAIL') || hasFlowFailed) {
        callStatus = 'failed';
        customerResponse = 'failed';
        orderCallStatus = 'retry_scheduled';
      } else if (wasAnswered && hasHangupDetected) {
        callStatus = 'no_answer';
        customerResponse = 'hangup';
        orderCallStatus = 'retry_scheduled';
      } else if (wasAnswered) {
        callStatus = 'no_answer';
        customerResponse = 'no_input';
        orderCallStatus = 'retry_scheduled';
      } else {
        callStatus = 'failed';
        customerResponse = cause ? cause.toLowerCase().slice(0, 50) : 'failed';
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
