'use strict';

/**
 * Shared Main Engine Telephony Client
 * Handles HTTP transport and AbortSignal timeouts to Asterisk / Main Engine.
 */

const { MAIN_ENGINE_URL } = require('../config/env');
const INTERNAL_API_KEY = process.env.DIALYRA_ACCESS_TOKEN || process.env.DIALYRA_API_KEY || '';

async function safeParseJsonResponse(res) {
  const raw = await res.text();
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    if (res.ok) {
      const err = new Error(`Main Engine returned malformed JSON on HTTP ${res.status}.`);
      err.status = 502;
      err.code = 'MAIN_ENGINE_INVALID_RESPONSE';
      throw err;
    }
    return null;
  }
}

async function requestEngine(path, { method = 'GET', body = null, timeoutMs = 60000, accessToken = null, bearer = true } = {}) {
  const baseUrl = MAIN_ENGINE_URL;
  const tok = accessToken || INTERNAL_API_KEY;
  const headers = {
    'Content-Type': 'application/json',
    ...(tok ? {
      ...(tok.split('.').length === 3 ? { 'Authorization': bearer ? `Bearer ${tok}` : tok } : {}),
      'X-Dialyra-Access-Token': tok
    } : {})
  };

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  });

  const data = await safeParseJsonResponse(res);
  if (!res.ok) {
    const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data || {};
}

async function originateCall(payload, timeoutMs = 60000, accessToken = null) {
  try {
    return await requestEngine('/runtime/calls/originate', { method: 'POST', body: payload, timeoutMs, accessToken });
  } catch (err) {
    if (err.status === 404) {
      return await requestEngine('/call', { method: 'POST', body: payload, timeoutMs, accessToken });
    }
    throw err;
  }
}

async function hangupCall(callId, timeoutMs = 15000, accessToken = null) {
  try {
    return await requestEngine(`/runtime/calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST', timeoutMs, accessToken });
  } catch (err) {
    if (err.status === 404) {
      return { status: 'already_ended', call_session_id: callId };
    }
    throw err;
  }
}

async function fetchCallHistoryBySession(callSessionId, timeoutMs = 15000, accessToken = null) {
  try {
    return await requestEngine(`/calls/history?call_session_id=${encodeURIComponent(callSessionId)}`, { method: 'GET', timeoutMs, accessToken, bearer: true });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function fetchSipTrunks(timeoutMs = 15000) {
  return requestEngine('/sip-trunks', { method: 'GET', timeoutMs });
}

module.exports = {
  safeParseJsonResponse,
  requestEngine,
  originateCall,
  hangupCall,
  fetchCallHistoryBySession,
  fetchSipTrunks
};
