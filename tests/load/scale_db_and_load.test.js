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

const BIZ1_HEADER = { Authorization: 'Bearer test_valid_token_biz1' };

async function reqHttp(method, reqPath, body = null, headers = {}) {
  const start = performance.now();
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
  return { status: res.status, body: json, latencyMs: performance.now() - start };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

describe('Phases 3, 10 & 11: Large Scale (10k Rows), DB Constraints & Throughput Load Suite', () => {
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
    appServer = await new Promise((resolve) => {
      const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${appServer.address().port}`;
  });

  after(async () => {
    await new Promise((r) => appServer.close(r));
    await new Promise((r) => mockEngineServer.close(r));
    await db.close().catch(() => {});
  });

  beforeEach(async () => {
    mockEngine.reset();
    await resetAndSeedTestDatabase(db);
  });

  it('Phase 10: verifies FK cascade deletes, SET NULL preservation, and UNIQUE constraints', async () => {
    // 1. Create order + item + queue + history + unique constraints
    const ordRes = await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'FK_CASCADE_1'
    }));
    assert.equal(ordRes.status, 200);
    const orderId = ordRes.body.db_order_id;

    // Duplicate (business_id, external_order_id) blocked at DB level
    await assert.rejects(
      () => db.query(
        `INSERT INTO orders (business_id, external_order_id, customer_name, customer_phone, resolved_flow_id)
         VALUES (1, 'FK_CASCADE_1', 'Dup', '+8801711111111', 101)`
      ),
      (err) => err.code === 'ER_DUP_ENTRY'
    );

    // Record history + verify duplicate call_session_id blocked at DB level
    await db.query(
      `INSERT INTO call_history (business_id, order_id, call_session_id, attempt_number, call_status, customer_response)
       VALUES (1, ?, 'uq-sess-1', 1, 'completed', 'confirmed')`,
      [orderId]
    );
    await assert.rejects(
      () => db.query(
        `INSERT INTO call_history (business_id, order_id, call_session_id, attempt_number, call_status, customer_response)
         VALUES (1, ?, 'uq-sess-1', 1, 'completed', 'confirmed')`,
        [orderId]
      ),
      (err) => err.code === 'ER_DUP_ENTRY'
    );

    // Product delete sets order_items.product_id = NULL without losing historical line item
    await db.query('DELETE FROM products WHERE id = 1');
    const [oiSurviving] = await db.query('SELECT id, product_id FROM order_items WHERE order_id = ?', [orderId]);
    assert.equal(oiSurviving.length, 1);
    assert.equal(oiSurviving[0].product_id, null);

    // Order delete cascades to order_items, call_queue, and call_history cleanly (0 orphans)
    await db.query('DELETE FROM orders WHERE id = ?', [orderId]);
    const [[oiAfter]] = await db.query('SELECT COUNT(*) AS c FROM order_items WHERE order_id = ?', [orderId]);
    const [[cqAfter]] = await db.query('SELECT COUNT(*) AS c FROM call_queue WHERE order_id = ?', [orderId]);
    const [[chAfter]] = await db.query('SELECT COUNT(*) AS c FROM call_history WHERE order_id = ?', [orderId]);
    assert.equal(oiAfter.c, 0);
    assert.equal(cqAfter.c, 0);
    assert.equal(chAfter.c, 0);
  });

  it('Phase 3 & 11: seeds 10,000 orders + 10,000 call_history rows, benchmarks pagination/search/metrics, verifies indexes & exposes BUG-05', async () => {
    const TOTAL_ROWS = 10000;
    const BATCH = 1000;
    const statuses = ['confirmed', 'cancelled', 'queued', 'retry_scheduled', 'failed'];

    for (let offset = 0; offset < TOTAL_ROWS; offset += BATCH) {
      const orderValues = [];
      for (let i = 1; i <= BATCH; i++) {
        const idNum = offset + i;
        const st = statuses[idNum % statuses.length];
        orderValues.push([
          1,
          `BULK_${idNum}`,
          `Customer_${idNum}`,
          `+88017${String(idNum).padStart(8, '0')}`,
          'Dhaka Bangladesh',
          (500 + (idNum % 2500)).toFixed(2),
          st,
          st === 'confirmed' || st === 'cancelled' ? 1 : 0,
          101
        ]);
      }
      await db.query(
        `INSERT INTO orders (business_id, external_order_id, customer_name, customer_phone, delivery_address, order_total, call_status, retry_count, resolved_flow_id) VALUES ?`,
        [orderValues]
      );
    }

    const [insertedOrders] = await db.query(`SELECT id, call_status FROM orders WHERE business_id = 1 ORDER BY id ASC`);
    assert.equal(insertedOrders.length, TOTAL_ROWS);

    for (let offset = 0; offset < TOTAL_ROWS; offset += BATCH) {
      const slice = insertedOrders.slice(offset, offset + BATCH);
      const histValues = slice.map((o, idx) => [
        1,
        o.id,
        `bulk-sess-${offset + idx}`,
        1,
        o.call_status === 'failed' ? 'failed' : 'completed',
        o.call_status === 'confirmed' ? 'confirmed' : (o.call_status === 'cancelled' ? 'cancelled' : 'no_answer'),
        o.call_status === 'confirmed' ? '1' : null,
        30 + (idx % 60),
        25 + (idx % 50),
        0.45
      ]);
      await db.query(
        `INSERT INTO call_history (business_id, order_id, call_session_id, attempt_number, call_status, customer_response, dtmf_key, duration_seconds, billsec, cost_amount) VALUES ?`,
        [histValues]
      );
    }

    // EXPLAIN index usage on core lookup query
    const [explainRows] = await db.query(
      `EXPLAIN SELECT * FROM orders WHERE business_id = 1 AND call_status = 'confirmed' LIMIT 50`
    );
    assert.ok(explainRows[0].key, `Expected MySQL index key on orders lookup, got: ${JSON.stringify(explainRows[0])}`);

    // Benchmark pagination, filtered search, call-history & dashboard at 10k rows
    const ordPage = await reqHttp('GET', '/api/v1/orders?page=100&limit=50', null, BIZ1_HEADER);
    assert.equal(ordPage.status, 200);
    assert.equal(ordPage.body.total, 10000);
    assert.equal(ordPage.body.data.length, 50);
    assert.ok(ordPage.latencyMs < 1000, `Expected 10k pagination under 1000ms, got ${ordPage.latencyMs}`);

    const searchRes = await reqHttp('GET', '/api/v1/orders?search=Customer_9876', null, BIZ1_HEADER);
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.body.data.some((o) => o.externalOrderId === 'BULK_9876'));

    const chPage = await reqHttp('GET', '/api/v1/call-history?page=100&limit=50', null, BIZ1_HEADER);
    assert.equal(chPage.status, 200);
    assert.equal(chPage.body.total, 10000);

    const metricsRes = await reqHttp('GET', '/api/v1/dashboard/metrics', null, BIZ1_HEADER);
    assert.equal(metricsRes.status, 200);
    assert.ok(metricsRes.latencyMs < 1500, `Expected dashboard metrics under 1500ms, got ${metricsRes.latencyMs}`);

    // BUG-10 regression: page > max on filtered query preserves `status='confirmed'` count (2,000 of 10,000)
    const filteredOutOfRange = await reqHttp('GET', '/api/v1/orders?status=confirmed&page=999&limit=50', null, BIZ1_HEADER);
    assert.equal(filteredOutOfRange.status, 200);
    assert.equal(filteredOutOfRange.body.data.length, 0);
    assert.equal(filteredOutOfRange.body.total, 2000);
  });

  it('Phase 11.2: 120-request concurrent API throughput benchmark meets < 0% error rate & tracks p50/p95/p99', async () => {
    const TOTAL_REQUESTS = 120;
    const CONCURRENCY = 20;
    const latencies = [];
    const statuses = [];

    for (let i = 0; i < TOTAL_REQUESTS; i += CONCURRENCY) {
      const batch = Array.from({ length: CONCURRENCY }, (_, idx) => {
        const n = i + idx;
        if (n % 4 === 0) {
          return reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
            external_order_id: `LOAD_${n}`
          }));
        }
        if (n % 4 === 1) return reqHttp('GET', '/api/v1/orders?page=1&limit=20', null, BIZ1_HEADER);
        if (n % 4 === 2) return reqHttp('GET', '/api/v1/call-history?page=1&limit=20', null, BIZ1_HEADER);
        return reqHttp('GET', '/api/v1/dashboard/metrics', null, BIZ1_HEADER);
      });
      const res = await Promise.all(batch);
      for (const r of res) {
        latencies.push(r.latencyMs);
        statuses.push(r.status);
      }
    }

    latencies.sort((a, b) => a - b);
    const errors = statuses.filter((s) => s >= 500 || s === 0).length;
    const p50 = percentile(latencies, 50);
    const p95 = percentile(latencies, 95);
    const p99 = percentile(latencies, 99);

    console.log(`[LOAD_BENCHMARK] n=${TOTAL_REQUESTS} concurrency=${CONCURRENCY} errors=${errors} p50=${p50}ms p95=${p95}ms p99=${p99}ms`);
    assert.equal(errors, 0, 'Expected zero 5xx errors under 20-way concurrent API load');
    assert.ok(p95 < 1500, `Expected p95 < 1500ms, got ${p95}ms`);
  });
});
