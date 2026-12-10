'use strict';

/**
 * Log Repository
 * Appends structured JSON-line logs to daily `.log` files under `backend/logs/YYYY-MM-DD.log`.
 */

const fs = require('fs');
const path = require('path');
const { envInt } = require('../config/env');

const DEFAULT_LOG_DIR = path.resolve(__dirname, '../../logs');
const SENSITIVE_KEY_RE = /password|passwd|secret|token|authorization|cookie|api_key|apikey|jwt/i;
const MAX_STRING_LEN = envInt('LOG_MAX_STRING_LEN', 2000, { min: 100 });
const MAX_DEPTH = envInt('LOG_MAX_DEPTH', 8, { min: 2 });
const DEFAULT_RECENT_LOGS_LIMIT = envInt('LOG_RECENT_DEFAULT_LIMIT', 100, { min: 1 });

const BDT_OFFSET_MS = 6 * 60 * 60 * 1000;

function toBdtParts(date = new Date()) {
  const bdt = new Date(date.getTime() + BDT_OFFSET_MS);
  return {
    yyyy: bdt.getUTCFullYear(),
    mm: String(bdt.getUTCMonth() + 1).padStart(2, '0'),
    dd: String(bdt.getUTCDate()).padStart(2, '0'),
    hh: String(bdt.getUTCHours()).padStart(2, '0'),
    mi: String(bdt.getUTCMinutes()).padStart(2, '0'),
    ss: String(bdt.getUTCSeconds()).padStart(2, '0'),
    ms: String(bdt.getUTCMilliseconds()).padStart(3, '0')
  };
}

function formatBdtDate(date = new Date()) {
  const { yyyy, mm, dd } = toBdtParts(date);
  return `${yyyy}-${mm}-${dd}`;
}

function formatBdtTimestamp(date = new Date()) {
  const { yyyy, mm, dd, hh, mi, ss, ms } = toBdtParts(date);
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}.${ms} +06:00`;
}

function redactValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    if (/^Bearer\s+/i.test(value)) {
      return 'Bearer [REDACTED]';
    }
    return value.length > MAX_STRING_LEN
      ? `${value.slice(0, MAX_STRING_LEN)}...[truncated]`
      : value;
  }

  if (typeof value !== 'object') return value;

  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactValue(value.message, depth + 1, seen),
      code: value.code || undefined,
      stack: typeof value.stack === 'string'
        ? value.stack.split('\n').slice(0, 8).join('\n')
        : undefined
    };
  }

  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[MaxDepth]';

  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1, seen);
    }
  }
  return out;
}

class LogRepository {
  constructor() {
    this._writeQueue = Promise.resolve();
    this._ensuredDirs = new Set();
  }

  getLogDir() {
    return process.env.LOG_DIR ? path.resolve(process.env.LOG_DIR) : DEFAULT_LOG_DIR;
  }

  getLogFilePath(date = new Date()) {
    return path.join(this.getLogDir(), `${formatBdtDate(date)}.log`);
  }

  /**
   * Append a structured log entry to today's `.log` file.
   *
   * @param {Object} entry
   * @param {number|null} [entry.business_id]
   * @param {'success'|'error'|'caution'|'request'|'info'} [entry.type='info']
   * @param {string} entry.message
   * @param {Object|null} [entry.context]
   * @returns {Promise<boolean>}
   */
  async insertLog({ business_id = null, type = 'success', message, context = null }) {
    const validBizId = (business_id !== null && business_id !== undefined && !isNaN(Number(business_id)) && Number(business_id) > 0)
      ? Number(business_id)
      : null;

    const bdtTimestamp = formatBdtTimestamp(new Date());
    const cleanMessage = typeof message === 'string' ? message.replace(/[\r\n]+/g, ' ').trim() : String(message ?? '');
    const record = {
      timestamp: bdtTimestamp,
      type,
      business_id: validBizId,
      message: cleanMessage,
      context: context ? redactValue(context) : null
    };

    const line = `[${bdtTimestamp}] [${String(type).toUpperCase()}] ${cleanMessage} | ${JSON.stringify(record)}\n`;
    const logDir = this.getLogDir();
    const filePath = this.getLogFilePath();

    const writeOp = this._writeQueue.then(async () => {
      if (!this._ensuredDirs.has(logDir)) {
        await fs.promises.mkdir(logDir, { recursive: true });
        this._ensuredDirs.add(logDir);
      }
      await fs.promises.appendFile(filePath, line, 'utf8');
      return true;
    }).catch((err) => {
      console.error(`[LOG REPOSITORY ERROR] Failed to write log entry: ${err.message}`);
      return false;
    });

    this._writeQueue = writeOp;
    return writeOp;
  }

  /**
   * Wait for all pending log writes to finish (useful in tests / graceful shutdown).
   */
  async flush() {
    await this._writeQueue;
  }

  /**
   * Retrieve recent logs from a daily `.log` file.
   *
   * @param {Object} options
   * @param {number|null} [options.business_id]
   * @param {number} [options.limit=100]
   * @param {Date} [options.date]
   */
  async getRecentLogs({ business_id = null, limit = DEFAULT_RECENT_LOGS_LIMIT, date = new Date() } = {}) {
    await this.flush();
    const filePath = this.getLogFilePath(date);
    try {
      const raw = await fs.promises.readFile(filePath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (let i = lines.length - 1; i >= 0 && parsed.length < Number(limit); i -= 1) {
        try {
          const rawLine = lines[i];
          const sepIdx = rawLine.indexOf(' | {');
          const jsonPart = sepIdx !== -1 ? rawLine.slice(sepIdx + 3) : rawLine;
          const item = JSON.parse(jsonPart);
          if (business_id && Number(item.business_id) !== Number(business_id)) continue;
          parsed.push(item);
        } catch (_parseErr) {
          // Skip malformed line
        }
      }
      return parsed;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }
}

module.exports = new LogRepository();
module.exports.redactValue = redactValue;
module.exports.formatBdtDate = formatBdtDate;
module.exports.formatBdtTimestamp = formatBdtTimestamp;
