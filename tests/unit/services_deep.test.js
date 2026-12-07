'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const db = require('../../src/config/database');
const orderRepository = require('../../src/orders/repository');
const orderService = require('../../src/orders/service');
const callRepository = require('../../src/callHistory/repository');
const callHistoryService = require('../../src/callHistory/service');
const callbackService = require('../../src/calls/callback/service');
const flowService = require('../../src/flows/service');
const logService = require('../../src/log/service');
const settingsRepository = require('../../src/businessSettings/repository');
const businessSettingsService = require('../../src/businessSettings/service');
const productRepository = require('../../src/products/repository');
const productService = require('../../src/products/service');
const cronQueuedRepo = require('../../src/cron/cronQueued/repository');
const cronQueuedService = require('../../src/cron/cronQueued/service');
const cronRetryRepo = require('../../src/cron/cronRetry/repository');
const cronRetryService = require('../../src/cron/cronRetry/service');
const cronEngagedRepo = require('../../src/cron/cronEngaged/repository');
const cronEngagedService = require('../../src/cron/cronEngaged/service');
const cronConcurrencyRepo = require('../../src/cron/cronConcurrency/repository');
const cronConcurrencyService = require('../../src/cron/cronConcurrency/service');

describe('Phase 1.7: Deep Service & Cron Unit Tests (Isolated Mocks)', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await db.close().catch(() => {});
  });

  function silenceLogs() {
    mock.method(logService, 'logSuccess', async () => {});
    mock.method(logService, 'logError', async () => {});
    mock.method(logService, 'logCaution', async () => {});
  }

  // ---------------------------------------------------------------------------
  // 1. OrderService
  // ---------------------------------------------------------------------------
  it('orderService handles idempotency, DNC suppression, disabled auto-call, call_delay_mins, and ER_DUP_ENTRY race', async () => {
    silenceLogs();

    // Duplicate check
    mock.method(orderRepository, 'findByExternalOrderId', async () => ({ id: 44, call_status: 'queued' }));
    const dup = await orderService.createOrder({
      business: { business_id: 1, domain: 'store1.test', call_enabled: 1 },
      dto: { external_order_id: 'EXT-44', customer_name: 'A', order_total: '500' },
      resolvedItems: [],
      normalizedPhone: '+8801711000001',
      resolvedFlowId: 101
    });
    assert.equal(dup.alreadyExists, true);
    assert.equal(dup.orderId, 44);

    // DNC suppression overrides auto-call
    mock.restoreAll();
    silenceLogs();
    mock.method(orderRepository, 'findByExternalOrderId', async () => null);
    let capturedRecord = null;
    mock.method(orderRepository, 'createOrderWithItems', async (rec) => {
      capturedRecord = rec;
      return 55;
    });

    const dncRes = await orderService.createOrder({
      business: {
        business_id: 1,
        domain: 'store1.test',
        call_enabled: 1,
        call_delay_mins: -5,
        dnc_list: JSON.stringify([{ phone: '+8801711000099', reason: 'Spam complaint' }])
      },
      dto: { external_order_id: 'EXT-55', customer_name: 'Karim', order_total: '900' },
      resolvedItems: [{ product_id: 1, quantity: 1 }],
      normalizedPhone: '+8801711000099',
      resolvedFlowId: 101
    });
    assert.equal(dncRes.dncSuppressed, true);
    assert.equal(dncRes.callStatus, 'dnc');
    assert.equal(dncRes.queued, false);
    assert.equal(capturedRecord.callback_status, 'not_required');
    assert.equal(capturedRecord.callDelayMins, 0); // clamped >= 0

    // Auto-call disabled -> no_auto_call
    const pendingRes = await orderService.createOrder({
      business: { business_id: 1, domain: 'store1.test', call_enabled: 0, call_delay_mins: 15, dnc_list: 'corrupt-json' },
      dto: { external_order_id: 'EXT-56', customer_name: 'Karim', order_total: '900' },
      resolvedItems: [{ product_id: 1, quantity: 1 }],
      normalizedPhone: '+8801711000088',
      resolvedFlowId: 101
    });
    assert.equal(pendingRes.callStatus, 'no_auto_call');
    assert.equal(pendingRes.queued, false);
    assert.equal(capturedRecord.callDelayMins, 15);

    // ER_DUP_ENTRY race condition handled cleanly
    let callIdx = 0;
    mock.method(orderRepository, 'findByExternalOrderId', async () => (callIdx++ === 0 ? null : { id: 77 }));
    mock.method(orderRepository, 'createOrderWithItems', async () => {
      const e = new Error('Duplicate entry');
      e.code = 'ER_DUP_ENTRY';
      throw e;
    });
    const raceRes = await orderService.createOrder({
      business: { business_id: 1, domain: 'store1.test', call_enabled: 1 },
      dto: { external_order_id: 'EXT-77', customer_name: 'Race', order_total: '100' },
      resolvedItems: [],
      normalizedPhone: '+8801711000077',
      resolvedFlowId: 101
    });
    assert.equal(raceRes.alreadyExists, true);
    assert.equal(raceRes.orderId, 77);
  });

  it('orderService listOrders, getOrderDetails, retryOrderCall & handleCallOutcome retry/HMAC signing work properly', async () => {
    silenceLogs();

    const now = new Date('2026-06-01T10:00:00Z');
    mock.method(orderRepository, 'listOrders', async () => ({
      data: [{ id: 1, business_id: 1, external_order_id: 'O-1', customer_name: 'U', customer_phone: '+880', delivery_address: 'Dhaka', order_total: 1200, call_status: 'queued', retry_count: 0, resolved_flow_id: 101, created_at: now }],
      total: 1, page: 1, limit: 20
    }));
    const list = await orderService.listOrders(1, {});
    assert.equal(list.data[0].orderTotal, '৳1,200');
    assert.equal(list.data[0].rawTotal, 1200);

    mock.method(orderRepository, 'findOrderWithItems', async () => null);
    await assert.rejects(() => orderService.getOrderDetails(1, 999), /not found/i);

    mock.method(orderRepository, 'findOrderWithItems', async () => ({ id: 1, call_status: 'failed' }));
    mock.method(orderRepository, 'requeueOrderCall', async () => true);
    const req = await orderService.retryOrderCall(1, 1);
    assert.equal(req.queued, true);

    // handleCallOutcome: non-terminal retry vs max retry exhaustion + signed merchant webhook
    let lastOutcomeUpdate = null;
    mock.method(orderRepository, 'updateOrderCallOutcome', async (_id, data) => {
      lastOutcomeUpdate = data;
    });
    let cbStatus = null;
    mock.method(orderRepository, 'updateMerchantCallbackStatus', async (_id, st) => {
      cbStatus = st;
    });

    const originalFetch = global.fetch;
    let signedHeaders = null;
    let signedBody = null;
    global.fetch = async (_url, opts) => {
      signedHeaders = opts.headers;
      signedBody = opts.body;
      return { ok: true, status: 200 };
    };

    try {
      const outcome1 = await orderService.handleCallOutcome(
        { id: 10, business_id: 1, external_order_id: 'ORD-10', customer_phone: '+8801711111111' },
        {
          customerResponse: 'no_answer',
          orderCallStatus: 'retry_scheduled',
          isTerminal: false,
          settings: { auto_retry: 1, max_retry: 2, retry_delay_mins: 5, callback_url: 'https://93.184.216.34/hook', callback_secret: 'mysecret' },
          attemptNumber: 1,
          dtmfKey: null,
          durationSeconds: 10,
          callSessionId: 'cs-10'
        }
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(outcome1.should_retry, true);
      assert.equal(lastOutcomeUpdate.shouldRetry, true);
      assert.equal(cbStatus, 'sent');
      const expectedSig = crypto.createHmac('sha256', 'mysecret').update(signedBody).digest('hex');
      assert.equal(signedHeaders['X-Dialyra-Signature'], `sha256=${expectedSig}`);

      // Exhaust max_retry (attempt 3 > max_retry 2)
      global.fetch = async () => ({ ok: false, status: 500 });
      const outcome2 = await orderService.handleCallOutcome(
        { id: 10, business_id: 1, external_order_id: 'ORD-10', customer_phone: '+8801711111111' },
        {
          customerResponse: 'busy',
          orderCallStatus: 'retry_scheduled',
          isTerminal: false,
          settings: { auto_retry: 1, max_retry: 2, retry_delay_mins: 5, callback_url: 'https://93.184.216.34/hook' },
          attemptNumber: 3,
          dtmfKey: null,
          durationSeconds: 0,
          callSessionId: 'cs-10b'
        }
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(outcome2.should_retry, false);
      assert.equal(lastOutcomeUpdate.orderCallStatus, 'failed');
      assert.equal(cbStatus, 'failed');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // ---------------------------------------------------------------------------
  // 2. CallbackService & FlowService DTMF Bug Verification
  // ---------------------------------------------------------------------------
  it('callbackService covers missing session ID, idempotency, template_values unpacking, Path A/B, and hangup causes', async () => {
    silenceLogs();

    await assert.rejects(() => callbackService.handleCallback({}), (e) => e.status === 400);

    mock.method(callHistoryService, 'getCallBySessionId', async () => ({ id: 9, customer_response: 'confirmed' }));
    const dup = await callbackService.handleCallback({ call_session_id: 'dup-1' });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.customer_response, 'confirmed');

    mock.method(callHistoryService, 'getCallBySessionId', async () => null);
    mock.method(orderService, 'findOrder', async () => null);
    const notFound = await callbackService.handleCallback({ call_session_id: 'miss-1', order_id: '999' });
    assert.equal(notFound.success, false);
    assert.equal(notFound.error, 'ORDER_NOT_FOUND');

    // Happy path with template_values + time calculation + Path A explicit & hangup causes
    mock.method(orderService, 'findOrder', async () => ({ id: 5, business_id: 1, retry_count: 1, resolved_flow_id: 101, external_order_id: 'V5', customer_phone: '+8801711' }));
    mock.method(orderService, 'getBusinessSettings', async () => ({ auto_retry: 1, max_retry: 2, retry_delay_mins: 5 }));
    let recordedCall = null;
    mock.method(callHistoryService, 'recordCall', async (d) => { recordedCall = d; return { id: 100 }; });
    let outcomeArgs = null;
    mock.method(orderService, 'handleCallOutcome', async (_o, args) => { outcomeArgs = args; return { customer_response: args.customerResponse }; });

    await callbackService.handleCallback({
      call_session_id: 'tv-1',
      template_values: { order_action: 'accept', dtmf_key: '1' },
      call_started_at: '2026-06-01T10:00:00Z',
      call_ended_at: '2026-06-01T10:00:45Z',
      billsec: 40
    });
    assert.equal(recordedCall.attemptNumber, 2);
    assert.equal(recordedCall.durationSeconds, 45);
    assert.equal(recordedCall.billsec, 40);
    assert.equal(outcomeArgs.isTerminal, true);
    assert.equal(outcomeArgs.orderCallStatus, 'confirmed');

    // Hangup cause BUSY
    await callbackService.handleCallback({ call_session_id: 'busy-1', order_id: 5, hangup_cause: 'BUSY' });
    assert.equal(recordedCall.callStatus, 'busy');
    assert.equal(outcomeArgs.orderCallStatus, 'retry_scheduled');

    // Hangup cause CONGESTION
    await callbackService.handleCallback({ call_session_id: 'cong-1', order_id: 5, hangup_cause: 'CHAN_CONGESTION' });
    assert.equal(recordedCall.callStatus, 'failed');

    // ER_DUP_ENTRY race on recordCall
    mock.method(callHistoryService, 'recordCall', async () => {
      const e = new Error('Dup');
      e.code = 'ER_DUP_ENTRY';
      throw e;
    });
    const dupRace = await callbackService.handleCallback({ call_session_id: 'race-dup-1', order_id: 5, status: 'initiated', hangup_cause: 'NO_ANSWER' });
    assert.equal(dupRace.duplicate, true);
  });

  it('BUG-06 regression: flowService.resolveDtmfIntent handles wrapped { items: [] } nodes safely', async () => {
    mock.method(flowService, 'getFlow', async () => ({ id: 102, confirmKey: '9' }));
    mock.method(flowService, 'getFlowNodes', async () => ({ items: [] }));
    mock.method(flowService, 'getFlowEdges', async () => ({ items: [] }));
    const resolved = await flowService.resolveDtmfIntent(102, '9');
    assert.equal(resolved.outcome, 'confirmed');
    assert.equal(resolved.isTerminal, true);
  });

  // ---------------------------------------------------------------------------
  // 3. CallHistoryService
  // ---------------------------------------------------------------------------
  it('callHistoryService formats durations <60s and >=60s and guards 404 details/recording', async () => {
    mock.method(callRepository, 'listCalls', async () => ({
      items: [
        { id: 1, business_id: 1, order_id: 2, attempt_number: 1, call_status: 'completed', customer_response: 'confirmed', duration_seconds: 125, billsec: 120, cost_amount: 0.5, order_total: 1000, created_at: new Date('2026-06-01T00:00:00Z') },
        { id: 2, business_id: 1, order_id: 3, attempt_number: 1, call_status: 'no_answer', customer_response: 'no_answer', duration_seconds: 15, billsec: 0, cost_amount: 0 }
      ],
      total: 2
    }));

    const res = await callHistoryService.listCalls(1, { page: 0, limit: 500 });
    assert.equal(res.page, 1);
    assert.equal(res.limit, 100);
    assert.equal(res.data[0].formatted_duration, '2m 5s');
    assert.equal(res.data[1].formatted_duration, '15s');

    mock.method(callRepository, 'getCallById', async () => null);
    await assert.rejects(() => callHistoryService.getCallDetails(1, 999), (e) => e.status === 404);
    await assert.rejects(() => callHistoryService.getCallRecording(1, 999), (e) => e.status === 404);

    mock.method(callRepository, 'getCallById', async () => ({ id: 1, business_id: 1, order_id: 2, duration_seconds: 42 }));
    const rec = await callHistoryService.getCallRecording(1, 1);
    assert.equal(rec.available, false);
    assert.equal(rec.status, 'coming_soon');
  });

  // ---------------------------------------------------------------------------
  // 4. BusinessSettingsService & ProductService CSV Parser
  // ---------------------------------------------------------------------------
  it('businessSettingsService clamps limits, validates password complexity, and builds webhook URLs', async () => {
    silenceLogs();

    mock.method(settingsRepository, 'getSettings', async () => null);
    await assert.rejects(() => businessSettingsService.getSettings(99), (e) => e.status === 404);

    let updatedFields = null;
    mock.method(settingsRepository, 'getSettings', async () => ({
      business_id: 1,
      business_code: 'abc12345',
      platform: 'custom',
      domain: 'myshop.com',
      concurrent_calls: 10,
      call_delay_mins: 1440,
      max_retry: 5,
      dnc_list: 'not-valid-json'
    }));
    mock.method(settingsRepository, 'updateSettings', async (_id, u) => { updatedFields = u; });
    mock.method(settingsRepository, 'getDncList', async () => []);
    mock.method(settingsRepository, 'getSchedules', async () => []);
    mock.method(settingsRepository, 'fetchMainEngineBusiness', async () => null);
    mock.method(settingsRepository, 'syncToMainEngine', async () => {});

    const out = await businessSettingsService.updateSettings(1, {
      concurrent_calls: 999,
      call_delay_mins: 99999,
      max_retry: 99,
      platform: 'magento_unknown',
      default_country_code: '880'
    }, { email: 'admin@test' });

    assert.equal(updatedFields.concurrent_calls, 10);
    assert.equal(updatedFields.call_delay_mins, 1440);
    assert.equal(updatedFields.max_retry, 5);
    assert.equal(updatedFields.platform, 'custom');
    assert.equal(updatedFields.default_country_code, '+880');
    assert.match(out.webhook_url, /\/api\/v1\/inbound\/webhook\/custom\/abc12345$/);

    await assert.rejects(() => businessSettingsService.changePassword('t', { current_password: 'old', new_password: 'short' }), /at least 8/i);
    await assert.rejects(() => businessSettingsService.changePassword('t', { current_password: 'old', new_password: 'onlyletters' }), /one number/i);
    await assert.rejects(() => businessSettingsService.changePassword('t', { current_password: 'Password1', new_password: 'Password1' }), /same as/i);
  });

  it('productService CSV parser handles unquoted comma prices, positional columns, and empty input', async () => {
    silenceLogs();
    mock.method(productRepository, 'getDefaultFlowId', async () => 101);
    mock.method(flowService, 'listFlows', async () => [{ id: 101, name: 'Default Flow' }, { id: 102, name: 'VIP' }]);

    const empty = await productService.importProductsFile(1, { text: '   ' });
    assert.equal(empty.imported, 0);

    // 3 positional columns (no headers, no flow column) + currency symbol
    const preview = await productService.previewProductsFile(1, {
      text: 'P1,Blue Shirt,"৳1,250"\nP2,Red Cap,350'
    });
    assert.equal(preview.has_headers, false);
    assert.equal(preview.has_flow_column, false);
    assert.equal(preview.total_rows, 2);
    assert.equal(preview.preview_rows[0].price, 1250);
    assert.equal(preview.preview_rows[0].flow_id, 101);

    // Named columns with flow name resolution
    const previewNamed = await productService.previewProductsFile(1, {
      text: 'external_id,name,flow_name,price\nP3,Watch,VIP,5000'
    });
    assert.equal(previewNamed.has_headers, true);
    assert.equal(previewNamed.has_flow_column, true);
    assert.equal(previewNamed.preview_rows[0].flow_id, 102);
  });

  // ---------------------------------------------------------------------------
  // 5. All 4 Cron Worker Services
  // ---------------------------------------------------------------------------
  it('cronQueuedService dispatches asynchronously, breaks on ENGINE_CAPACITY_FULL, and rolls back failures', async () => {
    silenceLogs();
    mock.method(cronQueuedRepo, 'getDueQueuedCalls', async () => [
      { queue_id: 1, business_id: 1, order_id: 10, external_order_id: 'E10', customer_phone: '+8801711', flow_id: 101 },
      { queue_id: 2, business_id: 2, order_id: 11, external_order_id: 'E11', customer_phone: '+8801712', flow_id: 101 },
      { queue_id: 3, business_id: 1, order_id: 12, external_order_id: 'E12', customer_phone: '+8801713', flow_id: 101 }
    ]);
    mock.method(businessSettingsService, 'isStoreScheduleOpen', async (bizId) => ({ allowed: bizId === 1 }));

    let claimCalls = 0;
    mock.method(cronQueuedRepo, 'claimAndReserveSlot', async (qid) => {
      claimCalls++;
      return qid === 1 ? { acquired: true } : { acquired: false, reason: 'ENGINE_CAPACITY_FULL' };
    });

    let rolledBack = null;
    mock.method(cronQueuedRepo, 'originateCall', async () => { throw new Error('502 Bad Gateway'); });
    mock.method(cronQueuedRepo, 'rollbackQueuedCall', async (qid) => { rolledBack = qid; });

    const sum = await cronQueuedService.runQueuedCycle();
    await cronQueuedService.drainPendingDispatches();

    assert.equal(sum.checked, 3);
    assert.equal(sum.skippedSchedule, 1); // biz 2 closed
    assert.equal(sum.dispatched, 1); // qid 1 dispatched then failed async
    assert.equal(sum.skippedCapacity, 1); // qid 3 stopped on ENGINE_CAPACITY_FULL
    assert.equal(claimCalls, 2);
    assert.equal(rolledBack, 1);
  });

  it('cronRetryService dispatches retries and saves call_id on success', async () => {
    silenceLogs();
    mock.method(cronRetryRepo, 'getDueRetryCalls', async () => [
      { queue_id: 5, business_id: 1, order_id: 20, external_order_id: 'E20', customer_phone: '+8801715', attempt_count: 1 }
    ]);
    mock.method(businessSettingsService, 'isStoreScheduleOpen', async () => ({ allowed: true }));
    mock.method(cronRetryRepo, 'claimAndReserveSlot', async () => ({ acquired: true }));
    mock.method(cronRetryRepo, 'originateCall', async () => ({ call_session_id: 'cs-retry-20' }));

    let savedCallId = null;
    mock.method(cronRetryRepo, 'saveEngagedCallId', async (_qid, _oid, cid) => { savedCallId = cid; });

    const sum = await cronRetryService.runRetryCycle();
    await cronRetryService.drainPendingDispatches();

    assert.equal(sum.dispatched, 1);
    assert.equal(savedCallId, 'cs-retry-20');
  });

  it('cronEngagedService reconciles missed webhooks, preserves active <300s, hangs up & retries >=300s', async () => {
    silenceLogs();
    mock.method(cronEngagedRepo, 'getEngagedCalls', async () => [
      { queue_id: 1, business_id: 1, order_id: 101, call_id: 'cs-done', elapsed_seconds: 40, attempt_count: 0, auto_retry: 1, max_retry: 2 },
      { queue_id: 2, business_id: 1, order_id: 102, call_id: 'cs-live', elapsed_seconds: 120, attempt_count: 0, auto_retry: 1, max_retry: 2 },
      { queue_id: 3, business_id: 1, order_id: 103, call_id: 'cs-stuck', elapsed_seconds: 310, attempt_count: 1, auto_retry: 1, max_retry: 2, retry_delay_mins: 5 }
    ]);

    mock.method(cronEngagedRepo, 'fetchEngineCallHistory', async (cid) => {
      if (cid === 'cs-done') return { status: 'completed', dtmf_value: '1' };
      return null;
    });
    let callbackPayload = null;
    mock.method(callbackService, 'handleCallback', async (p) => { callbackPayload = p; return { success: true }; });
    mock.method(cronEngagedRepo, 'claimTimedOutRow', async () => true);

    let hungUpId = null;
    mock.method(cronEngagedRepo, 'hangupEngineCall', async (cid) => { hungUpId = cid; });
    let histRecorded = null;
    mock.method(callHistoryService, 'recordCall', async (h) => { histRecorded = h; });
    let finalized = null;
    mock.method(cronEngagedRepo, 'finalizeTimedOutCallAndReleaseSlot', async (f) => { finalized = f; });

    const sum = await cronEngagedService.runEngagedCycle(300);
    assert.equal(sum.reconciled, 1);
    assert.equal(callbackPayload.call_session_id, 'cs-done');
    assert.equal(sum.stillActive, 1);
    assert.equal(sum.timedOut, 1);
    assert.equal(hungUpId, 'cs-stuck');
    assert.equal(histRecorded.customerResponse, 'timeout_hangup');
    assert.equal(finalized.newAttempt, 2);
    assert.equal(finalized.shouldRetry, true);
  });

  it('cronConcurrencyService syncs SIP trunk totals online and trips circuit breaker offline', async () => {
    silenceLogs();
    mock.method(cronConcurrencyRepo, 'getCurrentCapacity', async () => ({ max_concurrent_calls: 20, available_calls: 15 }));
    mock.method(cronConcurrencyRepo, 'fetchMainEngineTrunks', async () => ({
      items: [
        { id: 1, is_active: true, max_concurrent_calls: 12, active_calls: 2 },
        { id: 2, is_active: true, max_concurrent_calls: 8, active_calls: 1 },
        { id: 3, is_active: false, max_concurrent_calls: 50, active_calls: 0 }
      ]
    }));
    let updated = null;
    mock.method(cronConcurrencyRepo, 'updateCapacity', async (max, avail) => { updated = { max, avail }; });

    const onlineRes = await cronConcurrencyService.syncCapacity();
    assert.equal(onlineRes.online, true);
    assert.equal(onlineRes.max, 20);
    assert.equal(onlineRes.active, 3);
    assert.equal(onlineRes.available, 17);
    assert.deepEqual(updated, { max: 20, avail: 17 });

    // Engine unreachable -> sets available_calls = 0
    mock.method(cronConcurrencyRepo, 'fetchMainEngineTrunks', async () => { throw new Error('ECONNREFUSED'); });
    let zeroCalled = false;
    mock.method(cronConcurrencyRepo, 'setCapacityZero', async () => { zeroCalled = true; });

    const offlineRes = await cronConcurrencyService.syncCapacity();
    assert.equal(offlineRes.online, false);
    assert.equal(offlineRes.available, 0);
    assert.equal(zeroCalled, true);
  });

  it('startup validateEnv, urlSecurity & shared validation helpers fail closed on misconfig and SSRF', async () => {
    const { validateEnv } = require('../../src/config/env');
    const { validateSafeWebhookUrl } = require('../../src/utils/urlSecurity');
    const { parseOptionalIsoDate, pickAllowed, sanitizeId } = require('../../src/utils/validation');

    assert.throws(() => validateEnv({ NODE_ENV: 'production', DIALYRA_API_BASE_URL: 'https://api.example.com', CORS_ORIGINS: 'https://app.example.com', DB_HOST: 'localhost', DB_NAME: 'x', DB_USER: 'root', DIALYRA_ACCESS_TOKEN: 'tok_calls_originate_local_dev' }), /real DIALYRA_ACCESS_TOKEN/);
    assert.throws(() => validateEnv({ NODE_ENV: 'production', DIALYRA_API_BASE_URL: 'https://api.example.com', CORS_ORIGINS: 'https://app.example.com', DB_HOST: 'localhost', DB_NAME: 'x', DB_USER: 'root', DIALYRA_ACCESS_TOKEN: 'real_tok' }), /DIALYRA_CALLBACK_SECRET/);
    assert.doesNotThrow(() => validateEnv({ NODE_ENV: 'production', DIALYRA_API_BASE_URL: 'https://api.example.com', CORS_ORIGINS: 'https://app.example.com', DB_HOST: 'localhost', DB_NAME: 'x', DB_USER: 'root', DIALYRA_ACCESS_TOKEN: 'real_tok', DIALYRA_CALLBACK_SECRET: 'cb_sec' }));

    assert.throws(() => validateSafeWebhookUrl('ftp://example.com/a', { allowPrivate: false }), /http/);
    assert.throws(() => validateSafeWebhookUrl('http://[::1]/a', { allowPrivate: false }), /private/);
    assert.throws(() => validateSafeWebhookUrl('https://10.0.0.5/a', { allowPrivate: false }), /private/);
    assert.doesNotThrow(() => validateSafeWebhookUrl('https://8.8.8.8/webhook', { allowPrivate: false }));

    assert.equal(sanitizeId('42'), 42);
    assert.equal(sanitizeId('42abc'), null);
    assert.deepEqual(pickAllowed({ name: 'A', role: 'admin' }, ['name']), { name: 'A' });
    assert.equal(parseOptionalIsoDate('2026-06-01', 'startDate'), '2026-06-01');
    assert.throws(() => parseOptionalIsoDate('bad-date', 'startDate'), { status: 400 });
  });
});
