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

const INTERVAL_MS = Math.max(5000, parseInt(process.env.CONCURRENCY_CRON_INTERVAL_MS, 10) || 15000);
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLoop() {
  console.log(`🔵 Concurrency Sync Cron started (independent interval: ${INTERVAL_MS / 1000}s)`);
  while (!stopping) {
    try {
      const status = await cronConcurrencyService.syncCapacity();
      if (!status.online || status.drifted) {
        console.log(`[ConcurrencyCron] Online: ${status.online} | Available: ${status.available}/${status.max}`);
      }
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
