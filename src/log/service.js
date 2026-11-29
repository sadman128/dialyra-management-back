'use strict';

/**
 * Log Service
 * Business service handling event and audit logging throughout the application.
 */

const logRepository = require('./repository');

class LogService {
  /**
   * Log an event with specific type: 'success', 'error', 'caution'.
   * 
   * @param {'success'|'error'|'caution'} type
   * @param {string} message
   * @param {Object} [meta]
   * @param {number|null} [meta.business_id]
   * @param {Object|null} [meta.context]
   * @returns {Promise<number|null>}
   */
  async log(type, message, { business_id = null, context = null } = {}) {
    const validTypes = ['success', 'error', 'caution'];
    const sanitizedType = validTypes.includes(type) ? type : 'caution';

    // Console visual mirror for active terminal monitoring
    const icon = sanitizedType === 'success' ? '✅' : (sanitizedType === 'error' ? '❌' : '⚠️');
    console.log(`[LOG:${sanitizedType.toUpperCase()}] ${icon} ${message}${business_id ? ` (Biz #${business_id})` : ''}`);

    return await logRepository.insertLog({
      business_id,
      type: sanitizedType,
      message,
      context
    });
  }

  /**
   * Log a successful event.
   */
  async logSuccess(message, meta = {}) {
    return this.log('success', message, meta);
  }

  /**
   * Log an error event.
   */
  async logError(message, meta = {}) {
    return this.log('error', message, meta);
  }

  /**
   * Log a caution/warning event.
   */
  async logCaution(message, meta = {}) {
    return this.log('caution', message, meta);
  }
}

module.exports = new LogService();
