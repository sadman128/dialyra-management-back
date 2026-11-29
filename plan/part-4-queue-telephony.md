# Phase 4: Background Workers & Dialyra v3 Telephony Dispatcher
**Roadmap Step:** Phase 4 of 6 (Build After Phase 3)  
**Document Version:** 4.0.0 (Feature-by-Feature Incremental Build)  
**File Location:** `backend/plan/part-4-queue-telephony.md`  
**Target Code Directory:** `backend/src/services/` & `backend/src/cron/`

---

## 1. Background Jobs Overview

Because our `call_queue` table is ultra-lean, we do **not** need Redis, RabbitMQ, or Celery. Standard background tasks run directly against MySQL using simple, indexed queries.

There are **3 distinct background jobs**:

```mermaid
flowchart TD
    subgraph Job1 ["Job 1: Call Dispatcher (Every 5–10s)"]
        J1_Start["Tick every 5s"] --> J1_CheckEnabled{"call_enabled = 1?"}
        J1_CheckEnabled -->|No| J1_Skip["Skip"]
        J1_CheckEnabled -->|Yes| J1_CheckHours{"Within Store Calling Hours?\n(or instant_call = 1)"}
        J1_CheckHours -->|No| J1_Wait["Wait for next schedule"]
        J1_CheckHours -->|Yes| J1_CheckSlots{"Engaged < Concurrent Calls?"}
        J1_CheckSlots -->|At Max Capacity| J1_WaitSlots["Wait for active calls to finish"]
        J1_CheckSlots -->|Slots Open| J1_Fetch["Fetch next rows from call_queue\n(Fresh 'queued' first, 'retry' last)"]
        J1_Fetch --> J1_Engage["Set status = 'engaged'\nattempt_count += 1"]
        J1_Engage --> J1_Originate["POST /api/v3/runtime/calls/originate\n(Main Engine)"]
    end

    subgraph Job2 ["Job 2: Stale 'Zombie' Call Reaper (Every 2–5m)"]
        J2_Start["Tick every 2m"] --> J2_FindStuck["Find rows in call_queue where\nstatus = 'engaged' AND updated_at < NOW() - 10m"]
        J2_FindStuck --> J2_Recover["If attempts < max_retry:\nMove to status = 'retry'\nIf attempts >= max_retry:\nDelete & mark order failed"]
    end

    subgraph Job3 ["Job 3: Store Callback Retry (Every 1–2m)"]
        J3_Start["Tick every 1m"] --> J3_FindFailed["Find orders where\ncallback_status = 'failed'"]
        J3_FindFailed --> J3_RetryHook["Re-post webhook to merchant callback_url\nIf 200 OK -> callback_status = 'sent'"]
    end
```

---

## 2. Job 1: Call Dispatcher Loop (Runs every 5–10 seconds)

### Step A: Check if Store Calling is Enabled
```sql
SELECT call_enabled, instant_call, concurrent_calls, max_retry, retry_delay_mins 
FROM business_settings 
WHERE business_id = :business_id;
```
If `call_enabled = 0`, store owner turned off auto-calling. Skip.

### Step B: Check Operating Hours (Timezone `Asia/Dhaka`)
* If `instant_call = 1`, skip schedule check and dial immediately 24/7.
* If `instant_call = 0`, evaluate current BD time and day against `business_hours` and `business_hour_days`:
```sql
SELECT bh.id 
FROM business_hours bh
JOIN business_hour_days bhd ON bh.id = bhd.business_hour_id
WHERE bhd.business_id = :business_id
  AND bhd.day_of_week = :current_bd_day -- 'Sat', 'Sun', etc.
  AND bh.is_active = 1
  AND (
    (bh.start_time <= bh.end_time AND :current_bd_time BETWEEN bh.start_time AND bh.end_time)
    OR
    (bh.start_time > bh.end_time AND (:current_bd_time >= bh.start_time OR :current_bd_time <= bh.end_time))
  )
LIMIT 1;
```
If closed, skip. Orders wait safely in queue.

### Step C: Check Concurrency Limits
```sql
SELECT COUNT(*) AS active_count 
FROM call_queue 
WHERE business_id = :business_id AND status = 'engaged';
```
If `active_count >= concurrent_calls`, store reached its concurrent call ceiling. Wait for calls to clear.  
Available slots = `concurrent_calls - active_count`.

### Step D: Fetch & Lock Next In-Line Numbers
Fresh `'queued'` calls first, `'retry'` calls last:
```sql
SELECT id, order_id, customer_phone, flow_id, status, attempt_count
FROM call_queue
WHERE business_id = :business_id
  AND status IN ('queued', 'retry')
  AND next_attempt_at <= NOW()
ORDER BY status ASC, next_attempt_at ASC, id ASC
LIMIT :available_slots
FOR UPDATE SKIP LOCKED;
```

### Step E: Hand Off to Main Engine
For each row fetched:
1. Update status to **`engaged`** (NOT popped/deleted):
   ```sql
   UPDATE call_queue 
   SET status = 'engaged', attempt_count = attempt_count + 1, updated_at = NOW() 
   WHERE id = :queue_id;
   
   UPDATE orders SET call_status = 'calling', updated_at = NOW() WHERE id = :order_id;
   ```
2. Call Main Engine API:
   ```http
   POST /api/v3/runtime/calls/originate
   X-Dialyra-Access-Token: <token>
   {
     "phone": customer_phone,
     "flow_id": flow_id,
     "webhook_variables": { 
       "order_id": order_id,
       "external_order_id": external_order_id, 
       "customer_name": customer_name,
       "order_total": order_total 
     }
   }
   ```
