# Dialyra Voice AI Middleware — Chronological Development Roadmap
**Document Version:** 4.0.0 (Feature-by-Feature Incremental Build Plan)  
**File Location:** `backend/plan/ROADMAP.md` (and `backend/planning/ROADMAP.md`)  
**Target Codebase:** `backend/src/`

---

## 🧭 The Feature-by-Feature Engineering Philosophy

We do **NOT** build the entire backend all at once. We build, test, and lock down features sequentially in **6 isolated phases**.

```mermaid
flowchart LR
    P1["Phase 1\nStandalone Module\n(woohookV11.3.1)"] --> P2["Phase 2\nDeterminator &\n:business_code Route"]
    P2 --> P3["Phase 3\nDatabase &\nInbound Core Service"]
    P3 --> P4["Phase 4\nBackground Worker &\nCall Dispatcher"]
    P4 --> P5["Phase 5\nAsterisk Callback &\nStore Webhooks"]
    P5 --> P6["Phase 6\nAuth Proxy &\nManagement APIs"]
```

Each phase has:
1. **Clear Scope & Deliverables:** Exact files and classes to write.
2. **Strict Dependency Boundary:** What it is allowed to touch (and what it CANNOT touch).
3. **Isolated Verification Check:** A runnable, standalone test script that proves the phase works 100% before starting the next phase.

---

## 📅 Chronological Execution Sequence

