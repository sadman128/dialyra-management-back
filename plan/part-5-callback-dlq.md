# Phase 5: Main Engine Call Callback & Merchant Webhook Dispatcher
**Roadmap Step:** Phase 5 of 6 (Build After Phase 4)  
**Document Version:** 4.0.0 (Feature-by-Feature Incremental Build)  
**File Location:** `backend/plan/part-5-callback-dlq.md`  
**Target Code Directory:** `backend/src/calls/callback/` & `backend/src/services/`

---

## 1. Event-Driven Outcome Webhook (`POST /api/v1/dialyra-callback`)

Main Engine sends a webhook event when Asterisk terminates the call:
```json
{
  "call_session_id": "170",
  "order_id": 104,
  "queue_id": 52,
  "dtmf_value": "1",
  "hangup_cause": "NORMAL_CLEARING",
  "duration_seconds": 34,
  "recording_url": "https://cdn.dialyra.com/recordings/call_170.ogg"
}
```

---

## 2. Senior Engineer Hardened Callback Processor (`service.js`)

```javascript
class CallbackService {
  async processCallOutcome(payload) {
    const {
      call_session_id,
      order_id,
      dtmf_value,
      hangup_cause,
      duration_sec,
      duration_seconds,
      billsec = 0,
      cost_amount = 0.00,
      billing_charged_amount,
      recording_url = null
    } = payload;

    // Support both duration_sec (Asterisk simulator) and duration_seconds
    const callDuration = duration_sec !== undefined ? Number(duration_sec) : Number(duration_seconds || 0);
    const chargedCost = billing_charged_amount !== undefined ? Number(billing_charged_amount) : Number(cost_amount || 0);

    // 1. Fetch Order (Defensive match by internal ID or external_order_id)
    const [orderRows] = await db.query(
      `SELECT * FROM orders WHERE id = ? OR external_order_id = ? LIMIT 1`,
      [order_id, String(order_id)]
    );
    if (!orderRows || orderRows.length === 0) {
      throw new Error(`Order #${order_id} not found`);
    }
    const order = orderRows[0];
    const businessId = order.business_id;

    // 2. Idempotency Guard: Ignore duplicate callback if already finalized
    if (order.call_status === 'confirmed' || order.call_status === 'cancelled') {
      return { success: true, message: 'Outcome already finalized', order_id };
    }

    const [settingsRows] = await db.query(`SELECT * FROM business_settings WHERE business_id = ?`, [businessId]);
    const settings = settingsRows[0] || { max_retry: 2, retry_delay_mins: 5 };

    const dtmf = String(dtmf_value || '').trim();

    // 3. Outcome & DTMF Evaluation (Including Early Hangup)
    let isTerminal = false;
    let finalStatus = 'failed';
    let customerResponse = 'none';
    let callHistoryStatus = 'completed';

    if (dtmf === '1') {
      // Scenario A1: Customer Confirmed
      isTerminal = true;
      finalStatus = 'confirmed';
      customerResponse = 'confirmed';
      callHistoryStatus = 'completed';
    } else if (dtmf === '2') {
      // Scenario A2: Customer Cancelled
      isTerminal = true;
      finalStatus = 'cancelled';
      customerResponse = 'cancelled';
      callHistoryStatus = 'completed';
    } else if (hangup_cause === 'USER_BUSY' || hangup_cause === 'BUSY') {
      // Scenario B1: Line Busy
      callHistoryStatus = 'busy';
    } else if (hangup_cause === 'NO_ANSWER') {
      // Scenario B2: Ringing Timeout
      callHistoryStatus = 'no_answer';
    } else if (duration_seconds > 0) {
      // Scenario B3: Early Hangup (Answered, but hung up with 0 DTMF)
      callHistoryStatus = 'completed';
      customerResponse = 'none';
    }

    // 4. Determine Retry Eligibility
    let shouldRetry = false;
    if (!isTerminal) {
      if (order.retry_count + 1 < settings.max_retry) {
        shouldRetry = true;
        finalStatus = 'retry_scheduled';
      } else {
        isTerminal = true;
        finalStatus = 'failed';
      }
    }

    // 5. ACID Transaction (Strict Statement Ordering)
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      // Step A: Update orders table FIRST (Source of truth)
      if (shouldRetry) {
        const nextAttempt = new Date(Date.now() + (settings.retry_delay_mins * 60000));
        await connection.query(`
          UPDATE orders 
          SET call_status = 'retry_scheduled', retry_count = retry_count + 1, next_retry_at = ?, updated_at = NOW() 
          WHERE id = ?
        `, [nextAttempt, order.id]);

        // Step B: Update call_queue to 'retry' (Matched via UNIQUE KEY uq_queue_order)
        await connection.query(`
          UPDATE call_queue 
          SET status = 'retry', next_attempt_at = ?, updated_at = NOW() 
          WHERE order_id = ?
        `, [nextAttempt, order.id]);
      } else {
        // Terminal Status (confirmed / cancelled / failed)
        await connection.query(`
          UPDATE orders 
          SET call_status = ?, updated_at = NOW() 
          WHERE id = ?
        `, [finalStatus, order.id]);

        // Step B: Delete from call_queue (Terminal outcome)
        await connection.query(`DELETE FROM call_queue WHERE order_id = ?`, [order.id]);
      }

      // Step C: Insert into call_history (Audit Trail with DTMF Key, Billsec & Cost)
      await connection.query(`
        INSERT INTO call_history (
          business_id, order_id, call_session_id, attempt_number,
          call_status, customer_response, dtmf_key, duration_seconds, billsec, cost_amount, recording_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        businessId, order.id, call_session_id, order.retry_count + 1,
        callHistoryStatus, customerResponse, dtmf_value || null, callDuration, billsec, chargedCost, recording_url
      ]);

      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    // 6. Outbound Store Callback (With Null Guard)
    if (isTerminal && (finalStatus === 'confirmed' || finalStatus === 'cancelled')) {
      if (!settings.callback_url || !settings.callback_url.trim()) {
        // Guard: No callback URL set -> Mark not_required and skip cleanly!
        await db.query(`UPDATE orders SET callback_status = 'not_required' WHERE id = ?`, [order_id]);
      } else {
        await this.dispatchMerchantCallback(order, settings, finalStatus, customerResponse);
      }
    }

    return { success: true, order_id, call_status: finalStatus };
  }

  // Outbound Webhook to WooCommerce / Shopify
  async dispatchMerchantCallback(order, settings, status, customerResponse) {
    const payload = {
      event: 'order.call_status_updated',
      order_id: order.id,
      external_order_id: order.external_order_id,
      status,
      customer_response: customerResponse,
      phone: order.customer_phone,
      timestamp: new Date().toISOString()
    };

    try {
      const response = await fetch(settings.callback_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dialyra-Signature': settings.callback_secret || ''
        },
        body: JSON.stringify(payload)
      });

      if (response.ok) {
        await db.query(`UPDATE orders SET callback_status = 'sent', callback_sent_at = NOW() WHERE id = ?`, [order.id]);
      } else {
        await db.query(`UPDATE orders SET callback_status = 'failed' WHERE id = ?`, [order.id]);
      }
    } catch (err) {
      console.warn(`[STORE CALLBACK ERROR] Order #${order.id}:`, err.message);
      await db.query(`UPDATE orders SET callback_status = 'failed' WHERE id = ?`, [order.id]);
    }
  }
}

module.exports = new CallbackService();
```
