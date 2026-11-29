'use strict';

/**
 * Call History Repository
 * Reads and queries `call_history` joined with `orders` and `order_items`.
 */

const db = require('../config/database');
const { parseOptionalIsoDate } = require('../utils/validation');

class CallHistoryRepository {
  /**
   * List paginated call records with filtering and search.
   * 
   * @param {number} businessId 
   * @param {Object} options 
   * @returns {Promise<Array<Object>>}
   */
  async listCalls(businessId, { page = 1, limit = 20, status, response, search, startDate, endDate } = {}) {
    const validPage = Math.max(1, parseInt(page, 10) || 1);
    const validLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (validPage - 1) * validLimit;

    let sql = `
      SELECT 
        ch.id,
        ch.business_id,
        ch.order_id,
        ch.call_session_id,
        ch.attempt_number,
        ch.call_status,
        ch.customer_response,
        ch.dtmf_key,
        ch.duration_seconds,
        ch.billsec,
        ch.cost_amount,
        ch.recording_url,
        ch.created_at,
        o.external_order_id,
        o.customer_name,
        o.customer_phone,
        o.order_total,
        o.resolved_flow_id,
        COUNT(*) OVER() AS full_count
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.order_id = o.id
      WHERE ch.\`business_id\` = ?
    `;

    const params = [businessId];

    if (status) {
      sql += ' AND ch.`call_status` = ?';
      params.push(status);
    }

    if (response) {
      sql += ' AND ch.`customer_response` = ?';
      params.push(response);
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      sql += ' AND (o.`customer_name` LIKE ? OR o.`customer_phone` LIKE ? OR o.`external_order_id` LIKE ? OR ch.`call_session_id` LIKE ?)';
      params.push(q, q, q, q);
    }

    const validStart = parseOptionalIsoDate(startDate, 'startDate');
    const validEnd = parseOptionalIsoDate(endDate, 'endDate');

    if (validStart) {
      sql += ' AND ch.`created_at` >= ?';
      params.push(validStart);
    }

    if (validEnd) {
      sql += ' AND ch.`created_at` <= ?';
      params.push(validEnd);
    }

    sql += ' ORDER BY ch.`id` DESC LIMIT ? OFFSET ?';
    params.push(validLimit, offset);

    const [rows] = await db.query(sql, params);
    let total = 0;
    if (rows && rows.length > 0) {
      total = Number(rows[0].full_count || 0);
    } else if (validPage > 1) {
      total = await this.countCalls(businessId, { status, response, search, startDate, endDate });
    }

    return { items: rows, total };
  }

  /**
   * Count total calls matching filter criteria for pagination.
   * 
   * @param {number} businessId 
   * @param {Object} options 
   * @returns {Promise<number>}
   */
  async countCalls(businessId, { status, response, search, startDate, endDate } = {}) {
    let sql = `
      SELECT COUNT(*) as total
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.order_id = o.id
      WHERE ch.\`business_id\` = ?
    `;

    const params = [businessId];

    if (status) {
      sql += ' AND ch.`call_status` = ?';
      params.push(status);
    }

    if (response) {
      sql += ' AND ch.`customer_response` = ?';
      params.push(response);
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      sql += ' AND (o.`customer_name` LIKE ? OR o.`customer_phone` LIKE ? OR o.`external_order_id` LIKE ? OR ch.`call_session_id` LIKE ?)';
      params.push(q, q, q, q);
    }

    const validStart = parseOptionalIsoDate(startDate, 'startDate');
    const validEnd = parseOptionalIsoDate(endDate, 'endDate');

    if (validStart) {
      sql += ' AND ch.`created_at` >= ?';
      params.push(validStart);
    }

    if (validEnd) {
      sql += ' AND ch.`created_at` <= ?';
      params.push(validEnd);
    }

    const [rows] = await db.query(sql, params);
    return rows[0].total;
  }

