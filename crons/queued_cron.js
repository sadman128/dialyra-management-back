'use strict';

/**
 * Cron 1: Standalone Queued Calls Dispatcher (backend/crons/queued_cron.js)
 * Independent process polling 'queued' calls whose delay window has passed.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const db = require('../src/config/database');
const cronQueuedService = require('../src/cron/cronQueued/service');

const INTERVAL_MS = Math.max(2000, parseInt(process.env.QUEUED_CRON_INTERVAL_MS, 10) || 5000);
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLoop() {
  console.log(`🟢 Queued Cron started (independent interval: ${INTERVAL_MS / 1000}s)`);
  while (!stopping) {
    try {
      const summary = await cronQueuedService.runQueuedCycle();
      if (summary.dispatched > 0) {
        console.log(`[QueuedCron] Checked: ${summary.checked} | Dispatched: ${summary.dispatched} | Skipped(Sched/Cap): ${summary.skippedSchedule}/${summary.skippedCapacity}`);
      }
    } catch (err) {
      console.error('[QueuedCron ERROR]', err.message);
    }
    if (!stopping) await sleep(INTERVAL_MS);
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [QueuedCron] ${sig} received. Draining pending HTTP calls & closing DB...`);
  await cronQueuedService.drainPendingDispatches();
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) runLoop();
module.exports = { runLoop };
