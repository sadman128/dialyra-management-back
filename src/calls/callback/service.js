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

const TERMINAL_STATUSES = new Set([
  'completed', 'ended', 'finished', 'failed', 'busy', 'no_answer', 'canceled', 'cancelled'
]);

const TERMINAL_ACTION_EVENTS = new Set([
  'hangup',
  'hangup_detected',
  'call.ended',
  'call.completed',
  'call.failed',
  'flow.completed',
  'flow.ended',
  'flow.failed',
  'transfer_connected',
  'transfer.connected',
  'transfer_completed',
  'transfer.completed'
]);

const INSTANT_TRANSFER_EVENTS = new Set([
  'transfer_connected',
  'transfer.connected',
  'transfer_completed',
  'transfer.completed'
]);

const TERMINAL_RESPONSES = new Set(['confirmed', 'cancelled', 'transferred']);
const PLACEHOLDER_RESPONSES = new Set(['none', 'in_progress', 'unrecognized', 'timeout_hangup', 'no_answer']);

class CallbackService {
  /**
   * Determine whether a Main Engine call payload represents a finished call.
   * NEVER trusts billing_cleared, OriginateResponse: Failure, transfer_failed, or transfer_timeout.
   *
   * @param {Object} data
   * @returns {{ finalized: boolean, reason: string, viaTimelineOnly: boolean, isTransferConnected: boolean }}
   */
  getCallFinalizationState(data = {}) {
    const rawStatus = String(data?.status || '').toLowerCase().trim();
    const actions = Array.isArray(data?.timeline?.actions) ? data.timeline.actions : [];
    let sawTerminalAction = null;
    let sawTransferConnected = false;
    let sawActiveFlowEvidence = Boolean(
      data?.answered_at ||
      data?.call_answered_at ||
      data?.template_values?.call_answered_at ||
      (Array.isArray(data?.timeline?.dtmf_events) && data.timeline.dtmf_events.length > 0)
    );

    for (const a of actions) {
      if (!a) continue;
      const t = String(a.event_type || a.payload?.event_type || '').toLowerCase().trim();
      const rt = String(a.payload?.runtime_action_type || '').toLowerCase().trim();
      if (INSTANT_TRANSFER_EVENTS.has(t)) {
        sawTransferConnected = true;
        sawTerminalAction = t;
      } else if (TERMINAL_ACTION_EVENTS.has(t)) {
        if (!sawTerminalAction) sawTerminalAction = t;
      } else if (rt === 'runtime_hangup_action') {
        if (!sawTerminalAction) sawTerminalAction = 'runtime_hangup_action';
      } else if (['flow.started', 'node.executed', 'node.entered', 'playback_completed', 'dtmf.wait_started', 'dtmf.received', 'dtmf.completed'].includes(t)) {
        sawActiveFlowEvidence = true;
      }
    }

    if (TERMINAL_STATUSES.has(rawStatus)) {
      // Main Engine can emit transient status:'no_answer' after OriginateResponse: Failure
      // while the IVR flow is actively running (#5676). Keep polling until a real end event arrives.
      if (rawStatus === 'no_answer' && sawActiveFlowEvidence && !sawTerminalAction && !data?.ended_at && !data?.call_ended_at && !data?.template_values?.call_ended_at) {
        return { finalized: false, reason: 'active_flow_despite_no_answer', viaTimelineOnly: false, isTransferConnected: false };
      }
      return { finalized: true, reason: `status:${rawStatus}`, viaTimelineOnly: false, isTransferConnected: false };
    }

    if (data?.ended_at || data?.call_ended_at || data?.template_values?.call_ended_at) {
      return { finalized: true, reason: 'ended_at', viaTimelineOnly: false, isTransferConnected: false };
    }

    if (sawTransferConnected) {
      return { finalized: true, reason: `action:${sawTerminalAction}`, viaTimelineOnly: true, isTransferConnected: true };
    }
    if (sawTerminalAction) {
      return { finalized: true, reason: `action:${sawTerminalAction}`, viaTimelineOnly: true, isTransferConnected: false };
    }

    return { finalized: false, reason: rawStatus ? `in_progress:${rawStatus}` : 'in_progress', viaTimelineOnly: false, isTransferConnected: false };
  }

  /**
   * Convenience boolean wrapper for getCallFinalizationState().
   * @param {Object} data
   * @returns {boolean}
   */
  isCallFinalized(data = {}) {
    return this.getCallFinalizationState(data).finalized;
  }

