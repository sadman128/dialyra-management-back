'use strict';

/**
 * Shared helper for building rich, order-only AI Agent call origination payloads.
 * Reused by cronQueued and cronRetry to guarantee consistent context across attempts.
 */

const {
  buildLiveSystemPrompt,
  normalizeAiVoice,
  normalizeAiMaxDuration
} = require('../config/aiCalls');

function buildOrderSummary(items = [], fallback = '') {
  if (!Array.isArray(items) || items.length === 0) return fallback || 'your order';
  return items
    .map((it) => `${Number(it.quantity) || 1}x ${String(it.product_name || it.name || 'Item').trim()}`)
    .join(', ');
}

function buildAiCallPayload(item = {}, orderItems = []) {
  const extOrderId = String(item.external_order_id || item.order_id);
  let parsedOrderData = null;
  if (item.order_data) {
    try {
      parsedOrderData = typeof item.order_data === 'string' ? JSON.parse(item.order_data) : item.order_data;
    } catch (_) {
      parsedOrderData = null;
    }
  }

  const normalizedItems = Array.isArray(orderItems)
    ? orderItems.map((it) => ({
        name: String(it.product_name || it.name || 'Item').trim(),
        quantity: Number(it.quantity) || 1,
        unit_price: String(it.unit_price ?? '0'),
        subtotal: String(it.subtotal ?? '0')
      }))
    : [];

  const context = {
    shop_name: String(item.domain || item.business_domain || 'our shop').trim(),
    order_id: extOrderId,
    internal_order_id: String(item.order_id),
    customer_name: String(item.customer_name || 'Customer').trim(),
    customer_phone: String(item.customer_phone || '').trim(),
    order_total: String(item.order_total || '0'),
    currency: String(parsedOrderData?.currency || 'BDT').toUpperCase(),
    payment_method: String(parsedOrderData?.payment_method || 'COD').toUpperCase(),
    order_summary: buildOrderSummary(normalizedItems, parsedOrderData?.order_summary || '')
  };

  if (item.delivery_address) context.delivery_address = String(item.delivery_address).trim();
  if (item.external_order_status) context.order_status = String(item.external_order_status).trim();
  const note = parsedOrderData?.order?.customer_note || parsedOrderData?.customer_note || null;
  if (note) context.customer_note = String(note).trim();
  if (normalizedItems.length > 0) context.items = normalizedItems;

  return {
    phone: item.customer_phone,
    instruction: buildLiveSystemPrompt(item.ai_call_instruction, context),
    voice: normalizeAiVoice(item.ai_call_voice),
    maxDurationSec: normalizeAiMaxDuration(item.ai_call_max_duration_sec),
    context
  };
}

const TERMINAL_AI_STATUSES = new Set([
  'completed',
  'ended',
  'finished',
  'failed',
  'busy',
  'no_answer',
  'canceled',
  'cancelled'
]);

/**
 * Map a Main Engine v3 AI call result (`/api/v3/runtime/ai/calls/:id/result`)
 * into normalized Dialyra callback fields.
 */
function mapAiResultToOutcome(aiResult = {}) {
  const rawStatus = String(aiResult.status || '').toLowerCase().trim();
  const rawOutcome = String(aiResult.outcome || '').toLowerCase().trim();
  const finalized = TERMINAL_AI_STATUSES.has(rawStatus)
    || rawOutcome === 'confirmed'
    || rawOutcome === 'cancelled'
    || rawOutcome === 'canceled';

  let customerResponse = 'no_answer';
  let orderCallStatus = 'retry_scheduled';
  let isTerminal = false;
  let callStatus = rawStatus || 'no_answer';

  if (rawOutcome === 'confirmed') {
    customerResponse = 'confirmed';
    orderCallStatus = 'confirmed';
    isTerminal = true;
    callStatus = 'answer';
  } else if (rawOutcome === 'cancelled' || rawOutcome === 'canceled') {
    customerResponse = 'cancelled';
    orderCallStatus = 'cancelled';
    isTerminal = true;
    callStatus = 'answer';
  } else if (!finalized) {
    customerResponse = 'in_progress';
    callStatus = rawStatus === 'answered' ? 'answer' : (rawStatus || 'initiated');
  } else {
    // Non-confirmed/non-cancelled finished AI outcomes: wrong_number, no_response, disconnected, pending
    customerResponse = rawOutcome && rawOutcome !== 'pending' ? rawOutcome : 'no_answer';
    orderCallStatus = 'retry_scheduled';
    callStatus = 'no_answer';
  }

  const dur = Number(aiResult.duration_sec);
  const durationSeconds = Number.isFinite(dur) && dur >= 0 ? Math.round(dur) : 0;
  const aiSummary = aiResult.summary ? String(aiResult.summary).trim() : null;
  const aiRequests = Array.isArray(aiResult.requests) ? aiResult.requests : [];

  return {
    finalized,
    callStatus,
    customerResponse,
    orderCallStatus,
    isTerminal,
    durationSeconds,
    billsec: durationSeconds,
    aiSummary,
    aiRequests
  };
}

module.exports = {
  buildOrderSummary,
  buildAiCallPayload,
  mapAiResultToOutcome
};
