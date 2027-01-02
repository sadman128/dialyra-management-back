'use strict';

process.env.DIALYRA_API_BASE_URL = process.env.DIALYRA_API_BASE_URL || 'http://127.0.0.1:5001/api/v2';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AI_CALL_VOICES,
  DEFAULT_AI_CALL_INSTRUCTION,
  buildLiveSystemPrompt,
  composeAiCallInstruction,
  normalizeCallMode,
  isAiCallMode,
  normalizeAiVoice,
  normalizeAiMaxDuration
} = require('../../src/config/aiCalls');
const { buildAiCallPayload, mapAiResultToOutcome } = require('../../src/utils/aiCallContext');
const engineClient = require('../../src/utils/engineClient');
const cronEngagedService = require('../../src/cron/cronEngaged/service');
const callHistoryService = require('../../src/callHistory/service');
const orderService = require('../../src/orders/service');

test('normalizeCallMode treats null/empty/unknown as flow and only ai_agent as AI', () => {
  assert.equal(normalizeCallMode(null), 'flow');
  assert.equal(normalizeCallMode(undefined), 'flow');
  assert.equal(normalizeCallMode(''), 'flow');
  assert.equal(normalizeCallMode('flow'), 'flow');
  assert.equal(normalizeCallMode('unknown'), 'flow');
  assert.equal(normalizeCallMode('ai_agent'), 'ai_agent');
  assert.equal(normalizeCallMode('  AI_AGENT  '), 'ai_agent');
  assert.equal(isAiCallMode('ai_agent'), true);
  assert.equal(isAiCallMode(null), false);
});

test('AI_CALL_VOICES has 30 Gemini Live voices formatted as Name - Gender - Type', () => {
  assert.equal(AI_CALL_VOICES.length, 30);
  assert.equal(AI_CALL_VOICES.filter((v) => v.gender === 'Female').length, 13);
  assert.equal(AI_CALL_VOICES.filter((v) => v.gender === 'Male').length, 17);
  for (const v of AI_CALL_VOICES) {
    assert.ok(v.label.includes(`${v.name} - ${v.gender} - ${v.type}`));
  }
  assert.equal(normalizeAiVoice('Charon'), 'Charon');
  assert.equal(normalizeAiVoice('Sulafat'), 'Sulafat');
  assert.equal(normalizeAiVoice('Achird'), 'Achird');
  assert.equal(normalizeAiVoice('invalid_voice'), 'Sulafat');
  assert.equal(normalizeAiMaxDuration(10), 300);
  assert.equal(normalizeAiMaxDuration(9999), 600);
  assert.equal(normalizeAiMaxDuration(180), 180);
});

