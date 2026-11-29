'use strict';

/**
 * Cron Queued Repository
 * Handles database queries and atomic slot acquisition for first-time 'queued' calls.
 */

const db = require('../../config/database');
const engineClient = require('../../utils/engineClient');

class CronQueuedRepository {
  /**
   * Fetch due 'queued' calls joined with orders and business_settings.
   * Respects call_delay_mins via next_attempt_at <= NOW().
   *
   * @returns {Promise<Array<Object>>}
   */
  async getDueQueuedCalls() {
    const [rows] = await db.query(`
      SELECT 
        cq.id AS queue_id,
        cq.business_id,
        cq.order_id,
        cq.customer_phone,
        cq.flow_id,
        cq.attempt_count,
        cq.next_attempt_at,
        o.external_order_id,
        o.customer_name,
        o.delivery_address,
        o.order_total,
        bs.concurrent_calls,
        bs.default_flow_id
      FROM \`call_queue\` cq
      INNER JOIN \`orders\` o ON cq.order_id = o.id
      INNER JOIN \`business_settings\` bs ON cq.business_id = bs.business_id
      WHERE cq.status = 'queued'
        AND cq.next_attempt_at <= NOW()
        AND bs.call_enabled = 1
      ORDER BY cq.next_attempt_at ASC, cq.id ASC
    `);
    return rows;
  }

  /**
   * Atomically reserve a store slot and global engine capacity, marking row 'engaged'.
   * Consistent lock order: business_settings -> call_queue -> engine_capacity (deadlock-free).
   *
   * @param {number} queueId
   * @param {number} businessId
   * @returns {Promise<{ acquired: boolean, reason?: string }>}
   */
  async claimAndReserveSlot(queueId, businessId) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Lock business row to serialize store concurrency checks
      const [bsRows] = await conn.query(
        'SELECT concurrent_calls FROM `business_settings` WHERE `business_id` = ? AND `call_enabled` = 1 FOR UPDATE',
        [businessId]
      );
      if (bsRows.length === 0) {
        await conn.rollback();
        return { acquired: false, reason: 'STORE_DISABLED' };
      }
      const maxStoreConcurrent = Math.max(1, Number(bsRows[0].concurrent_calls) || 1);

      // 2. Lock and claim queue row
      const [qRows] = await conn.query(
        'SELECT id, status FROM `call_queue` WHERE `id` = ? AND `status` = \'queued\' AND `next_attempt_at` <= NOW() FOR UPDATE',
        [queueId]
      );
      if (qRows.length === 0) {
        await conn.rollback();
        return { acquired: false, reason: 'ALREADY_CLAIMED' };
      }

      // 3. Verify store active engaged count
      const [engagedRows] = await conn.query(
        'SELECT COUNT(*) AS cnt FROM `call_queue` WHERE `business_id` = ? AND `status` = \'engaged\'',
        [businessId]
      );
      if (Number(engagedRows[0].cnt) >= maxStoreConcurrent) {
        await conn.rollback();
        return { acquired: false, reason: 'STORE_CONCURRENCY_FULL' };
      }

      await conn.query(
        'UPDATE `call_queue` SET `status` = \'engaged\', `db_time` = NOW(), `updated_at` = NOW() WHERE `id` = ?',
        [queueId]
      );

      // 4. Atomically decrement global engine capacity
      const [capRes] = await conn.query(
        'UPDATE `engine_capacity` SET `available_calls` = `available_calls` - 1 WHERE `id` = 1 AND `available_calls` > 0'
      );
      if (capRes.affectedRows === 0) {
        await conn.rollback();
        return { acquired: false, reason: 'ENGINE_CAPACITY_FULL' };
      }

      await conn.commit();
      return { acquired: true };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Save call_id and mark order 'calling' after Main Engine acknowledges origination.
   *
   * @param {number} queueId
   * @param {number} orderId
   * @param {string} callId
   */
  async saveEngagedCallId(queueId, orderId, callId) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'UPDATE `call_queue` SET `call_id` = ?, `updated_at` = NOW() WHERE `id` = ? AND `status` = \'engaged\'',
        [callId ? String(callId) : null, queueId]
      );
      await conn.query(
        'UPDATE `orders` SET `call_status` = \'calling\', `updated_at` = NOW() WHERE `id` = ? AND `call_status` IN (\'queued\', \'pending\')',
        [orderId]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Rollback queue item back to 'queued' and restore +1 engine capacity if origination fails.
   * Lock order: call_queue -> engine_capacity (deadlock-free).
   *
   * @param {number} queueId
   */
  async rollbackQueuedCall(queueId) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [res] = await conn.query(
        'UPDATE `call_queue` SET `status` = \'queued\', `db_time` = NULL, `updated_at` = NOW() WHERE `id` = ? AND `status` = \'engaged\' AND `call_id` IS NULL',
        [queueId]
      );
      if (res.affectedRows > 0) {
        await conn.query(
          'UPDATE `engine_capacity` SET `available_calls` = LEAST(`max_concurrent_calls`, `available_calls` + 1) WHERE `id` = 1'
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Send origination request to Main Engine.
   */
  async originateCall(payload, timeoutMs = 60000) {
    return engineClient.originateCall(payload, timeoutMs);
  }
}

module.exports = new CronQueuedRepository();
