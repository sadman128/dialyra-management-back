'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const duplicateChecker = require('../../src/calls/inbound/duplicateChecker');
const orderRepository = require('../../src/orders/repository');
const orderService = require('../../src/orders/service');
const storeCallback = require('../../src/utils/storeCallback');
const logService = require('../../src/log/service');
const db = require('../../src/config/database');

const origStoreDispatch = storeCallback.dispatch;
storeCallback.dispatch = async () => ({ sent: true });

test.after(async () => {
  storeCallback.dispatch = origStoreDispatch;
  await logService.flush();
  await db.close();
});

test.beforeEach(() => {
  duplicateChecker._resetForTests();
});

test('payload hash detects identical vs changed payloads and respects TTL', async () => {
  const key = duplicateChecker.buildOrderKey('1b2cc32d', 'order', '2122');
  const h1 = duplicateChecker.computePayloadHash({
    businessCode: '1b2cc32d',
    entity: 'order',
    action: 'create',
    dto: {
      external_order_id: '2122',
      external_order_status: 'abandoned',
      customer_phone: '+8801840041554',
      customer_name: 'Md Rasel',
      order_total: '350.00',
      items: [{ product_id: 56, quantity: 1, price: '350' }]
    }
  });
  const h1SameUpdate = duplicateChecker.computePayloadHash({
    businessCode: '1b2cc32d',
    entity: 'order',
    action: 'update',
    dto: {
      external_order_id: '2122',
      external_order_status: 'abandoned',
      customer_phone: '+8801840041554',
      customer_name: 'Md Rasel',
      order_total: '350.00',
      items: [{ product_id: 56, quantity: 1, price: '350' }]
    }
  });
  const hChanged = duplicateChecker.computePayloadHash({
    businessCode: '1b2cc32d',
    entity: 'order',
    action: 'update',
    dto: {
      external_order_id: '2122',
      external_order_status: 'processing',
      customer_phone: '+8801840041554',
      customer_name: 'Md Rasel',
      order_total: '350.00',
      items: [{ product_id: 56, quantity: 1, price: '350' }]
    }
  });
  const hDelete = duplicateChecker.computePayloadHash({
    businessCode: '1b2cc32d',
    entity: 'order',
    action: 'delete',
    dto: { external_order_id: '2122' }
  });

  assert.equal(h1, h1SameUpdate);
  assert.notEqual(h1, hChanged);
  assert.notEqual(h1, hDelete);

  assert.equal(duplicateChecker.isUnchangedDuplicate(key, h1, 1000), false);
  duplicateChecker.recordPayloadHash(key, h1, 5000, 1000);
  assert.equal(duplicateChecker.isUnchangedDuplicate(key, h1, 2000), true);
  assert.equal(duplicateChecker.isUnchangedDuplicate(key, hChanged, 2000), false);
  // Expired after TTL
  assert.equal(duplicateChecker.isUnchangedDuplicate(key, h1, 7000), false);
});

test('enqueueOrderTask serializes rapid create and update on the same order', async () => {
  const key = duplicateChecker.buildOrderKey('1b2cc32d', 'order', '9001');
  const trace = [];

  const t1 = duplicateChecker.enqueueOrderTask(key, async () => {
    trace.push('create_start');
    await new Promise((r) => setTimeout(r, 30));
    trace.push('create_end');
  });
  assert.equal(duplicateChecker.isOrderBusy(key), true);

  const t2 = duplicateChecker.enqueueOrderTask(key, async () => {
    trace.push('update_start');
    await new Promise((r) => setTimeout(r, 10));
    trace.push('update_end');
  });

  await Promise.all([t1, t2]);
  assert.equal(duplicateChecker.isOrderBusy(key), false);
  assert.deepEqual(trace, ['create_start', 'create_end', 'update_start', 'update_end']);
});

test('abandoned order does not block real order, while active queued order suppresses second concurrent order', async () => {
  const origFindExt = orderRepository.findByExternalOrderId;
  const origFindActive = orderRepository.findActiveCallOrderByPhone;
  const origCreate = orderRepository.createOrderWithItems;

  const dbOrders = [];
  let nextId = 100;

  orderRepository.findByExternalOrderId = async (_bizId, extId) =>
    dbOrders.find((o) => o.external_order_id === String(extId)) || null;

  orderRepository.findActiveCallOrderByPhone = async (_bizId, phone, excludeExtId) =>
    dbOrders.find(
      (o) =>
        o.customer_phone === phone &&
        o.external_order_id !== String(excludeExtId) &&
        ['queued', 'calling', 'retry_scheduled', 'engaged'].includes(o.call_status)
    ) || null;

  orderRepository.createOrderWithItems = async (record) => {
    await new Promise((r) => setTimeout(r, 15));
    const id = nextId++;
    dbOrders.push({ id, ...record });
    return id;
  };

  const business = {
    business_id: 7,
    business_code: '1b2cc32d',
    domain: 'agro.test',
    call_enabled: 1,
    call_delay_mins: 0,
    order_status_actions: {
      abandoned: { action: 'dont_call' },
      processing: { action: 'do_call' }
    }
  };

  try {
    // 1. Abandoned #2119 arrives -> saved as call_suppressed
    const r1 = await orderService.createOrder({
      business,
      dto: { external_order_id: '2119', external_order_status: 'abandoned', customer_name: 'U1', order_total: '350' },
      resolvedItems: [],
      normalizedPhone: '+8801620804519',
      resolvedFlowId: 104
    });
    assert.equal(r1.callStatus, 'call_suppressed');
    assert.equal(r1.queued, false);

    // 2. Real #2120 arrives right after for same phone -> NOT blocked by abandoned #2119!
    // 3. Concurrent #2121 arrives 0ms later for same phone -> serialized behind #2120, sees #2120 is 'queued', and suppresses!
    const [r2, r3] = await Promise.all([
      orderService.createOrder({
        business,
        dto: { external_order_id: '2120', external_order_status: 'processing', customer_name: 'U1', order_total: '350' },
        resolvedItems: [],
        normalizedPhone: '+8801620804519',
        resolvedFlowId: 104
      }),
      orderService.createOrder({
        business,
        dto: { external_order_id: '2121', external_order_status: 'processing', customer_name: 'U1', order_total: '350' },
        resolvedItems: [],
        normalizedPhone: '+8801620804519',
        resolvedFlowId: 104
      })
    ]);

    assert.equal(r2.callStatus, 'queued');
    assert.equal(r2.queued, true);
    assert.equal(r3.callStatus, 'no_auto_call');
    assert.equal(r3.queued, false);
  } finally {
    orderRepository.findByExternalOrderId = origFindExt;
    orderRepository.findActiveCallOrderByPhone = origFindActive;
    orderRepository.createOrderWithItems = origCreate;
  }
});
