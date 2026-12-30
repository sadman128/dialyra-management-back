'use strict';

/**
 * Call History Service
 * Formats call records, duration labels, and aggregates metrics.
 */

const callRepository = require('./repository');

function formatDuration(seconds) {
  const s = parseInt(seconds, 10) || 0;
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const remaining = s % 60;
  return `${mins}m ${remaining}s`;
}

class CallHistoryService {
  /**
   * List paginated call records for a business.
   * 
   * @param {number} businessId 
   * @param {Object} query 
   * @returns {Promise<Object>}
   */
  async listCalls(businessId, query = {}) {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));

    // Single consolidated query with window function COUNT(*) OVER()
    const { items, total } = await callRepository.listCalls(businessId, { ...query, page, limit });

    const formatted = items.map(c => ({
      id: c.id,
      business_id: c.business_id,
      order_id: c.order_id,
      external_order_id: c.external_order_id || 'N/A',
      customer_name: c.customer_name || 'Anonymous',
      customer_phone: c.customer_phone || 'N/A',
      call_session_id: c.call_session_id || `cs-${c.id}`,
      attempt_number: c.attempt_number,
      call_status: c.call_status,
      customer_response: c.customer_response,
      dtmf_key: c.dtmf_key,
      duration_seconds: c.duration_seconds,
      formatted_duration: formatDuration(c.duration_seconds),
      billsec: c.billsec,
      cost_amount: c.cost_amount,
      recording_url: null,
      recording_available: false,
      recording_status: 'coming_soon',
      recording_message: 'Audio recording is coming soon. The Dialyra voice engine does not currently store call audio recordings.',
      flow_id: c.resolved_flow_id,
      call_mode: c.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
      ai_summary: c.ai_summary || null,
      ai_requests: (() => {
        if (!c.ai_requests) return [];
        if (Array.isArray(c.ai_requests)) return c.ai_requests;
        try { const p = JSON.parse(c.ai_requests); return Array.isArray(p) ? p : []; } catch { return []; }
      })(),
      order_total: c.order_total ? `৳ ${Number(c.order_total).toLocaleString('en-US')}` : null,
      created_at: c.created_at ? new Date(c.created_at).toISOString() : null
    }));

    return {
      data: formatted,
      total,
      page,
      limit,
      total_pages: Math.ceil(total / limit) || 1
    };
  }

  /**
   * Get single call record details.
   * 
   * @param {number} businessId 
   * @param {number} id 
   * @returns {Promise<Object>}
   */
  async getCallDetails(businessId, id) {
    const call = await callRepository.getCallById(businessId, id);
    if (!call) {
      const err = new Error(`Call record #${id} not found.`);
      err.status = 404;
      throw err;
    }

    return {
      id: call.id,
      business_id: call.business_id,
      order_id: call.order_id,
      external_order_id: call.external_order_id || 'N/A',
      customer_name: call.customer_name || 'Anonymous',
      customer_phone: call.customer_phone || 'N/A',
      delivery_address: call.delivery_address || 'N/A',
      call_session_id: call.call_session_id || `cs-${call.id}`,
      attempt_number: call.attempt_number,
      call_status: call.call_status,
      customer_response: call.customer_response,
      dtmf_key: call.dtmf_key,
      duration_seconds: call.duration_seconds,
      formatted_duration: formatDuration(call.duration_seconds),
      billsec: call.billsec,
      cost_amount: call.cost_amount,
      recording_url: null,
      recording_available: false,
      recording_status: 'coming_soon',
      recording_message: 'Audio recording is coming soon. The Dialyra voice engine does not currently store call audio recordings.',
      flow_id: call.resolved_flow_id,
      call_mode: call.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
      ai_summary: call.ai_summary || null,
      ai_requests: (() => {
        if (!call.ai_requests) return [];
        if (Array.isArray(call.ai_requests)) return call.ai_requests;
        try { const p = JSON.parse(call.ai_requests); return Array.isArray(p) ? p : []; } catch { return []; }
      })(),
      order_total: call.order_total ? `৳ ${Number(call.order_total).toLocaleString('en-US')}` : null,
      items: call.items || [],
      created_at: call.created_at ? new Date(call.created_at).toISOString() : null
    };
  }

  /**
   * Get single call recording metadata.
   * Dialyra voice engine does not currently store call audio recordings.
   * 
   * @param {number} businessId 
   * @param {number} id 
   * @returns {Promise<Object>}
   */
  async getCallRecording(businessId, id) {
    const call = await callRepository.getCallById(businessId, id);
    if (!call) {
      const err = new Error(`Call record #${id} not found.`);
      err.status = 404;
      throw err;
    }

    return {
      success: true,
      call_id: id,
      available: false,
      status: 'coming_soon',
      message: 'Audio recording is coming soon. The Dialyra voice engine does not currently store call audio recordings.',
      recording_url: null
    };
  }

  /**
   * Get call stats.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object>}
   */
  async getCallStats(businessId) {
    return await callRepository.getStats(businessId);
  }

  /**
   * Find a call record by its telephony session ID (idempotency check).
   * 
   * @param {string} callSessionId 
   * @returns {Promise<Object|null>}
   */
  async getCallBySessionId(callSessionId) {
    return await callRepository.findBySessionId(callSessionId);
  }

  /**
   * Update an existing call_history record in place (live progress or richer final data).
   *
   * @param {number} id
   * @param {Object} callData
   * @returns {Promise<Object>}
   */
  async updateCall(id, callData) {
    await callRepository.updateCallRecord(id, callData);
    return {
      success: true,
      id,
      call_session_id: callData.callSessionId,
      customer_response: callData.customerResponse,
      call_status: callData.callStatus,
      updated: true
    };
  }

  /**
   * Record a finalized call session into call_history.
   * Encapsulates call history domain creation.
   * 
   * @param {Object} callData 
   * @returns {Promise<Object>}
   */
  async recordCall(callData) {
    try {
      const historyId = await callRepository.createCallRecord(callData);
      return {
        success: true,
        id: historyId,
        call_session_id: callData.callSessionId,
        customer_response: callData.customerResponse,
        call_status: callData.callStatus
      };
    } catch (err) {
      // Idempotency: if this call session was already recorded, return the existing record
      if (err.code === 'ER_DUP_ENTRY') {
        const existing = await callRepository.findBySessionId(callData.callSessionId);
        if (existing) {
          return {
            success: true,
            id: existing.id,
            call_session_id: existing.call_session_id,
            customer_response: existing.customer_response,
            call_status: existing.call_status,
            duplicate: true
          };
        }
      }
      throw err;
    }
  }
}

module.exports = new CallHistoryService();
