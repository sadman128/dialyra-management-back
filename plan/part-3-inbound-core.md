# Phase 3: Core Inbound Order Processing, Catalog Validation & Audit Logging
**Roadmap Step:** Phase 3 of 6 (Build After Phase 2)  
**Document Version:** 4.3.0 (Service-Repository Architecture, Strict Catalog Gate & Comprehensive Logging)  
**File Location:** `backend/plan/part-3-inbound-core.md`  
**Target Code Directory:** `backend/src/log/`, `backend/src/products/`, `backend/src/orders/`, and `backend/src/calls/inbound/`

---

## 1. Architectural Boundaries & Modules

Phase 3 implements clean **Service-Repository** boundaries:

```
backend/src/
├── log/
│   ├── repository.js      # Direct SQL inserts into `log` table
│   └── service.js         # Logging service (success, error, caution) with console mirror
├── products/
│   ├── repository.js      # Scoped product lookup queries (business_id + external_product_id)
│   └── service.js         # Strict catalog validation: ensures 100% of line item products exist in DB
├── orders/
│   ├── repository.js      # ACID transaction: Inserts into `orders` and `order_items`
│   └── service.js         # Order orchestration, idempotency checking, DTO serialization
└── calls/inbound/
    └── routes.js          # Inbound webhook pipeline orchestrator
```

---

## 2. Strict Product Catalog Verification Policy

* **External ID Matching:** We care about vendor's product ID, which is stored in our database as `products.external_product_id`.
* **Strict Rejection:** If an order has $N$ items and even $1$ item does not exist (or `is_active = 0`) in `products` for that business:
  * The order is immediately rejected with HTTP 400 `PRODUCT_NOT_FOUND`.
  * The exact missing product IDs are logged to the `log` table with `type = 'error'`.
* **Master Catalog Authority:** When products exist, our database's official product name and unit price are linked into `order_items.product_id`.

---

## 3. Database Table: `log` (Event & Audit Logging)

