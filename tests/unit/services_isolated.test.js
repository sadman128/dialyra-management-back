'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it, mock, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/config/database');

after(async () => {
  await db.close().catch(() => {});
});

const authService = require('../../src/auth/service');
const billingService = require('../../src/billing/service');
const billingRepo = require('../../src/billing/repository');
const flowService = require('../../src/flows/service');
const flowRepo = require('../../src/flows/repository');
const productService = require('../../src/products/service');
const productRepo = require('../../src/products/repository');
const businessWebhookService = require('../../src/businessWebhooks/service');
const businessWebhookRepo = require('../../src/businessWebhooks/repository');

describe('Phase 1.6: Isolated Service Logic Unit Tests (Mocked Repos & Engine)', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it('authService enforces email/password presence and rejects forged non-dev tokens', async () => {
    mock.method(authService, '_requestMainEngine', async () => {
      const err = new Error('Unauthorized');
      err.status = 401;
      throw err;
    });

    await assert.rejects(() => authService.login('', 'pass'), { status: 400 });
    await assert.rejects(() => authService.login('a@b.com', ''), { status: 400 });
    await assert.rejects(() => authService.refreshToken(' '), { status: 400 });
    await assert.rejects(() => authService.verifyToken(''), { status: 401 });
    await assert.rejects(() => authService.verifyToken('totally_forged_jwt'), { status: 401 });

    // By default mock_jwt_ must be rejected with 401
    await assert.rejects(() => authService.verifyToken('mock_jwt_123'), { status: 401 });
    await assert.rejects(() => authService.verifyToken('mock_jwt__superuser_123'), { status: 401 });

    // Only honored when explicitly opted in outside production
    const prevAllow = process.env.ALLOW_DEV_MOCK_AUTH;
    const prevEnv = process.env.NODE_ENV;
    process.env.ALLOW_DEV_MOCK_AUTH = 'true';
    process.env.NODE_ENV = 'development';
    try {
      const biz1 = await authService.verifyToken('mock_jwt_123');
      assert.deepEqual(biz1.allowed_business_ids, [1]);

      const biz2 = await authService.verifyToken('mock_jwt_biz2_123');
      assert.deepEqual(biz2.allowed_business_ids, [2]);

      const su = await authService.verifyToken('mock_jwt_superuser_123');
      assert.equal(su.role, 'superuser');

      // Production always overrides ALLOW_DEV_MOCK_AUTH and refuses mock tokens
      process.env.NODE_ENV = 'production';
      await assert.rejects(() => authService.verifyToken('mock_jwt_superuser_123'), { status: 401 });
    } finally {
      process.env.ALLOW_DEV_MOCK_AUTH = prevAllow;
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('billingService guards missing token, formats balance, and degrades gracefully on ECONNREFUSED', async () => {
    await assert.rejects(() => billingService.getBalance('', { id: 1 }, 1), { status: 401 });

    mock.method(billingRepo, 'fetchMyCredits', async () => ({ balance: '999.50', unit: 'BDT' }));
    const ok = await billingService.getBalance('tok', { id: 1, email: 'u@x.com' }, 1);
    assert.equal(ok.balance, '999.50');

    mock.method(billingRepo, 'fetchMyCredits', async () => {
      throw new Error('fetch failed ECONNREFUSED');
    });
    const fallback = await billingService.getBalance('tok', { id: 1 }, 1, true);
    assert.equal(fallback.billing_account._dev_fallback, true);
  });

  it('flowService resolves product flow override vs default fallback and dynamic DTMF intents', async () => {
    mock.method(flowRepo, 'getFlowMappingForProducts', async () => ({ flow_id: 202, product_id: 2, product_name: 'Watch' }));
    const mapped = await flowService.determineFlowForOrder({
      businessId: 1,
      resolvedItems: [{ product_id: 2 }],
      defaultFlowId: 101
    });
    assert.equal(mapped.flowId, 202);
    assert.equal(mapped.assignedFrom, 'product_flow_list');

    mock.method(flowRepo, 'getFlowMappingForProducts', async () => null);
    const def = await flowService.determineFlowForOrder({
      businessId: 1,
      resolvedItems: [{ product_id: 1 }],
      defaultFlowId: 101
    });
    assert.equal(def.flowId, 101);

    // Dynamic DTMF resolution (Flow #12 uses 9=confirm, 0=cancel)
    mock.method(flowService, 'getFlowNodes', async () => []);
    mock.method(flowRepo, 'fetchFlowByIdFromMainEngine', async () => ({
      id: 12,
      dtmf_map: { '9': 'confirmed', '0': 'cancelled' }
    }));
    assert.equal((await flowService.resolveDtmfIntent(12, '9')).outcome, 'confirmed');
    assert.equal((await flowService.resolveDtmfIntent(12, '0')).outcome, 'cancelled');
    assert.equal((await flowService.resolveDtmfIntent(12, '7')).outcome, 'unrecognized_7');
    assert.equal((await flowService.resolveDtmfIntent(101, '')).outcome, 'no_input');

    // Explicit dtmf_map override
    mock.method(flowRepo, 'fetchFlowByIdFromMainEngine', async () => ({
      id: 999,
      dtmf_map: { '5': 'confirmed', '8': 'transferred' }
    }));
    assert.equal((await flowService.resolveDtmfIntent(999, '5')).outcome, 'confirmed');
    assert.equal((await flowService.resolveDtmfIntent(999, '8')).outcome, 'transferred');
  });

  it('productService enforces catalog prices strictly instead of vendor payload prices', async () => {
    const empty = await productService.validateAndResolveProducts(1, []);
    assert.equal(empty.error, 'EMPTY_LINE_ITEMS');

    mock.method(productRepo, 'findByExternalIds', async () => [
      { id: 1, external_product_id: '101', name: 'Master Jacket', price: '1500.00' }
    ]);
    let asyncInserted = [];
    mock.method(productRepo, 'insertMissingProductsBatch', async (_bizId, items) => {
      asyncInserted = items;
    });

    const missing = await productService.validateAndResolveProducts(1, [
      { product_id: '101', quantity: 1 },
      { product_id: '999', name: 'New Item', price: '250.00', quantity: 1 }
    ]);
    assert.equal(missing.isValid, true);
    assert.equal(missing.resolvedItems.length, 2);
    assert.equal(missing.resolvedItems[1].external_product_id, '999');
    await new Promise((r) => setImmediate(r));
    assert.equal(asyncInserted.length, 1);
    assert.equal(asyncInserted[0].external_product_id, '999');

    const valid = await productService.validateAndResolveProducts(1, [
      { product_id: '101', quantity: 3, price: '1.00' } // Attempted price tampering to 1.00
    ]);
    assert.equal(valid.isValid, true);
    assert.equal(valid.resolvedItems[0].unit_price, 1500);
    assert.equal(valid.resolvedItems[0].subtotal, 4500);
  });

  it('blocks cross-tenant IDOR & mass assignment in businessWebhooks fallback store (BUG-04 regression)', async () => {
    mock.method(businessWebhookRepo, 'createWebhook', async () => { throw new Error('offline'); });
    mock.method(businessWebhookRepo, 'fetchWebhookById', async () => { throw new Error('offline'); });
    mock.method(businessWebhookRepo, 'updateWebhook', async () => { throw new Error('offline'); });
    mock.method(businessWebhookRepo, 'deleteWebhook', async () => { throw new Error('offline'); });

    const createdForBiz2 = await businessWebhookService.createWebhook('tok', {
      name: 'Biz2 Hook',
      url: 'https://example.com/hook',
      id: 99999,
      created_by_user_id: 999
    }, { id: 2 }, 2);
    assert.notEqual(createdForBiz2.id, 99999);

    // Cross-tenant read/update/delete must all fail cleanly
    await assert.rejects(() => businessWebhookService.getWebhook('tok', createdForBiz2.id, 1), { status: 404 });
    await assert.rejects(() => businessWebhookService.updateWebhook('tok', createdForBiz2.id, { name: 'Hijacked' }, { id: 1 }, 1), { status: 404 });

    // Owner update must strip immutable mass-assigned fields (business_id, id)
    const updatedByBiz2 = await businessWebhookService.updateWebhook('tok', createdForBiz2.id, {
      name: 'Safe Rename',
      business_id: 1,
      id: 1
    }, { id: 2 }, 2);
    assert.equal(updatedByBiz2.business_id, 2);
    assert.equal(updatedByBiz2.id, createdForBiz2.id);
    assert.equal(updatedByBiz2.name, 'Safe Rename');
  });
});
