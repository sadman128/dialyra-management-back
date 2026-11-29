'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { ensureTestDatabase, resetAndSeedTestDatabase } = require('../fixtures/testDb');
const { createMockMainEngine } = require('../fixtures/mockMainEngine');
const { buildCustomOrderPayload } = require('../fixtures/factories');

let db;
let app;
let appServer;
let baseUrl;
let mockEngine;
let mockEngineServer;
let cronQueuedService;
let cronRetryService;
let cronEngagedService;
let cronConcurrencyService;
let callbackService;
let orderRepository;

const BIZ1_HEADER = { Authorization: 'Bearer test_valid_token_biz1' };

async function reqHttp(method, reqPath, body = null, headers = {}) {
  const opts = {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    }
  };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${reqPath}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}

describe('Phases 6 & 9: Concurrency, Race Conditions & External Failure Resilience Suite', () => {
  before(async () => {
    await ensureTestDatabase();
    mockEngine = createMockMainEngine();
    mockEngineServer = await new Promise((resolve) => {
      const s = mockEngine.server.listen(0, '127.0.0.1', () => resolve(s));
    });
    const enginePort = mockEngineServer.address().port;
    process.env.MAIN_ENGINE_URL = `http://127.0.0.1:${enginePort}`;
    process.env.DIALYRA_API_BASE_URL = `http://127.0.0.1:${enginePort}/api/v3`;

    db = require('../../src/config/database');
    app = require('../../src/server');
    cronQueuedService = require('../../src/cron/cronQueued/service');
    cronRetryService = require('../../src/cron/cronRetry/service');
    cronEngagedService = require('../../src/cron/cronEngaged/service');
    cronConcurrencyService = require('../../src/cron/cronConcurrency/service');
    callbackService = require('../../src/calls/callback/service');
    orderRepository = require('../../src/orders/repository');

    appServer = await new Promise((resolve) => {
      const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  });

  after(async () => {
    await cronQueuedService.drainPendingDispatches();
    await cronRetryService.drainPendingDispatches();
    await new Promise((r) => appServer.close(r));
    await new Promise((r) => mockEngineServer.close(r));
    await db.close().catch(() => {});
  });

  beforeEach(async () => {
    mockEngine.reset();
    await resetAndSeedTestDatabase(db);
  });

  it('Phase 6.1: 50 parallel identical inbound webhooks produce exactly 1 order and 1 queue row', async () => {
    const payload = buildCustomOrderPayload({ external_order_id: 'STORM_ORD_1' });
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', payload))
    );

    assert.ok(responses.every((r) => r.status === 200), 'Every concurrent webhook should return 200 cleanly');

    const [orders] = await db.query(`SELECT id FROM orders WHERE external_order_id = 'STORM_ORD_1'`);
    const [queueRows] = await db.query(`SELECT id FROM call_queue WHERE order_id = ?`, [orders[0].id]);
    assert.equal(orders.length, 1);
    assert.equal(queueRows.length, 1);
  });

  it('Phase 6.2: 50 parallel identical callbacks commit exactly 1 call_history row and release capacity once', async () => {
    await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'CB_RACE_1'
    }));
    const [ord] = await db.query(`SELECT id FROM orders WHERE external_order_id = 'CB_RACE_1'`);
    const orderId = ord[0].id;

    // Simulate call in 'engaged' state occupying 1 engine slot
    await db.query(`UPDATE call_queue SET status = 'engaged', db_time = NOW(), call_id = 'cs-race-50' WHERE order_id = ?`, [orderId]);
    await db.query(`UPDATE engine_capacity SET available_calls = 19 WHERE id = 1`);

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => reqHttp('POST', '/api/v1/dialyra-callback', {
        call_session_id: 'cs-race-50',
        order_id: orderId,
        dtmf_value: '2', // cancels/retryable check: use '1' confirm
        duration_seconds: 22
      }, { 'X-Dialyra-Access-Token': process.env.DIALYRA_ACCESS_TOKEN || 'tok_calls_originate_local_dev' }))
    );

    assert.ok(responses.every((r) => r.status === 200));

    const [hist] = await db.query(`SELECT id FROM call_history WHERE call_session_id = 'cs-race-50'`);
    const [cap] = await db.query(`SELECT available_calls FROM engine_capacity WHERE id = 1`);
    const [orderAfter] = await db.query(`SELECT retry_count FROM orders WHERE id = ?`, [orderId]);
    const [qAfter] = await db.query(`SELECT id FROM call_queue WHERE order_id = ?`, [orderId]);

    assert.equal(hist.length, 1);
    assert.equal(orderAfter[0].retry_count, 1);
    assert.equal(cap[0].available_calls, 20);
    assert.equal(qAfter.length, 0);
  });

  it('Phase 6.3: concurrent cronQueued cycles strictly enforce store concurrency (5) and global engine capacity (20) with zero double-dialing', async () => {
    // Allow 10 concurrent on Biz 1 & 15 on Biz 2 (sum = 25 > global 20!) and zero delay
    await db.query(`UPDATE business_settings SET concurrent_calls = 10, call_delay_mins = 0 WHERE business_id IN (1, 2)`);

    // Seed 15 due orders on Biz 1 and 15 on Biz 2 = 30 total queued orders
    for (let i = 1; i <= 15; i++) {
      await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
        external_order_id: `CAP_B1_${i}`,
        phone: `01710000${String(i).padStart(3, '0')}`
      }));
      await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_2', {
        order_id: `CAP_B2_${i}`,
        customer_name: 'Tenant 2 User',
        phone: `01810000${String(i).padStart(3, '0')}`,
        address: 'Dhaka',
        items: [{ product_id: '201', name: 'Store 2 Shirt', quantity: 1, price: 900 }],
        total: 900
      });
    }

    // Backdate next_attempt_at so all 30 are strictly due NOW
    await db.query(`UPDATE call_queue SET next_attempt_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE)`);

    // Fire 3 overlapping queued cron cycles simultaneously
    await Promise.all([
      cronQueuedService.runQueuedCycle(),
      cronQueuedService.runQueuedCycle(),
      cronQueuedService.runQueuedCycle()
    ]);
    await cronQueuedService.drainPendingDispatches();

    const [cap] = await db.query(`SELECT available_calls FROM engine_capacity WHERE id = 1`);
    const [engaged] = await db.query(`SELECT business_id, order_id, call_id FROM call_queue WHERE status = 'engaged'`);
    const [b1Eng] = await db.query(`SELECT COUNT(*) AS c FROM call_queue WHERE business_id = 1 AND status = 'engaged'`);
    const [b2Eng] = await db.query(`SELECT COUNT(*) AS c FROM call_queue WHERE business_id = 2 AND status = 'engaged'`);

    assert.equal(engaged.length, 20, 'Exact 20 calls globally engaged');
    assert.equal(cap[0].available_calls, 0, 'Global engine capacity decremented cleanly to 0 without underflow');
    assert.ok(b1Eng[0].c <= 10 && b2Eng[0].c <= 10, 'Per-business concurrency limits respected strictly');
    assert.equal(mockEngine.state.callsOriginated.length, 20, 'No order was originated twice across 3 concurrent cron runs');
  });

  it('Phase 6.4: engaged_cron timeout semaphore vs simultaneous late dialyra-callback executes mutually exclusively', async () => {
    await db.query(`UPDATE business_settings SET call_delay_mins = 0, retry_delay_mins = 5, max_retry = 2 WHERE business_id = 1`);
    await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'TIMEOUT_VS_CB'
    }));
    const [ord] = await db.query(`SELECT id FROM orders WHERE external_order_id = 'TIMEOUT_VS_CB'`);
    const orderId = ord[0].id;

    // Make row engaged for 350 seconds (>= 300s ceiling)
    await db.query(`
      UPDATE call_queue
      SET status = 'engaged', call_id = 'cs-timeout-race', db_time = DATE_SUB(NOW(), INTERVAL 350 SECOND)
      WHERE order_id = ?
    `, [orderId]);
    await db.query(`UPDATE engine_capacity SET available_calls = 19 WHERE id = 1`);

    // Race engaged timeout handler directly against late callback webhook
    await Promise.all([
      cronEngagedService.runEngagedCycle(300),
      callbackService.handleCallback({ call_session_id: 'cs-timeout-race', order_id: orderId, dtmf_value: '1', duration_seconds: 349 }),
      cronRetryService.runRetryCycle()
    ]);
    await cronRetryService.drainPendingDispatches();

    const [hist] = await db.query(`SELECT id, customer_response FROM call_history WHERE call_session_id = 'cs-timeout-race'`);
    const [cap] = await db.query(`SELECT available_calls FROM engine_capacity WHERE id = 1`);

    assert.equal(hist.length, 1, 'Exactly one history record committed (either callback OR timeout, never double)');
    assert.equal(cap[0].available_calls, 20, 'Capacity slot returned exactly once to 20');
  });

  it('Phase 6.5: 30 parallel PUT /business-settings complete cleanly without DB deadlocks or 500 errors', async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, idx) => reqHttp('PUT', '/api/v1/business-settings', {
        call_delay_mins: idx % 10,
        concurrent_calls: (idx % 5) + 1
      }, BIZ1_HEADER))
    );
    assert.ok(results.every((r) => r.status === 200));
  });

  it('Phase 9: resilience under Main Engine 502/500/429/malformed failures & circuit breaker recovery + DB transaction rollback', async () => {
    await db.query(`UPDATE business_settings SET call_delay_mins = 0 WHERE business_id = 1`);
    await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'RESIL_1'
    }));
    await db.query(`UPDATE call_queue SET next_attempt_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE)`);

    // 1. Test Main Engine 502 Bad Gateway -> queue rolls back to 'queued' and capacity restores to 20
    mockEngine.state.mode = 'fail_502';
    await cronQueuedService.runQueuedCycle();
    await cronQueuedService.drainPendingDispatches();

    const [q502] = await db.query(`SELECT status FROM call_queue`);
    const [cap502] = await db.query(`SELECT available_calls FROM engine_capacity WHERE id = 1`);
    assert.equal(q502[0].status, 'queued');
    assert.equal(cap502[0].available_calls, 20);

    // 2. Test Main Engine 429 Rate Limit -> clean rollback
    mockEngine.state.mode = 'rate_limit_429';
    await cronQueuedService.runQueuedCycle();
    await cronQueuedService.drainPendingDispatches();
    const [q429] = await db.query(`SELECT status FROM call_queue`);
    assert.equal(q429[0].status, 'queued');

    // 3. Test Main Engine malformed JSON on 200 OK -> BUG-07 regression: throws and rolls back to 'queued'
    mockEngine.state.mode = 'malformed';
    await cronQueuedService.runQueuedCycle();
    await cronQueuedService.drainPendingDispatches();
    const [qMal] = await db.query(`SELECT status FROM call_queue`);
    const [capMal] = await db.query(`SELECT available_calls FROM engine_capacity WHERE id = 1`);
    assert.equal(qMal[0].status, 'queued');
    assert.equal(capMal[0].available_calls, 20);

    // 4. Test Concurrency Cron Circuit Breaker (500/offline -> available=0, recovery -> available=20)
    mockEngine.state.mode = 'fail_500';
    const down = await cronConcurrencyService.syncCapacity();
    assert.equal(down.online, false);
    assert.equal(down.available, 0);

    mockEngine.state.mode = 'normal';
    const up = await cronConcurrencyService.syncCapacity();
    assert.equal(up.online, true);
    assert.equal(up.available, 20);

    // 5. DB Transaction Rollback verification: invalid product_id FK in items causes full order rollback
    const [beforeCnt] = await db.query(`SELECT COUNT(*) AS c FROM orders`);
    await assert.rejects(() => orderRepository.createOrderWithItems({
      business_id: 1,
      external_order_id: 'TX_ROLLBACK_TEST',
      customer_name: 'Rollback',
      customer_phone: '+8801711111111',
      order_total: '500',
      call_status: 'queued',
      resolved_flow_id: 101,
      order_data: {},
      enqueueCall: true
    }, [{ product_id: 999999, external_product_id: 'BAD', product_name: 'Bad', quantity: 1, unit_price: 500, subtotal: 500 }]));
    const [afterCnt] = await db.query(`SELECT COUNT(*) AS c FROM orders`);
    assert.equal(afterCnt[0].c, beforeCnt[0].c);
  });
});
