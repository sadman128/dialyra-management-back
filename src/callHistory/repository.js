'use strict';

/**
 * Call History Repository
 * Reads and queries `call_history` joined with `orders` and `order_items`.
 */

const db = require('../config/database');
const { parseOptionalIsoDate } = require('../utils/validation');
const { envInt } = require('../config/env');

const PAGINATION_DEFAULT_LIMIT = envInt('PAGINATION_DEFAULT_LIMIT', 20, { min: 1 });
const PAGINATION_MAX_LIMIT = envInt('PAGINATION_MAX_LIMIT', 100, { min: 1 });

class CallHistoryRepository {
  /**
   * Build shared WHERE clause and bound params for call history queries.
   *
   * @param {number} businessId
   * @param {Object} filters
   * @returns {{ whereSql: string, params: Array<any> }}
   */
  _buildFilterWhere(businessId, { status, response, search, startDate, endDate } = {}) {
    let whereSql = 'WHERE ch.`business_id` = ?';
    const params = [businessId];

    if (status && status !== 'all') {
      const s = String(status).toLowerCase().trim();
      if (['confirmed', 'cancelled', 'transferred', 'agent_call', 'hangup', 'no_input', 'transfer_failed', 'transfer_timeout'].includes(s)) {
        whereSql += ' AND ch.`customer_response` = ?';
        params.push(s);
      } else if (s === 'failed') {
        whereSql += " AND ch.`call_status` IN ('no_answer', 'busy', 'failed')";
      } else {
        whereSql += ' AND ch.`call_status` = ?';
        params.push(s);
      }
    }

    if (response) {
      whereSql += ' AND ch.`customer_response` = ?';
      params.push(response);
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      whereSql += ' AND (o.`customer_name` LIKE ? OR o.`customer_phone` LIKE ? OR o.`external_order_id` LIKE ? OR ch.`call_session_id` LIKE ?)';
      params.push(q, q, q, q);
    }

    const validStart = parseOptionalIsoDate(startDate, 'startDate');
    const validEnd = parseOptionalIsoDate(endDate, 'endDate');

    if (validStart) {
      whereSql += ' AND ch.`created_at` >= ?';
      params.push(validStart);
    }

    if (validEnd) {
      whereSql += ' AND ch.`created_at` <= ?';
      params.push(validEnd);
    }

    return { whereSql, params };
  }

