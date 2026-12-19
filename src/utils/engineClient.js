'use strict';

/**
 * Shared Main Engine Telephony Client
 * Handles HTTP transport and AbortSignal timeouts to Asterisk / Main Engine.
 */

const { MAIN_ENGINE_URL, envInt } = require('../config/env');
const { formatBdDialPhone } = require('./phoneNormalizer');
const ENGINE_DEFAULT_TIMEOUT_MS = envInt('ENGINE_DEFAULT_TIMEOUT_MS', 60000, { min: 1000 });
const ENGINE_ORIGINATE_TIMEOUT_MS = envInt('ENGINE_ORIGINATE_TIMEOUT_MS', 60000, { min: 1000 });
const ENGINE_HANGUP_TIMEOUT_MS = envInt('ENGINE_HANGUP_TIMEOUT_MS', 15000, { min: 1000 });
const ENGINE_HISTORY_TIMEOUT_MS = envInt('ENGINE_HISTORY_TIMEOUT_MS', 15000, { min: 1000 });
const ENGINE_SIP_TRUNKS_TIMEOUT_MS = envInt('ENGINE_SIP_TRUNKS_TIMEOUT_MS', 15000, { min: 1000 });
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

async function requestEngine(path, { method = 'GET', body = null, timeoutMs = ENGINE_DEFAULT_TIMEOUT_MS, accessToken = null, bearer = true } = {}) {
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

async function originateCall(payload, timeoutMs = ENGINE_ORIGINATE_TIMEOUT_MS, accessToken = null) {
  let body = payload;
  if (payload && typeof payload === 'object') {
    body = { ...payload };
    for (const key of ['phone', 'to']) {
      if (body[key] !== undefined) body[key] = formatBdDialPhone(body[key]) || body[key];
    }
  }
  return requestEngine('/runtime/calls/originate', { method: 'POST', body, timeoutMs, accessToken });
}

async function hangupCall(callId, timeoutMs = ENGINE_HANGUP_TIMEOUT_MS, accessToken = null) {
  try {
    return await requestEngine(`/runtime/calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST', timeoutMs, accessToken });
  } catch (err) {
    if (err.status === 404) {
      return { status: 'already_ended', call_session_id: callId };
    }
    throw err;
  }
}

async function fetchCallHistoryBySession(callSessionId, timeoutMs = ENGINE_HISTORY_TIMEOUT_MS, accessToken = null) {
  try {
    return await requestEngine(`/calls/history?call_session_id=${encodeURIComponent(callSessionId)}`, { method: 'GET', timeoutMs, accessToken, bearer: true });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function fetchSipTrunks(timeoutMs = ENGINE_SIP_TRUNKS_TIMEOUT_MS) {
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
