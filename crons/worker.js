'use strict';

/**
 * Combined Production Worker (backend/crons/worker.js)
 * Single process, single .env load, single singleton MySQL pool.
 * Runs all 4 cron loops independently (non-overlapping, failure-isolated):
 * - queued      (QUEUED_CRON_INTERVAL_MS, default 5s)
 * - retry       (RETRY_CRON_INTERVAL_MS, default 10s)
 * - engaged     (ENGAGED_CRON_INTERVAL_MS, default 15s)
 * - concurrency (CONCURRENCY_CRON_INTERVAL_MS, default 30m)
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const db = require('../src/config/database');
const { envInt } = require('../src/config/env');
const logService = require('../src/log/service');
const cronQueuedService = require('../src/cron/cronQueued/service');
const cronRetryService = require('../src/cron/cronRetry/service');
const cronEngagedService = require('../src/cron/cronEngaged/service');
const cronConcurrencyService = require('../src/cron/cronConcurrency/service');

const QUEUED_INTERVAL_MS = envInt('QUEUED_CRON_INTERVAL_MS', 5000, { min: 1000 });
const RETRY_INTERVAL_MS = envInt('RETRY_CRON_INTERVAL_MS', 10000, { min: 1000 });
const ENGAGED_INTERVAL_MS = envInt('ENGAGED_CRON_INTERVAL_MS', 15000, { min: 1000 });
const CONCURRENCY_INTERVAL_MS = envInt('CONCURRENCY_CRON_INTERVAL_MS', 30 * 60 * 1000, { min: 60000 });

let stopping = false;
let activeLoops = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function hasQueueStatus(status) {
  const [rows] = await db.query(
    'SELECT 1 FROM `call_queue` WHERE `status` = ? LIMIT 1',
    [status]
  );
  return rows.length > 0;
}

async function runIndependentLoop(name, intervalMs, taskFn) {
  while (!stopping) {
    try {
      await taskFn();
    } catch (err) {
      await logService.logError(`[Worker:${name} ERROR] ${err.message}`, { context: { error: err } });
    }
    if (!stopping) await sleep(intervalMs);
  }
}

async function runQueuedTick() {
  if (await hasQueueStatus('queued')) {
    await cronQueuedService.runQueuedCycle();
  }
}

async function runRetryTick() {
  if (await hasQueueStatus('retry')) {
    await cronRetryService.runRetryCycle();
  }
}

async function runEngagedTick() {
  if (await hasQueueStatus('engaged')) {
    const summary = await cronEngagedService.runEngagedCycle();
    if (summary.reconciled > 0 || summary.timedOut > 0) {
      void logService.log('info', '[Worker:engaged] Cycle summary', { context: summary });
    }
  }
}

async function runConcurrencyTick() {
  const status = await cronConcurrencyService.syncCapacity();
  void logService.log('info', '[Worker:concurrency] Synced', { context: status });
}

function startWorker() {
  console.log(
    `⚡ Dialyra Combined Worker started (queued: ${QUEUED_INTERVAL_MS / 1000}s | retry: ${RETRY_INTERVAL_MS / 1000}s | engaged: ${ENGAGED_INTERVAL_MS / 1000}s | concurrency: ${CONCURRENCY_INTERVAL_MS / 60000}m)`
  );
  void logService.log('info', '[Worker] Started 4 independent cron loops', {
    context: {
      queued_ms: QUEUED_INTERVAL_MS,
      retry_ms: RETRY_INTERVAL_MS,
      engaged_ms: ENGAGED_INTERVAL_MS,
      concurrency_ms: CONCURRENCY_INTERVAL_MS
    }
  });

  activeLoops = [
    runIndependentLoop('queued', QUEUED_INTERVAL_MS, runQueuedTick),
    runIndependentLoop('retry', RETRY_INTERVAL_MS, runRetryTick),
    runIndependentLoop('engaged', ENGAGED_INTERVAL_MS, runEngagedTick),
    runIndependentLoop('concurrency', CONCURRENCY_INTERVAL_MS, runConcurrencyTick)
  ];

  return Promise.allSettled(activeLoops);
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [Worker] ${sig} received. Draining pending HTTP calls & closing DB...`);
  await logService.log('info', `[Worker] ${sig} received. Draining & shutting down...`);
  await Promise.allSettled([
    cronQueuedService.drainPendingDispatches(),
    cronRetryService.drainPendingDispatches()
  ]);
  await logService.flush();
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) startWorker();
module.exports = { startWorker, runQueuedTick, runRetryTick, runEngagedTick, runConcurrencyTick };
