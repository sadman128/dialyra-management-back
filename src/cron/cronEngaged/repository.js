'use strict';

/**
 * Cron Engaged Repository
 * Monitors in-flight 'engaged' calls using MySQL clock (`db_time`), atomically locks timeouts,
 * reconciles missed callbacks, triggers Asterisk hangup, and releases engine capacity.
 */

const db = require('../../config/database');
const engineClient = require('../../utils/engineClient');
const { envInt } = require('../../config/env');

const ENGAGED_CLAIM_LEASE_MINUTES = envInt('ENGAGED_CLAIM_LEASE_MINUTES', 60, { min: 1 });
const ENGAGED_ENGINE_TIMEOUT_MS = envInt('ENGAGED_ENGINE_TIMEOUT_MS', 15000, { min: 1000 });

class CronEngagedRepository {
  /**
   * Fetch all currently engaged calls with elapsed duration computed by MySQL's clock.
   *
   * @returns {Promise<Array<Object>>}
   */
  async getEngagedCalls() {
    const [rows] = await db.query(`
      SELECT 
        cq.id AS queue_id,
        cq.business_id,
        cq.order_id,
        cq.customer_phone,
        cq.flow_id,
        cq.call_id,
        cq.db_time,
        cq.attempt_count,
        TIMESTAMPDIFF(SECOND, COALESCE(cq.db_time, cq.updated_at), NOW()) AS elapsed_seconds,
        o.external_order_id,
        o.retry_count,
        bs.auto_retry,
        bs.retry_delay_mins,
        bs.max_retry,
        bs.dialyra_token
      FROM \`call_queue\` cq
      INNER JOIN \`orders\` o ON cq.order_id = o.id
      INNER JOIN \`business_settings\` bs ON cq.business_id = bs.id
      WHERE cq.status = 'engaged'
      ORDER BY cq.db_time ASC, cq.id ASC
    `);
    return rows;
  }

  /**
   * Atomically claim a timed-out 'engaged' row (>= timeoutSeconds).
   * Temporarily sets status='retry' and next_attempt_at 1 hour ahead so neither retry_cron
   * nor dialyra-callback nor another engaged_cron worker can touch it mid-hangup.
   *
   * @param {number} queueId
   * @param {number} [timeoutSeconds=300]
   * @returns {Promise<boolean>}
   */
  async claimTimedOutRow(queueId, timeoutSeconds = 300) {
    const [res] = await db.query(`
      UPDATE \`call_queue\`
      SET \`status\` = 'retry',
          \`db_time\` = NULL,
          \`next_attempt_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE),
          \`updated_at\` = NOW()
      WHERE \`id\` = ?
        AND \`status\` = 'engaged'
        AND TIMESTAMPDIFF(SECOND, COALESCE(\`db_time\`, \`updated_at\`), NOW()) >= ?
    `, [ENGAGED_CLAIM_LEASE_MINUTES, queueId, timeoutSeconds]);

    return (res.affectedRows || 0) > 0;
  }

  /**
   * Finalize retry scheduling or exhaustion AND release +1 capacity slot atomically.
   *
   * @param {Object} params
   */
  async finalizeTimedOutCallAndReleaseSlot({ queueId, businessId, orderId, newAttempt, shouldRetry, retryDelayMins }) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // Lock call_queue row if it still exists (a late terminal callback may have deleted it after claimTimedOutRow)
      const [queueRows] = await conn.query(
        'SELECT `id`, `business_id`, `status` FROM `call_queue` WHERE `id` = ? FOR UPDATE',
        [queueId]
      );

      if (queueRows.length > 0) {
        if (shouldRetry) {
          const delay = Math.max(0, parseInt(retryDelayMins, 10) || 5);
          await conn.query(`
            UPDATE \`call_queue\`
            SET \`status\` = 'retry',
                \`call_id\` = NULL,
                \`db_time\` = NULL,
                \`attempt_count\` = ?,
                \`next_attempt_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE),
                \`updated_at\` = NOW()
            WHERE \`id\` = ?
          `, [newAttempt, delay, queueId]);

          await conn.query(`
            UPDATE \`orders\`
            SET \`call_status\` = 'retry_scheduled',
                \`retry_count\` = ?,
                \`next_retry_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE),
                \`updated_at\` = NOW()
            WHERE \`id\` = ? AND \`call_status\` NOT IN ('confirmed', 'cancelled', 'transferred', 'dnc')
          `, [newAttempt, delay, orderId]);
        } else {
          await conn.query('DELETE FROM `call_queue` WHERE `id` = ?', [queueId]);
          const [bsRows] = await conn.query(
            'SELECT `callback_url` FROM `business_settings` WHERE `id` = ? LIMIT 1',
            [queueRows[0]?.business_id || businessId]
          );
          const syncedExternalStatus = bsRows[0]?.callback_url ? 'dialyra-failed' : null;
          await conn.query(`
            UPDATE \`orders\`
            SET \`call_status\` = 'failed',
                \`external_order_status\` = COALESCE(?, \`external_order_status\`),
                \`retry_count\` = ?,
                \`next_retry_at\` = NULL,
                \`updated_at\` = NOW()
            WHERE \`id\` = ? AND \`call_status\` NOT IN ('confirmed', 'cancelled', 'transferred', 'dnc')
          `, [syncedExternalStatus, newAttempt, orderId]);
        }
      }

      // Release per-business call_concurrency slot (-1) only if queue row was still present
      const targetBizId = queueRows[0]?.business_id || businessId;
      if (queueRows.length > 0 && targetBizId) {
        await conn.query(`
          UPDATE \`call_concurrency\`
          SET \`active_calls\` = GREATEST(0, \`active_calls\` - 1),
              \`updated_at\` = NOW()
          WHERE \`business_id\` = ?
        `, [targetBizId]);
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
   * Release one per-business call_concurrency slot (-1).
   * Used when claimTimedOutRow already consumed the 'engaged' state before a
   * late callback could observe it, leaving the slot unreleased.
   */
  async releaseCapacitySlot(businessId) {
    if (!businessId) return;
    await db.query(
      'UPDATE `call_concurrency` SET `active_calls` = GREATEST(0, `active_calls` - 1), `updated_at` = NOW() WHERE `business_id` = ?',
      [businessId]
    );
  }

  async fetchEngineCallHistory(callId, jwtToken = null) {
    return engineClient.fetchCallHistoryBySession(callId, ENGAGED_ENGINE_TIMEOUT_MS, jwtToken);
  }

  async hangupEngineCall(callId, accessToken = null) {
    return engineClient.hangupCall(callId, ENGAGED_ENGINE_TIMEOUT_MS, accessToken);
  }
}

module.exports = new CronEngagedRepository();
