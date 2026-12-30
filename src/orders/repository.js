'use strict';

/**
 * Order Repository
 * Handles database operations for `orders` and `order_items` tables using ACID transactions.
 */

const db = require('../config/database');
const { envInt } = require('../config/env');

const PAGINATION_DEFAULT_LIMIT = envInt('PAGINATION_DEFAULT_LIMIT', 20, { min: 1 });
const PAGINATION_MAX_LIMIT = envInt('PAGINATION_MAX_LIMIT', 100, { min: 1 });

class OrderRepository {
  /**
   * Check whether a customer phone already has an active/queued call in `orders`.
   * Excludes `excludeExternalOrderId` so updates to the same order never self-suppress.
   */
  async findActiveCallOrderByPhone(businessId, normalizedPhone, excludeExternalOrderId = null) {
    if (!businessId || !normalizedPhone) return null;
    const params = [businessId, normalizedPhone];
    let excludeSql = '';
    if (excludeExternalOrderId !== null && excludeExternalOrderId !== undefined) {
      excludeSql = ' AND `external_order_id` <> ?';
      params.push(String(excludeExternalOrderId));
    }
    const [rows] = await db.query(
      `SELECT id, external_order_id, call_status
       FROM \`orders\`
       WHERE \`business_id\` = ?
         AND \`customer_phone\` = ?${excludeSql}
         AND \`call_status\` IN ('queued', 'calling', 'retry_scheduled', 'engaged')
       ORDER BY \`id\` DESC
       LIMIT 1`,
      params
    );
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Find an existing order by business ID and external order ID.
   * 
   * @param {number} businessId 
   * @param {string} externalOrderId 
   * @returns {Promise<Object|null>}
   */
  async findByExternalOrderId(businessId, externalOrderId) {
    const [rows] = await db.query(`
      SELECT 
        id, 
        business_id, 
        external_order_id, 
        external_order_status,
        customer_name, 
        customer_phone, 
        order_total, 
        call_status, 
        resolved_flow_id, 
        created_at
      FROM \`orders\`
      WHERE \`business_id\` = ? AND \`external_order_id\` = ?
      LIMIT 1
    `, [businessId, String(externalOrderId)]);

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Atomically insert an order and its associated line items into the database.
   * 
   * @param {Object} orderData
   * @param {Array<Object>} itemsData
   * @returns {Promise<number>} Inserted order ID
   */
  async createOrderWithItems(orderData, itemsData = []) {
    const conn = await db.getConnection();

    try {
      await conn.beginTransaction();

      // 1. Insert Order Header Record
      const [orderResult] = await conn.query(`
        INSERT INTO \`orders\` (
          \`business_id\`,
          \`external_order_id\`,
          \`external_order_status\`,
          \`customer_name\`,
          \`customer_phone\`,
          \`delivery_address\`,
          \`order_total\`,
          \`call_status\`,
          \`resolved_flow_id\`,
          \`call_mode\`,
          \`order_data\`
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        orderData.business_id,
        orderData.external_order_id,
        orderData.external_order_status || null,
        orderData.customer_name,
        orderData.customer_phone,
        orderData.delivery_address || null,
        orderData.order_total,
        orderData.call_status || 'pending',
        orderData.resolved_flow_id,
        orderData.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
        orderData.order_data ? JSON.stringify(orderData.order_data) : null
      ]);

      const orderId = orderResult.insertId;

      // 2. Insert Order Line Items
      if (itemsData && itemsData.length > 0) {
        const itemValues = itemsData.map(item => [
          orderId,
          item.product_id, // Internal product ID from products table
          item.product_name,
          item.unit_price,
          item.quantity,
          item.subtotal
        ]);

        await conn.query(`
          INSERT INTO \`order_items\` (
            \`order_id\`,
            \`product_id\`,
            \`product_name\`,
            \`unit_price\`,
            \`quantity\`,
            \`subtotal\`
          ) VALUES ?
        `, [itemValues]);
      }

      // 3. Auto-Call Enqueue: ONLY if auto call is on (enqueueCall === true)
      // Respects vendor-configured call_delay_mins (0 = immediate, >0 = delayed next_attempt_at via MySQL clock)
      if (orderData.enqueueCall === true) {
        const delayMins = Math.max(0, parseInt(orderData.callDelayMins, 10) || 0);
        await conn.query(`
          INSERT INTO \`call_queue\` (
            \`business_id\`,
            \`order_id\`,
            \`customer_phone\`,
            \`flow_id\`,
            \`call_mode\`,
            \`call_id\`,
            \`db_time\`,
            \`status\`,
            \`attempt_count\`,
            \`next_attempt_at\`
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 'queued', 0, DATE_ADD(NOW(), INTERVAL ? MINUTE))
          ON DUPLICATE KEY UPDATE 
            \`flow_id\` = VALUES(\`flow_id\`),
            \`call_mode\` = VALUES(\`call_mode\`),
            \`status\` = 'queued',
            \`call_id\` = NULL,
            \`db_time\` = NULL,
            \`attempt_count\` = 0,
            \`next_attempt_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE)
        `, [
          orderData.business_id,
          orderId,
          orderData.customer_phone,
          orderData.resolved_flow_id,
          orderData.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
          delayMins,
          delayMins
        ]);
      }

      await conn.commit();
      return orderId;

    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Management Queries (Frontend Alignment)
  // ---------------------------------------------------------------------------

  /**
   * List paginated orders for a business.
   * Optimized: Computes exact total count in the same query using COUNT(*) OVER() window function.
   */
  async listOrders(businessId, { page = 1, limit = PAGINATION_DEFAULT_LIMIT, status, search } = {}) {
    const validPage = Math.max(1, parseInt(page, 10) || 1);
    const validLimit = Math.min(PAGINATION_MAX_LIMIT, Math.max(1, parseInt(limit, 10) || PAGINATION_DEFAULT_LIMIT));
    const offset = (validPage - 1) * validLimit;

    let whereClause = 'WHERE `business_id` = ?';
    const whereParams = [businessId];

    if (status && status !== 'all') {
      whereClause += ' AND `call_status` = ?';
      whereParams.push(String(status));
    }

    if (search && String(search).trim().length > 0) {
      const searchPattern = `%${String(search).trim()}%`;
      whereClause += ' AND (`customer_name` LIKE ? OR `customer_phone` LIKE ? OR `external_order_id` LIKE ?)';
      whereParams.push(searchPattern, searchPattern, searchPattern);
    }

    const sql = `SELECT *, COUNT(*) OVER() AS full_count FROM \`orders\` ${whereClause} ORDER BY \`id\` DESC LIMIT ? OFFSET ?`;
    const [rows] = await db.query(sql, [...whereParams, validLimit, offset]);

    let total = 0;
    if (rows && rows.length > 0) {
      total = Number(rows[0].full_count || 0);
    } else if (validPage > 1) {
      // Fallback count query preserving exact active filters when page exceeds range
      const [countResult] = await db.query(`SELECT COUNT(*) AS total FROM \`orders\` ${whereClause}`, whereParams);
      total = countResult[0] ? Number(countResult[0].total) : 0;
    }

    return {
      data: rows,
      total,
      page: validPage,
      limit: validLimit
    };
  }

  /**
   * Find order by internal ID including its line items.
   * Optimized: Multi-table SQL LEFT JOIN retrieves order, order_items, and product metadata in 1 query.
   */
  async findOrderWithItems(businessId, orderId) {
    const [rows] = await db.query(`
      SELECT 
        o.*,
        oi.id AS item_id,
        oi.product_id,
        oi.product_name,
        oi.unit_price,
        oi.quantity,
        oi.subtotal,
        p.external_product_id
      FROM \`orders\` o
      LEFT JOIN \`order_items\` oi ON o.id = oi.order_id
      LEFT JOIN \`products\` p ON oi.product_id = p.id
      WHERE o.\`business_id\` = ? AND o.\`id\` = ?
    `, [businessId, orderId]);

    if (!rows || rows.length === 0) return null;

    const first = rows[0];
    const order = {
      id: first.id,
      business_id: first.business_id,
      external_order_id: first.external_order_id,
      customer_name: first.customer_name,
      customer_phone: first.customer_phone,
      delivery_address: first.delivery_address,
      order_total: first.order_total,
      call_status: first.call_status,
      retry_count: first.retry_count,
      next_retry_at: first.next_retry_at,
      resolved_flow_id: first.resolved_flow_id,
      call_mode: first.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
      ai_summary: first.ai_summary || null,
      ai_requests: first.ai_requests || null,
      callback_status: first.callback_status,
      callback_sent_at: first.callback_sent_at,
      order_data: first.order_data,
      created_at: first.created_at,
      updated_at: first.updated_at,
      items: []
    };

    for (const r of rows) {
      if (r.item_id) {
        order.items.push({
          id: r.item_id,
          order_id: order.id,
          product_id: r.product_id,
          product_name: r.product_name,
          unit_price: r.unit_price,
          quantity: r.quantity,
          subtotal: r.subtotal,
          external_product_id: r.external_product_id
        });
      }
    }

    return order;
  }

  /**
   * List all rows in `call_queue` for a business (all statuses), joined with `orders`.
   */
  async listCallQueue(businessId) {
    const [rows] = await db.query(`
      SELECT
        cq.id,
        cq.business_id,
        cq.order_id,
        cq.customer_phone,
        cq.flow_id,
        cq.call_id,
        cq.db_time,
        cq.status,
        cq.attempt_count,
        cq.next_attempt_at,
        cq.created_at,
        cq.updated_at,
        o.external_order_id,
        o.customer_name,
        o.call_status AS order_call_status,
        bs.max_retry
      FROM \`call_queue\` cq
      LEFT JOIN \`orders\` o ON cq.order_id = o.id
      LEFT JOIN \`business_settings\` bs ON cq.business_id = bs.id
      WHERE cq.\`business_id\` = ?
      ORDER BY cq.\`updated_at\` DESC, cq.\`id\` DESC
    `, [businessId]);
    return rows;
  }

  /**
   * Update resolved_flow_id on an order (and on any queued call_queue row).
   */
  async updateOrderFlow(businessId, orderId, flowId, callMode = 'flow') {
    const mode = callMode === 'ai_agent' ? 'ai_agent' : 'flow';
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [res] = await conn.query(
        'UPDATE `orders` SET `resolved_flow_id` = ?, `call_mode` = ?, `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?',
        [flowId, mode, businessId, orderId]
      );
      if (res.affectedRows === 0) {
        await conn.rollback();
        return false;
      }
      await conn.query(
        'UPDATE `call_queue` SET `flow_id` = ?, `call_mode` = ?, `updated_at` = NOW() WHERE `business_id` = ? AND `order_id` = ?',
        [flowId, mode, businessId, orderId]
      );
      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Requeue an order for a manual call retry.
   */
  async getQueueEntryByOrderId(orderId) {
    const [rows] = await db.query(
      'SELECT id, status FROM `call_queue` WHERE `order_id` = ? LIMIT 1',
      [orderId]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  async requeueOrderCall(businessId, orderId, opts = {}) {
    const mode = opts.mode || 'retry';
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Lock call_queue row first (standardizing global lock order: call_queue -> orders)
      const [queueRows] = await conn.query(
        'SELECT id, status FROM `call_queue` WHERE `order_id` = ? FOR UPDATE',
        [orderId]
      );
      if (queueRows.length > 0 && queueRows[0].status === 'engaged') {
        const err = new Error(`Order #${orderId} is currently in an active call and cannot be re-queued.`);
        err.status = 409;
        throw err;
      }

      // 2. Lock order row and verify valid state transition inside transaction
      const [orderRows] = await conn.query(
        'SELECT id, call_status, customer_phone, resolved_flow_id, call_mode, retry_count FROM `orders` WHERE `business_id` = ? AND `id` = ? FOR UPDATE',
        [businessId, orderId]
      );

      if (orderRows.length === 0) {
        const err = new Error(`Order #${orderId} not found.`);
        err.status = 404;
        throw err;
      }

      const o = orderRows[0];
      if (mode === 'manual') {
        if (!['no_auto_call', 'pending', 'call_suppressed'].includes(o.call_status)) {
          const err = new Error(`Order #${orderId} has status '${o.call_status}' and cannot be started as a new manual call.`);
          err.status = 409;
          throw err;
        }
      } else if (
        ['confirmed', 'cancelled', 'transferred', 'dnc', 'calling'].includes(o.call_status) ||
        (o.call_status === 'queued' && queueRows.length > 0)
      ) {
        const err = new Error(`Order #${orderId} has status '${o.call_status}' and cannot be retried.`);
        err.status = 409;
        throw err;
      }

      await conn.query(
        "UPDATE `orders` SET `call_status` = 'queued', `next_retry_at` = NOW(), `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?",
        [businessId, orderId]
      );

      const priorAttempts = Number(o.retry_count || 0);

      // 3. Insert or update call_queue row (preserving attempt_count across retries)
      await conn.query(`
        INSERT INTO \`call_queue\` (\`business_id\`, \`order_id\`, \`customer_phone\`, \`flow_id\`, \`call_mode\`, \`call_id\`, \`db_time\`, \`status\`, \`attempt_count\`, \`next_attempt_at\`)
        VALUES (?, ?, ?, ?, ?, NULL, NULL, 'queued', ?, NOW())
        ON DUPLICATE KEY UPDATE 
          \`flow_id\` = VALUES(\`flow_id\`),
          \`call_mode\` = VALUES(\`call_mode\`),
          \`status\` = 'queued',
          \`call_id\` = NULL,
          \`db_time\` = NULL,
          \`attempt_count\` = GREATEST(\`attempt_count\`, VALUES(\`attempt_count\`)),
          \`next_attempt_at\` = NOW()
      `, [businessId, orderId, o.customer_phone, o.resolved_flow_id, o.call_mode === 'ai_agent' ? 'ai_agent' : 'flow', priorAttempts]);

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Find an order by internal ID, external_order_id, or phone.
   * 
   * @param {string|number} orderIdentifier 
   * @param {string} [phone] 
   * @returns {Promise<Object|null>}
   */
  async findOrderByIdentifier(orderIdentifier, phone, opts = {}) {
    if (!orderIdentifier && !phone) return null;

    const businessId = opts.businessId ? parseInt(opts.businessId, 10) : null;
    const isInternal = Boolean(opts.internalOrderId) && String(orderIdentifier) === String(opts.internalOrderId);

    let sql = 'SELECT * FROM `orders` WHERE 1=1';
    const params = [];

    if (businessId && !isNaN(businessId)) {
      sql += ' AND `business_id` = ?';
      params.push(businessId);
    }

    if (orderIdentifier) {
      const idStr = String(orderIdentifier).trim();
      const isNum = /^\d+$/.test(idStr);
      if (isInternal && isNum) {
        sql += ' AND `id` = ?';
        params.push(Number(idStr));
      } else if (isNum) {
        sql += ' AND (`id` = ? OR `external_order_id` = ?)';
        params.push(Number(idStr), idStr);
      } else {
        sql += ' AND `external_order_id` = ?';
        params.push(idStr);
      }
      if (phone) {
        sql += ' ORDER BY (`customer_phone` = ?) DESC, `id` DESC';
        params.push(phone);
      } else {
        sql += ' ORDER BY `id` DESC';
      }
    } else if (phone) {
      sql += ' AND `customer_phone` = ? ORDER BY `id` DESC';
      params.push(phone);
    }

    sql += ' LIMIT 1';
    const [rows] = await db.query(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Update order call status, transition call_queue atomically, and release engine capacity if engaged.
   * Uses MySQL clock (DATE_ADD(NOW(), ...)) to eliminate UTC/timezone drift.
   *
   * @param {number} orderId
   * @param {Object} data
   * @returns {Promise<boolean>}
   */
  async updateOrderCallOutcome(orderId, { orderCallStatus, attemptCount, shouldRetry, delayMins = 5, externalOrderStatus = null, aiSummary = null, aiRequests = null }) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Lock call_queue row first (prevents race with engaged_cron timeout handler)
      const [qRows] = await conn.query(
        'SELECT id, business_id, status FROM `call_queue` WHERE `order_id` = ? FOR UPDATE',
        [orderId]
      );
      const wasEngaged = qRows.length > 0 && qRows[0].status === 'engaged';
      const bizId = qRows[0]?.business_id || null;

      // 2. Lock orders row to prevent duplicate multi-session callbacks from reverting a terminal status
      const [ordRows] = await conn.query(
        'SELECT call_status FROM `orders` WHERE `id` = ? FOR UPDATE',
        [orderId]
      );
      const isAlreadyTerminal = ordRows.length > 0
        && ['confirmed', 'cancelled', 'transferred', 'dnc'].includes(ordRows[0].call_status);

      const serializedAiRequests = Array.isArray(aiRequests) && aiRequests.length > 0 ? JSON.stringify(aiRequests) : null;
      // 3. Update orders and call_queue unless already in a terminal outcome
      if (!isAlreadyTerminal) {
        if (shouldRetry) {
          await conn.query(`
            UPDATE \`orders\`
            SET \`call_status\` = ?,
                \`external_order_status\` = COALESCE(?, \`external_order_status\`),
                \`ai_summary\` = COALESCE(?, \`ai_summary\`),
                \`ai_requests\` = COALESCE(?, \`ai_requests\`),
                \`retry_count\` = ?,
                \`next_retry_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE),
                \`updated_at\` = NOW()
            WHERE \`id\` = ?
          `, [orderCallStatus, externalOrderStatus, aiSummary || null, serializedAiRequests, attemptCount, Math.max(0, parseInt(delayMins, 10) || 0), orderId]);
        } else {
          await conn.query(`
            UPDATE \`orders\`
            SET \`call_status\` = ?,
                \`external_order_status\` = COALESCE(?, \`external_order_status\`),
                \`ai_summary\` = COALESCE(?, \`ai_summary\`),
                \`ai_requests\` = COALESCE(?, \`ai_requests\`),
                \`retry_count\` = ?,
                \`next_retry_at\` = NULL,
                \`updated_at\` = NOW()
            WHERE \`id\` = ?
          `, [orderCallStatus, externalOrderStatus, aiSummary || null, serializedAiRequests, attemptCount, orderId]);
        }

        if (shouldRetry && qRows.length > 0) {
          await conn.query(`
            UPDATE \`call_queue\`
            SET \`status\` = 'retry',
                \`call_id\` = NULL,
                \`db_time\` = NULL,
                \`attempt_count\` = ?,
                \`next_attempt_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE),
                \`updated_at\` = NOW()
            WHERE \`order_id\` = ?
          `, [attemptCount, Math.max(0, parseInt(delayMins, 10) || 0), orderId]);
        } else if (!shouldRetry && qRows.length > 0) {
          await conn.query('DELETE FROM `call_queue` WHERE `order_id` = ?', [orderId]);
        }
      } else if (qRows.length > 0) {
        await conn.query('DELETE FROM `call_queue` WHERE `order_id` = ?', [orderId]);
      }

      // 4. Release per-business call_concurrency slot (-1) ONLY if this row was actively engaged
      if (wasEngaged && bizId) {
        await conn.query(`
          UPDATE \`call_concurrency\`
          SET \`active_calls\` = GREATEST(0, \`active_calls\` - 1),
              \`updated_at\` = NOW()
          WHERE \`business_id\` = ?
        `, [bizId]);
      }

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Remove an order from `call_queue` and mark `orders.call_status = 'no_auto_call'`.
   * Blocks removal if the call is currently 'engaged'.
   */
  async removeFromQueue(businessId, orderId) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      const [cqRows] = await conn.query(
        'SELECT id, status FROM `call_queue` WHERE `business_id` = ? AND `order_id` = ? FOR UPDATE',
        [businessId, orderId]
      );

      if (cqRows.length > 0 && cqRows[0].status === 'engaged') {
        const err = new Error('Cannot remove an actively engaged call from queue.');
        err.status = 409;
        throw err;
      }

      await conn.query(
        'DELETE FROM `call_queue` WHERE `business_id` = ? AND `order_id` = ?',
        [businessId, orderId]
      );

      await conn.query(
        "UPDATE `orders` SET `call_status` = 'call_suppressed', `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?",
        [businessId, orderId]
      );

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Update order, replace line items, and sync queued/retry_scheduled call_queue row.
   */
  async updateOrderWithItemsAndQueue(businessId, orderId, updateData, resolvedItems = []) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(`
        UPDATE \`orders\`
        SET \`external_order_status\` = ?,
            \`customer_name\` = ?,
            \`customer_phone\` = ?,
            \`delivery_address\` = ?,
            \`order_total\` = ?,
            \`resolved_flow_id\` = ?,
            \`order_data\` = ?,
            \`updated_at\` = NOW()
        WHERE \`business_id\` = ? AND \`id\` = ?
      `, [
        updateData.external_order_status || null,
        updateData.customer_name,
        updateData.customer_phone,
        updateData.delivery_address || null,
        updateData.order_total || '0.00',
        updateData.resolved_flow_id,
        JSON.stringify(updateData.order_data || {}),
        businessId,
        orderId
      ]);

      await conn.query('DELETE FROM `order_items` WHERE `order_id` = ?', [orderId]);
      if (resolvedItems.length > 0) {
        const itemValues = resolvedItems.map((it) => [
          orderId,
          it.product_id || null,
          it.product_name,
          it.unit_price,
          it.quantity,
          it.subtotal
        ]);
        await conn.query(`
          INSERT INTO \`order_items\` (
            \`order_id\`, \`product_id\`,
            \`product_name\`, \`unit_price\`, \`quantity\`, \`subtotal\`
          ) VALUES ?
        `, [itemValues]);
      }

      await conn.query(`
        UPDATE \`call_queue\`
        SET \`customer_phone\` = ?,
            \`flow_id\` = ?,
            \`updated_at\` = NOW()
        WHERE \`business_id\` = ? AND \`order_id\` = ? AND \`status\` IN ('queued', 'retry_scheduled')
      `, [updateData.customer_phone, updateData.resolved_flow_id, businessId, orderId]);

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Soft-delete an order ('deleted') and remove it from call_queue (releasing engaged capacity if needed).
   */
  async softDeleteOrderAndDequeue(businessId, externalOrderId) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      const [orderRows] = await conn.query(
        'SELECT `id` FROM `orders` WHERE `business_id` = ? AND `external_order_id` = ? LIMIT 1',
        [businessId, String(externalOrderId)]
      );
      if (orderRows.length === 0) {
        await conn.commit();
        return null;
      }
      const orderId = orderRows[0].id;

      const [cqRows] = await conn.query(
        'SELECT `id`, `status` FROM `call_queue` WHERE `business_id` = ? AND `order_id` = ? FOR UPDATE',
        [businessId, orderId]
      );
      const wasEngaged = cqRows.length > 0 && cqRows[0].status === 'engaged';

      await conn.query(
        'DELETE FROM `call_queue` WHERE `business_id` = ? AND `order_id` = ?',
        [businessId, orderId]
      );

      if (wasEngaged) {
        await conn.query(`
          UPDATE \`call_concurrency\`
          SET \`active_calls\` = GREATEST(0, \`active_calls\` - 1),
              \`updated_at\` = NOW()
          WHERE \`business_id\` = ?
        `, [businessId]);
      }

      await conn.query(
        "UPDATE `orders` SET `call_status` = 'deleted', `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?",
        [businessId, orderId]
      );

      await conn.commit();
      return { orderId };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Restore a deleted order to 'queued' (and enqueue) or 'no_auto_call' / 'dnc'.
   */
  async restoreOrderAndMaybeQueue(businessId, orderId, { callStatus, enqueueCall, customerPhone, flowId, callDelayMins = 0 }) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        'UPDATE `orders` SET `call_status` = ?, `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?',
        [callStatus, businessId, orderId]
      );

      if (enqueueCall) {
        const delayMins = Math.max(0, parseInt(callDelayMins, 10) || 0);
        await conn.query(`
          INSERT INTO \`call_queue\` (
            \`business_id\`, \`order_id\`, \`customer_phone\`, \`flow_id\`,
            \`call_id\`, \`db_time\`, \`status\`, \`attempt_count\`, \`next_attempt_at\`
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'queued', 0, DATE_ADD(NOW(), INTERVAL ? MINUTE))
          ON DUPLICATE KEY UPDATE
            \`status\` = 'queued',
            \`call_id\` = NULL,
            \`db_time\` = NULL,
            \`attempt_count\` = 0,
            \`next_attempt_at\` = DATE_ADD(NOW(), INTERVAL ? MINUTE)
        `, [businessId, orderId, customerPhone, flowId, delayMins, delayMins]);
      }

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Update merchant outbound webhook delivery status on order.
   * 
   * @param {number} orderId 
   * @param {string} status 
   */
  async updateMerchantCallbackStatus(orderId, status) {
    if (status === 'sent') {
      await db.query(`
        UPDATE \`orders\`
        SET \`callback_status\` = ?,
            \`callback_sent_at\` = NOW(),
            \`updated_at\` = NOW()
        WHERE \`id\` = ?
      `, [status, orderId]);
    } else {
      await db.query(`
        UPDATE \`orders\`
        SET \`callback_status\` = ?,
            \`updated_at\` = NOW()
        WHERE \`id\` = ?
      `, [status, orderId]);
    }
  }

  /**
   * Fetch business settings for retry and callback rules.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object|null>}
   */
  async getBusinessSettings(businessId) {
    const [rows] = await db.query(
      'SELECT auto_retry, retry_delay_mins, max_retry, callback_url, callback_secret, dialyra_token, default_flow_id FROM `business_settings` WHERE `id` = ? LIMIT 1',
      [businessId]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  async updateExternalOrderStatus(businessId, orderId, externalOrderStatus) {
    const [result] = await db.query(
      'UPDATE `orders` SET `external_order_status` = ?, `updated_at` = NOW() WHERE `business_id` = ? AND `id` = ?',
      [externalOrderStatus, businessId, orderId]
    );
    return result.affectedRows > 0;
  }
}

module.exports = new OrderRepository();
