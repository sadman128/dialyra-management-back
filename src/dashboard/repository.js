'use strict';

/**
 * Dashboard Repository
 * 
 * Strict Repository Pattern & Senior Engineering Optimization:
 * Consolidates multiple queries into high-performance SQL JOIN aggregations.
 * Eliminates N+1 query bottlenecks: all 5 timeframes, queue backlogs, business counts,
 * and peak periods are retrieved in a SINGLE unified JOIN query.
 */

const db = require('../config/database');
const { envInt } = require('../config/env');

const DASHBOARD_RECENT_CALLS_LIMIT = envInt('DASHBOARD_RECENT_CALLS_LIMIT', 5, { min: 1 });
const DASHBOARD_RECENT_CALLS_MAX = envInt('DASHBOARD_RECENT_CALLS_MAX', 20, { min: 1 });

class DashboardRepository {
  /**
   * Unified JOIN aggregation query.
   * Retrieves all timeframe metrics (today, last_week, last_month, last_year, all_time),
   * active queue backlog, platform business count, and peak call statistics in 1 database roundtrip.
   * 
   * Uses an anchor table `dummy` to guarantee exactly 1 row even for brand new stores with 0 calls.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object>} Aggregated metrics row
   */
  async getUnifiedMetrics(businessId) {
    const targetBusinessId = parseInt(businessId, 10) || 1;

    const sql = `
      SELECT
        -- Queue backlog count via subquery join
        COALESCE(q.in_queue, 0) AS in_queue,
        -- Total registered businesses via subquery join
        COALESCE(bs_count.total_businesses, 1) AS total_businesses,

        -- Dynamic Peak Period Subqueries
        (
          SELECT HOUR(created_at)
          FROM \`call_history\`
          WHERE \`business_id\` = dummy.target_business_id AND DATE(\`created_at\`) = CURDATE()
          GROUP BY HOUR(created_at)
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS peak_today_hour,
        (
          SELECT COUNT(*)
          FROM \`call_history\`
          WHERE \`business_id\` = dummy.target_business_id AND DATE(\`created_at\`) = CURDATE()
          GROUP BY HOUR(created_at)
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS peak_today_count,
        (
          SELECT DAYNAME(created_at)
          FROM \`call_history\`
          WHERE \`business_id\` = dummy.target_business_id
          GROUP BY DAYNAME(created_at)
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS peak_day_name,
        (
          SELECT COUNT(*)
          FROM \`call_history\`
          WHERE \`business_id\` = dummy.target_business_id
          GROUP BY DAYNAME(created_at)
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS peak_day_count,

        -- 1. ALL TIME METRICS
        COUNT(ch.id) AS all_time_total,
        SUM(CASE WHEN ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS all_time_confirmed,
        SUM(CASE WHEN ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS all_time_cancelled,
        SUM(CASE 
          WHEN ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS all_time_no_answer,
        COALESCE(SUM(CASE WHEN ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS all_time_confirmed_revenue,
        COALESCE(SUM(CASE WHEN ch.\`customer_response\` = 'cancelled' THEN o.\`order_total\` ELSE 0 END), 0) AS all_time_cancelled_revenue,
        COALESCE(AVG(ch.\`duration_seconds\`), 0) AS all_time_avg_duration,

        -- 2. TODAY METRICS
        SUM(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() THEN 1 ELSE 0 END) AS today_total,
        SUM(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() AND ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS today_confirmed,
        SUM(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() AND ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS today_cancelled,
        SUM(CASE 
          WHEN DATE(ch.\`created_at\`) = CURDATE() 
            AND ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS today_no_answer,
        COALESCE(SUM(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() AND ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS today_confirmed_revenue,
        COALESCE(SUM(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() AND ch.\`customer_response\` = 'cancelled' THEN o.\`order_total\` ELSE 0 END), 0) AS today_cancelled_revenue,
        COALESCE(AVG(CASE WHEN DATE(ch.\`created_at\`) = CURDATE() THEN ch.\`duration_seconds\` ELSE NULL END), 0) AS today_avg_duration,

        -- 3. LAST 7 DAYS (WEEK) METRICS
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END) AS week_total,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS week_confirmed,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS week_cancelled,
        SUM(CASE 
          WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) 
            AND ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS week_no_answer,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS week_confirmed_revenue,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) AND ch.\`customer_response\` = 'cancelled' THEN o.\`order_total\` ELSE 0 END), 0) AS week_cancelled_revenue,
        COALESCE(AVG(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN ch.\`duration_seconds\` ELSE NULL END), 0) AS week_avg_duration,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN ch.\`cost_amount\` ELSE 0 END), 0) AS week_total_spend,

        -- 4. LAST 30 DAYS (MONTH) METRICS
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS month_total,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS month_confirmed,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS month_cancelled,
        SUM(CASE 
          WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) 
            AND ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS month_no_answer,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS month_confirmed_revenue,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) AND ch.\`customer_response\` = 'cancelled' THEN o.\`order_total\` ELSE 0 END), 0) AS month_cancelled_revenue,
        COALESCE(AVG(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN ch.\`duration_seconds\` ELSE NULL END), 0) AS month_avg_duration,

        -- 5. LAST 365 DAYS (YEAR) METRICS
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) THEN 1 ELSE 0 END) AS year_total,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) AND ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS year_confirmed,
        SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) AND ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS year_cancelled,
        SUM(CASE 
          WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) 
            AND ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS year_no_answer,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) AND ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS year_confirmed_revenue,
        COALESCE(SUM(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) AND ch.\`customer_response\` = 'cancelled' THEN o.\`order_total\` ELSE 0 END), 0) AS year_cancelled_revenue,
        COALESCE(AVG(CASE WHEN ch.\`created_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY) THEN ch.\`duration_seconds\` ELSE NULL END), 0) AS year_avg_duration

      FROM (SELECT ? AS target_business_id) dummy
      LEFT JOIN \`call_history\` ch ON ch.\`business_id\` = dummy.target_business_id
      LEFT JOIN \`orders\` o ON ch.\`order_id\` = o.\`id\`
      LEFT JOIN (
        SELECT business_id, COUNT(*) AS in_queue
        FROM \`call_queue\`
        WHERE \`status\` IN ('queued', 'retry', 'engaged')
        GROUP BY business_id
      ) q ON q.business_id = dummy.target_business_id
      LEFT JOIN (
        SELECT COUNT(*) AS total_businesses FROM \`business_settings\`
      ) bs_count ON 1=1
      GROUP BY dummy.target_business_id, q.in_queue, bs_count.total_businesses
    `;

    const [rows] = await db.query(sql, [targetBusinessId]);
    const r = rows[0] || {};

    return {
      in_queue: Number(r.in_queue || 0),
      total_businesses: Number(r.total_businesses || 1),
      peak_today_hour: r.peak_today_hour !== null && r.peak_today_hour !== undefined ? Number(r.peak_today_hour) : null,
      peak_today_count: r.peak_today_count !== null && r.peak_today_count !== undefined ? Number(r.peak_today_count) : null,
      peak_day_name: r.peak_day_name || null,
      peak_day_count: r.peak_day_count !== null && r.peak_day_count !== undefined ? Number(r.peak_day_count) : null,

      all_time_total: Number(r.all_time_total || 0),
      all_time_confirmed: Number(r.all_time_confirmed || 0),
      all_time_cancelled: Number(r.all_time_cancelled || 0),
      all_time_no_answer: Number(r.all_time_no_answer || 0),
      all_time_confirmed_revenue: Number(r.all_time_confirmed_revenue || 0),
      all_time_cancelled_revenue: Number(r.all_time_cancelled_revenue || 0),
      all_time_avg_duration: Number(r.all_time_avg_duration || 0),

      today_total: Number(r.today_total || 0),
      today_confirmed: Number(r.today_confirmed || 0),
      today_cancelled: Number(r.today_cancelled || 0),
      today_no_answer: Number(r.today_no_answer || 0),
      today_confirmed_revenue: Number(r.today_confirmed_revenue || 0),
      today_cancelled_revenue: Number(r.today_cancelled_revenue || 0),
      today_avg_duration: Number(r.today_avg_duration || 0),

      week_total: Number(r.week_total || 0),
      week_confirmed: Number(r.week_confirmed || 0),
      week_cancelled: Number(r.week_cancelled || 0),
      week_no_answer: Number(r.week_no_answer || 0),
      week_confirmed_revenue: Number(r.week_confirmed_revenue || 0),
      week_cancelled_revenue: Number(r.week_cancelled_revenue || 0),
      week_avg_duration: Number(r.week_avg_duration || 0),
      week_total_spend: Number(r.week_total_spend || 0),

      month_total: Number(r.month_total || 0),
      month_confirmed: Number(r.month_confirmed || 0),
      month_cancelled: Number(r.month_cancelled || 0),
      month_no_answer: Number(r.month_no_answer || 0),
      month_confirmed_revenue: Number(r.month_confirmed_revenue || 0),
      month_cancelled_revenue: Number(r.month_cancelled_revenue || 0),
      month_avg_duration: Number(r.month_avg_duration || 0),

      year_total: Number(r.year_total || 0),
      year_confirmed: Number(r.year_confirmed || 0),
      year_cancelled: Number(r.year_cancelled || 0),
      year_no_answer: Number(r.year_no_answer || 0),
      year_confirmed_revenue: Number(r.year_confirmed_revenue || 0),
      year_cancelled_revenue: Number(r.year_cancelled_revenue || 0),
      year_avg_duration: Number(r.year_avg_duration || 0)
    };
  }

