# Phase 1: Standalone Payload Module & Canonical Order DTO Contract
**Roadmap Step:** Phase 1 of 6 (Build First)  
**Document Version:** 4.2.0 (Java-Service Architecture & Comprehensive Canonical DTO)  
**File Location:** `backend/plan/part-1-module.md`  
**Target Code Directory:** `backend/src/payload_modules/woohookV11.3.1/`

---

## 1. Enterprise Service / Library Package Architecture

The Payload Module is an **isolated, standalone library package** inspired by Java Service Classes (`IPayloadModule`):
* **Decoupled Package:** It lives in its own directory (`woohookV11.3.1/`) with zero dependency on the rest of the application. It can be published as an independent library or copied into another microservice.
* **Zero Database Access:** The module **NEVER** connects to MySQL, runs queries, or saves data.
* **Zero Backend Core Imports:** The module does not import `config/`, `database.js`, or backend services.
* **Determinator Interaction:** The Determinator treats the module as a pluggable library service, invoking its contract methods:
  1. `parseRequest(rawBody, headers)`: Translates vendor raw JSON $\rightarrow$ **Comprehensive Canonical Order DTO** (or Ping ACK).
  2. `formatReply(result)`: Formats the vendor-specific HTTP acknowledgment response.

```
┌─────────────────────────────────────────────────────────┐
│                 IPayloadModule CONTRACT                 │
├─────────────────────────────────────────────────────────┤
│ + system: string                                        │
│ + supportedMajorVersion: string                         │
│ + parseRequest(rawBody: any, headers: any): ParseResult │
│ + formatReply(result: DomainResult): HttpResponse       │
└─────────────────────────────────────────────────────────┘
```

---

## 2. Comprehensive Canonical Order DTO (Hold All Information)

Rather than dropping rich vendor data, the module captures and normalizes **100% of available vendor information** into our standardized, backend-readable format. 

This ensures complete future-proofing: customer notes, emails, item variations, postal codes, and shipping lines are preserved in the database (`orders.order_data` JSON column) without needing schema migrations later.

```json
{
  "external_order_id": "10422",
  "customer_name": "Shahena Akter",
  "customer_phone": "01711234567",
  "order_total": "1560.00",
  "currency": "BDT",
  "payment_method": "cod",
  "delivery_address": "House 12, Road 4, Apt 3B, Dhaka 1209, BD",

  "order": {
    "external_id": "10422",
    "order_number": "10422",
    "order_key": "wc_order_58d2d4e864b53",
    "status": "processing",
    "currency": "BDT",
    "total_amount": "1560.00",
    "subtotal_amount": "1500.00",
    "discount_amount": "0.00",
    "shipping_amount": "60.00",
    "tax_amount": "0.00",
    "payment_method": "cod",
    "payment_method_title": "Cash on delivery",
    "customer_note": "Please call before delivery, doorbell is broken",
    "created_at": "2026-11-21T17:15:00",
    "modified_at": "2026-11-21T17:15:05"
  },

  "customer": {
    "id": "12",
    "name": "Shahena Akter",
    "phone": "01711234567",
    "email": "shahena@example.com",
    "billing_address": {
      "first_name": "Shahena",
      "last_name": "Akter",
      "company": "",
      "address_1": "House 12, Road 4",
      "address_2": "Apt 3B",
      "city": "Dhaka",
      "state": "Dhaka",
      "postcode": "1209",
      "country": "BD",
      "email": "shahena@example.com",
      "phone": "01711234567"
    },
    "shipping_address": {
      "first_name": "Shahena",
      "last_name": "Akter",
      "company": "",
      "address_1": "House 12, Road 4",
      "address_2": "Apt 3B",
      "city": "Dhaka",
      "state": "Dhaka",
      "postcode": "1209",
      "country": "BD",
      "phone": "01711234567"
    }
  },

  "items": [
    {
      "product_id": "450",
      "variation_id": "0",
      "sku": "PRD-101",
      "product_name": "Organic Mustard Oil 1L",
      "quantity": 1,
      "unit_price": "380.00",
      "subtotal": "380.00",
      "total": "380.00",
      "meta_data": []
    },
    {
      "product_id": "452",
      "variation_id": "0",
      "sku": "PRD-103",
      "product_name": "Premium Saffron Gold Pack",
      "quantity": 1,
      "unit_price": "1120.00",
      "subtotal": "1120.00",
      "total": "1120.00",
      "meta_data": []
    }
  ],

  "shipping_lines": [
    {
      "id": "85",
      "method_title": "Inside Dhaka Delivery",
      "method_id": "flat_rate",
      "total": "60.00"
    }
  ],

  "coupon_lines": [],
  "raw_meta": {}
}
```

