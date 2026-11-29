# Phase 6: Management REST APIs & Frontend Integration Layer
**Roadmap Step:** Phase 6 of 6 (Management, Analytics & Frontend Integration)  
**Document Version:** 4.1.0 (Comprehensive Feature Matrix & Frontend Integration)  
**File Location:** `backend/plan/part-6-management-apis.md`  
**Target Code Directory:** `backend/src/` (auth, dashboard, flows, products, settings, calls)

---

## 1. Architectural Boundary: Pure Proxy & Minimal Schema

The Dialyra Management Middleware has **ZERO local user tables, ZERO trunk configuration tables, and ZERO credit ledger tables**. 
All authentication, tenant ownership, trunk configurations, and wallet balances belong exclusively to the **Dialyra Main Engine** (`http://localhost:5001` or `https://core.dialyra.com`).

The middleware database strictly maintains the **9 minimal tables**:
`business_settings`, `business_hours`, `business_hour_days`, `products`, `product_flow_list`, `orders`, `order_items`, `call_queue`, `call_history`.

---

## 2. Authentication API (`/api/v1/auth`)

### `POST /api/v1/auth/login`
* **Purpose:** Authenticates store owners against Main Engine. No local password storage.
* **Payload:** `{ "email": "...", "password": "..." }`
* **Flow:**
  1. Forwards credentials to Main Engine `POST /api/v2/auth/login`.
  2. If 401 $\rightarrow$ Returns HTTP 401 `INVALID_CREDENTIALS`.
  3. If 200 OK $\rightarrow$ Receives `user`, `access_token`, `refresh_token`.
  4. Fetches user's businesses from Main Engine (`GET /api/v3/businesses?user_id=X`).
  5. Ensures `business_settings` exists for the active business (assigns default 10-char `business_code` if fresh).
  6. Returns unified session `{ token, user, business, business_settings }`.

---

## 3. Product Management & Flow Mapping Engine (`/api/v1/products`)

Powers the **Products Page** (`frontend/src/app/(dashboard)/products/page.tsx`).

