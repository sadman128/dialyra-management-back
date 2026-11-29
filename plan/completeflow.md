# Dialyra Voice AI — Complete System Dataflow & Sequence Blueprint
**Document Version:** 3.4.0 (Business Code Routing & Senior Hardened Architecture)  
**File Location:** `backend/plan/completeflow.md`

---

## 1. High-Level Architecture Overview

Dialyra Voice AI Management Middleware acts as an ultra-lean bridge connecting merchant storefronts (WooCommerce) with the **Dialyra Main Engine** using our **9 minimal MySQL tables** and a secure **`:business_code` URL slug**.

```
┌────────────────────────────────────────────────────────┐
│                   DIALYRA MAIN ENGINE                  │
│ • Owns: Users, Passwords, SIP Trunks, Flows, Wallet    │
└───────────────────────────┬────────────────────────────┘
                            │ Auth & Telephony Proxy
                            ▼
┌────────────────────────────────────────────────────────┐
│         DIALYRA MANAGEMENT MIDDLEWARE (Node.js)        │
│                                                        │
│  [ Auth Controller ] ──► Proxies Login to Main Engine  │
│                                                        │
│  [ Webhook Route ] ──► /api/v1/inbound/webhook         │
│                        /:business_code                 │
│                              │                         │
│                        Determinator ──► woohookV11.3.1 │
│                                                        │
│  [ Local MySQL (9 Tables) ]                            │
│    • business_settings   • business_hours/days         │
│    • products            • product_flow_list           │
│    • orders              • order_items                 │
│    • call_queue          • call_history                │
│                                                        │
│  [ 3 Background Jobs ]                                 │
│    1. Call Dispatcher (Every 5–10s: queued -> engaged) │
│    2. Stale Call Reaper (Every 2–5m: cleans zombies)   │
│    3. Callback Retry (Every 1–2m: retries store webhooks)│
└───────────────────────────▲────────────────────────────┘
                            │ Webhooks & Dashboard
              ┌─────────────┴─────────────┐
              │                           │
    ┌─────────┴─────────┐       ┌─────────┴─────────┐
    │ WooCommerce Store │       │ Web Portal UI     │
    └───────────────────┘       └───────────────────┘
```

---

## 2. Order Ingestion & 3-Job Lifecycle Flow

```mermaid
sequenceDiagram
    autonumber
    actor Customer as Shopper
    participant WC as WooCommerce Store
    participant Inbound as /api/v1/inbound/webhook/:business_code
    participant Det as Determinator Engine
    participant Mod as Module (woohookV11.3.1)
    participant Core as Core Inbound Service
    participant DB as Local MySQL (9 Tables)
    participant J1 as Job 1: Dispatcher (Every 5–10s)
    participant MainEngine as Main Engine (:5001)
    participant CallEvent as Webhook (/dialyra-callback)
    participant J2 as Job 2: Zombie Reaper (Every 2–5m)
    participant J3 as Job 3: Callback Retry (Every 1–2m)

    Note over Customer,WC: 1. Customer Checkout
    Customer->>WC: Completes Order #10422
    WC->>Inbound: POST /api/v1/inbound/webhook/hs29bbsha2
    Inbound->>DB: Resolve business_id FROM business_settings WHERE business_code='hs29bbsha2'
    Inbound->>Det: Sniff Headers & Body
    Det->>Mod: parseRequest(rawBody, headers)
    
    alt Ping Handshake
        Mod-->>Det: { isPing: true }
        Det-->>WC: 200 OK { code: "webhook_active" }
    else Real Order
        Mod-->>Det: Return CanonicalOrderDTO (Customer, Phone, Items, Total)
        Det->>Core: processInboundOrder(business_id, CanonicalDTO)
        Core->>Core: Normalize Phone to E.164 (+88017...)
        Core->>DB: Check 24h Idempotency (orders.external_order_id)
        Core->>DB: Check Schedule (business_hours + days) or instant_call
        Core->>DB: Resolve Flow (product_flow_list)
        Core->>DB: Atomic INSERT (orders, order_items, call_queue)
        Core-->>Det: Order Queued
        Det->>Mod: formatReply()
        Mod-->>WC: 200 OK (< 300ms Synchronous ACK)
    end

    Note over J1,MainEngine: 2. Job 1: Core Call Dispatcher Loop
    loop Every 5 to 10 Seconds
        J1->>DB: Check call_enabled & business_hours (BD time Asia/Dhaka)
        J1->>DB: Check engaged < concurrent_calls
        J1->>DB: Lock next rows (status IN ('queued','retry') AND next_attempt_at <= NOW())
        J1->>DB: UPDATE call_queue SET status='engaged', attempt_count+=1
        J1->>DB: UPDATE orders SET call_status='calling'
        J1->>MainEngine: POST /api/v3/runtime/calls/originate (phone, flow_id, variables)
    end

    Note over MainEngine,CallEvent: 3. Instant Event-Driven Webhook
    MainEngine->>Customer: Asterisk Outbound Call Placed
    Customer->>MainEngine: Presses DTMF '1' (Confirmed) or '2' (Cancelled)
    MainEngine->>CallEvent: POST /api/v1/dialyra-callback
    
    alt Customer Confirmed / Cancelled
        CallEvent->>DB: ACID: Update orders -> Record call_history -> DELETE call_queue
        alt callback_url is set
            CallEvent->>WC: POST to merchant callback_url (if fails -> callback_status='failed')
        else callback_url is NULL
            CallEvent->>DB: Set callback_status = 'not_required'
        end
    else Customer Did Not Answer / Busy / Early Hangup
        CallEvent->>DB: INSERT INTO call_history (no_answer/busy/hangup)
        alt attempts < max_retry
            CallEvent->>DB: UPDATE call_queue SET status='retry', next_attempt_at=NOW()+5m
            CallEvent->>DB: UPDATE orders SET call_status='retry_scheduled'
        else attempts >= max_retry
            CallEvent->>DB: DELETE FROM call_queue
            CallEvent->>DB: UPDATE orders SET call_status='failed'
        end
    end

    Note over J2,DB: 4. Job 2: Stale Call Reaper (Local MySQL, 0 External APIs)
    loop Every 2 to 5 Minutes
        J2->>DB: Find status='engaged' AND updated_at < NOW() - 10m
        J2->>DB: If attempts < max_retry -> status='retry'; else delete & mark failed
    end

    Note over J3,WC: 5. Job 3: Merchant Callback Retry
    loop Every 1 to 2 Minutes
        J3->>DB: Find orders WHERE callback_status='failed'
        J3->>WC: Re-post webhook to merchant callback_url
        J3->>DB: If 200 OK -> UPDATE orders SET callback_status='sent'
    end
```
