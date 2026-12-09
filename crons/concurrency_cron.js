'use strict';

/**
 * Cron 4: Standalone Engine Concurrency Sync (backend/crons/concurrency_cron.js)
 * Independent process verifying active/max concurrent calls against Main Engine SIP Trunk API.
 * Sets capacity to 0 if Main Engine is offline.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const db = require('../src/config/database');
const cronConcurrencyService = require('../src/cron/cronConcurrency/service');

const INTERVAL_MS = Math.max(60000, parseInt(process.env.CONCURRENCY_CRON_INTERVAL_MS, 10) || 30 * 60 * 1000);
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLoop() {
  console.log(`🔵 Concurrency Sync Cron started (interval: ${INTERVAL_MS / 60000}m)`);
  while (!stopping) {
    try {
      const status = await cronConcurrencyService.syncCapacity();
      console.log(`[ConcurrencyCron] Total: ${status.total} | Synced: ${status.synced} | Zeroed: ${status.zeroed} | Failed: ${status.failed}`);
    } catch (err) {
      console.error('[ConcurrencyCron ERROR]', err.message);
    }
    if (!stopping) await sleep(INTERVAL_MS);
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [ConcurrencyCron] ${sig} received. Closing DB...`);
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) runLoop();
module.exports = { runLoop };
