'use strict';

/**
 * Log Repository
 * Directly interacts with the `log` table in MySQL.
 */

const db = require('../config/database');

class LogRepository {
  /**
   * Insert a new log entry into the `log` table.
   * 
   * @param {Object} entry
   * @param {number|null} entry.business_id - Associated business ID (if known)
   * @param {'success'|'error'|'caution'} entry.type - Log severity/type
   * @param {string} entry.message - Description of the logged event
   * @param {Object|null} entry.context - Optional metadata/payload context
   * @returns {Promise<number|null>} Inserted log ID
   */
  async insertLog({ business_id = null, type = 'success', message, context = null }) {
    try {
      const validBizId = (business_id !== null && business_id !== undefined && !isNaN(Number(business_id)) && Number(business_id) > 0) 
        ? Number(business_id) 
        : null;
      const serializedContext = context ? JSON.stringify(context) : null;
      const [result] = await db.query(`
        INSERT INTO \`log\` (\`business_id\`, \`type\`, \`message\`, \`context\`, \`timedate\`)
        VALUES (?, ?, ?, ?, NOW())
      `, [validBizId, type, message, serializedContext]);

      return result.insertId;
    } catch (err) {
      // Non-blocking fallback: Never let a logging query failure crash the core flow
      console.error(`[LOG REPOSITORY ERROR] Failed to write log entry: ${err.message}`);
      return null;
    }
  }

  /**
   * Retrieve recent logs (useful for debugging or management UI).
   * 
   * @param {Object} options
   * @param {number} [options.business_id]
   * @param {number} [options.limit=100]
   */
  async getRecentLogs({ business_id = null, limit = 100 } = {}) {
    let sql = 'SELECT * FROM `log`';
    const params = [];

    if (business_id) {
      sql += ' WHERE `business_id` = ?';
      params.push(business_id);
    }

    sql += ' ORDER BY `id` DESC LIMIT ?';
    params.push(Number(limit));

    const [rows] = await db.query(sql, params);
    return rows;
  }
}

module.exports = new LogRepository();
