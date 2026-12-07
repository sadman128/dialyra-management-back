'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const storeCallback = require('../../src/utils/storeCallback');

test('storeCallback.dispatch skips cleanly when callback_url is absent', async () => {
  const res = await storeCallback.dispatch({ id: 1, callback_url: null, callback_secret: null }, {
    event: 'dialyra.order_received',
    order_id: '1001'
  });
  assert.equal(res.sent, false);
  assert.equal(res.skipped, true);
});

test('storeCallback.dispatch sends X-Dialyra-Callback-Token and X-Dialyra-Signature headers', async (t) => {
  const originalFetch = global.fetch;
  let capturedUrl = null;
  let capturedOptions = null;

  global.fetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return { ok: true, status: 200 };
  };

  t.after(() => {
    global.fetch = originalFetch;
  });

  const res = await storeCallback.dispatch(
    {
      id: 1,
      callback_url: 'https://93.184.216.34/wp-json/dialyra/v1/order-callback',
      callback_secret: 'my-secret-token-123'
    },
    {
      event: 'dialyra.call_confirmed',
      order_id: '5501',
      call_status: 'confirmed',
      message: 'Order confirmed by customer.'
    }
  );

  assert.equal(res.sent, true);
  assert.equal(res.statusCode, 200);
  assert.equal(capturedUrl, 'https://93.184.216.34/wp-json/dialyra/v1/order-callback');
  assert.equal(capturedOptions.method, 'POST');
  assert.equal(capturedOptions.headers['X-Dialyra-Callback-Token'], 'my-secret-token-123');
  assert.ok(capturedOptions.headers['X-Dialyra-Signature'].startsWith('sha256='));

  const parsed = JSON.parse(capturedOptions.body);
  assert.equal(parsed.order_id, '5501');
  assert.equal(parsed.call_status, 'confirmed');
  assert.equal(parsed.event, 'dialyra.call_confirmed');
  assert.match(parsed.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/);
});

test('storeCallback.dispatch catches network errors without throwing', async (t) => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  t.after(() => {
    global.fetch = originalFetch;
  });

  const res = await storeCallback.dispatch(
    {
      id: 1,
      callback_url: 'https://93.184.216.34/wp-json/dialyra/v1/order-callback',
      callback_secret: null
    },
    { event: 'dialyra.call_failed', order_id: '5502' }
  );

  assert.equal(res.sent, false);
  assert.equal(res.error, 'ECONNREFUSED');
});
