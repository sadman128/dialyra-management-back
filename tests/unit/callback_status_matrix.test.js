'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const callbackService = require('../../src/calls/callback/service');
const orderService = require('../../src/orders/service');
const callHistoryService = require('../../src/callHistory/service');
const flowService = require('../../src/flows/service');
const cronEngagedService = require('../../src/cron/cronEngaged/service');
const cronEngagedRepo = require('../../src/cron/cronEngaged/repository');
const logService = require('../../src/log/service');
const db = require('../../src/config/database');

test.after(async () => {
  await logService.flush();
  await db.close();
});

function makeMockFlow104() {
  return {
    id: 104,
    start_node_id: 740,
    nodes: [
      { id: 740, node_key: 'menu_main_menu_message', node_type: 'play_audio', config: {} },
      { id: 741, node_key: 'menu_main_menu_gather', node_type: 'gather_input', config: {} },
      { id: 744, node_key: 'confirm_var', node_type: 'set_variable', config: { key: 'order_action', value: 'confirmed' } },
      { id: 745, node_key: 'confirm_audio', node_type: 'play_audio', config: {} },
      { id: 746, node_key: 'cancel_var', node_type: 'set_variable', config: { key: 'order_action', value: 'cancelled' } },
      { id: 749, node_key: 'transfer_agent', node_type: 'transfer_call', config: {} },
      { id: 750, node_key: 'transfer_fallback', node_type: 'play_audio', config: {} },
      { id: 752, node_key: 'end_hangup', node_type: 'hangup', config: {} },
      // Secondary gather node where '1' means CANCELLED (proves no hardcoded '1' == confirmed!)
      { id: 760, node_key: 'alt_menu_gather', node_type: 'gather_input', config: {} }
    ],
    edges: [
      { source_node_id: 740, target_node_id: 741, condition_type: 'always', priority: 1 },
      { source_node_id: 741, target_node_id: 744, condition_type: 'dtmf', condition_value: '1', priority: 1 },
      { source_node_id: 741, target_node_id: 746, condition_type: 'dtmf', condition_value: '2', priority: 2 },
      { source_node_id: 741, target_node_id: 749, condition_type: 'dtmf', condition_value: '3', priority: 3 },
      { source_node_id: 744, target_node_id: 745, condition_type: 'always', priority: 1 },
      { source_node_id: 745, target_node_id: 752, condition_type: 'always', priority: 1 },
      { source_node_id: 746, target_node_id: 752, condition_type: 'always', priority: 1 },
      { source_node_id: 749, target_node_id: 750, condition_type: 'transfer_failed', priority: 1 },
      { source_node_id: 750, target_node_id: 740, condition_type: 'always', priority: 1 },
      { source_node_id: 760, target_node_id: 746, condition_type: 'dtmf', condition_value: '1', priority: 1 }
    ]
  };
}