  /**
   * Extract ordered, deduplicated DTMF steps ({ digit, nodeId }) from Main Engine payload.
   * Within a single gather prompt window (dtmf.wait_started / node_id), repeated taps
   * are collapsed: prefers dtmf.completed, otherwise takes the first non-empty dtmf.received.
   *
   * @param {Object} data
   * @returns {Array<{ digit: string, nodeId: string | null }>}
   */
  extractDtmfSteps(data = {}) {
    const rawEvents = Array.isArray(data?.timeline?.dtmf_events)
      ? data.timeline.dtmf_events
      : (Array.isArray(data?.dtmf_events) ? data.dtmf_events : null);

    if (rawEvents && rawEvents.length > 0) {
      const windows = [];
      let currentWindow = null;

      for (const ev of rawEvents) {
        if (!ev || typeof ev !== 'object') continue;
        const evType = String(ev.event_type || '').toLowerCase();
        const nodeId = ev.node_id != null && String(ev.node_id).trim() !== '' ? String(ev.node_id).trim() : null;
        const digits = ev.digits !== undefined && ev.digits !== null ? String(ev.digits).trim() : '';

        if (evType === 'dtmf.wait_started') {
          currentWindow = { nodeId, completed: null, firstReceived: null };
          windows.push(currentWindow);
          continue;
        }

        if (!currentWindow || (nodeId && currentWindow.nodeId && nodeId !== currentWindow.nodeId)) {
          currentWindow = { nodeId, completed: null, firstReceived: null };
          windows.push(currentWindow);
        } else if (!currentWindow.nodeId && nodeId) {
          currentWindow.nodeId = nodeId;
        }

        if (evType === 'dtmf.completed' && digits) {
          if (!currentWindow.completed) currentWindow.completed = digits;
        } else if (digits && !currentWindow.firstReceived) {
          currentWindow.firstReceived = digits;
        }
      }

      const steps = windows
        .map((w) => {
          const digit = w.completed || w.firstReceived;
          return digit ? { digit, nodeId: w.nodeId } : null;
        })
        .filter(Boolean);
      if (steps.length > 0) return steps;
    }

    if (Array.isArray(data?.dtmf_history) && data.dtmf_history.length > 0) {
      const steps = [];
      let lastNodeKey = null;
      for (const entry of data.dtmf_history) {
        if (!entry || typeof entry !== 'object') continue;
        const val = entry.value !== undefined && entry.value !== null ? String(entry.value).trim() : '';
        if (!val) continue;
        const nodeId = entry.node_id != null && String(entry.node_id).trim() !== '' ? String(entry.node_id).trim() : null;
        const nodeMarker = nodeId ? `id:${nodeId}` : (entry.node_key ? `key:${entry.node_key}` : '');
        if (nodeMarker && nodeMarker === lastNodeKey) continue;
        lastNodeKey = nodeMarker || null;
        steps.push({ digit: val, nodeId });
      }
      if (steps.length > 0) return steps;
    }

    if (Array.isArray(data?.dtmf_sequence) && data.dtmf_sequence.length > 0) {
      const steps = data.dtmf_sequence
        .map((d) => String(d ?? '').trim())
        .filter(Boolean)
        .map((digit) => ({ digit, nodeId: null }));
      if (steps.length > 0) return steps;
    }

    const single = data.dtmf_value !== undefined ? data.dtmf_value : data.dtmf_key;
    if (single !== undefined && single !== null && String(single).trim() !== '') {
      return [{ digit: String(single).trim(), nodeId: null }];
    }

    return [];
  }

  /**
   * Extract ordered, deduplicated DTMF digits from Main Engine timeline/template_values.
   *
   * @param {Object} data
   * @returns {Array<string>}
   */
  extractDtmfSequence(data = {}) {
    return this.extractDtmfSteps(data).map((s) => s.digit);
  }

