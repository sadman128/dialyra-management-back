'use strict';

/**
 * Shared Main Engine Telephony Client
 * Handles HTTP transport and AbortSignal timeouts to Asterisk / Main Engine.
 */

const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';
const INTERNAL_API_KEY = process.env.DIALYRA_ACCESS_TOKEN
  || process.env.DIALYRA_API_KEY
  || (process.env.NODE_ENV === 'production' ? '' : 'tok_calls_originate_local_dev');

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

async function requestEngine(path, { method = 'GET', body = null, timeoutMs = 60000 } = {}) {
  const baseUrl = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || MAIN_ENGINE_URL;
  const headers = {
    'Content-Type': 'application/json',
    ...(INTERNAL_API_KEY ? {
      'Authorization': `Bearer ${INTERNAL_API_KEY}`,
      'X-Dialyra-Access-Token': INTERNAL_API_KEY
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

async function originateCall(payload, timeoutMs = 60000) {
  try {
    return await requestEngine('/api/v3/runtime/calls/originate', { method: 'POST', body: payload, timeoutMs });
  } catch (err) {
    if (err.status === 404) {
      return await requestEngine('/api/v2/call', { method: 'POST', body: payload, timeoutMs });
    }
    throw err;
  }
}

async function hangupCall(callId, timeoutMs = 15000) {
  try {
    return await requestEngine(`/api/v3/runtime/calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST', timeoutMs });
  } catch (err) {
    if (err.status === 404) {
      return { status: 'already_ended', call_session_id: callId };
    }
    throw err;
  }
}

async function fetchCallHistoryBySession(callSessionId, timeoutMs = 15000) {
  try {
    return await requestEngine(`/api/v2/calls/history?call_session_id=${encodeURIComponent(callSessionId)}`, { method: 'GET', timeoutMs });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function fetchSipTrunks(timeoutMs = 15000) {
  return requestEngine('/api/v3/sip-trunks', { method: 'GET', timeoutMs });
}

module.exports = {
  safeParseJsonResponse,
  requestEngine,
  originateCall,
  hangupCall,
  fetchCallHistoryBySession,
  fetchSipTrunks
};
