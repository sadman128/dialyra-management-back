'use strict';

/**
 * Log Service
 * Business service handling event, HTTP footprint, and audit logging throughout the application.
 */

const logRepository = require('./repository');

const VALID_TYPES = ['success', 'error', 'caution', 'request', 'info'];

class LogService {
  /**
   * Log an event with specific type: 'success', 'error', 'caution', 'request', 'info'.
   *
   * @param {'success'|'error'|'caution'|'request'|'info'} type
   * @param {string} message
   * @param {Object} [meta]
   * @param {number|null} [meta.business_id]
   * @param {Object|null} [meta.context]
   * @returns {Promise<boolean>}
   */
  async log(type, message, { business_id = null, context = null } = {}) {
    const sanitizedType = VALID_TYPES.includes(type) ? type : 'caution';

    return logRepository.insertLog({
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

  /**
   * Log an HTTP request footprint (never blocks response).
   */
  async logRequest(message, meta = {}) {
    return this.log('request', message, meta);
  }

  /**
   * Wait for queued file writes to complete.
   */
  async flush() {
    return logRepository.flush();
  }
}

module.exports = new LogService();
