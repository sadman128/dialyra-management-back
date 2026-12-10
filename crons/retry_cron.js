'use strict';

/**
 * Cron 2: Standalone Retry Calls Dispatcher (backend/crons/retry_cron.js)
 * Independent process polling due 'retry' calls (next_attempt_at <= NOW()).
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const db = require('../src/config/database');
const cronRetryService = require('../src/cron/cronRetry/service');
const logService = require('../src/log/service');

const INTERVAL_MS = Math.max(2000, parseInt(process.env.RETRY_CRON_INTERVAL_MS, 10) || 10000);
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLoop() {
  console.log(`🟡 Retry Cron started (independent interval: ${INTERVAL_MS / 1000}s)`);
  void logService.log('info', `[RetryCron] Started (interval: ${INTERVAL_MS / 1000}s)`);
  while (!stopping) {
    try {
      const summary = await cronRetryService.runRetryCycle();
      if (summary.dispatched > 0) {
        void logService.log('info', `[RetryCron] Cycle summary`, { context: summary });
      }
    } catch (err) {
      await logService.logError(`[RetryCron ERROR] ${err.message}`, { context: { error: err } });
    }
    if (!stopping) await sleep(INTERVAL_MS);
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  await logService.log('info', `[RetryCron] ${sig} received. Draining pending HTTP calls & closing DB...`);
  await cronRetryService.drainPendingDispatches();
  await logService.flush();
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) runLoop();
module.exports = { runLoop };