  /**
   * Merge an existing call_history row with an incoming candidate monotonically (never downgrade).
   *
   * @param {Object} existing
   * @param {Object} candidate
   * @returns {{ shouldUpdate: boolean, upgradedToTerminal: boolean, merged: Object }}
   */
  mergeCallRecordMonotonic(existing, candidate) {
    const existingResp = String(existing.customer_response || 'none').toLowerCase().trim();
    const candResp = String(candidate.customerResponse || 'none').toLowerCase().trim();
    const existingIsTerm = TERMINAL_RESPONSES.has(existingResp);
    const candIsTerm = TERMINAL_RESPONSES.has(candResp);

    const existingDtmf = existing.dtmf_key ? String(existing.dtmf_key).trim() : '';
    const candDtmf = candidate.dtmfKey ? String(candidate.dtmfKey).trim() : '';
    const existingLen = existingDtmf ? existingDtmf.split(',').filter(Boolean).length : 0;
    const candLen = candDtmf ? candDtmf.split(',').filter(Boolean).length : 0;

    const existingDur = Number(existing.duration_seconds) || 0;
    const candDur = Number(candidate.durationSeconds) || 0;
    const existingBill = Number(existing.billsec) || 0;
    const candBill = Number(candidate.billsec) || 0;

    const existingRec = existing.recording_url || null;
    const candRec = candidate.recordingUrl || null;

    let mergedResp = existingResp;
    let mergedDtmf = existingDtmf || null;
    let mergedCallStatus = existing.call_status || candidate.callStatus;
    let upgradedToTerminal = false;

    const acceptOutcome =
      (!existingIsTerm && candIsTerm) ||
      (!existingIsTerm && candLen > existingLen) ||
      (!existingIsTerm && candLen === existingLen && candResp !== existingResp && (
        PLACEHOLDER_RESPONSES.has(existingResp) ||
        (!PLACEHOLDER_RESPONSES.has(candResp) && existingResp === 'in_progress')
      ));

    if (acceptOutcome) {
      mergedResp = candResp;
      if (candLen >= existingLen && candDtmf) mergedDtmf = candDtmf;
      if (candidate.callStatus) mergedCallStatus = candidate.callStatus;
      if (!existingIsTerm && candIsTerm) upgradedToTerminal = true;
    } else if (!existingDtmf && candDtmf && !existingIsTerm) {
      mergedDtmf = candDtmf;
    } else if (existingIsTerm && candIsTerm && candLen > existingLen && candResp === existingResp) {
      mergedDtmf = candDtmf;
    }

    const mergedDur = Math.max(existingDur, candDur);
    const mergedBill = Math.max(existingBill, candBill);
    const mergedRec = existingRec || candRec;

    const shouldUpdate =
      mergedCallStatus !== existing.call_status ||
      mergedResp !== existingResp ||
      (mergedDtmf || null) !== (existingDtmf || null) ||
      mergedDur !== existingDur ||
      mergedBill !== existingBill ||
      (mergedRec || null) !== (existingRec || null);

    return {
      shouldUpdate,
      upgradedToTerminal,
      merged: {
        callSessionId: String(existing.call_session_id),
        callStatus: mergedCallStatus,
        customerResponse: mergedResp,
        dtmfKey: mergedDtmf,
        durationSeconds: mergedDur,
        billsec: mergedBill,
        recordingUrl: mergedRec
      }
    };
  }