  /**
   * Fetch recent calls using multi-table JOIN across `call_history`, `orders`, and `business_settings`.
   * 
   * @param {number} businessId 
   * @param {number} limit 
   * @returns {Promise<Array<Object>>}
   */
  async getRecentCalls(businessId, limit = DASHBOARD_RECENT_CALLS_LIMIT) {
    const safeLimit = Math.max(1, Math.min(DASHBOARD_RECENT_CALLS_MAX, parseInt(limit, 10) || DASHBOARD_RECENT_CALLS_LIMIT));
    const targetBusinessId = parseInt(businessId, 10) || 1;

    const [rows] = await db.query(`
      SELECT 
        ch.id,
        ch.business_id,
        ch.call_session_id,
        ch.call_status,
        ch.customer_response,
        ch.dtmf_key,
        ch.duration_seconds,
        ch.billsec,
        ch.cost_amount,
        ch.created_at,
        o.id AS order_pk,
        o.external_order_id,
        o.customer_name,
        o.customer_phone,
        o.order_total,
        o.delivery_address,
        o.resolved_flow_id,
        bs.domain AS store_domain
      FROM \`call_history\` ch
      LEFT JOIN \`orders\` o ON ch.\`order_id\` = o.\`id\`
      LEFT JOIN \`business_settings\` bs ON ch.\`business_id\` = bs.\`id\`
      WHERE ch.\`business_id\` = ?
      ORDER BY ch.\`created_at\` DESC, ch.\`id\` DESC
      LIMIT ?
    `, [targetBusinessId, safeLimit]);

    return rows;
  }