function createHarness(initialOrder = {}, opts = {}) {
  const origGetBySession = callHistoryService.getCallBySessionId;
  const origFind = orderService.findOrder;
  const origSettings = orderService.getBusinessSettings;
  const origRecord = callHistoryService.recordCall;
  const origUpdate = callHistoryService.updateCall;
  const origOutcome = orderService.handleCallOutcome;
  const origGetFlow = flowService.getFlow;

  const store = {
    historyBySession: new Map(),
    order: {
      id: 94,
      business_id: 7,
      external_order_id: '2175',
      call_status: 'calling',
      retry_count: 0,
      resolved_flow_id: 104,
      ...initialOrder
    },
    recordedCount: 0,
    updatedCount: 0,
    outcomeCalls: []
  };

  callHistoryService.getCallBySessionId = async (sid) => store.historyBySession.get(String(sid)) || null;
  orderService.findOrder = async () => ({ ...store.order });
  orderService.getBusinessSettings = async () => ({
    auto_retry: 1,
    retry_delay_mins: 5,
    max_retry: 2,
    default_flow_id: 104
  });
  callHistoryService.recordCall = async (entry) => {
    store.recordedCount++;
    const row = {
      id: store.recordedCount,
      business_id: entry.businessId,
      order_id: entry.orderId,
      call_session_id: String(entry.callSessionId),
      attempt_number: entry.attemptNumber,
      call_status: entry.callStatus,
      customer_response: entry.customerResponse,
      dtmf_key: entry.dtmfKey || null,
      duration_seconds: entry.durationSeconds || 0,
      billsec: entry.billsec || 0,
      recording_url: entry.recordingUrl || null
    };
    store.historyBySession.set(row.call_session_id, row);
    return { success: true, id: row.id };
  };
  callHistoryService.updateCall = async (id, entry) => {
    store.updatedCount++;
    const existing = [...store.historyBySession.values()].find((r) => r.id === id);
    if (existing) {
      existing.call_status = entry.callStatus;
      existing.customer_response = entry.customerResponse;
      existing.dtmf_key = entry.dtmfKey || null;
      existing.duration_seconds = entry.durationSeconds || 0;
      existing.billsec = entry.billsec || 0;
      existing.recording_url = entry.recordingUrl || null;
    }
    return { success: true, id };
  };
  orderService.handleCallOutcome = async (_order, outcome) => {
    store.outcomeCalls.push(outcome);
    if (outcome.isTerminal) {
      store.order.call_status = outcome.orderCallStatus;
    } else {
      store.order.call_status = 'retry_scheduled';
    }
    return outcome;
  };
  flowService.getFlow = async () => (opts.flow !== undefined ? opts.flow : makeMockFlow104());

  return {
    store,
    restore() {
      callHistoryService.getCallBySessionId = origGetBySession;
      orderService.findOrder = origFind;
      orderService.getBusinessSettings = origSettings;
      callHistoryService.recordCall = origRecord;
      callHistoryService.updateCall = origUpdate;
      orderService.handleCallOutcome = origOutcome;
      flowService.getFlow = origGetFlow;
    }
  };
}

test('#5462: call_status=no_answer + status=failed -> raw no_answer / failed', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: '5462',
      order_id: '2139',
      business_id: 7,
      call_status: 'no_answer',
      status: 'failed'
    });
    const row = h.store.historyBySession.get('5462');
    assert.equal(row.call_status, 'no_answer');
    assert.equal(row.customer_response, 'failed');
    assert.equal(h.store.outcomeCalls.length, 1);
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'retry_scheduled');
  } finally {
    h.restore();
  }
});

test('call_status=no_answer + status=no_answer -> raw no_answer / no_answer', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: 'na_1',
      order_id: '2139',
      business_id: 7,
      call_status: 'no_answer',
      status: 'no_answer'
    });
    const row = h.store.historyBySession.get('na_1');
    assert.equal(row.call_status, 'no_answer');
    assert.equal(row.customer_response, 'no_answer');
  } finally {
    h.restore();
  }
});

test('call_status=no_answer + status=busy -> raw no_answer / busy', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: 'busy_1',
      order_id: '2139',
      business_id: 7,
      call_status: 'no_answer',
      status: 'busy'
    });
    const row = h.store.historyBySession.get('busy_1');
    assert.equal(row.call_status, 'no_answer');
    assert.equal(row.customer_response, 'busy');
  } finally {
    h.restore();
  }
});

test('#5481: call_status=answer + status=answered + hangup_detected -> raw answer / hangup (finalized)', async () => {
  const h = createHarness();
  try {
    const res = await callbackService.handleCallback({
      call_session_id: '5481',
      order_id: '2144',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      timeline: {
        dtmf_events: [],
        actions: [{ event_type: 'hangup_detected', node_id: 741 }]
      }
    });
    const row = h.store.historyBySession.get('5481');
    assert.equal(res.deferred, undefined);
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'hangup');
    assert.equal(row.duration_seconds, 0);
    assert.equal(h.store.outcomeCalls.length, 1);
  } finally {
    h.restore();
  }
});

test('#5483: call_status=answer + status=completed + 27s -> raw answer / hangup / 27s', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: '5483',
      order_id: '2144',
      business_id: 7,
      call_status: 'answer',
      status: 'completed',
      duration_sec: 27,
      billsec: 27,
      ended_at: '2026-12-17T10:29:16Z',
      timeline: {
        dtmf_events: [],
        actions: [{ event_type: 'hangup_detected', node_id: 741 }]
      }
    });
    const row = h.store.historyBySession.get('5483');
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'hangup');
    assert.equal(row.duration_seconds, 27);
    assert.equal(row.billsec, 27);
    assert.equal(h.store.outcomeCalls.length, 1);
  } finally {
    h.restore();
  }
});

