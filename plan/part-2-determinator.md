# Phase 2: Determinator Engine & Business Code Routing
**Roadmap Step:** Phase 2 of 6 (Build After Phase 1)  
**Document Version:** 4.0.0 (Feature-by-Feature Incremental Build)  
**File Location:** `backend/plan/part-2-determinator.md`  
**Target Code Directory:** `backend/src/determinator/` and `backend/src/calls/inbound/routes.js`

---

## 1. Webhook Path Variable Architecture: `:business_code`

Because WooCommerce webhooks do not send custom business IDs in their payload root, we route webhooks via a dedicated unique path variable:

$$\text{POST } \texttt{/api/v1/inbound/webhook/}\mathbf{:business\_code}$$

* Example: `POST /api/v1/inbound/webhook/hs29bbsha2`
* **Security & Privacy:** The store owner pastes this URL into WooCommerce Webhook settings. The internal numeric `business_id` (e.g. `1`) is never exposed to the public internet.
* **Lookup:** The Determinator resolves `business_id` via indexed query:
  ```sql
  SELECT business_id FROM business_settings WHERE business_code = :business_code LIMIT 1;
  ```
* If no business matches the code $\rightarrow$ Return `404 Not Found: INVALID_BUSINESS_CODE`.
* **Regeneration:** The merchant can regenerate this code anytime via `POST /api/v1/settings/regenerate-code`.

---

## 2. Inbound Webhook Route Handler

```javascript
// backend/src/calls/inbound/routes.js
router.post('/webhook/:business_code', async (req, res) => {
  const { business_code } = req.params;

  // 1. Resolve business_id from business_code
  const [rows] = await db.query(`
    SELECT business_id FROM business_settings WHERE business_code = ? LIMIT 1
  `, [business_code]);

  if (!rows || rows.length === 0) {
    return res.status(404).json({
      success: false,
      error: 'INVALID_BUSINESS_CODE',
      message: `No active store configuration matches business_code '${business_code}'.`
    });
  }
  const businessId = rows[0].business_id;

  // 2. Determinator: Auto-detect System & Version
  const { system, version } = detector.detect(req);
  const module = resolver.resolve(system, version);

  // 3. Module: Translate Raw JSON -> Canonical DTO
  const parseResult = module.parseRequest(req.body, req.headers);
  if (!parseResult.success) {
    return res.status(400).json({ success: false, error: parseResult.error });
  }

  // 4. Handle Webhook Handshake Ping (No DB work)
  if (parseResult.isPing) {
    const reply = module.formatReply({ isPing: true, webhook_id: parseResult.webhook_id });
    return res.status(reply.statusCode).set(reply.headers).json(reply.body);
  }

  // 5. Core Inbound Service: Save to DB & Enqueue
  const domainResult = await inboundService.processInboundOrder(businessId, parseResult.data);

  // 6. Return Synchronous HTTP 200 Acknowledgment (< 300ms)
  const reply = module.formatReply(domainResult);
  return res.status(reply.statusCode).set(reply.headers).json(reply.body);
});
```

---

## 3. Business Code Regeneration Endpoint

```javascript
// POST /api/v1/settings/regenerate-code
router.post('/settings/regenerate-code', async (req, res) => {
  const businessId = req.businessId; // From auth JWT
  const newCode = crypto.randomBytes(5).toString('hex'); // e.g. "hs29bbsha2" (10 chars alphanumeric)

  await db.query(`
    UPDATE business_settings 
    SET business_code = ?, updated_at = NOW() 
    WHERE business_id = ?
  `, [newCode, businessId]);

  return res.status(200).json({
    success: true,
    business_code: newCode,
    webhook_url: `${config.APP_URL}/api/v1/inbound/webhook/${newCode}`
  });
});
```

---

## 4. 4-Tier SemVer Fallback Cascade (`resolver.js`)

Enforces the **Strict Major Version Boundary (`11.x`)**:
* Tier 1 (Exact): `11.3.1` $\rightarrow$ Match `woohookV11.3.1`.
* Tier 2 (Minor): `11.3.x` $\rightarrow$ Match closest patch in `11.3`.
* Tier 3 (Major): `11.x.x` $\rightarrow$ Match highest available in `11`.
* Tier 4 (Boundary): If incoming is `12.0.0` and only `11.*` exists $\rightarrow$ **Strictly Reject** with `400: MODULE_VERSION_MISMATCH: WooCommerce 12.x requires a dedicated module`.

---

## 5. Isolated Phase 2 Verification Test

Create `backend/src/determinator/test_determinator.js` to verify resolution and version boundaries:

```javascript
const assert = require('assert');
const detector = require('./detector');
const resolver = require('./resolver');

console.log('🧪 Running Phase 2 Determinator Verification Checks...\n');

// Test 1: Detect WooCommerce from Headers
const reqMock1 = {
  headers: {
    'x-wc-webhook-source': 'https://songsharerbazar.com/',
    'user-agent': 'WooCommerce/11.3.1 Hookshot (WordPress/6.4.2)'
  }
};
const detected1 = detector.detect(reqMock1);
assert.strictEqual(detected1.system, 'woocommerce');
assert.strictEqual(detected1.version, '11.3.1');
console.log('✅ Test 1: Successfully detected WooCommerce 11.3.1 from headers');

// Test 2: Resolve Exact Module
const module1 = resolver.resolve(detected1.system, detected1.version);
assert(module1 !== null && typeof module1.parseRequest === 'function');
console.log('✅ Test 2: Successfully resolved woohookV11.3.1 module');

// Test 3: Major Version Boundary (Reject 12.x)
assert.throws(() => {
  resolver.resolve('woocommerce', '12.0.0');
}, /MODULE_VERSION_MISMATCH/, 'Must reject unsupported major versions');
console.log('✅ Test 3: Major version boundary (12.x) strictly rejected');

console.log('\n🎉 ALL PHASE 2 CHECKS PASSED! Determinator is ready for Inbound Core integration.');
```
