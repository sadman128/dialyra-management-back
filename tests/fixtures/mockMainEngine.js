'use strict';

/**
 * Deterministic Mock Main Engine HTTP Server (External Services Simulator)
 * Simulates: success, 502 AMI failure, 402 insufficient credit, 429 rate-limit,
 * slow responses, timeouts (never responds), and malformed JSON responses.
 */

const http = require('http');

function createMockMainEngine() {
  const state = {
    mode: 'normal', // 'normal' | 'fail_500' | 'fail_502' | 'fail_402' | 'rate_limit_429' | 'slow' | 'timeout' | 'malformed' | 'reject_auth'
    delayMs: 0,
    callsOriginated: [],
    hangups: [],
    trunks: [
      { id: 20, business_id: 1, is_active: true, status: 'active', max_concurrent_calls: 12, active_calls: 0 },
      { id: 21, business_id: 1, is_active: true, status: 'active', max_concurrent_calls: 8, active_calls: 0 }
    ],
    historyBySession: new Map(),
    flows: new Map([
      [101, { id: 101, name: 'Standard Confirmation', confirmKey: '1', cancelKey: '2', status: 'active' }],
      [102, { id: 102, name: 'VIP Flow', confirmKey: '9', cancelKey: '0', transferKey: '5', status: 'active' }]
    ]),
    nextSessionId: 9000,
    requestsLog: []
  };

  function reset() {
    state.mode = 'normal';
    state.delayMs = 0;
    state.callsOriginated = [];
    state.hangups = [];
    state.historyBySession.clear();
    state.requestsLog = [];
    state.trunks = [
      { id: 20, business_id: 1, is_active: true, status: 'active', max_concurrent_calls: 12, active_calls: 0 },
      { id: 21, business_id: 1, is_active: true, status: 'active', max_concurrent_calls: 8, active_calls: 0 }
    ];
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let body = null;
      try { if (raw) body = JSON.parse(raw); } catch {}
      const url = new URL(req.url, 'http://127.0.0.1');
      state.requestsLog.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body });

      if (state.delayMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayMs));
      }

      if (state.mode === 'timeout') {
        return; // Intentionally never reply to test client timeouts
      }
      if (state.mode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{ broken_json ::: ');
      }
      if (state.mode === 'fail_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'INTERNAL_ENGINE_ERROR', message: 'Main engine crashed' }));
      }
      if (state.mode === 'fail_502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'AMI_BAD_GATEWAY', message: 'Asterisk AMI unreachable' }));
      }
      if (state.mode === 'fail_402') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'INSUFFICIENT_CREDIT', message: 'Wallet empty' }));
      }
      if (state.mode === 'rate_limit_429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '10' });
        return res.end(JSON.stringify({ error: 'RATE_LIMITED', message: 'Too many requests' }));
      }

      // Auth routes
      if (url.pathname === '/api/v3/auth/login' && req.method === 'POST') {
        if (state.mode === 'reject_auth' || body?.password === 'wrongpass') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          access_token: 'engine_valid_token_biz1',
          refresh_token: 'engine_refresh_valid_token',
          user: { id: 1, full_name: 'Test Vendor', email: body?.email || 'vendor@store1.test', role: 'general' },
          business: { id: 1, name: 'Store 1', slug: 'store1' }
        }));
      }

      if (url.pathname === '/api/v3/auth/me') {
        const auth = req.headers.authorization || '';
        if (state.mode === 'reject_auth' || auth.includes('expired') || auth.includes('tampered') || auth.includes('mock_jwt_')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' }));
        }
        if (auth.includes('biz2')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            id: 2,
            email: 'vendor2@store2.test',
            role: 'general',
            allowed_business_ids: [2]
          }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 1,
          email: 'vendor@store1.test',
          role: 'general',
          allowed_business_ids: [1]
        }));
      }

      if (url.pathname === '/api/v3/auth/logout' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
      }

      if (url.pathname === '/api/v3/billing/my-credits' || url.pathname === '/api/v2/billing/me/credits') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ balance: '1500.50', available_credit: '1500.50', unit: 'BDT' }));
      }

      if (url.pathname === '/api/v3/sip-trunks' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: state.trunks, total: state.trunks.length }));
      }

      if (url.pathname === '/api/v3/runtime/calls/originate' && req.method === 'POST') {
        const sid = String(state.nextSessionId++);
        state.callsOriginated.push({ sessionId: sid, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'initiated', call_session_id: sid }));
      }

      if (url.pathname.startsWith('/api/v3/runtime/calls/') && url.pathname.endsWith('/hangup')) {
        const sid = url.pathname.split('/')[5];
        state.hangups.push(sid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'hangup_requested', call_session_id: sid }));
      }

      if (url.pathname === '/api/v2/calls/history') {
        const sid = url.searchParams.get('call_session_id');
        const hit = state.historyBySession.get(String(sid));
        if (!hit) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Not found' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(hit));
      }

      if (url.pathname.startsWith('/api/v2/flows/')) {
        const parts = url.pathname.split('/');
        const id = Number(parts[4]);
        const sub = parts[5];
        const f = state.flows.get(id);
        if (!f) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Flow not found' }));
        }
        if (sub === 'nodes') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify([]));
        }
        if (sub === 'edges') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify([]));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(f));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'MOCK_NOT_FOUND', path: url.pathname }));
    });
  });

  return { server, state, reset };
}

module.exports = { createMockMainEngine };