3. **Originate Fast-Failure Guard (Prevent Frozen Slots):**
   * **If HTTP 200 OK:** Call accepted! Wait for Asterisk callback at `POST /api/v1/dialyra-callback`.
   * **If HTTP 409 (NO_TRUNK_CAPACITY):** All SIP lines busy on Main Engine. Revert status:
     ```sql
     UPDATE call_queue 
     SET status = 'queued', attempt_count = attempt_count - 1, next_attempt_at = DATE_ADD(NOW(), INTERVAL 30 SECOND) 
     WHERE id = :queue_id;
     UPDATE orders SET call_status = 'queued' WHERE id = :order_id;
     ```
   * **If HTTP 402 (INSUFFICIENT_CREDIT):** Wallet balance exhausted. Stop burning retries:
     ```sql
     DELETE FROM call_queue WHERE id = :queue_id;
     UPDATE orders SET call_status = 'failed' WHERE id = :order_id;
     ```
   * **If HTTP 502 / Network Timeout / ECONNREFUSED:** Temporary engine glitch. Revert and retry in 1 minute:
     ```sql
     UPDATE call_queue 
     SET status = 'queued', attempt_count = attempt_count - 1, next_attempt_at = DATE_ADD(NOW(), INTERVAL 1 MINUTE) 
     WHERE id = :queue_id;
     UPDATE orders SET call_status = 'queued' WHERE id = :order_id;
     ```

---

## 3. Instant Call Event Webhook (Main Engine $\rightarrow$ Middleware)

When the call finishes on Asterisk, Main Engine sends a webhook to `POST /api/v1/dialyra-callback`.

### Scenario A: Customer Answered & Pressed 1 (Confirmed) or 2 (Cancelled)
1. **Remove from `call_queue`**:
   ```sql
   DELETE FROM call_queue WHERE id = :queue_id;
   ```
2. **Update `orders`**:
   ```sql
   UPDATE orders 
   SET call_status = 'confirmed' -- or 'cancelled'
   WHERE id = :order_id;
   ```
3. **Record in `call_history`**:
   ```sql
   INSERT INTO call_history (
     business_id, order_id, call_session_id, attempt_number, 
     call_status, customer_response, duration_seconds, recording_url
   ) VALUES (
     :business_id, :order_id, :session_id, :attempt_count, 
     'completed', :customer_response, :duration, :recording_url
   );
   ```
4. **Trigger Store Callback**: Send HTTP POST to merchant's `callback_url`.

### Scenario B: Customer Did Not Answer / Line Busy
1. **Log Attempt in `call_history`**:
   ```sql
   INSERT INTO call_history (
     business_id, order_id, call_session_id, attempt_number,
     call_status, customer_response, duration_seconds
   ) VALUES (
     :business_id, :order_id, :session_id, :attempt_count, 
     'no_answer', 'none', :duration
   );
   ```
2. **Check Retry Policy**:
   * **If `attempt_count < max_retry`**:
     ```sql
     UPDATE call_queue 
     SET status = 'retry', 
         next_attempt_at = DATE_ADD(NOW(), INTERVAL :retry_delay_mins MINUTE),
         updated_at = NOW()
     WHERE id = :queue_id;
     
     UPDATE orders SET call_status = 'retry_scheduled', updated_at = NOW() WHERE id = :order_id;
     ```
   * **If `attempt_count >= max_retry`**:
     ```sql
     DELETE FROM call_queue WHERE id = :queue_id;
     UPDATE orders SET call_status = 'failed', updated_at = NOW() WHERE id = :order_id;
     ```

---

## 4. Job 2: Stale "Zombie" Call Reaper (Runs every 2–5 minutes)

* **Purpose:** If our server restarts, Asterisk crashes, or network drops, Main Engine might never send the completion webhook. Without this job, rows in `status = 'engaged'` would permanently freeze concurrent call slots.
* **Purely Local Query (Zero Main Engine API assumptions):**
  ```sql
  SELECT id, order_id, business_id, attempt_count 
  FROM call_queue 
  WHERE status = 'engaged' 
    AND updated_at < DATE_SUB(NOW(), INTERVAL 10 MINUTE);
  ```
* **Recovery Actions:**
  * If `attempt_count < max_retry`:
    ```sql
    UPDATE call_queue 
    SET status = 'retry', next_attempt_at = DATE_ADD(NOW(), INTERVAL 5 MINUTE), updated_at = NOW() 
    WHERE id = :queue_id;
    UPDATE orders SET call_status = 'retry_scheduled' WHERE id = :order_id;
    ```
  * If `attempt_count >= max_retry`:
    ```sql
    DELETE FROM call_queue WHERE id = :queue_id;
    UPDATE orders SET call_status = 'failed' WHERE id = :order_id;
    ```

---

## 5. Job 3: Merchant Storefront Callback Retry (Runs every 1–2 minutes)

* **Purpose:** When an order is confirmed or cancelled, we send an HTTP webhook to WooCommerce/Shopify. If the merchant's site timed out or was down, `orders.callback_status` is marked `'failed'`.
* **Execution:**
  ```sql
  SELECT id, business_id, external_order_id, call_status 
  FROM orders 
  WHERE callback_status = 'failed' 
    AND call_status IN ('confirmed', 'cancelled')
  LIMIT 50;
  ```
* Re-posts HTTP webhook to `business_settings.callback_url`.
* If 200 OK:
  ```sql
  UPDATE orders 
  SET callback_status = 'sent', callback_sent_at = NOW() 
  WHERE id = :order_id;
  ```