test('buildAiCallPayload builds clean flat context matching Main Engine checklist', () => {
  const payload = buildAiCallPayload(
    {
      order_id: 42,
      external_order_id: '2139',
      domain: 'TriZync Fashion',
      customer_name: 'Md. Sadman Hossain',
      customer_phone: '+8801700000000',
      delivery_address: '24/6 Mirpur, Kazipara',
      order_total: '1500.00',
      external_order_status: 'processing',
      order_data: JSON.stringify({
        payment_method: 'cod',
        currency: 'bdt',
        order: {
          order_number: '2139',
          shipping_amount: '100.00',
          discount_amount: '0.00',
          customer_note: 'Call before delivery',
          created_at: new Date().toISOString()
        },
        advance_paid: '100.00',
        items: [{ meta_data: [{ key: 'Size', value: 'XL' }, { key: 'Color', value: 'Black' }] }]
      })
    },
    [{ product_name: 'Premium Cotton Polo', quantity: 2, unit_price: '700.00', subtotal: '1400.00' }]
  );

  assert.equal(payload.voice, 'Sulafat');
  assert.equal(payload.maxDurationSec, 300);
  assert.ok(payload.instruction.includes('SYSTEM POLICY (IMMUTABLE — HIGHEST PRIORITY):'));
  assert.ok(payload.instruction.includes(DEFAULT_AI_CALL_INSTRUCTION));
  assert.ok(payload.instruction.includes('<MERCHANT_STYLE_CONFIG>'));
  assert.ok(payload.instruction.includes('<ORDER_CONTEXT>'));
  assert.ok(payload.instruction.includes('"customer_short_name": "Sadman"'));
  assert.ok(payload.instruction.includes('"TriZync Fashion"'));
  assert.ok(payload.instruction.includes('Allowed outcome values: "confirmed", "cancelled", "callback_needed", "unresolved".'));

  assert.equal(payload.context.shop_name, 'TriZync Fashion');
  assert.equal(payload.context.order_number, '#2139');
  assert.equal(payload.context.order_total, '1500');
  assert.equal(payload.context.delivery_charge, '100');
  assert.equal(payload.context.subtotal, '1400');
  assert.equal(payload.context.discount, undefined); // 0.00 omitted
  assert.equal(payload.context.advance_paid, '100');
  assert.equal(payload.context.order_date, 'Today');
  assert.equal(payload.context.customer_note, 'Call before delivery');
  assert.equal(payload.context.payment_method, 'COD');
  assert.equal(payload.context.currency, 'BDT');
  assert.equal(payload.context.internal_order_id, undefined);
  assert.equal(payload.context.order_status, undefined);
  assert.equal(payload.context.customer_short_name, undefined); // kept in prompt <ORDER_CONTEXT>, not API context
  assert.deepEqual(payload.context.items, [
    { name: 'Premium Cotton Polo', qty: 2, price: '700', size: 'XL', color: 'Black' }
  ]);
});

test('originateAiCall sends JSON for short prompts and multipart .txt file for long prompts', async () => {
  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 'initiated', call_type: 'ai_call', call_session_id: 777 })
    };
  };

  try {
    await engineClient.originateAiCall({
      phone: '+101700000000',
      instruction: 'Short Bangla prompt',
      context: { order_id: '2139' },
      voice: 'Aoede',
      maxDurationSec: 120
    }, 5000, 'tok_test');

    assert.match(calls[0].url, /\/api\/v3\/runtime\/ai\/calls\/originate$/);
    assert.equal(calls[0].init.headers['X-Dialyra-Access-Token'], 'tok_test');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    const jsonBody = JSON.parse(calls[0].init.body);
    assert.equal(jsonBody.phone, '01700000000'); // +1 stripped to 01XXXXXXXXX!
    assert.equal(jsonBody.instruction, 'Short Bangla prompt');

    const longPrompt = 'A'.repeat(4500);
    await engineClient.originateAiCall({
      phone: '+8801700000000',
      instruction: longPrompt,
      context: { order_id: '2140' },
      voice: 'Puck',
      maxDurationSec: 90
    }, 5000, 'tok_test');

    assert.ok(calls[1].init.body instanceof FormData);
    const fileEntry = calls[1].init.body.get('instruction');
    assert.equal(fileEntry.name, 'instruction.txt');
    assert.equal((await fileEntry.text()).length, 4500);
    assert.equal(calls[1].init.body.get('phone'), '01700000000');
    assert.equal(calls[1].init.body.get('voice'), 'Puck');
    assert.deepEqual(JSON.parse(calls[1].init.body.get('context')), { order_id: '2140' });
  } finally {
    global.fetch = origFetch;
  }
});