test('#5492: mid-call live upsert confirmed, then forceFinalize on timeout recovers confirmed', async () => {
  const h = createHarness();
  try {
    const mid = await callbackService.handleCallback({
      call_session_id: '5492',
      order_id: '2150',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      template_values: { order_action: 'confirmed', dtmf_sequence: ['1'] }
    });
    assert.equal(mid.deferred, true);
    assert.equal(h.store.historyBySession.get('5492').customer_response, 'confirmed');
    assert.equal(h.store.outcomeCalls.length, 0);

    const fin = await callbackService.handleCallback({
      call_session_id: '5492',
      order_id: '2150',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      template_values: { order_action: 'confirmed', dtmf_sequence: ['1'] }
    }, { forceFinalize: true });
    assert.equal(fin.deferred, undefined);
    assert.equal(h.store.outcomeCalls.length, 1);
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'confirmed');
    assert.equal(h.store.outcomeCalls[0].isTerminal, true);
  } finally {
    h.restore();
  }
});

test('#5505: live mid-call [3]+transfer_failed+billing_cleared defers, final [3,1]+hangup upgrades to confirmed, late stale [3] ignored', async () => {
  const h = createHarness();
  try {
    // 1. Mid-call right after pressing 3 and transfer failed (billing already cleared)
    const mid = await callbackService.handleCallback({
      call_session_id: '5505',
      order_id: '2175',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      billing_cleared: true,
      billing_status: 'released',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '3' }
        ],
        actions: [
          { event_type: 'node.executed', node_id: 740 },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'transfer_failed', node_id: 749, payload: { trace_id: 'tx1' } },
          { event_type: 'node.executed', node_id: 750 }
        ]
      }
    });
    assert.equal(mid.deferred, true);
    let row = h.store.historyBySession.get('5505');
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'transfer_failed');
    assert.equal(row.dtmf_key, '3');
    assert.equal(h.store.outcomeCalls.length, 0);

    // 2. Final snapshot: customer looped back, heard node 740 again, pressed 1 on node 741, flow hung up at node 752
    const fin = await callbackService.handleCallback({
      call_session_id: '5505',
      order_id: '2175',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '3' },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '1' }
        ],
        actions: [
          { event_type: 'node.executed', node_id: 740 },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'transfer_failed', node_id: 749, payload: { trace_id: 'tx1' } },
          { event_type: 'node.executed', node_id: 750 },
          { event_type: 'node.executed', node_id: 740 },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'node.executed', node_id: 745 },
          { event_type: 'node.executed', node_id: 752, payload: { runtime_action_type: 'runtime_hangup_action' } }
        ]
      }
    });
    assert.equal(fin.deferred, undefined);
    row = h.store.historyBySession.get('5505');
    assert.equal(h.store.recordedCount, 1); // same row edited in place!
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'confirmed');
    assert.equal(row.dtmf_key, '3,1');
    assert.equal(h.store.outcomeCalls.length, 1);
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'confirmed');

    // 3. Late stale webhook arrives with only '3' / transfer_failed -> MUST NOT downgrade!
    await callbackService.handleCallback({
      call_session_id: '5505',
      order_id: '2175',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '3' }
        ],
        actions: [
          { event_type: 'node.executed', node_id: 740 },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'transfer_failed', node_id: 749, payload: { trace_id: 'tx1' } }
        ]
      }
    });
    row = h.store.historyBySession.get('5505');
    assert.equal(row.customer_response, 'confirmed');
    assert.equal(row.dtmf_key, '3,1');
    assert.equal(h.store.outcomeCalls.length, 1);
  } finally {
    h.restore();
  }
});

test('transfer_connected / transfer_completed finalizes immediately as transferred', async () => {
  const h = createHarness();
  try {
    const res = await callbackService.handleCallback({
      call_session_id: 'tx_ok',
      order_id: '2180',
      business_id: 7,
      call_status: 'answer',
      status: 'answered',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '3' }
        ],
        actions: [
          { event_type: 'node.executed', node_id: 740 },
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'transfer_connected', node_id: 749, payload: { trace_id: 'tx2' } }
        ]
      }
    });
    assert.equal(res.deferred, undefined);
    assert.equal(h.store.historyBySession.get('tx_ok').customer_response, 'transferred');
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'transferred');
    assert.equal(h.store.outcomeCalls[0].isTerminal, true);
  } finally {
    h.restore();
  }
});

