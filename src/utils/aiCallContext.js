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

const NAME_PREFIX_RE = /^(md\.?|mohammad|mohammed|muhammad|mst\.?|mrs\.?|mr\.?|ms\.?|dr\.?|sk\.?|sheikh|haji)\s+/i;

function extractShortName(fullName = '') {
  let clean = String(fullName || '').trim().replace(/\s+/g, ' ');
  while (NAME_PREFIX_RE.test(clean)) {
    clean = clean.replace(NAME_PREFIX_RE, '').trim();
  }
  if (!clean) return 'Customer';
  return clean.split(' ')[0];
}

function parsePositiveAmount(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n.toFixed(2).replace(/\.00$/, '');
}

function formatRelativeOrderDate(rawDate, now = new Date()) {
  if (!rawDate) return null;
  const d = new Date(rawDate);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const orderDay = fmt.format(d);
  const today = fmt.format(now);
  if (orderDay === today) return 'Today';
  const yesterday = fmt.format(new Date(now.getTime() - 86400000));
  if (orderDay === yesterday) return 'Yesterday';
  return orderDay;
}

function extractItemAttr(metaData, pattern) {
  if (!Array.isArray(metaData)) return null;
  for (const m of metaData) {
    if (!m || typeof m !== 'object') continue;
    const key = String(m.display_key || m.key || '').trim();
    if (!pattern.test(key)) continue;
    const val = String(m.display_value ?? m.value ?? '').trim();
    if (val) return val;
  }
  return null;
}

function buildAiCallPayload(item = {}, orderItems = []) {
  const extOrderId = String(item.external_order_id || item.order_id || '').trim();
  let parsedOrderData = null;
  if (item.order_data) {
    try {
      parsedOrderData = typeof item.order_data === 'string' ? JSON.parse(item.order_data) : item.order_data;
    } catch (_) {
      parsedOrderData = null;
    }
  }

  const dtoItems = Array.isArray(parsedOrderData?.items) ? parsedOrderData.items : [];
  const sourceItems = Array.isArray(orderItems) && orderItems.length > 0 ? orderItems : dtoItems;

  const normalizedItems = sourceItems.map((it, idx) => {
    const qty = Number(it.quantity ?? it.qty) || 1;
    const priceRaw = it.unit_price ?? it.price ?? it.subtotal ?? '0';
    const priceNum = Number(priceRaw);
    const price = Number.isFinite(priceNum) ? priceNum.toFixed(2).replace(/\.00$/, '') : '0';
    const meta = Array.isArray(it.meta_data)
      ? it.meta_data
      : (Array.isArray(dtoItems[idx]?.meta_data) ? dtoItems[idx].meta_data : []);

    const out = {
      name: String(it.product_name || it.name || 'Item').trim(),
      qty,
      price
    };
    const size = it.size ? String(it.size).trim() : extractItemAttr(meta, /size/i);
    const color = it.color ? String(it.color).trim() : extractItemAttr(meta, /colou?r/i);
    if (size) out.size = size;
    if (color) out.color = color;
    return out;
  });

  const customerName = String(item.customer_name || 'Customer').trim();
  const context = {
    shop_name: String(item.domain || item.business_domain || 'our shop').trim(),
    customer_name: customerName,
    customer_phone: String(item.customer_phone || '').trim()
  };

  if (item.delivery_address && String(item.delivery_address).trim()) {
    context.delivery_address = String(item.delivery_address).trim();
  }
  if (normalizedItems.length > 0) {
    context.items = normalizedItems;
  }

  const totalNum = Number(item.order_total ?? 0);
  context.order_total = Number.isFinite(totalNum) ? totalNum.toFixed(2).replace(/\.00$/, '') : '0';
  context.currency = String(parsedOrderData?.currency || 'BDT').toUpperCase();
  context.payment_method = String(parsedOrderData?.payment_method || 'COD').toUpperCase();

  const orderNumber = String(parsedOrderData?.order?.order_number || extOrderId || '').trim();
  if (orderNumber) {
    context.order_number = orderNumber.startsWith('#') ? orderNumber : `#${orderNumber}`;
  }

  const deliveryCharge = parsePositiveAmount(parsedOrderData?.order?.shipping_amount);
  const discount = parsePositiveAmount(parsedOrderData?.order?.discount_amount);
  if (deliveryCharge) context.delivery_charge = deliveryCharge;
  if (discount) context.discount = discount;

  if (deliveryCharge || discount) {
    let subtotal = parsePositiveAmount(parsedOrderData?.order?.subtotal_amount);
    if (!subtotal && normalizedItems.length > 0) {
      const sum = normalizedItems.reduce((acc, it) => acc + (Number(it.qty) || 1) * (Number(it.price) || 0), 0);
      subtotal = parsePositiveAmount(sum);
    }
    if (subtotal) context.subtotal = subtotal;
  }

  const advancePaid = parsePositiveAmount(parsedOrderData?.advance_paid ?? parsedOrderData?.order?.advance_paid);
  if (advancePaid) context.advance_paid = advancePaid;

  const note = parsedOrderData?.order?.customer_note || parsedOrderData?.customer_note || null;
  if (note && String(note).trim()) context.customer_note = String(note).trim();

  const expectedDelivery = item.expected_delivery || parsedOrderData?.expected_delivery || null;
  if (expectedDelivery && String(expectedDelivery).trim()) {
    context.expected_delivery = String(expectedDelivery).trim();
  }

  const orderDate = formatRelativeOrderDate(parsedOrderData?.order?.created_at || item.created_at);
  if (orderDate) context.order_date = orderDate;

  const promptContext = {
    ...context,
    customer_short_name: extractShortName(customerName)
  };

  return {
    phone: item.customer_phone,
    instruction: buildLiveSystemPrompt(item.ai_call_instruction, promptContext),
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
  extractShortName,
  formatRelativeOrderDate,
  buildAiCallPayload,
  mapAiResultToOutcome
};
