'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const callbackService = require('../../src/calls/callback/service');
const orderService = require('../../src/orders/service');
const callHistoryService = require('../../src/callHistory/service');
const flowService = require('../../src/flows/service');
const logService = require('../../src/log/service');
const db = require('../../src/config/database');

test.after(async () => {
  await logService.flush();
  await db.close();
});

async function runCase(payload) {
  const origGetBySession = callHistoryService.getCallBySessionId;
  const origFind = orderService.findOrder;
  const origSettings = orderService.getBusinessSettings;
  const origRecord = callHistoryService.recordCall;
  const origOutcome = orderService.handleCallOutcome;
  const origResolveDtmf = flowService.resolveDtmfSequence;

  let recorded = null;
  let handled = null;

  callHistoryService.getCallBySessionId = async () => null;
  orderService.findOrder = async () => ({
    id: 62,
    business_id: 7,
    external_order_id: '2139',
    call_status: 'calling',
    retry_count: 0,
    resolved_flow_id: 104
  });
  orderService.getBusinessSettings = async () => ({
    auto_retry: 1,
    retry_delay_mins: 5,
    max_retry: 2,
    default_flow_id: 104
  });
  callHistoryService.recordCall = async (entry) => {
    recorded = entry;
  };
  orderService.handleCallOutcome = async (_order, outcome) => {
    handled = outcome;
    return outcome;
  };
  flowService.resolveDtmfSequence = async (_flowId, seq) => {
    if (seq[0] === '1') return { outcome: 'confirmed', isTerminal: true };
    if (seq[0] === '2') return { outcome: 'cancelled', isTerminal: true };
    return { outcome: 'unrecognized', isTerminal: false };
  };

  try {
    await callbackService.handleCallback({
      call_session_id: `test_${Math.random()}`,
      order_id: '2139',
      business_id: 7,
      ...payload
    });
    return { recorded, handled };
  } finally {
    callHistoryService.getCallBySessionId = origGetBySession;
    orderService.findOrder = origFind;
    orderService.getBusinessSettings = origSettings;
    callHistoryService.recordCall = origRecord;
    orderService.handleCallOutcome = origOutcome;
    flowService.resolveDtmfSequence = origResolveDtmf;
  }
}

test('call_status=no_answer + status=no_answer -> no_answer / no_answer', async () => {
  const { recorded, handled } = await runCase({ call_status: 'no_answer', status: 'no_answer' });
  assert.equal(recorded.callStatus, 'no_answer');
  assert.equal(recorded.customerResponse, 'no_answer');
  assert.equal(handled.orderCallStatus, 'retry_scheduled');
});

test('call_status=no_answer + status=failed -> failed / failed', async () => {
  const { recorded, handled } = await runCase({ call_status: 'no_answer', status: 'failed' });
  assert.equal(recorded.callStatus, 'failed');
  assert.equal(recorded.customerResponse, 'failed');
  assert.equal(handled.orderCallStatus, 'retry_scheduled');
});

test('call_status=no_answer + status=busy -> busy / busy', async () => {
  const { recorded, handled } = await runCase({ call_status: 'no_answer', status: 'busy' });
  assert.equal(recorded.callStatus, 'busy');
  assert.equal(recorded.customerResponse, 'busy');
  assert.equal(handled.orderCallStatus, 'retry_scheduled');
});

test('call_status=answer + valid DTMF 1 -> completed / confirmed', async () => {
  const { recorded, handled } = await runCase({
    call_status: 'answer',
    status: 'completed',
    answered_at: '2026-12-17T00:25:40Z',
    template_values: { dtmf_sequence: ['1'] }
  });
  assert.equal(recorded.callStatus, 'completed');
  assert.equal(recorded.customerResponse, 'confirmed');
  assert.equal(handled.orderCallStatus, 'confirmed');
  assert.equal(handled.isTerminal, true);
});

test('call_status=answer + invalid DTMF 9 -> no_answer / unrecognized', async () => {
  const { recorded, handled } = await runCase({
    call_status: 'answer',
    status: 'completed',
    answered_at: '2026-12-17T00:25:40Z',
    template_values: { dtmf_sequence: ['9'] }
  });
  assert.equal(recorded.callStatus, 'no_answer');
  assert.equal(recorded.customerResponse, 'unrecognized');
  assert.equal(handled.orderCallStatus, 'retry_scheduled');
  assert.equal(handled.isTerminal, false);
});
