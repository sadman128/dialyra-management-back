'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const detector = require('../../src/determinator/detector');
const resolver = require('../../src/determinator/resolver');
const validator = require('../../src/determinator/validator');
const customAdapter = require('../../src/payload_modules/customV1.0.0/index');
const wooAdapter = require('../../src/payload_modules/woohookV11.3.1/index');

describe('Phase 1.4: Determinator Detector, Resolver & Validator Unit Tests', () => {
  it('parses all platform tag variations accurately', () => {
    assert.deepEqual(detector.parsePlatformTag('custom'), { system: 'custom', version: '1.0.0' });
    assert.deepEqual(detector.parsePlatformTag('woocommerce-11-3-1'), { system: 'woocommerce', version: '11.3.1' });
    assert.deepEqual(detector.parsePlatformTag('woocommerce11-3-1'), { system: 'woocommerce', version: '11.3.1' });
    assert.deepEqual(detector.parsePlatformTag('shopify-2026-10'), { system: 'shopify', version: '2026.10' });
    assert.equal(detector.parsePlatformTag(''), null);
    assert.equal(detector.parsePlatformTag(null), null);
  });

  it('detects platform across Tier 1 (URL), Tier 2 (DB), and Tier 3 (Headers/Body)', () => {
    assert.deepEqual(detector.detect({ params: { platform_tag: 'custom' } }), { system: 'custom', version: '1.0.0' });
    assert.deepEqual(detector.detect({ business: { platform: 'woocommerce', platform_version: '11.2.0' } }), { system: 'woocommerce', version: '11.2.0' });
    assert.deepEqual(detector.detect({
      headers: { 'user-agent': 'WooCommerce/11.3.1 Hookshot' },
      body: {}
    }), { system: 'woocommerce', version: '11.3.1' });
    assert.deepEqual(detector.detect({ headers: {}, body: { foo: 'bar' } }), { system: 'unknown', version: 'unknown' });
  });

  it('resolves SemVer cascade and enforces major version 12.x boundary', () => {
    assert.equal(resolver.resolve('custom', '1.0.0').system, 'custom');
    assert.equal(resolver.resolve('woocommerce', '11.3.1').system, 'woocommerce');
    assert.equal(resolver.resolve('woocommerce', '11.9.9').system, 'woocommerce');

    assert.throws(() => resolver.resolve('woocommerce', '12.0.0'), { code: 'MODULE_VERSION_MISMATCH' });
    assert.throws(() => resolver.resolve('shopify', '2026.10'), { code: 'UNSUPPORTED_PLATFORM' });
  });

  it('rejects every malformed or missing canonical order field cleanly', () => {
    const base = () => ({
      external_order_id: 'ORD-100',
      customer_name: 'Karim',
      customer_phone: '01711223344',
      delivery_address: 'Dhaka 1212',
      items: [{ product_id: '101', product_name: 'Jacket', quantity: 1 }],
      order_total: '1500'
    });

    assert.equal(validator.validateCanonicalOrder(base()).isValid, true);
    assert.equal(validator.validateCanonicalOrder(null).error, 'INVALID_CANONICAL_DTO');
    assert.equal(validator.validateCanonicalOrder({ ...base(), external_order_id: ' ' }).error, 'MISSING_ORDER_ID');
    assert.equal(validator.validateCanonicalOrder({ ...base(), customer_name: '---' }).error, 'MISSING_CUSTOMER_NAME');
    assert.equal(validator.validateCanonicalOrder({ ...base(), customer_phone: '' }).error, 'MISSING_CUSTOMER_PHONE');
    assert.equal(validator.validateCanonicalOrder({ ...base(), customer_phone: '123' }).error, 'INVALID_CUSTOMER_PHONE');
    assert.equal(validator.validateCanonicalOrder({ ...base(), customer_phone: '1234567890123456' }).error, 'INVALID_CUSTOMER_PHONE');
    assert.equal(validator.validateCanonicalOrder({ ...base(), delivery_address: 'ab' }).error, 'MISSING_DELIVERY_ADDRESS');
    assert.equal(validator.validateCanonicalOrder({ ...base(), items: [] }).error, 'MISSING_ORDER_ITEMS');
    assert.equal(validator.validateCanonicalOrder({ ...base(), items: [null] }).error, 'INVALID_ITEM_STRUCTURE');
    assert.equal(validator.validateCanonicalOrder({ ...base(), items: [{ quantity: 1 }] }).error, 'MISSING_PRODUCT_IDENTIFIER');
    assert.equal(validator.validateCanonicalOrder({ ...base(), items: [{ product_id: '1', quantity: 0 }] }).error, 'INVALID_ITEM_QUANTITY');
    assert.equal(validator.validateCanonicalOrder({ ...base(), order_total: '' }).error, 'MISSING_ORDER_TOTAL');
    assert.equal(validator.validateCanonicalOrder({ ...base(), order_total: -5 }).error, 'INVALID_ORDER_TOTAL');
  });
});

describe('Phase 1.5: Payload Adapter Modules Unit Tests', () => {
  it('customV1.0.0 handles pings, invalid JSON, arrays, and valid translation', () => {
    assert.equal(customAdapter.parseRequest({ ping: true }).isPing, true);
    assert.equal(customAdapter.parseRequest('{ bad json').error, 'INVALID_JSON_PAYLOAD');
    assert.equal(customAdapter.parseRequest([]).error, 'INVALID_PAYLOAD_BODY');

    const res = customAdapter.parseRequest({
      order_id: 'C-50',
      customer: { first_name: 'Abu', last_name: 'Bakr', phone: '01700000001' },
      shipping_address: { address_1: 'Road 5', city: 'Dhaka' },
      line_items: [{ product_id: 101, name: 'Coat', qty: 2, price: 500 }],
      total_price: 1000
    });
    assert.equal(res.success, true);
    assert.equal(res.data.external_order_id, 'C-50');
    assert.equal(res.data.customer_name, 'Abu Bakr');
    assert.equal(res.data.items[0].quantity, 2);
  });

  it('woohookV11.3.1 handles handshake pings, invalid payloads, and WC fields', () => {
    assert.equal(wooAdapter.parseRequest({ webhook_id: 99 }, { 'x-wc-webhook-topic': 'action.woocommerce_webhook_delivery' }).isPing, true);
    assert.equal(wooAdapter.parseRequest('not json').error, 'INVALID_JSON_PAYLOAD');
    assert.equal(wooAdapter.parseRequest(null).error, 'INVALID_PAYLOAD_BODY');

    const res = wooAdapter.parseRequest({
      id: 777,
      billing: { first_name: 'Sara', last_name: 'Khan', phone: '01800000002', address_1: 'H10', city: 'Sylhet' },
      line_items: [{ product_id: 102, name: 'Watch', quantity: 1, price: 3500 }],
      total: '3500.00'
    });
    assert.equal(res.success, true);
    assert.equal(res.data.external_order_id, '777');
    assert.equal(res.data.customer_name, 'Sara Khan');
  });
});