```sql
CREATE TABLE IF NOT EXISTS `log` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `business_id` bigint(20) unsigned DEFAULT NULL,
  `type` enum('success', 'error', 'caution') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
  `message` text COLLATE utf8mb4_unicode_ci NOT NULL,
  `context` json DEFAULT NULL,
  `timedate` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `ix_log_biz` (`business_id`),
  KEY `ix_log_type` (`type`),
  KEY `ix_log_timedate` (`timedate`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

---

## 4. Full Audit Logging Invariants

Every single lifecycle event is persisted to the `log` table:
1. **Unknown Business Code:** Logged as `error` (e.g. unknown secret code $\rightarrow$ HTTP 404).
2. **Calling Paused:** Logged as `caution` (e.g. `call_enabled = 0` $\rightarrow$ HTTP 403).
3. **Webhook Ping:** Logged as `success` (handshake verified $\rightarrow$ HTTP 200).
4. **Crucial Field Missing:** Logged as `error` with field name and reason (e.g. address/phone missing $\rightarrow$ HTTP 400).
5. **Product Missing:** Logged as `error` with missing external product IDs (e.g. 2 present, 1 missing $\rightarrow$ HTTP 400).
6. **Order Created:** Logged as `success` with internal DB Order ID and item breakdown $\rightarrow$ HTTP 200 `order_created`.
7. **Duplicate Order:** Logged as `caution` with existing order ID $\rightarrow$ HTTP 200 `already_recorded`.

---

## 2. Inbound Processing Engine (`service.js`)

```javascript
class InboundService {
  async processInboundOrder(businessId, canonicalDTO) {
    const {
      external_order_id,
      customer_name,
      customer_phone,
      order_total,
      delivery_address,
      items = []
    } = canonicalDTO;

    // 1. Phone Normalization (Dialyra v3 Local Format: 11 Digits '01XXXXXXXXX')
    // Dialyra Main Engine v3 originate API strictly requires local 11 digits ('01XXXXXXXXX') without '+880'.
    const normalizedPhone = normalizeBdPhone(customer_phone);
    if (!isValidBdPhone(normalizedPhone)) {
      throw new Error(`Customer phone '${customer_phone}' is invalid BD phone number. Expected 11 digits starting with 01.`);
    }

    // 2. 24h Idempotency Guard (orders.external_order_id)
    const [existing] = await db.query(`
      SELECT id, call_status FROM orders 
      WHERE business_id = ? AND external_order_id = ? 
      LIMIT 1;
    `, [businessId, external_order_id]);

    if (existing && existing.length > 0) {
      return {
        alreadyProcessed: true,
        order_id: existing[0].id,
        order_status: existing[0].call_status
      };
    }

    // 3. Load Business Settings & Flow
    const [settingsRows] = await db.query(`SELECT * FROM business_settings WHERE business_id = ?`, [businessId]);
    const settings = settingsRows[0] || { default_flow_id: 7, max_retry: 2, call_enabled: 1, instant_call: 0 };

    // Resolve Product-to-Flow override from product_flow_list
    const resolvedFlowId = await resolveOrderFlow(businessId, items, settings.default_flow_id);

    // 4. Check Operating Hours (BD Time Asia/Dhaka)
    let initialCallStatus = 'pending';
    if (settings.call_enabled) {
      if (settings.instant_call === 1) {
        initialCallStatus = 'queued'; // 24/7 instant bypass
      } else {
        const hours = await checkCallingHours(businessId);
        initialCallStatus = hours.allowed ? 'queued' : 'pending';
      }
    }

    // 5. Atomic DB Transaction (orders, order_items, call_queue)
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Insert into orders (Preserves delivery_address & full Canonical DTO in order_data)
      const [orderRes] = await connection.query(`
        INSERT INTO orders (
          business_id, external_order_id, customer_name, customer_phone, delivery_address,
          order_total, call_status, resolved_flow_id, retry_count, order_data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `, [
        businessId, external_order_id, customer_name, normalizedPhone, delivery_address || null,
        order_total, initialCallStatus, resolvedFlowId, JSON.stringify(canonicalDTO)
      ]);
      const orderId = orderRes.insertId;

      // Insert into order_items
      if (items.length > 0) {
        for (const item of items) {
          await connection.query(`
            INSERT INTO order_items (
              order_id, product_name, unit_price, quantity, subtotal
            ) VALUES (?, ?, ?, ?, ?)
          `, [orderId, item.product_name, item.unit_price, item.quantity, item.subtotal]);
        }
      }

      // Insert into call_queue
      let queueId = null;
      if (settings.call_enabled) {
        const [queueRes] = await connection.query(`
          INSERT INTO call_queue (
            business_id, order_id, customer_phone, flow_id, status, attempt_count, next_attempt_at
          ) VALUES (?, ?, ?, ?, 'queued', 0, NOW())
        `, [businessId, orderId, normalizedPhone, resolvedFlowId]);
        queueId = queueRes.insertId;
      }

      await connection.commit();

      return {
        alreadyProcessed: false,
        order_id: orderId,
        queue_id: queueId,
        order_status: initialCallStatus,
        resolved_flow_id: resolvedFlowId
      };
    } catch (err) {
      await connection.rollback();
      // Database-level Idempotency Race Guard (InnoDB UNIQUE KEY uq_biz_ext_order violation)
      if (err.code === 'ER_DUP_ENTRY' || err.errno === 1062) {
        const [existing] = await db.query(
          `SELECT id, call_status FROM orders WHERE business_id = ? AND external_order_id = ? LIMIT 1;`,
          [businessId, external_order_id]
        );
        if (existing && existing.length > 0) {
          return {
            alreadyProcessed: true,
            order_id: existing[0].id,
            order_status: existing[0].call_status
          };
        }
      }
      throw err;
    } finally {
      connection.release();
    }
  }
}

module.exports = new InboundService();
```