  /**
   * Get single call record by ID with order details and line items.
   * Optimized: Multi-table SQL LEFT JOIN retrieves call, order details, and line items in 1 query.
   * 
   * @param {number} businessId 
   * @param {number} id 
   * @returns {Promise<Object|null>}
   */
  async getCallById(businessId, id) {
    const [rows] = await db.query(`
      SELECT 
        ch.*,
        o.external_order_id,
        o.customer_name,
        o.customer_phone,
        o.delivery_address,
        o.order_total,
        o.resolved_flow_id,
        o.order_data,
        oi.id AS item_id,
        oi.product_id,
        oi.product_name,
        oi.unit_price,
        oi.quantity,
        oi.subtotal
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.order_id = o.id
      LEFT JOIN \`order_items\` oi ON ch.order_id = oi.order_id
      WHERE ch.\`business_id\` = ? AND ch.\`id\` = ?
    `, [businessId, id]);

    if (!rows || rows.length === 0) return null;

    const first = rows[0];
    const call = {
      id: first.id,
      business_id: first.business_id,
      order_id: first.order_id,
      call_session_id: first.call_session_id,
      attempt_number: first.attempt_number,
      call_status: first.call_status,
      customer_response: first.customer_response,
      dtmf_key: first.dtmf_key,
      duration_seconds: first.duration_seconds,
      billsec: first.billsec,
      cost_amount: first.cost_amount,
      recording_url: first.recording_url,
      created_at: first.created_at,
      external_order_id: first.external_order_id,
      customer_name: first.customer_name,
      customer_phone: first.customer_phone,
      delivery_address: first.delivery_address,
      order_total: first.order_total,
      resolved_flow_id: first.resolved_flow_id,
      order_data: first.order_data,
      items: []
    };

    for (const r of rows) {
      if (r.item_id) {
        call.items.push({
          id: r.item_id,
          product_id: r.product_id,
          product_name: r.product_name,
          unit_price: r.unit_price,
          quantity: r.quantity,
          subtotal: r.subtotal
        });
      }
    }

    return call;
  }

  /**
   * Get call history summary metrics for dashboard and analytics.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object>}
   */
  async getStats(businessId) {
    const [rows] = await db.query(`
      SELECT 
        COUNT(*) AS total_calls,
        SUM(CASE WHEN \`call_status\` = 'completed' THEN 1 ELSE 0 END) AS completed_calls,
        SUM(CASE WHEN \`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_calls,
        SUM(CASE WHEN \`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_calls,
        SUM(CASE WHEN \`call_status\` = 'no_answer' THEN 1 ELSE 0 END) AS no_answer_calls,
        SUM(CASE WHEN \`call_status\` = 'busy' THEN 1 ELSE 0 END) AS busy_calls,
        SUM(CASE WHEN \`call_status\` = 'failed' THEN 1 ELSE 0 END) AS failed_calls,
        AVG(CASE WHEN \`call_status\` = 'completed' THEN \`duration_seconds\` ELSE 0 END) AS avg_duration_seconds,
        SUM(\`duration_seconds\`) AS total_duration_seconds,
        SUM(CASE WHEN DATE(\`created_at\`) = CURDATE() THEN 1 ELSE 0 END) AS today_calls
      FROM \`call_history\`
      WHERE \`business_id\` = ?
    `, [businessId]);

    const s = rows[0];
    const total = Number(s.total_calls || 0);
    const confirmed = Number(s.confirmed_calls || 0);
    const confirmationRate = total > 0 ? Number(((confirmed / total) * 100).toFixed(1)) : 0.0;

    return {
      total_calls: total,
      completed_calls: Number(s.completed_calls || 0),
      confirmed_calls: confirmed,
      cancelled_calls: Number(s.cancelled_calls || 0),
      no_answer_calls: Number(s.no_answer_calls || 0),
      busy_calls: Number(s.busy_calls || 0),
      failed_calls: Number(s.failed_calls || 0),
      confirmation_rate: confirmationRate,
      average_duration_seconds: Math.round(Number(s.avg_duration_seconds || 0)),
      total_duration_seconds: Number(s.total_duration_seconds || 0),
      today_calls: Number(s.today_calls || 0)
    };
  }

  /**
   * Find a call history record by session ID (idempotency check).
   * 
   * @param {string} callSessionId 
   * @returns {Promise<Object|null>}
   */
  async findBySessionId(callSessionId) {
    if (!callSessionId) return null;
    const [rows] = await db.query(
      'SELECT id, business_id, order_id, call_session_id, call_status, customer_response FROM `call_history` WHERE `call_session_id` = ? LIMIT 1',
      [String(callSessionId)]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Insert a new call history record into MySQL.
   * 
   * @param {Object} data 
   * @returns {Promise<number>} Inserted ID
   */
  async createCallRecord({
    businessId,
    orderId,
    callSessionId,
    attemptNumber = 1,
    callStatus,
    customerResponse = 'none',
    dtmfKey = null,
    durationSeconds = 0,
    billsec = 0,
    costAmount = 0.00,
    recordingUrl = null
  }) {
    const [result] = await db.query(`
      INSERT INTO \`call_history\` (
        \`business_id\`, \`order_id\`, \`call_session_id\`, \`attempt_number\`,
        \`call_status\`, \`customer_response\`, \`dtmf_key\`, \`duration_seconds\`,
        \`billsec\`, \`cost_amount\`, \`recording_url\`, \`created_at\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `, [
      businessId,
      orderId,
      String(callSessionId),
      attemptNumber,
      callStatus,
      customerResponse,
      dtmfKey || null,
      durationSeconds || 0,
      billsec || 0,
      costAmount || 0.00,
      recordingUrl || null
    ]);

    return result.insertId;
  }
}

module.exports = new CallHistoryRepository();