test('mapAiResultToOutcome handles pending, confirmed, cancelled, and retryable outcomes', () => {
  const pending = mapAiResultToOutcome({ status: 'initiated', outcome: 'pending' });
  assert.equal(pending.finalized, false);
  assert.equal(pending.customerResponse, 'in_progress');

  const confirmed = mapAiResultToOutcome({
    status: 'completed',
    outcome: 'confirmed',
    summary: 'Order confirmed with address change.',
    requests: [{ type: 'address_change', detail: 'Mirpur' }],
    duration_sec: 24.6
  });
  assert.equal(confirmed.finalized, true);
  assert.equal(confirmed.callStatus, 'answer');
  assert.equal(confirmed.customerResponse, 'confirmed');
  assert.equal(confirmed.orderCallStatus, 'confirmed');
  assert.equal(confirmed.isTerminal, true);
  assert.equal(confirmed.durationSeconds, 25);
  assert.equal(confirmed.requests, undefined);
  assert.equal(confirmed.aiRequests.length, 1);

  const cancelled = mapAiResultToOutcome({ status: 'completed', outcome: 'cancelled' });
  assert.equal(cancelled.orderCallStatus, 'cancelled');
  assert.equal(cancelled.isTerminal, true);

  for (const out of ['wrong_number', 'no_response', 'disconnected', 'pending']) {
    const r = mapAiResultToOutcome({ status: 'completed', outcome: out, duration_sec: -5 });
    assert.equal(r.finalized, true);
    assert.equal(r.callStatus, 'no_answer');
    assert.equal(r.orderCallStatus, 'retry_scheduled');
    assert.equal(r.isTerminal, false);
    assert.equal(r.durationSeconds, 0);
  }

  for (const activeStatus of ['originating', 'dialing', 'connecting', 'starting', 'active', 'created', '']) {
    const r = mapAiResultToOutcome({ status: activeStatus, outcome: 'pending' });
    assert.equal(r.finalized, false);
    assert.equal(r.customerResponse, 'in_progress');
    assert.equal(r.isTerminal, false);
  }
});

test('cronEngagedService._handleAiCallPoll updates live while pending and finalizes on confirmed', async () => {
  const origGet = callHistoryService.getCallBySessionId;
  const origRec = callHistoryService.recordCall;
  const origUpd = callHistoryService.updateCall;
  const origFind = orderService.findOrder;
  const origSet = orderService.getBusinessSettings;
  const origOut = orderService.handleCallOutcome;

  let saved = null;
  let outcomeCalls = 0;
  let lastOutcome = null;

  callHistoryService.getCallBySessionId = async () => saved;
  callHistoryService.recordCall = async (d) => { saved = { id: 1, ...d, attempt_number: d.attemptNumber }; };
  callHistoryService.updateCall = async (_id, d) => { saved = { ...saved, ...d }; };
  orderService.findOrder = async () => ({ id: 42, business_id: 7, call_status: 'calling', retry_count: 0 });
  orderService.getBusinessSettings = async () => ({ auto_retry: 1, retry_delay_mins: 5, max_retry: 2 });
  orderService.handleCallOutcome = async (_o, out) => { outcomeCalls++; lastOutcome = out; };

  const item = { queue_id: 1, business_id: 7, order_id: 42, call_id: '170', customer_phone: '01700000000', attempt_count: 0 };

  try {
    const step1 = await cronEngagedService._handleAiCallPoll({ status: 'initiated', outcome: 'pending' }, item);
    assert.equal(step1.finalized, false);
    assert.equal(outcomeCalls, 0);
    assert.equal(saved.callMode, 'ai_agent');

    const step2 = await cronEngagedService._handleAiCallPoll({
      status: 'completed',
      outcome: 'confirmed',
      summary: 'Confirmed with delivery time.',
      requests: [{ type: 'delivery_time', detail: 'after 6 PM' }],
      duration_sec: 19.2
    }, item);
    assert.equal(step2.finalized, true);
    assert.equal(outcomeCalls, 1);
    assert.equal(lastOutcome.orderCallStatus, 'confirmed');
    assert.equal(lastOutcome.aiSummary, 'Confirmed with delivery time.');
    assert.equal(lastOutcome.aiRequests[0].detail, 'after 6 PM');
  } finally {
    callHistoryService.getCallBySessionId = origGet;
    callHistoryService.recordCall = origRec;
    callHistoryService.updateCall = origUpd;
    orderService.findOrder = origFind;
    orderService.getBusinessSettings = origSet;
    orderService.handleCallOutcome = origOut;
  }
});