| Phase | Feature Name | Core Responsibility | Verification Exit Gate |
| :---: | :--- | :--- | :--- |
| **Phase 1** | **Standalone Payload Module** (`woohookV11.3.1`) | Pure JSON translation $\leftrightarrow$ Canonical Order DTO & Ping ACK. Zero DB access. | All unit assertions pass with 100% precision. |
| **Phase 2** | **Determinator & Path Router** | Route `POST /webhook/:business_code`, protocol sniffer, SemVer cascade. | Ping and sample order route successfully. |
| **Phase 3** | **Database, Log & Inbound Core Services** | MySQL schema with `log` audit table. Service-Repository architecture for `products`, `orders`, and `log`. Strict product catalog verification (matching vendor's external product ID). Atomic order transaction. | Real webhook creates order & items in DB only if all products exist; rejects if any product missing; logs all events; duplicate returns already recorded. |
| **Phase 4** | **Background Worker & Call Dispatcher** | Operating hours (Dhaka), concurrency ceiling, `FOR UPDATE SKIP LOCKED`, Main Engine v3 `originate` with 402/409 fast-failure. | Queue row moves to `engaged` and Main Engine receives originate payload. |
| **Phase 5** | **Asterisk Callback & Merchant Webhook** | `POST /dialyra-callback`, early hangup detection, ACID state ordering, store webhook with null URL guard. | Confirm/Cancel updates DB & deletes queue row; early hangup schedules retry. |
| **Phase 6** | **Auth Proxy & Management APIs** | Proxy login to Main Engine (`POST /api/v2/auth/login`), settings, code regeneration, orders query. | Login succeeds against Mock Engine; settings CRUD updates database. |

---

## 🛠️ Phase-by-Phase Detailed Specifications

### Phase 1: Standalone Payload Module (`woohookV11.3.1`)
* **Reference Document:** [`part-1-module.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-1-module.md)
* **Target Directory:** `backend/src/payload_modules/woohookV11.3.1/`
* **Invariant:** Pure function. ZERO database imports. ZERO backend imports.
* **Deliverables:**
  1. `index.js` — Main module class implementing `parseRequest(rawBody, headers)` and `formatReply(result)`.
  2. `normalizer.js` — Extracts `billing` / `shipping` fields, line items, and fallback defaults (`'Valued Customer'`, `'0.00'`).
  3. `test_module.js` — Isolated runnable test script with fixtures for order creation and webhook ping.
* **Exit Gate (Verification):**
  ```bash
  node backend/src/payload_modules/woohookV11.3.1/test_module.js
  ```
  Must output:
  - `[PASS] Ping handshake correctly identified and formatted`
  - `[PASS] Raw WooCommerce order normalized to exact Canonical Order DTO`
  - `[PASS] Missing phone error caught cleanly`

---

### Phase 2: Determinator Engine & Business Code Routing
* **Reference Document:** [`part-2-determinator.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-2-determinator.md)
* **Target Directory:** `backend/src/determinator/` and `backend/src/calls/inbound/routes.js`
* **Deliverables:**
  1. `detector.js` — Inspects headers (`x-wc-webhook-source`, `user-agent`) to detect `system = 'woocommerce'`, `version = '11.3.1'`.
  2. `resolver.js` — 4-tier SemVer cascade. Strictly matches `11.x` and rejects `12.x`.
  3. `routes.js` — Express route `POST /api/v1/inbound/webhook/:business_code`.
* **Exit Gate (Verification):**
  - Send mock POST to `/api/v1/inbound/webhook/hs29bbsha2` with ping header $\rightarrow$ returns HTTP 200 `{ code: 'webhook_active' }`.
  - Send mock POST with WooCommerce 12.0.0 header $\rightarrow$ returns HTTP 400 `MODULE_VERSION_MISMATCH`.

---

### Phase 3: Minimal Database Layer & Inbound Core Service
* **Reference Document:** [`schema.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/schema.md) & [`part-3-inbound-core.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-3-inbound-core.md)
* **Target Directory:** `backend/src/config/`, `backend/src/utils/`, `backend/src/calls/inbound/`
* **Deliverables:**
  1. `scripts/init_db.sql` — Minimal 9-table schema DDL + initial seed fixture (`business_code = 'hs29bbsha2'`).
  2. `config/database.js` — MySQL 8.0 `mysql2/promise` connection pool.
  3. `utils/phoneNormalizer.js` — Converts BD numbers (`+880...`, `880...`, `01...`) to strictly 11 digits `01XXXXXXXXX`.
  4. `calls/inbound/service.js` — Resolves `business_id` from `business_code`, performs 24h idempotency check, matches product flows, opens ACID transaction, inserts into `orders`, `order_items`, and `call_queue`. Catches `ER_DUP_ENTRY` for concurrent duplicate webhooks.
* **Exit Gate (Verification):**
  - POST WooCommerce order JSON $\rightarrow$ Database contains 1 row in `orders`, N rows in `order_items`, 1 row in `call_queue` with `status = 'queued'`.
  - POST identical payload again $\rightarrow$ Returns `{ alreadyProcessed: true }` without throwing error or duplicating DB rows.

---

### Phase 4: Background Workers & Telephony Originate Dispatcher
* **Reference Document:** [`part-4-queue-telephony.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-4-queue-telephony.md)
* **Target Directory:** `backend/src/services/` & `backend/src/cron/`
* **Deliverables:**
  1. `services/telephonyService.js` — Dispatches `POST /api/v3/runtime/calls/originate` to Main Engine. Includes fast-failure handlers:
     - `409 (NO_TRUNK_CAPACITY)`: Reverts `status = 'queued'`, delays 30s.
     - `402 (INSUFFICIENT_CREDIT)`: Deletes queue row, marks order `failed`.
     - `502 / ECONNREFUSED`: Reverts `status = 'queued'`, delays 1m.
  2. `services/queueWorker.js` — Implements:
     - **Job 1 (Call Dispatcher):** Evaluates operating hours (Dhaka time + overnight math), checks `concurrent_calls` ceiling, locks rows via `SELECT ... FOR UPDATE SKIP LOCKED`, sets `status = 'engaged'`.
     - **Job 2 (Zombie Reaper):** Recovers calls stuck in `'engaged'` for > 10m purely locally.
  3. `cron/workerRunner.js` — Lightweight `setInterval` runner with in-memory lock `if (isDispatching) return;`.
* **Exit Gate (Verification):**
  - Start worker $\rightarrow$ Picks row from `call_queue` $\rightarrow$ Marks row `'engaged'` $\rightarrow$ Main Engine Mock receives call and displays terminal session.

---

### Phase 5: Main Engine Asterisk Callback & Store Webhook Dispatcher
* **Reference Document:** [`part-5-callback-dlq.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-5-callback-dlq.md)
* **Target Directory:** `backend/src/calls/callback/` & `backend/src/services/`
* **Deliverables:**
  1. `calls/callback/routes.js` & `service.js` — Endpoint `POST /api/v1/dialyra-callback`:
     - Normalizes `duration_sec` and `duration_seconds`.
     - Detects Confirm (DTMF 1), Cancel (DTMF 2), Early Hangup (`duration > 0` with 0 DTMF), Busy/No Answer.
     - Strict ACID execution: Updates `orders` $\rightarrow$ Updates or Deletes `call_queue` $\rightarrow$ Inserts `call_history`.
     - Null callback URL guard (skips if merchant hasn't configured a URL).
  2. `services/merchantCallbackService.js` — **Job 3 (Store Callback Retry)**: Replays failed store webhooks.
* **Exit Gate (Verification):**
  - Simulator sends Confirmed (1) $\rightarrow$ `orders.call_status` = `confirmed`, `call_queue` row deleted, `call_history` created.
  - Simulator sends Early Hangup $\rightarrow$ `orders.call_status` = `retry_scheduled`, `call_queue.status` = `retry`.

---

### Phase 6: Management APIs, Analytics & Frontend Integration
* **Reference Document:** [`part-6-management-apis.md`](file:///f:/TriZync/Dialyra-docs/backend/plan/part-6-management-apis.md)
* **Target Directory:** `backend/src/auth/`, `backend/src/settings/`, `backend/src/products/`, `backend/src/flows/`, `backend/src/dashboard/`, `backend/src/calls/`
* **Deliverables:**
  1. `auth/` — Pure proxy to Main Engine `POST /api/v2/auth/login`. Returns unified JWT session. Zero local user table.
  2. `products/` — Product CRUD, flow mapping (`product_flow_list`), and CSV/JSON bulk import.
  3. `flows/` — Proxies available IVR flows from Main Engine (`GET /api/v1/flows`); sets default flow.
  4. `settings/` — Calling schedules CRUD with conflict validation, telephony controls (`concurrent_calls`, `instant_call`, `call_enabled`, `max_retry`, `retry_delay_mins`), webhook code regeneration, outbound callback settings.
  5. `dashboard/` — Mathematical analytics engine for timeframe metrics (`today`, `last_week`, etc.), live concurrency gauge (`activeChannels / maxChannels`), and donut chart distribution.
  6. `calls/` — Paginated call history log with audio URLs and manual retry endpoint (`POST /orders/:id/retry`).
* **Exit Gate (Verification):**
  - Full smoke test of all REST endpoints against MySQL and Mock Engine.

---

## 🖥️ Frontend Alignment & Required UI Changes Inventory

To connect the Next.js frontend to this backend, the following specific frontend changes are required:

| Page / Component | Current State | Required Changes / New Options |
| :--- | :--- | :--- |
| **Settings**<br>`settings/page.tsx` | Missing telephony controls; hardcoded webhook URL | 1. **Add Telephony & Calling Controls:**<br>• `Concurrent Calls` slider/selector (1–10 channels) $\rightarrow$ `business_settings.concurrent_calls`<br>• `Instant Call (24/7)` toggle switch $\rightarrow$ `business_settings.instant_call`<br>• `Outbound AI Calling` master switch $\rightarrow$ `business_settings.call_enabled`<br>• `Auto Retry` toggle $\rightarrow$ `business_settings.auto_retry`<br>• `Max Retries` selector (1–5) $\rightarrow$ `business_settings.max_retry`<br>• `Retry Delay` selector (5, 10, 15, 30 min) $\rightarrow$ `business_settings.retry_delay_mins`<br>• `Default IVR Flow` dropdown $\rightarrow$ `business_settings.default_flow_id`<br>2. **Dynamic Webhook URL:** Replace mock URL with `${API_URL}/api/v1/inbound/webhook/${business_code}`.<br>3. **Regenerate Code Button:** Add button calling `POST /api/v1/settings/regenerate-code`. |
| **Dashboard**<br>`dashboard/page.tsx` | Uses hardcoded mock dictionary `BUSINESS_TIMEFRAME_DATA` | 1. Connect timeframe selector to `GET /api/v1/dashboard/metrics?timeframe=...`.<br>2. Bind Concurrency gauge to real `activeChannels / maxChannels`.<br>3. Bind Donut Chart & Backlog cards to backend counts.<br>4. Bind Recent Calls table to `call_history`. |
| **Products**<br>`products/page.tsx` | Uses local mock state | 1. Bind table to `GET /api/v1/products`.<br>2. Connect Add/Edit to `POST /api/v1/products` and `PUT /api/v1/products/:id`.<br>3. Connect Flow selector to `PUT /api/v1/products/:id/flow` (`product_flow_list`).<br>4. Connect CSV Upload modal to `POST /api/v1/products/import`. |
| **Flows**<br>`flows/page.tsx` | Uses hardcoded mock flows | 1. Fetch real flows from `GET /api/v1/flows` (proxied from Main Engine).<br>2. Add "Set as Default Flow" action that calls `PUT /api/v1/settings/default-flow`. |
| **Call History**<br>`call-history/page.tsx` | Uses mock calls array | 1. Fetch paginated records from `GET /api/v1/calls/history`.<br>2. Wire "Retry Call" button to `POST /api/v1/orders/:id/retry`. |
| **Context**<br>`BusinessContext.tsx` | `BusinessStore` missing backend settings fields | 1. Expand `BusinessStore` type with `concurrent_calls`, `instant_call`, `call_enabled`, `auto_retry`, `max_retry`, `retry_delay_mins`, `business_code`, `callback_url`, `default_flow_id`.<br>2. Replace mock mutators with REST API calls. |

---

## 🎯 Implementation Rules for Developers

1. **Never jump ahead:** Complete Phase 1 and run its exit-gate test before writing any code in Phase 2.
2. **Never violate module isolation:** `woohookV11.3.1` must never import `database.js` or backend services.
3. **Always use 11 digits for phones:** Local Bangladesh numbers sent to Dialyra v3 must be normalized to `01XXXXXXXXX`.
4. **Always preserve 9 tables:** Under no circumstances create `users`, `trunks`, `ivr_flows`, or `ledger` in the middleware database.