| Method | Endpoint | Description | Database Action |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/products` | Lists products with mapped flow names | `SELECT p.*, pfl.flow_id FROM products p LEFT JOIN product_flow_list pfl ON p.id = pfl.product_id WHERE p.business_id = ?` |
| `POST` | `/api/v1/products` | Creates a new product + assigns flow | `INSERT INTO products` + `INSERT INTO product_flow_list` |
| `PUT` | `/api/v1/products/:id` | Updates name, price, SKU, active state | `UPDATE products SET name = ?, price = ?, sku = ? WHERE id = ?` |
| `PUT` | `/api/v1/products/:id/flow` | Maps product to a specific IVR Flow | `INSERT INTO product_flow_list (business_id, product_id, flow_id) VALUES (...) ON DUPLICATE KEY UPDATE flow_id = ?` |
| `DELETE` | `/api/v1/products/:id` | Deletes product | `DELETE FROM products WHERE id = ?` (cascades to `product_flow_list`) |
| `POST` | `/api/v1/products/import` | Bulk CSV/JSON product upload | Parses file, validates SKUs, executes batch `INSERT INTO products` in transaction |

---

## 4. Flow Setup & Main Engine Flow Proxy (`/api/v1/flows`)

Powers the **Flows Page** (`frontend/src/app/(dashboard)/flows/page.tsx`).

### 1. `GET /api/v1/flows`
* Proxies to Main Engine: `GET ${MAIN_ENGINE_URL}/api/v2/flows?business_id=:businessId`.
* Caches for 5 minutes in memory.
* Returns list of available IVR Flows (Flow ID, name, version, DTMF nodes, audio prompts).

### 2. `PUT /api/v1/settings/default-flow`
* **Payload:** `{ "default_flow_id": 7 }`
* **Action:** Updates `business_settings.default_flow_id = ?` for the active business.

---

## 5. Settings & Calling Controls Engine (`/api/v1/settings`)

Powers the **Settings Page** (`frontend/src/app/(dashboard)/settings/page.tsx`).

### 1. `GET /api/v1/settings`
Returns complete configuration for active store:
```json
{
  "business_id": 1,
  "business_code": "hs29bbsha2",
  "domain": "songsharerbazar.com",
  "timezone": "Asia/Dhaka",
  "call_enabled": 1,
  "instant_call": 0,
  "concurrent_calls": 3,
  "auto_retry": 1,
  "retry_delay_mins": 5,
  "max_retry": 2,
  "default_flow_id": 7,
  "callback_url": "https://songsharerbazar.com/wp-json/dialyra/v1/callback",
  "callback_secret": "whsec_..."
}
```

### 2. `PUT /api/v1/settings/telephony`
* **Payload:**
  ```json
  {
    "call_enabled": 1,
    "instant_call": 0,
    "concurrent_calls": 5,
    "auto_retry": 1,
    "max_retry": 3,
    "retry_delay_mins": 10,
    "default_flow_id": 7
  }
  ```
* **Validation:**
  - `concurrent_calls` must be integer between 1 and 10.
  - `max_retry` must be integer between 1 and 5.
  - `retry_delay_mins` must be integer between 1 and 60.

### 3. Calling Hours Schedules (`/api/v1/settings/schedules`)
* `GET /api/v1/settings/schedules`: Returns schedules with joined days (`Sat`, `Sun`, etc.).
* `PUT /api/v1/settings/schedules`: Atomically updates `business_hours` and `business_hour_days`.
* **Conflict Prevention:** Server-side validation rejects overlapping schedules sharing the same weekday.

### 4. Webhook Slug Regeneration
* `POST /api/v1/settings/regenerate-code`
* Generates fresh 10-char alphanumeric slug (e.g. `hs29bbsha2`).
* Updates `business_settings.business_code`.
* Returns new webhook URL: `${APP_URL}/api/v1/inbound/webhook/${new_code}`.

---

## 6. Dashboard Analytics Engine (`/api/v1/dashboard`)

Powers the **Dashboard Page** (`frontend/src/app/(dashboard)/dashboard/page.tsx`).

### `GET /api/v1/dashboard/metrics?timeframe=today|last_week|last_month|last_year|all_time`
Returns mathematically exact metrics from `orders`, `call_history`, and `call_queue`:

```json
{
  "timeframe": "today",
  "metrics": {
    "todayCalls": 38,
    "confirmedOrders": 18,
    "noAnswerCount": 11,
    "cancelledCount": 9,
    "confirmationRate": 47.4,
    "waitingQueueCount": 3,
    "scheduledRetriesCount": 2,
    "averageDurationSec": 28
  },
  "concurrency": {
    "activeChannels": 2,
    "maxChannels": 5,
    "utilizationPercent": 40.0
  },
  "outcomesDonut": {
    "confirmed": 18,
    "inQueue": 3,
    "noAnswer": 11,
    "cancelled": 9
  }
}
```

* **SQL Calculation for Concurrency:**
  ```sql
  SELECT COUNT(*) AS activeChannels 
  FROM call_queue 
  WHERE business_id = ? AND status = 'engaged';
  ```
* **SQL Calculation for Queue Backlog:**
  ```sql
  SELECT 
    SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS waitingQueueCount,
    SUM(CASE WHEN status = 'retry' THEN 1 ELSE 0 END) AS scheduledRetriesCount
  FROM call_queue 
  WHERE business_id = ?;
  ```

---

## 7. Call History & Manual Retry Engine (`/api/v1/calls`)

Powers the **Call History Page** (`frontend/src/app/(dashboard)/call-history/page.tsx`).

1. **`GET /api/v1/calls/history`**
   - Supports pagination (`page=1&limit=20`), filtering by status (`confirmed`, `cancelled`, `no_answer`, `busy`).
   - Returns customer name, phone, order total, call duration, DTMF outcome, and audio recording URL.
2. **`POST /api/v1/orders/:id/retry`**
   - **Manual Retry Action:** If a call failed or had no answer, merchant clicks "Retry Call" in UI.
   - Resets `orders.call_status = 'queued'`.
   - Inserts or updates `call_queue` with `status = 'queued'`, `next_attempt_at = NOW()`, resetting retry limit.
