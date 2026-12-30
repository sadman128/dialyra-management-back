'use strict';

/**
 * Shared Main Engine Telephony Client
 * Handles HTTP transport and AbortSignal timeouts to Asterisk / Main Engine.
 */

const { MAIN_ENGINE_URL, envInt } = require('../config/env');
const { formatBdDialPhone } = require('./phoneNormalizer');
const { AI_INSTRUCTION_FILE_THRESHOLD, DEFAULT_AI_CALL_VOICE, DEFAULT_AI_CALL_MAX_DURATION_SEC } = require('../config/aiCalls');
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

function resolveEngineV3BaseUrl() {
  const base = String(MAIN_ENGINE_URL || '').replace(/\/+$/, '');
  if (!base) return '';
  if (/\/api\/v3$/i.test(base)) return base;
  if (/\/api\/v2$/i.test(base)) return base.replace(/\/api\/v2$/i, '/api/v3');
  return `${base}/api/v3`;
}

/**
 * Originate a v3 AI Agent call.
 * Sends application/json for normal prompts and multipart/form-data (.txt file) when
 * instruction length exceeds AI_INSTRUCTION_FILE_THRESHOLD.
 */
async function originateAiCall({
  phone,
  instruction,
  context = null,
  voice = DEFAULT_AI_CALL_VOICE,
  maxDurationSec = DEFAULT_AI_CALL_MAX_DURATION_SEC,
  sipTrunkId = null
} = {}, timeoutMs = ENGINE_ORIGINATE_TIMEOUT_MS, accessToken = null) {
  const v3Base = resolveEngineV3BaseUrl();
  const url = `${v3Base}/runtime/ai/calls/originate`;
  const tok = accessToken || INTERNAL_API_KEY;
  const dialPhone = formatBdDialPhone(phone) || String(phone || '').trim();
  const promptText = String(instruction || '').trim();
  const useFileUpload = promptText.length > AI_INSTRUCTION_FILE_THRESHOLD;

  const headers = {};
  if (tok) headers['X-Dialyra-Access-Token'] = tok;

  let body;
  if (useFileUpload) {
    const form = new FormData();
    form.append('phone', dialPhone);
    form.append('voice', voice || DEFAULT_AI_CALL_VOICE);
    form.append('max_duration_sec', String(maxDurationSec || DEFAULT_AI_CALL_MAX_DURATION_SEC));
    if (sipTrunkId != null && Number.isInteger(Number(sipTrunkId)) && Number(sipTrunkId) > 0) {
      form.append('sip_trunk_id', String(sipTrunkId));
    }
    form.append('instruction', new Blob([promptText], { type: 'text/plain' }), 'instruction.txt');
    if (context && typeof context === 'object' && Object.keys(context).length > 0) {
      form.append('context', JSON.stringify(context));
    }
    body = form;
  } else {
    headers['Content-Type'] = 'application/json';
    const jsonBody = {
      phone: dialPhone,
      instruction: promptText,
      voice: voice || DEFAULT_AI_CALL_VOICE,
      max_duration_sec: maxDurationSec || DEFAULT_AI_CALL_MAX_DURATION_SEC
    };
    if (sipTrunkId != null && Number.isInteger(Number(sipTrunkId)) && Number(sipTrunkId) > 0) {
      jsonBody.sip_trunk_id = Number(sipTrunkId);
    }
    if (context && typeof context === 'object' && Object.keys(context).length > 0) {
      jsonBody.context = context;
    }
    body = JSON.stringify(jsonBody);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs)
  });

  const data = await safeParseJsonResponse(res);
  if (!res.ok) {
    const msg = data && (data.message || data.error) ? (data.message || data.error) : `Main Engine AI originate HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

/**
 * Poll short AI call result from v3 endpoint.
 * Returns null on 404.
 */
async function fetchAiCallResult(callId, timeoutMs = ENGINE_HISTORY_TIMEOUT_MS, accessToken = null) {
  const v3Base = resolveEngineV3BaseUrl();
  const url = `${v3Base}/runtime/ai/calls/${encodeURIComponent(callId)}/result`;
  const tok = accessToken || INTERNAL_API_KEY;
  const headers = {};
  if (tok) headers['X-Dialyra-Access-Token'] = tok;

  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (res.status === 404) return null;
  const data = await safeParseJsonResponse(res);
  if (!res.ok) {
    const msg = data && (data.message || data.error) ? (data.message || data.error) : `Main Engine AI result HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

module.exports = {
  safeParseJsonResponse,
  requestEngine,
  originateCall,
  originateAiCall,
  fetchAiCallResult,
  hangupCall,
  fetchCallHistoryBySession,
  fetchSipTrunks
};
