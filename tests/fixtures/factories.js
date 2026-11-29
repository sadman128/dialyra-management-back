'use strict';

/**
 * Test Data Factories & Adversarial Payloads
 * Deterministic fake entity builders for custom/WooCommerce webhooks, products, callbacks, and fuzzing.
 */

let seq = 1;

function nextId(prefix = 'ID') {
  return `${prefix}_${Date.now()}_${seq++}`;
}

function buildCustomOrderPayload(overrides = {}) {
  const extId = overrides.external_order_id || nextId('EXT_ORD');
  return {
    external_order_id: extId,
    customer_name: 'Karim Uddin',
    customer_phone: '01711223344',
    delivery_address: 'House 14, Road 6, Banani, Dhaka',
    order_total: '1500.00',
    currency: 'BDT',
    items: [
      { external_product_id: '101', name: 'Test Jacket', quantity: 1, price: '1500' }
    ],
    ...overrides
  };
}

function buildWooOrderPayload(overrides = {}) {
  const numId = overrides.id || (100000 + seq++);
  return {
    id: numId,
    number: String(numId),
    order_key: `wc_order_${numId}`,
    total: '3500.00',
    currency: 'BDT',
    billing: {
      first_name: 'Nadia',
      last_name: 'Islam',
      phone: '+8801811223344',
      address_1: 'Flat 3A, Gulshan 2',
      city: 'Dhaka',
      country: 'BD'
    },
    line_items: [
      { id: 1, product_id: 102, name: 'Test Watch VIP', quantity: 1, price: 3500, total: '3500.00' }
    ],
    ...overrides
  };
}

function buildCallbackPayload(orderId, overrides = {}) {
  return {
    call_session_id: overrides.call_session_id || nextId('SES'),
    order_id: orderId,
    dtmf_value: '1',
    duration_seconds: 25,
    billsec: 20,
    hangup_cause: 'NORMAL_CLEARING',
    ...overrides
  };
}

const ADVERSARIAL_STRINGS = {
  sqli: [
    "' OR '1'='1",
    "1; DROP TABLE orders; --",
    "' UNION SELECT NULL,NULL,NULL --",
    "1' AND (SELECT * FROM (SELECT(SLEEP(0.2)))a)--"
  ],
  xss: [
    '<script>alert(1)</script>',
    '"><img src=x onerror=alert(document.cookie)>',
    'javascript:alert(1)'
  ],
  pathTraversal: [
    '../../../etc/passwd',
    '..\\..\\..\\windows\\win.ini',
    '%2e%2e%2f%2e%2e%2fetc%2fpasswd'
  ],
  ssrf: [
    'http://127.0.0.1:3306',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd'
  ],
  unicodeAndControl: [
    'রহিম উদ্দিন বাংলা টেস্ট',
    'محمد علي 🎉🚀',
    '张伟\u0000nullbyte',
    '\x00\x01\x02\r\ncontrol'
  ],
  longString10k: 'A'.repeat(10500)
};

module.exports = {
  nextId,
  buildCustomOrderPayload,
  buildWooOrderPayload,
  buildCallbackPayload,
  ADVERSARIAL_STRINGS
};
