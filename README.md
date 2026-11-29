# Dialyra Management Middleware Backend

Standalone multi-tenant Express + MySQL middleware connecting merchant storefronts (WooCommerce, Shopify, Custom) with Dialyra Main Engine v2/v3 telephony, IVR flows, call queues, and post-call reporting.

---

## Quick Start

```bash
npm install
cp .env.example .env
npm run db:init        # Fresh install
npm run migrate:up     # Or apply incremental reversible migrations
npm run lint           # Syntax & static security guardrails
npm test               # Full isolated suite against dialyra_test
npm run test:coverage  # Full suite with V8 coverage report
```

---

## Engineering Rules (Mandatory Patterns)

1. **Authentication & Fail-Closed Access Control:**
   - Every tenant route must enforce `authenticate` from [src/auth/middleware.js](src/auth/middleware.js). Never mount data/stream endpoints before `router.use(authenticate)`.
   - Mock dev tokens (`mock_jwt_*`) are **strictly forbidden** in production and disabled by default everywhere unless `ALLOW_DEV_MOCK_AUTH=true` in non-production.
   - Server-to-server telephony callbacks (`/api/v1/dialyra-callback`) must pass `authenticateCallback` (`X-Dialyra-Signature` HMAC-SHA256 or `X-Dialyra-Access-Token`).
   - Logout (`POST /api/v1/auth/logout`) must revoke active Bearer tokens via `authService.logout(token)`.

2. **Centralized Input, Path Param & Allowlist Validation:**
   - All numeric `:id` / `:nodeId` / `:edgeId` / `:agent_id` route parameters must use `validateIntParam` / `sanitizeId` from [src/utils/validation.js](src/utils/validation.js) to block path traversal.
   - All JSON body mutations must validate plain objects (`requirePlainObject` — rejecting arrays/primitives) and strip unallowed fields using `pickAllowed` (blocking mass assignment).
   - Every offline fallback store and DB query must filter explicitly by `business_id`.
   - External webhook/callback URLs must pass `validateSafeWebhookUrl` / `assertPublicWebhookTarget` from [src/utils/urlSecurity.js](src/utils/urlSecurity.js) to prevent SSRF.

3. **Database Integrity, Concurrency & Migrations:**
   - All multi-table state transitions (`orders` + `order_items` + `call_queue`, `engine_capacity` reservations, timeout semaphores) must run inside explicit transactions with row locking (`FOR UPDATE`) and `UNIQUE` constraints.
   - Schema changes must ship with both `up` and `down` handlers under `migrations/` and keep `scripts/init_db.js` synchronized.
   - Filtered paginated queries must apply identical `WHERE` clauses to both row queries and fallback `COUNT(*)` queries.

4. **External Service Resilience & Dependencies:**
   - All Main Engine HTTP clients must use `safeParseJsonResponse(res)` from [src/utils/engineClient.js](src/utils/engineClient.js) so corrupt `2xx` payloads fail explicitly rather than corrupting state.
   - File uploads must validate extension, MIME type, and file magic bytes (for audio) and never depend on known-vulnerable parsers (`xlsx` is forbidden; use `read-excel-file/node` + RFC-4180 CSV).
   - Startup configuration is validated by `validateEnv()` in [src/config/env.js](src/config/env.js).

5. **Verification Before Merge:**
   - Every bug fix requires a failing regression test first, a root-cause fix across sibling files, `npm run lint`, `npm run audit:ci`, and `npm test` green with zero skipped/weakened tests.