  /**
   * Process incoming post-call or live-progress webhook/poll from Main Engine / Asterisk.
   *
   * - Upserts call_history on every update (monotonically — never downgrades richer data).
   * - Updates orders, call_queue, call_concurrency, and WooCommerce ONLY when the call
   *   is finalized (or when an existing non-terminal row is upgraded to confirmed/cancelled/transferred).
   *
   * @param {Object} payload
   * @param {Object} [opts]
   * @param {boolean} [opts.forceFinalize=false]
   * @returns {Promise<Object>}
   */
  async handleCallback(payload = {}, opts = {}) {
    const { forceFinalize = false } = opts || {};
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
      // 2. Check existing call_history record (supports live monotonic updates & terminal upgrades)
      const existing = await callHistoryService.getCallBySessionId(sessionKey);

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
      const orderIsAlreadyTerminal = ['confirmed', 'cancelled', 'transferred', 'dnc'].includes(order.call_status);

      // Guard against delayed/duplicate webhooks arriving with a DIFFERENT call_session_id for an already terminal order
      if (!existing && orderIsAlreadyTerminal) {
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

      // 5. Preserve original attempt_number on updates; increment only on new session rows
      const currentAttempts = existing
        ? (Number(existing.attempt_number) || (order.retry_count || 1))
        : ((order.retry_count || 0) + 1);

      // 6. Outcome Mapping:
      //    - call_history.call_status stores Main Engine's `call_status` verbatim (e.g. "answer", "no_answer")
      //    - customer_response holds the dynamically computed business outcome
      const rawExplicitResponse = (
        data.order_action ??
        data.customer_response ??
        data.outcome ??
        null
      );
      const explicitResponse = typeof rawExplicitResponse === 'string'
        ? (rawExplicitResponse.trim() || null)
        : null;

      let customerResponse = 'none';
      let orderCallStatus = 'confirmed';
      let isTerminal = false;

      const rawCallStatus = String(data?.call_status || '').toLowerCase().trim();
      const rawStatus = String(data?.status || '').toLowerCase().trim();
      const finState = this.getCallFinalizationState(data);
      const isFinalNow = Boolean(forceFinalize || finState.finalized);

      const dtmfSteps = this.extractDtmfSteps(data);
      const dtmfSequence = dtmfSteps.map((s) => s.digit);
      const dtmf = dtmfSequence.length > 0
        ? dtmfSequence.join(',').slice(0, 32)
        : ((dtmf_value !== undefined && dtmf_value !== null && String(dtmf_value).trim() !== '') ? String(dtmf_value).trim() : null);
      const cause = String(hangup_cause ?? '').toUpperCase();
      const timelineActions = Array.isArray(data?.timeline?.actions) ? data.timeline.actions : [];
      const hasTransferConnected = finState.isTransferConnected || timelineActions.some((a) => {
        if (!a) return false;
        const t = String(a.event_type || a.payload?.event_type || '').toLowerCase().trim();
        return INSTANT_TRANSFER_EVENTS.has(t);
      });
      const hasHangupDetected = timelineActions.some((a) => {
        if (!a) return false;
        const t = String(a.event_type || a.payload?.event_type || '').toLowerCase().trim();
        return t === 'hangup_detected' || t === 'hangup';
      });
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

      // Keep Main Engine's call_status verbatim whenever present
      let callStatus = rawCallStatus || (hasTransferConnected ? 'transferred' : (wasAnswered ? 'answer' : (rawStatus || 'failed')));

      if (explicitResponse) {
        // --- PATH A: Direct Semantic Response from Main Engine ---
        const norm = String(explicitResponse).toLowerCase().trim();
        if (norm === 'confirmed' || norm === 'confirm' || norm === 'accept' || norm === 'accepted') {
          customerResponse = 'confirmed';
          orderCallStatus = 'confirmed';
          isTerminal = true;
        } else if (norm === 'cancelled' || norm === 'cancel' || norm === 'reject' || norm === 'rejected') {
          customerResponse = 'cancelled';
          orderCallStatus = 'cancelled';
          isTerminal = true;
        } else if (norm === 'transferred' || norm === 'transfer') {
          customerResponse = 'transferred';
          orderCallStatus = 'transferred';
          isTerminal = true;
        } else if (norm === 'hangup' || norm === 'no_input' || norm === 'no_answer') {
          customerResponse = norm;
          orderCallStatus = 'retry_scheduled';
        } else if (norm === 'busy') {
          customerResponse = 'busy';
          orderCallStatus = 'retry_scheduled';
        } else {
          customerResponse = norm || 'failed';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (rawCallStatus === 'no_answer' && !data?.answered_at && dtmfSequence.length === 0 && !hasTransferConnected) {
        // --- PATH B1: Main Engine call_status === 'no_answer' (inspect `status` for no_answer vs busy vs failed) ---
        if (rawStatus === 'busy' || cause === 'BUSY') {
          customerResponse = 'busy';
          orderCallStatus = 'retry_scheduled';
        } else if (rawStatus === 'failed' || rawStatus === 'canceled' || rawStatus === 'cancelled' || hasFlowFailed) {
          customerResponse = rawStatus === 'canceled' || rawStatus === 'cancelled' ? rawStatus : 'failed';
          orderCallStatus = 'retry_scheduled';
        } else {
          customerResponse = 'no_answer';
          orderCallStatus = 'retry_scheduled';
        }
      } else if (rawCallStatus === 'busy') {
        customerResponse = 'busy';
        orderCallStatus = 'retry_scheduled';
      } else if (rawCallStatus === 'failed') {
        customerResponse = 'failed';
        orderCallStatus = 'retry_scheduled';
      } else if (dtmfSequence.length > 0) {
        // --- PATH B2: Ordered DTMF Sequence anchored to played node_ids ---
        const flowId = data.flow_id || order.resolved_flow_id || settings.default_flow_id || 101;
        const resolution = await flowService.resolveDtmfSequence(flowId, dtmfSteps, {
          timeline: data.timeline || null,
          token: settings?.dialyra_token || null,
          businessId
        });

        customerResponse = resolution.outcome;
        isTerminal = Boolean(resolution.isTerminal);

        if (customerResponse === 'confirmed') {
          orderCallStatus = 'confirmed';
        } else if (customerResponse === 'cancelled') {
          orderCallStatus = 'cancelled';
        } else if (customerResponse === 'transferred') {
          orderCallStatus = 'transferred';
        } else {
          orderCallStatus = 'retry_scheduled';
        }
      } else if (hasTransferConnected) {
        customerResponse = 'transferred';
        orderCallStatus = 'transferred';
        isTerminal = true;
      } else if (cause === 'BUSY') {
        customerResponse = 'busy';
        orderCallStatus = 'retry_scheduled';
      } else if (cause === 'NO_ANSWER') {
        customerResponse = 'no_answer';
        orderCallStatus = 'retry_scheduled';
      } else if (cause === 'TIMEOUT') {
        customerResponse = 'timeout';
        orderCallStatus = 'retry_scheduled';
      } else if (cause.includes('CONGESTION') || cause.includes('FAILED') || cause.includes('ERROR') || cause.includes('CHANUNAVAIL') || hasFlowFailed) {
        customerResponse = 'failed';
        orderCallStatus = 'retry_scheduled';
      } else if (wasAnswered && hasHangupDetected) {
        customerResponse = 'hangup';
        orderCallStatus = 'retry_scheduled';
      } else if (wasAnswered && !isFinalNow) {
        customerResponse = 'in_progress';
        orderCallStatus = 'retry_scheduled';
      } else if (wasAnswered) {
        customerResponse = forceFinalize ? 'timeout_hangup' : 'no_input';
        orderCallStatus = 'retry_scheduled';
      } else {
        customerResponse = cause ? cause.toLowerCase().slice(0, 50) : (forceFinalize ? 'timeout_hangup' : 'failed');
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
      const finalBillsec = Math.max(0, parseInt(billsec, 10) || 0);

      const candidateRecord = {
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
      };

      // 8. Live Upsert into call_history (monotonic — never downgrades existing data)
      let upgradedToTerminal = false;
      let effectiveResponse = customerResponse;
      let effectiveOrderStatus = orderCallStatus;
      let effectiveIsTerminal = isTerminal;
      let effectiveDtmf = dtmf;
      let effectiveDuration = duration;
      let effectiveBillsec = finalBillsec;
      let effectiveRecording = recording_url || null;

      if (!existing) {
        try {
          await callHistoryService.recordCall(candidateRecord);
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
      } else {
        const merge = this.mergeCallRecordMonotonic(existing, candidateRecord);
        upgradedToTerminal = merge.upgradedToTerminal;
        effectiveResponse = merge.merged.customerResponse;
        effectiveDtmf = merge.merged.dtmfKey;
        effectiveDuration = merge.merged.durationSeconds;
        effectiveBillsec = merge.merged.billsec;
        effectiveRecording = merge.merged.recordingUrl;

        if (TERMINAL_RESPONSES.has(effectiveResponse)) {
          effectiveOrderStatus = effectiveResponse;
          effectiveIsTerminal = true;
        }

        if (merge.shouldUpdate) {
          await callHistoryService.updateCall(existing.id, merge.merged);
        }
      }

      // 9. Defer order/queue/concurrency/WooCommerce updates until the call is actually finalized
      if (!isFinalNow && !upgradedToTerminal) {
        return {
          success: true,
          deferred: true,
          updated_history: true,
          reason: finState.reason,
          call_session_id: sessionKey,
          call_status: callStatus,
          customer_response: effectiveResponse,
          dtmf_key: effectiveDtmf
        };
      }

      // If this call session already existed AND the order is no longer 'calling'/'queued'/'pending',
      // only promote the order when upgrading to a terminal outcome (confirmed/cancelled/transferred).
      const orderIsStillActive = ['calling', 'queued', 'pending'].includes(order.call_status);
      if (existing && !orderIsStillActive && (!upgradedToTerminal || orderIsAlreadyTerminal)) {
        return {
          success: true,
          duplicate: true,
          updated_history: true,
          call_session_id: sessionKey,
          order_id: order.id,
          order_call_status: order.call_status,
          customer_response: effectiveResponse,
          dtmf_key: effectiveDtmf
        };
      }

      // 10. Delegate Order State Transition & Queue Management to OrderService
      const orderResult = await orderService.handleCallOutcome(order, {
        customerResponse: effectiveResponse,
        orderCallStatus: effectiveOrderStatus,
        isTerminal: effectiveIsTerminal,
        settings,
        attemptNumber: currentAttempts,
        dtmfKey: effectiveDtmf,
        durationSeconds: effectiveDuration,
        billsec: effectiveBillsec,
        recordingUrl: effectiveRecording,
        callSessionId: sessionKey
      });

      return {
        success: true,
        call_session_id: sessionKey,
        call_status: callStatus,
        customer_response: effectiveResponse,
        dtmf_key: effectiveDtmf,
        ...(upgradedToTerminal ? { upgraded: true } : {}),
        ...orderResult
      };
    } finally {
      activeCallbacks.delete(sessionKey);
    }
  }
}

module.exports = new CallbackService();