test('dynamic played-node check: pressing 1 on node 760 resolves cancelled (not confirmed)', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: 'alt_node_1',
      order_id: '2181',
      business_id: 7,
      call_status: 'answer',
      status: 'completed',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 760 },
          { event_type: 'dtmf.completed', node_id: 760, digits: '1' }
        ],
        actions: [
          { event_type: 'dtmf.wait_started', node_id: 760 }
        ]
      }
    });
    const row = h.store.historyBySession.get('alt_node_1');
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'cancelled');
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'cancelled');
  } finally {
    h.restore();
  }
});

test('missing flow graph: pressing 1 never blindly assumes confirmed', async () => {
  const h = createHarness({}, { flow: null });
  try {
    await callbackService.handleCallback({
      call_session_id: 'no_flow_1',
      order_id: '2182',
      business_id: 7,
      call_status: 'answer',
      status: 'completed',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '1' }
        ],
        actions: [{ event_type: 'dtmf.wait_started', node_id: 741 }]
      }
    });
    const row = h.store.historyBySession.get('no_flow_1');
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'unrecognized');
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'retry_scheduled');
  } finally {
    h.restore();
  }
});

test('call_status=answer + invalid DTMF 9 -> raw answer / invalid_input', async () => {
  const h = createHarness();
  try {
    await callbackService.handleCallback({
      call_session_id: 'inv_9',
      order_id: '2183',
      business_id: 7,
      call_status: 'answer',
      status: 'completed',
      timeline: {
        dtmf_events: [
          { event_type: 'dtmf.wait_started', node_id: 741 },
          { event_type: 'dtmf.completed', node_id: 741, digits: '9' }
        ],
        actions: [{ event_type: 'dtmf.wait_started', node_id: 741 }]
      }
    });
    const row = h.store.historyBySession.get('inv_9');
    assert.equal(row.call_status, 'answer');
    assert.equal(row.customer_response, 'invalid_input');
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'retry_scheduled');
  } finally {
    h.restore();
  }
});

test('cronEngaged timeout re-fetches engine history and recovers confirmed order instead of timeout_hangup', async () => {
  const h = createHarness();
  const origGetEngaged = cronEngagedRepo.getEngagedCalls;
  const origFetchHist = cronEngagedRepo.fetchEngineCallHistory;
  const origClaim = cronEngagedRepo.claimTimedOutRow;
  const origHangup = cronEngagedRepo.hangupEngineCall;
  const origRelease = cronEngagedRepo.releaseCapacitySlot;

  let releasedBiz = null;
  let fetchCount = 0;

  cronEngagedRepo.getEngagedCalls = async () => [{
    queue_id: 1,
    business_id: 7,
    order_id: 94,
    call_id: '5492_to',
    elapsed_seconds: 310,
    attempt_count: 0,
    external_order_id: '2150',
    auto_retry: 1,
    retry_delay_mins: 5,
    max_retry: 2,
    dialyra_token: 'tok'
  }];
  cronEngagedRepo.fetchEngineCallHistory = async () => {
    fetchCount++;
    return {
      call_status: 'answer',
      status: 'answered',
      template_values: { order_action: 'confirmed', dtmf_sequence: ['1'] }
    };
  };
  cronEngagedRepo.claimTimedOutRow = async () => true;
  cronEngagedRepo.hangupEngineCall = async () => ({ ok: true });
  cronEngagedRepo.releaseCapacitySlot = async (bizId) => { releasedBiz = bizId; };

  try {
    const sum = await cronEngagedService.runEngagedCycle(300);
    assert.equal(sum.reconciled, 1);
    assert.equal(sum.timedOut, 0);
    assert.equal(releasedBiz, 7);
    assert.ok(fetchCount >= 2);
    assert.equal(h.store.historyBySession.get('5492_to').customer_response, 'confirmed');
    assert.equal(h.store.outcomeCalls[0].orderCallStatus, 'confirmed');
  } finally {
    cronEngagedRepo.getEngagedCalls = origGetEngaged;
    cronEngagedRepo.fetchEngineCallHistory = origFetchHist;
    cronEngagedRepo.claimTimedOutRow = origClaim;
    cronEngagedRepo.hangupEngineCall = origHangup;
    cronEngagedRepo.releaseCapacitySlot = origRelease;
    h.restore();
  }
});