  /**
   * Fast high-level summary using JOIN between call_history, orders, and call_queue.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object>}
   */
  async getQuickSummary(businessId) {
    const targetBusinessId = parseInt(businessId, 10) || 1;

    const [rows] = await db.query(`
      SELECT 
        COUNT(ch.id) AS total_calls,
        SUM(CASE WHEN ch.\`customer_response\` = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_calls,
        SUM(CASE WHEN ch.\`customer_response\` = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_calls,
        SUM(CASE 
          WHEN ch.\`call_status\` IN ('no_answer', 'busy', 'failed') 
            AND (ch.\`customer_response\` IS NULL OR ch.\`customer_response\` NOT IN ('confirmed', 'cancelled')) 
          THEN 1 ELSE 0 END) AS no_answer_calls,
        COALESCE(SUM(CASE WHEN ch.\`customer_response\` = 'confirmed' THEN o.\`order_total\` ELSE 0 END), 0) AS confirmed_revenue,
        COALESCE(q.in_queue, 0) AS in_queue
      FROM (SELECT ? AS target_business_id) dummy
      LEFT JOIN \`call_history\` ch ON ch.\`business_id\` = dummy.target_business_id
      LEFT JOIN \`orders\` o ON ch.\`order_id\` = o.\`id\`
      LEFT JOIN (
        SELECT business_id, COUNT(*) AS in_queue
        FROM \`call_queue\`
        WHERE \`status\` IN ('queued', 'retry', 'engaged')
        GROUP BY business_id
      ) q ON q.business_id = dummy.target_business_id
      GROUP BY dummy.target_business_id, q.in_queue
    `, [targetBusinessId]);

    const r = rows[0] || {};
    return {
      total_calls: Number(r.total_calls || 0),
      confirmed_calls: Number(r.confirmed_calls || 0),
      cancelled_calls: Number(r.cancelled_calls || 0),
      no_answer_calls: Number(r.no_answer_calls || 0),
      confirmed_revenue: Number(r.confirmed_revenue || 0),
      in_queue: Number(r.in_queue || 0)
    };
  }
}

module.exports = new DashboardRepository();
