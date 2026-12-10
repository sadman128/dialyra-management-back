'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialyra-logs-test-'));
process.env.LOG_DIR = tmpLogDir;

const logService = require('../../src/log/service');
const logRepository = require('../../src/log/repository');
const app = require('../../src/server');

test.after(() => {
  fs.rmSync(tmpLogDir, { recursive: true, force: true });
  delete process.env.LOG_DIR;
});

test('daily log file is named YYYY-MM-DD.log in BDT and appends formatted lines sequentially', async () => {
  const expectedName = `${logRepository.formatBdtDate(new Date())}.log`;
  const expectedPath = path.join(tmpLogDir, expectedName);

  await logService.logSuccess('First event', { business_id: 5, context: { step: 1 } });
  await logService.logCaution('Second event', { business_id: 5, context: { step: 2 } });
  await logService.logError('Third event', { business_id: 7, context: { step: 3 } });
  await logService.flush();

  assert.equal(fs.existsSync(expectedPath), true);
  const rawLines = fs.readFileSync(expectedPath, 'utf8').trim().split('\n');
  assert.equal(rawLines.length, 3);
  assert.match(rawLines[0], /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \+06:00\] \[SUCCESS\] First event \| \{/);
  assert.match(rawLines[1], /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \+06:00\] \[CAUTION\] Second event \| \{/);
  assert.match(rawLines[2], /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \+06:00\] \[ERROR\] Third event \| \{/);

  const lines = rawLines.map((l) => JSON.parse(l.slice(l.indexOf(' | {') + 3)));
  assert.equal(lines[0].type, 'success');
  assert.equal(lines[0].message, 'First event');
  assert.equal(lines[0].business_id, 5);
  assert.match(lines[0].timestamp, /\+06:00$/);
  assert.equal(lines[1].type, 'caution');
  assert.equal(lines[1].message, 'Second event');
  assert.equal(lines[2].type, 'error');
  assert.equal(lines[2].business_id, 7);

  const biz5Logs = await logRepository.getRecentLogs({ business_id: 5, limit: 10 });
  assert.equal(biz5Logs.length, 2);
  assert.equal(biz5Logs[0].message, 'Second event');
});

test('redacts sensitive secrets and handles circular references & Errors safely', async () => {
  const circular = { name: 'node' };
  circular.self = circular;

  await logService.logSuccess('Auth check', {
    business_id: 9,
    context: {
      password: 'my-secret-password',
      dialyra_token: 'tok_12345',
      nested: {
        authorization: 'Bearer super-secret-jwt',
        api_secret: 'sec_999',
        safe: 'visible'
      },
      circular,
      err: new Error('Sample failure')
    }
  });
  await logService.flush();

  const recent = await logRepository.getRecentLogs({ business_id: 9, limit: 1 });
  assert.equal(recent.length, 1);
  const ctx = recent[0].context;
  assert.equal(ctx.password, '[REDACTED]');
  assert.equal(ctx.dialyra_token, '[REDACTED]');
  assert.equal(ctx.nested.authorization, '[REDACTED]');
  assert.equal(ctx.nested.api_secret, '[REDACTED]');
  assert.equal(ctx.nested.safe, 'visible');
  assert.equal(ctx.circular.self, '[Circular]');
  assert.equal(ctx.err.message, 'Sample failure');
});

test('HTTP footprint middleware logs 200, 404, and malformed JSON 400 requests to daily .log', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const r1 = await fetch(`${baseUrl}/health`);
    assert.equal(r1.status, 200);

    const r2 = await fetch(`${baseUrl}/api/v1/does-not-exist-qa`);
    assert.equal(r2.status, 404);

    const r3 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad": '
    });
    assert.equal(r3.status, 400);

    await logService.flush();
    const recent = await logRepository.getRecentLogs({ limit: 10 });
    const messages = recent.map((x) => x.message);

    assert.ok(messages.some((m) => m.startsWith('GET /health -> 200')));
    assert.ok(messages.some((m) => m.startsWith('GET /api/v1/does-not-exist-qa -> 404')));
    assert.ok(messages.some((m) => m.startsWith('POST /api/v1/auth/login -> 400')));

    const badJsonEntry = recent.find((x) => x.message.startsWith('POST /api/v1/auth/login -> 400'));
    assert.equal(badJsonEntry.type, 'caution');
    assert.equal(badJsonEntry.context.status, 400);
    assert.ok(badJsonEntry.context.error);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
