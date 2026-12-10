'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.WORKER_TICK_MS = '5000';
process.env.QUEUED_CRON_INTERVAL_MS = '5000';
process.env.RETRY_CRON_INTERVAL_MS = '10000';
process.env.ENGAGED_CRON_INTERVAL_MS = '15000';
process.env.CONCURRENCY_CRON_INTERVAL_MS = '60000';

const db = require('../../src/config/database');
const cronQueuedService = require('../../src/cron/cronQueued/service');
const cronRetryService = require('../../src/cron/cronRetry/service');
const cronEngagedService = require('../../src/cron/cronEngaged/service');
const cronConcurrencyService = require('../../src/cron/cronConcurrency/service');
const worker = require('../../crons/worker');

test('LCM and step divisors match env intervals', () => {
  assert.equal(worker.qStep, 1);
  assert.equal(worker.rStep, 2);
  assert.equal(worker.eStep, 3);
  assert.equal(worker.cStep, 12);
  assert.equal(worker.CYCLE_STEPS, 12);
});

test('runTick skips all service calls when call_queue is empty', async () => {
  const origQuery = db.query.bind(db);
  const origQ = cronQueuedService.runQueuedCycle;
  const origR = cronRetryService.runRetryCycle;
  const origE = cronEngagedService.runEngagedCycle;
  const origC = cronConcurrencyService.syncCapacity;

  let qCalls = 0;
  let rCalls = 0;
  let eCalls = 0;
  let cCalls = 0;

  db.query = async () => [[]];
  cronQueuedService.runQueuedCycle = async () => { qCalls++; return {}; };
  cronRetryService.runRetryCycle = async () => { rCalls++; return {}; };
  cronEngagedService.runEngagedCycle = async () => { eCalls++; return { reconciled: 0, timedOut: 0 }; };
  cronConcurrencyService.syncCapacity = async () => { cCalls++; return { total: 0 }; };

  try {
    await worker.runTick(0);
    await worker.drainAll();
    assert.equal(cCalls, 1);
    assert.equal(qCalls, 0);
    assert.equal(rCalls, 0);
    assert.equal(eCalls, 0);
  } finally {
    db.query = origQuery;
    cronQueuedService.runQueuedCycle = origQ;
    cronRetryService.runRetryCycle = origR;
    cronEngagedService.runEngagedCycle = origE;
    cronConcurrencyService.syncCapacity = origC;
  }
});

test('all 4 jobs run independently, non-blocking, and never overlap themselves', async () => {
  const origQuery = db.query.bind(db);
  const origQ = cronQueuedService.runQueuedCycle;
  const origR = cronRetryService.runRetryCycle;
  const origE = cronEngagedService.runEngagedCycle;
  const origC = cronConcurrencyService.syncCapacity;

  const starts = { q: 0, r: 0, e: 0, c: 0 };
  let releaseE;
  let releaseC;

  db.query = async () => [[
    { status: 'queued', cnt: 2 },
    { status: 'retry', cnt: 1 },
    { status: 'engaged', cnt: 1 }
  ]];
  cronQueuedService.runQueuedCycle = async () => { starts.q++; return {}; };
  cronRetryService.runRetryCycle = async () => { starts.r++; return {}; };
  cronEngagedService.runEngagedCycle = () => new Promise((resolve) => {
    starts.e++;
    releaseE = () => resolve({ reconciled: 0, timedOut: 0 });
  });
  cronConcurrencyService.syncCapacity = () => new Promise((resolve) => {
    starts.c++;
    releaseC = () => resolve({ total: 1 });
  });

  try {
    // step 0: all 4 launch immediately without waiting for slow engaged or concurrency
    await worker.runTick(0);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(starts, { q: 1, r: 1, e: 1, c: 1 });

    // step 1: queued still runs even while engaged & concurrency are still in-flight
    await worker.runTick(1);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(starts, { q: 2, r: 1, e: 1, c: 1 });

    // step 2: queued + retry run while engaged & concurrency are still in-flight
    await worker.runTick(2);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(starts, { q: 3, r: 2, e: 1, c: 1 });

    // step 3: engaged is STILL in-flight, so engaged must NOT overlap itself
    await worker.runTick(3);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(starts, { q: 4, r: 2, e: 1, c: 1 });

    // Release slow engaged & concurrency, then step 0 triggers all 4 again
    releaseE();
    releaseC();
    await worker.drainAll();

    await worker.runTick(0);
    await new Promise((r) => setTimeout(r, 15));
    releaseE();
    releaseC();
    await worker.drainAll();
    assert.deepEqual(starts, { q: 5, r: 3, e: 2, c: 2 });
  } finally {
    db.query = origQuery;
    cronQueuedService.runQueuedCycle = origQ;
    cronRetryService.runRetryCycle = origR;
    cronEngagedService.runEngagedCycle = origE;
    cronConcurrencyService.syncCapacity = origC;
    await db.close();
  }
});