  /**
   * List paginated call records with filtering and search.
   * 
   * @param {number} businessId 
   * @param {Object} options 
   * @returns {Promise<Array<Object>>}
   */
  async listCalls(businessId, { page = 1, limit = PAGINATION_DEFAULT_LIMIT, status, response, search, startDate, endDate } = {}) {
    const validPage = Math.max(1, parseInt(page, 10) || 1);
    const validLimit = Math.min(PAGINATION_MAX_LIMIT, Math.max(1, parseInt(limit, 10) || PAGINATION_DEFAULT_LIMIT));
    const offset = (validPage - 1) * validLimit;

    const { whereSql, params } = this._buildFilterWhere(businessId, {
      status,
      response,
      search,
      startDate,
      endDate,
    });

    const sql = `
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
        ch.call_mode,
        ch.ai_summary,
        ch.ai_requests,
        ch.created_at,
        o.external_order_id,
        o.customer_name,
        o.customer_phone,
        o.order_total,
        o.resolved_flow_id,
        COUNT(*) OVER() AS full_count
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.order_id = o.id
      ${whereSql}
      ORDER BY ch.\`id\` DESC LIMIT ? OFFSET ?
    `;

    const [rows] = await db.query(sql, [...params, validLimit, offset]);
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
    const { whereSql, params } = this._buildFilterWhere(businessId, {
      status,
      response,
      search,
      startDate,
      endDate,
    });

    const sql = `
      SELECT COUNT(*) as total
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.order_id = o.id
      ${whereSql}
    `;

    const [rows] = await db.query(sql, params);
    return Number(rows?.[0]?.total || 0);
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
      call_mode: first.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
      ai_summary: first.ai_summary || null,
      ai_requests: first.ai_requests || null,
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
        SUM(CASE WHEN \`call_status\` IN ('completed', 'answer', 'answered') THEN 1 ELSE 0 END) AS completed_calls,
        SUM(CASE WHEN \`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_calls,
        SUM(CASE WHEN \`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_calls,
        SUM(CASE WHEN \`call_status\` = 'no_answer' THEN 1 ELSE 0 END) AS no_answer_calls,
        SUM(CASE WHEN \`call_status\` = 'busy' THEN 1 ELSE 0 END) AS busy_calls,
        SUM(CASE WHEN \`call_status\` = 'failed' THEN 1 ELSE 0 END) AS failed_calls,
        AVG(CASE WHEN \`call_status\` IN ('completed', 'answer', 'answered') THEN \`duration_seconds\` ELSE 0 END) AS avg_duration_seconds,
        SUM(\`duration_seconds\`) AS total_duration_seconds,
        SUM(CASE WHEN DATE(\`created_at\`) = CURDATE() THEN 1 ELSE 0 END) AS today_calls,
        COALESCE(SUM(\`cost_amount\`), 0) AS total_cost,
        COALESCE(SUM(CASE WHEN DATE(\`created_at\`) = CURDATE() THEN \`cost_amount\` ELSE 0 END), 0) AS today_cost,
        COALESCE(SUM(CASE WHEN YEAR(\`created_at\`) = YEAR(CURDATE()) AND MONTH(\`created_at\`) = MONTH(CURDATE()) THEN \`cost_amount\` ELSE 0 END), 0) AS month_cost,
        SUM(CASE WHEN \`cost_amount\` > 0 OR \`duration_seconds\` > 0 THEN 1 ELSE 0 END) AS billed_calls
      FROM \`call_history\`
      WHERE \`business_id\` = ?
    `, [businessId]);

    const s = rows[0];
    const total = Number(s.total_calls || 0);
    const confirmed = Number(s.confirmed_calls || 0);
    const confirmationRate = total > 0 ? Number(((confirmed / total) * 100).toFixed(1)) : 0.0;
    const totalCost = Number(s.total_cost || 0);
    const billedCalls = Number(s.billed_calls || 0);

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
      today_calls: Number(s.today_calls || 0),
      total_cost: totalCost,
      today_cost: Number(s.today_cost || 0),
      month_cost: Number(s.month_cost || 0),
      billed_calls: billedCalls,
      avg_cost_per_call: billedCalls > 0 ? totalCost / billedCalls : 0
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
      `SELECT id, business_id, order_id, call_session_id, attempt_number,
              call_status, customer_response, dtmf_key, duration_seconds,
              billsec, recording_url, call_mode, ai_summary, ai_requests
       FROM \`call_history\`
       WHERE \`call_session_id\` = ?
       LIMIT 1`,
      [String(callSessionId)]
    );
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Update an existing call history row in place (live progress / richer final snapshot).
   * Preserves immutable identity fields (id, business_id, order_id, call_session_id, attempt_number).
   */
  async updateCallRecord(id, {
    callStatus,
    customerResponse,
    dtmfKey = null,
    durationSeconds = 0,
    billsec = 0,
    recordingUrl = null,
    aiSummary = null,
    aiRequests = null
  }) {
    const serializedReqs = Array.isArray(aiRequests) && aiRequests.length > 0 ? JSON.stringify(aiRequests) : null;
    await db.query(`
      UPDATE \`call_history\`
      SET \`call_status\` = ?,
          \`customer_response\` = ?,
          \`dtmf_key\` = ?,
          \`duration_seconds\` = ?,
          \`billsec\` = ?,
          \`recording_url\` = ?,
          \`ai_summary\` = COALESCE(?, \`ai_summary\`),
          \`ai_requests\` = COALESCE(?, \`ai_requests\`)
      WHERE \`id\` = ?
    `, [
      callStatus,
      customerResponse,
      dtmfKey || null,
      durationSeconds || 0,
      billsec || 0,
      recordingUrl || null,
      aiSummary || null,
      serializedReqs,
      id
    ]);
    return id;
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
    recordingUrl = null,
    callMode = 'flow',
    aiSummary = null,
    aiRequests = null
  }) {
    const serializedReqs = Array.isArray(aiRequests) && aiRequests.length > 0 ? JSON.stringify(aiRequests) : null;
    const [result] = await db.query(`
      INSERT INTO \`call_history\` (
        \`business_id\`, \`order_id\`, \`call_session_id\`, \`attempt_number\`,
        \`call_status\`, \`customer_response\`, \`dtmf_key\`, \`duration_seconds\`,
        \`billsec\`, \`cost_amount\`, \`recording_url\`, \`call_mode\`, \`ai_summary\`, \`ai_requests\`, \`created_at\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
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
      recordingUrl || null,
      callMode === 'ai_agent' ? 'ai_agent' : 'flow',
      aiSummary || null,
      serializedReqs
    ]);

    return result.insertId;
  }
}

module.exports = new CallHistoryRepository();
