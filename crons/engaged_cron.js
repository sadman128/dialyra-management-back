'use strict';

/**
 * Cron 3: Standalone Engaged Calls Watchdog (backend/crons/engaged_cron.js)
 * Independent process checking 'engaged' calls for missed webhooks or >= 5-minute timeouts.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const db = require('../src/config/database');
const cronEngagedService = require('../src/cron/cronEngaged/service');

const INTERVAL_MS = Math.max(5000, parseInt(process.env.ENGAGED_CRON_INTERVAL_MS, 10) || 15000);
let stopping = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLoop() {
  console.log(`🔴 Engaged Watchdog Cron started (independent interval: ${INTERVAL_MS / 1000}s)`);
  while (!stopping) {
    try {
      const summary = await cronEngagedService.runEngagedCycle();
      if (summary.reconciled > 0 || summary.timedOut > 0) {
        console.log(`[EngagedCron] Checked: ${summary.checked} | Reconciled: ${summary.reconciled} | TimedOut: ${summary.timedOut}`);
      }
    } catch (err) {
      console.error('[EngagedCron ERROR]', err.message);
    }
    if (!stopping) await sleep(INTERVAL_MS);
  }
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [EngagedCron] ${sig} received. Closing DB...`);
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) runLoop();
module.exports = { runLoop };
