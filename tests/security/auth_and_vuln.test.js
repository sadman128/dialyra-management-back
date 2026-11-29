'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { ensureTestDatabase, resetAndSeedTestDatabase } = require('../fixtures/testDb');
const { createMockMainEngine } = require('../fixtures/mockMainEngine');
const { buildCustomOrderPayload, ADVERSARIAL_STRINGS } = require('../fixtures/factories');

let db;
let app;
let appServer;
let baseUrl;
let mockEngine;
let mockEngineServer;

const BIZ1_TOKEN = 'test_valid_token_biz1';
const BIZ2_TOKEN = 'test_valid_token_biz2';

async function reqHttp(method, reqPath, body = null, headers = {}) {
  const opts = {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    }
  };
  if (body !== null) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${reqPath}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body: json, raw: text };
}

describe('Phases 7 & 8: Authentication, Authorization (BOLA/IDOR) & Security Vulnerability Suite', () => {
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

  it('Phase 7.1: enforces JWT auth across protected endpoints and documents public /audio/:id/stream bypass (BUG-01)', async () => {
    const protectedEndpoints = [
      ['GET', '/api/v1/auth/me'],
      ['GET', '/api/v1/orders'],
      ['GET', '/api/v1/products'],
      ['GET', '/api/v1/business-settings'],
      ['GET', '/api/v1/call-history'],
      ['GET', '/api/v1/dashboard/metrics'],
      ['GET', '/api/v1/billing/balance'],
      ['GET', '/api/v1/sip-trunks'],
      ['GET', '/api/v1/business-webhooks'],
      ['GET', '/api/v1/flows'],
      ['GET', '/api/v1/departments'],
      ['GET', '/api/v1/agents'],
      ['GET', '/api/v1/extensions'],
      ['POST', '/api/v1/test-tools/originate'],
      ['GET', '/api/v1/audio']
    ];

    for (const [method, url] of protectedEndpoints) {
      const noAuth = await reqHttp(method, url);
      assert.equal(noAuth.status, 401, `${method} ${url} should return 401 without token`);

      const expired = await reqHttp(method, url, null, { Authorization: 'Bearer expired_token_abc' });
      assert.equal(expired.status, 401, `${method} ${url} should return 401 with expired token`);

      const tampered = await reqHttp(method, url, null, { Authorization: 'Bearer tampered.jwt.sig' });
      assert.equal(tampered.status, 401, `${method} ${url} should return 401 with tampered token`);
    }

    // BUG-02 regression: GET /api/v1/audio/:id/stream requires valid auth
    const audioNoAuth = await reqHttp('GET', '/api/v1/audio/1/stream');
    assert.equal(audioNoAuth.status, 401);

    const audioBadToken = await reqHttp('GET', '/api/v1/audio/1/stream?token=tampered.jwt');
    assert.equal(audioBadToken.status, 401);
  });

  it('Phase 7.2: blocks forged mock_jwt__superuser_ token by default (BUG-01 regression)', async () => {
    const forgedSuperuserHeaders = {
      Authorization: 'Bearer mock_jwt__superuser_any_suffix',
      'X-Business-ID': '2'
    };
    const res = await reqHttp('GET', '/api/v1/business-settings', null, forgedSuperuserHeaders);
    assert.equal(res.status, 401);
  });

  it('Phase 7.3: invalidates Bearer token immediately on /auth/logout (BUG-11 regression)', async () => {
    const validTokenHeader = { Authorization: 'Bearer real_engine_jwt_valid' };
    const beforeLogout = await reqHttp('GET', '/api/v1/auth/me', null, validTokenHeader);
    assert.equal(beforeLogout.status, 200);

    const logout = await reqHttp('POST', '/api/v1/auth/logout', {}, validTokenHeader);
    assert.equal(logout.status, 200);

    const afterLogout = await reqHttp('GET', '/api/v1/auth/me', null, validTokenHeader);
    assert.equal(afterLogout.status, 401);
  });

  it('Phase 7.4: enforces BOLA/IDOR tenant boundaries on DB routes while documenting unauthenticated/cross-tenant gaps (BUG-02)', async () => {
    // Seed an order under Business #2 directly via Biz #2 webhook
    await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_2', {
      order_id: 'BIZ2_ORD_1',
      customer_name: 'Tenant Two Buyer',
      phone: '01811223344',
      address: 'Chattogram',
      items: [{ product_id: '201', name: 'Biz2 Item', quantity: 1, price: 2200 }],
      total: 2200
    });
    const [b2Rows] = await db.query(`SELECT id FROM orders WHERE business_id = 2 AND external_order_id = 'BIZ2_ORD_1'`);
    const b2OrderId = b2Rows[0].id;

    // Business #1 attempts X-Business-ID: 2 escalation -> blocked 403
    const esc = await reqHttp('GET', '/api/v1/orders', null, {
      Authorization: `Bearer ${BIZ1_TOKEN}`,
      'X-Business-ID': '2'
    });
    assert.equal(esc.status, 403);

    // Business #1 attempts direct IDOR on Business #2 order detail & manual retry -> blocked 404/400
    const idorRead = await reqHttp('GET', `/api/v1/orders/${b2OrderId}`, null, {
      Authorization: `Bearer ${BIZ1_TOKEN}`
    });
    assert.equal(idorRead.status, 404);

    const idorRetry = await reqHttp('POST', `/api/v1/orders/${b2OrderId}/retry`, {}, {
      Authorization: `Bearer ${BIZ1_TOKEN}`
    });
    assert.ok([400, 404].includes(idorRetry.status));

    // Public SIP health endpoint must NOT leak business-specific counts or accept ?business_id override
    const sipLeak = await reqHttp('GET', '/api/v1/sip-trunks/health/status?business_id=2');
    assert.equal(sipLeak.status, 200);
    assert.equal(sipLeak.body.active_trunks_count, undefined);
    assert.equal(sipLeak.body.business_id, undefined);
  });

  it('Phase 7.5: rejects unauthenticated / forged /api/v1/dialyra-callback spoofing with 401 (BUG-03 regression)', async () => {
    await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'SPOOF_TARGET_1'
    }));
    const [rows] = await db.query(`SELECT id FROM orders WHERE external_order_id = 'SPOOF_TARGET_1'`);
    const orderId = rows[0].id;

    const spoofed = await reqHttp('POST', '/api/v1/dialyra-callback', {
      call_session_id: `spoof_${Date.now()}`,
      order_id: orderId,
      dtmf_value: '2'
    });
    assert.equal(spoofed.status, 401);

    // Legitimate HMAC-SHA256 signed Main Engine callback succeeds cleanly
    const crypto = require('node:crypto');
    const cbPayload = JSON.stringify({ call_session_id: `signed_${Date.now()}`, order_id: orderId, dtmf_value: '1' });
    const secret = process.env.DIALYRA_CALLBACK_SECRET || process.env.DIALYRA_ACCESS_TOKEN;
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(cbPayload).digest('hex')}`;
    const validSigned = await reqHttp('POST', '/api/v1/dialyra-callback', cbPayload, { 'X-Dialyra-Signature': sig });
    assert.equal(validSigned.status, 200);
    assert.equal(validSigned.body.customer_response, 'confirmed');
  });

  it('Phase 8.1-8.2: tests SQLi neutralization, stored XSS, startDate SQL error handling, and unvalidated :id path traversal (BUG-04)', async () => {
    // SQL injection in search & external_order_id
    const sqliSearch = await reqHttp('GET', `/api/v1/orders?search=${encodeURIComponent(ADVERSARIAL_STRINGS.sqli)}`, null, {
      Authorization: `Bearer ${BIZ1_TOKEN}`
    });
    assert.equal(sqliSearch.status, 200);
    assert.equal(sqliSearch.body.data.length, 0);

    // BUG-09 regression: Invalid startDate in call-history must return 400 (never 500)
    const badDate = await reqHttp('GET', `/api/v1/call-history?startDate=${encodeURIComponent("not-a-date'")}`, null, {
      Authorization: `Bearer ${BIZ1_TOKEN}`
    });
    assert.equal(badDate.status, 400);

    // Stored XSS string in customer_name via webhook (check DB & API don't crash)
    const xssRes = await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'XSS_ORD_1',
      customer_name: ADVERSARIAL_STRINGS.xss[0]
    }));
    assert.equal(xssRes.status, 200);

    // BUG-08 regression: Type confusion (array instead of string) returns clean 400/422, NEVER 500
    const typeConfusionRes = await reqHttp('POST', '/api/v1/inbound/webhook/custom/test_biz_1', buildCustomOrderPayload({
      external_order_id: 'XSS_ORD_ARR',
      customer_name: ADVERSARIAL_STRINGS.xss
    }));
    assert.ok([400, 422].includes(typeConfusionRes.status), `Expected 400/422 on non-string customer_name, got ${typeConfusionRes.status}`);

    // BUG-09 regression: Unvalidated path param `:id` traversal rejected with 400 across proxy routes
    const travRes = await reqHttp('GET', '/api/v1/departments/..%2F..%2Fbilling%2Fmy-credits', null, {
      Authorization: `Bearer ${BIZ1_TOKEN}`
    });
    assert.equal(travRes.status, 400);
    const engineHit = mockEngine.state.requestsLog.find((r) => r.path.includes('billing'));
    assert.equal(engineHit, undefined, 'Traversal parameter must never reach Main Engine HTTP client');

    // BUG-13 regression: JSON array body rejected cleanly with 400 on object endpoints (even when fields optional)
    const arrProd = await reqHttp('PUT', '/api/v1/products/1', ['bad'], { Authorization: `Bearer ${BIZ1_TOKEN}` });
    assert.equal(arrProd.status, 400);
    assert.equal(arrProd.body.error, 'INVALID_PAYLOAD');
  });

  it('Phase 8.3-8.6: verifies SSRF risk on webhooks, audio upload MIME bypass, prototype pollution resilience, headers, and xlsx CVE', async () => {
    // BUG-04 regression: SSRF URLs (metadata, loopback, RFC1918, non-http) rejected with 400
    const ssrf = await reqHttp('POST', '/api/v1/business-webhooks', {
      name: 'Cloud Meta SSRF',
      url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      events: ['call.completed']
    }, { Authorization: `Bearer ${BIZ1_TOKEN}` });
    assert.equal(ssrf.status, 400);

    const ssrfLocal = await reqHttp('POST', '/api/v1/business-webhooks', {
      name: 'Loopback SSRF',
      url: 'http://127.0.0.1:22/',
      events: ['call.completed']
    }, { Authorization: `Bearer ${BIZ1_TOKEN}` });
    assert.equal(ssrfLocal.status, 400);

    // Prototype Pollution test
    const protoRes = await reqHttp('PUT', '/api/v1/business-settings', JSON.stringify({
      call_delay_mins: 3,
      __proto__: { pollutedByTest: true }
    }), { Authorization: `Bearer ${BIZ1_TOKEN}` });
    assert.equal(protoRes.status, 200);
    assert.equal(({}).pollutedByTest, undefined);

    // BUG-02 regression: Arbitrary executable bytes uploaded as audio must be rejected with 415
    const form = new FormData();
    form.append('name', 'evil.exe');
    form.append('file', new Blob([Buffer.from('MZ_FAKE_PE_HEADER_BINARY')], { type: 'application/octet-stream' }), 'payload.exe');
    const upRes = await fetch(`${baseUrl}/api/v1/audio/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${BIZ1_TOKEN}` },
      body: form
    });
    assert.equal(upRes.status, 415);

    // BUG-13 regression: Security headers set and CORS is not unrestricted wildcard by default in hardened server
    const hdrRes = await reqHttp('GET', '/health');
    assert.equal(hdrRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hdrRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(hdrRes.headers.get('x-powered-by'), null);
    assert.notEqual(hdrRes.headers.get('access-control-allow-origin'), '*');

    // BUG-05 regression: vulnerable xlsx package must be removed from dependencies
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
    assert.equal(pkg.dependencies.xlsx, undefined);
    assert.equal(fs.existsSync(path.join(__dirname, '../../node_modules/xlsx')), false);
  });
});