---

## 3. Module Implementation (`woohookV11.3.1/index.js`)

```javascript
class WooHookV11_3_1_Module {
  constructor() {
    this.system = 'woocommerce';
    this.supportedMajorVersion = '11.x';
  }

  parseRequest(rawBody, headers = {}) {
    // 1. Detect Webhook Handshake Ping
    const topic = headers['x-wc-webhook-topic'] || '';
    if (topic.includes('webhook_delivery') || rawBody.webhook_id) {
      return {
        success: true,
        isPing: true,
        webhook_id: rawBody.webhook_id || null,
        message: 'Handshake ping recognized.'
      };
    }

    // 2. Validate Root Structure
    if (!rawBody || typeof rawBody !== 'object') {
      return { success: false, error: 'INVALID_PAYLOAD_BODY' };
    }

    const externalOrderId = rawBody.id || rawBody.number;
    if (!externalOrderId) {
      return { success: false, error: 'MISSING_ORDER_ID' };
    }

    // 3. Extract Customer & Phone
    const billing = rawBody.billing || {};
    const shipping = rawBody.shipping || {};
    const customerName = `${billing.first_name || shipping.first_name || ''} ${billing.last_name || shipping.last_name || ''}`.trim() || 'Valued Customer';
    const phone = (billing.phone || shipping.phone || '').trim();
    if (!phone) {
      return { success: false, error: 'MISSING_CUSTOMER_PHONE' };
    }

    // 4. Extract Full Structured Address
    const addr = shipping.address_1 ? shipping : billing;
    const formattedAddress = [
      addr.address_1,
      addr.address_2,
      addr.city,
      addr.postcode,
      addr.country
    ].filter(Boolean).join(', ');

    // 5. Extract Line Items with Variations & Metadata
    const items = (rawBody.line_items || []).map((item) => ({
      product_id: String(item.product_id || item.id || ''),
      variation_id: String(item.variation_id || 0),
      sku: item.sku ? String(item.sku).trim() : String(item.product_id || ''),
      product_name: item.name ? String(item.name).trim() : 'Product Item',
      quantity: Number(item.quantity) || 1,
      unit_price: item.price !== undefined ? String(item.price) : '0.00',
      subtotal: item.subtotal !== undefined ? String(item.subtotal) : '0.00',
      total: item.total !== undefined ? String(item.total) : '0.00',
      meta_data: item.meta_data || []
    }));

    // 6. Assemble Comprehensive Canonical Order DTO
    const canonicalDTO = {
      // Top-level indexed fields for core backend
      external_order_id: String(externalOrderId),
      customer_name: customerName,
      customer_phone: phone,
      order_total: rawBody.total !== undefined ? String(rawBody.total) : '0.00',
      currency: rawBody.currency ? String(rawBody.currency).toUpperCase() : 'BDT',
      payment_method: rawBody.payment_method ? String(rawBody.payment_method).toLowerCase() : 'cod',
      delivery_address: formattedAddress,

      // Complete structured order details
      order: {
        external_id: String(externalOrderId),
        order_number: String(rawBody.number || externalOrderId),
        order_key: rawBody.order_key || null,
        status: rawBody.status || 'processing',
        currency: rawBody.currency ? String(rawBody.currency).toUpperCase() : 'BDT',
        total_amount: rawBody.total !== undefined ? String(rawBody.total) : '0.00',
        subtotal_amount: rawBody.subtotal !== undefined ? String(rawBody.subtotal) : '0.00',
        discount_amount: rawBody.discount_total !== undefined ? String(rawBody.discount_total) : '0.00',
        shipping_amount: rawBody.shipping_total !== undefined ? String(rawBody.shipping_total) : '0.00',
        tax_amount: rawBody.total_tax !== undefined ? String(rawBody.total_tax) : '0.00',
        payment_method: rawBody.payment_method ? String(rawBody.payment_method).toLowerCase() : 'cod',
        payment_method_title: rawBody.payment_method_title || 'Cash on delivery',
        customer_note: rawBody.customer_note || '',
        created_at: rawBody.date_created || new Date().toISOString(),
        modified_at: rawBody.date_modified || new Date().toISOString()
      },

      customer: {
        id: String(rawBody.customer_id || 0),
        name: customerName,
        phone: phone,
        email: billing.email || rawBody.customer_email || '',
        billing_address: {
          first_name: billing.first_name || '',
          last_name: billing.last_name || '',
          company: billing.company || '',
          address_1: billing.address_1 || '',
          address_2: billing.address_2 || '',
          city: billing.city || '',
          state: billing.state || '',
          postcode: billing.postcode || '',
          country: billing.country || 'BD',
          email: billing.email || '',
          phone: billing.phone || ''
        },
        shipping_address: {
          first_name: shipping.first_name || billing.first_name || '',
          last_name: shipping.last_name || billing.last_name || '',
          company: shipping.company || '',
          address_1: shipping.address_1 || billing.address_1 || '',
          address_2: shipping.address_2 || billing.address_2 || '',
          city: shipping.city || billing.city || '',
          state: shipping.state || billing.state || '',
          postcode: shipping.postcode || billing.postcode || '',
          country: shipping.country || billing.country || 'BD',
          phone: shipping.phone || billing.phone || ''
        }
      },

      items,
      shipping_lines: (rawBody.shipping_lines || []).map((s) => ({
        id: String(s.id || ''),
        method_title: s.method_title || '',
        method_id: s.method_id || '',
        total: s.total !== undefined ? String(s.total) : '0.00'
      })),
      coupon_lines: rawBody.coupon_lines || [],
      raw_meta: rawBody.meta_data || []
    };

    return {
      success: true,
      isPing: false,
      data: canonicalDTO
    };
  }

  formatReply(result) {
    if (result.isPing) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: { code: 'webhook_active', message: 'Handshake Verified' }
      };
    }

    if (result.alreadyProcessed) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: { code: 'already_processed', order_id: result.order_id, status: result.order_status }
      };
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: { code: 'order_received', order_id: result.order_id, status: result.order_status }
    };
  }
}

module.exports = new WooHookV11_3_1_Module();
```

