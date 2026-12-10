'use strict';

/**
 * Combined Production Worker (backend/crons/worker.js)
 * Single process, single .env load, single singleton MySQL pool, single while-loop.
 *
 * - Dynamic tick-modulo + LCM scheduler based on WORKER_TICK_MS (default 5s).
 * - All 4 jobs (`queued`, `retry`, `engaged`, `concurrency`) run NON-BLOCKING and
 *   independently with per-job `inFlight` overlap guards, so no job ever waits on another.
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

const TICK_MS = envInt('WORKER_TICK_MS', 5000, { min: 1000 });
const QUEUED_INTERVAL_MS = envInt('QUEUED_CRON_INTERVAL_MS', 5000, { min: 1000 });
const RETRY_INTERVAL_MS = envInt('RETRY_CRON_INTERVAL_MS', 10000, { min: 1000 });
const ENGAGED_INTERVAL_MS = envInt('ENGAGED_CRON_INTERVAL_MS', 15000, { min: 1000 });
const CONCURRENCY_INTERVAL_MS = envInt('CONCURRENCY_CRON_INTERVAL_MS', 30 * 60 * 1000, { min: 60000 });

const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
const lcm = (a, b) => (a / gcd(a, b)) * b;

const qStep = Math.max(1, Math.ceil(QUEUED_INTERVAL_MS / TICK_MS));
const rStep = Math.max(1, Math.ceil(RETRY_INTERVAL_MS / TICK_MS));
const eStep = Math.max(1, Math.ceil(ENGAGED_INTERVAL_MS / TICK_MS));
const cStep = Math.max(1, Math.ceil(CONCURRENCY_INTERVAL_MS / TICK_MS));
const CYCLE_STEPS = [qStep, rStep, eStep, cStep].reduce(lcm, 1);

let stopping = false;
const inFlight = {
  queued: null,
  retry: null,
  engaged: null,
  concurrency: null
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getQueueCounts() {
  const [rows] = await db.query(
    "SELECT `status`, COUNT(*) AS `cnt` FROM `call_queue` WHERE `status` IN ('queued', 'retry', 'engaged') GROUP BY `status`"
  );
  const counts = { queued: 0, retry: 0, engaged: 0 };
  for (const row of rows) {
    if (row.status in counts) counts[row.status] = Number(row.cnt) || 0;
  }
  return counts;
}

function launchJob(name, fn) {
  if (inFlight[name]) return false;
  const p = Promise.resolve()
    .then(fn)
    .catch((err) => {
      void logService.logError(`[Worker:${name} ERROR] ${err.message}`, { context: { error: err } });
    })
    .finally(() => {
      if (inFlight[name] === p) {
        inFlight[name] = null;
      }
    });
  inFlight[name] = p;
  return true;
}

async function runTick(step) {
  if (step % cStep === 0) {
    launchJob('concurrency', async () => {
      const status = await cronConcurrencyService.syncCapacity();
      void logService.log('info', '[Worker:concurrency] Synced', { context: status });
    });
  }

  const dueQueued = step % qStep === 0 && !inFlight.queued;
  const dueRetry = step % rStep === 0 && !inFlight.retry;
  const dueEngaged = step % eStep === 0 && !inFlight.engaged;

  if (!dueQueued && !dueRetry && !dueEngaged) return;

  const counts = await getQueueCounts();

  if (dueQueued && counts.queued > 0) {
    launchJob('queued', () => cronQueuedService.runQueuedCycle());
  }
  if (dueRetry && counts.retry > 0) {
    launchJob('retry', () => cronRetryService.runRetryCycle());
  }
  if (dueEngaged && counts.engaged > 0) {
    launchJob('engaged', async () => {
      const summary = await cronEngagedService.runEngagedCycle();
      if (summary.reconciled > 0 || summary.timedOut > 0) {
        void logService.log('info', '[Worker:engaged] Cycle summary', { context: summary });
      }
    });
  }
}

async function runLoop() {
  const tickSec = TICK_MS / 1000;
  console.log(
    `⚡ Dialyra Single-Loop Worker started (tick: ${tickSec}s | queued: ${qStep * tickSec}s | retry: ${rStep * tickSec}s | engaged: ${eStep * tickSec}s | concurrency: ${cStep * tickSec}s | reset@step=${CYCLE_STEPS})`
  );
  void logService.log('info', '[Worker] Single-loop scheduler started', {
    context: { tick_ms: TICK_MS, qStep, rStep, eStep, cStep, cycle_steps: CYCLE_STEPS }
  });

  let step = 0;
  while (!stopping) {
    try {
      await runTick(step);
    } catch (err) {
      await logService.logError(`[Worker ERROR] ${err.message}`, { context: { step, error: err } });
    }
    step = (step + 1) % CYCLE_STEPS;
    if (!stopping) await sleep(TICK_MS);
  }
}

async function drainAll() {
  await Promise.allSettled([
    inFlight.queued || Promise.resolve(),
    inFlight.retry || Promise.resolve(),
    inFlight.engaged || Promise.resolve(),
    inFlight.concurrency || Promise.resolve()
  ]);
  await Promise.allSettled([
    cronQueuedService.drainPendingDispatches(),
    cronRetryService.drainPendingDispatches()
  ]);
}

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [Worker] ${sig} received. Draining pending HTTP calls & closing DB...`);
  await logService.log('info', `[Worker] ${sig} received. Draining & shutting down...`);
  await drainAll();
  await logService.flush();
  await db.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) runLoop();
module.exports = { runLoop, runTick, drainAll, getQueueCounts, inFlight, qStep, rStep, eStep, cStep, CYCLE_STEPS };