---

## 4. Isolated Phase 1 Verification Test

Create `backend/src/payload_modules/woohookV11.3.1/test_module.js` to verify the module in complete isolation:

```javascript
const assert = require('assert');
const moduleInstance = require('./index');

console.log('🧪 Running Phase 1 Module Verification Checks...\n');

// Test 1: Webhook Handshake Ping
const pingHeaders = { 'x-wc-webhook-topic': 'action.woocommerce_webhook_delivery' };
const pingBody = { webhook_id: 12345 };
const pingParsed = moduleInstance.parseRequest(pingBody, pingHeaders);
assert.strictEqual(pingParsed.isPing, true, 'Must identify webhook ping');
const pingReply = moduleInstance.formatReply(pingParsed);
assert.strictEqual(pingReply.statusCode, 200, 'Ping must return HTTP 200');
console.log('✅ Test 1: Handshake Ping Handled Successfully');

// Test 2: Order Normalization to Comprehensive Canonical DTO
const sampleWcOrder = {
  id: 10422,
  number: '10422',
  total: '1560.00',
  shipping_total: '60.00',
  currency: 'BDT',
  customer_note: 'Please call before delivery',
  billing: {
    first_name: 'Shahena',
    last_name: 'Akter',
    phone: '01711234567',
    email: 'shahena@example.com',
    address_1: 'House 12, Road 4',
    city: 'Dhaka',
    postcode: '1209'
  },
  line_items: [
    { product_id: 450, sku: 'PRD-101', name: 'Mustard Oil 1L', quantity: 1, price: 380, total: '380.00' }
  ],
  shipping_lines: [
    { id: 85, method_title: 'Dhaka Delivery', total: '60.00' }
  ]
};

const orderParsed = moduleInstance.parseRequest(sampleWcOrder, {});
assert.strictEqual(orderParsed.success, true, 'Parsing order must succeed');
assert.strictEqual(orderParsed.data.external_order_id, '10422');
assert.strictEqual(orderParsed.data.customer_name, 'Shahena Akter');
assert.strictEqual(orderParsed.data.customer_phone, '01711234567');
assert.strictEqual(orderParsed.data.order.customer_note, 'Please call before delivery');
assert.strictEqual(orderParsed.data.customer.email, 'shahena@example.com');
assert.strictEqual(orderParsed.data.shipping_lines.length, 1);
assert.strictEqual(orderParsed.data.items.length, 1);
console.log('✅ Test 2: Raw WooCommerce Order Normalized to Comprehensive Canonical DTO');

// Test 3: Missing Phone Guard
const badOrder = { id: 10423, total: '500.00' };
const badParsed = moduleInstance.parseRequest(badOrder, {});
assert.strictEqual(badParsed.success, false);
assert.strictEqual(badParsed.error, 'MISSING_CUSTOMER_PHONE');
console.log('✅ Test 3: Missing Phone Guard Rejected Cleanly');

console.log('\n🎉 ALL PHASE 1 CHECKS PASSED! Module is ready for Determinator integration.');
```
