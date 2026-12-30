'use strict';

/**
 * Business Settings Service
 * Business logic for settings management, audit logging, and Main Engine password updates.
 */

const crypto = require('crypto');
const settingsRepository = require('./repository');
const logService = require('../log/service');
const { validateSafeWebhookUrl } = require('../utils/urlSecurity');
const { normalizePhone } = require('../utils/phoneNormalizer');
const {
  AI_CALL_VOICES,
  DEFAULT_AI_CALL_VOICE,
  DEFAULT_AI_CALL_MAX_DURATION_SEC,
  DEFAULT_AI_CALL_INSTRUCTION,
  normalizeCallMode,
  normalizeAiVoice,
  normalizeAiMaxDuration
} = require('../config/aiCalls');

class BusinessSettingsService {
  /**
   * Get formatted business settings for frontend consumption.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object>}
   */
  async getSettings(businessId, token = null) {
    const raw = await settingsRepository.getSettings(businessId);
    if (!raw) {
      const err = new Error(`Store settings for business #${businessId} not found.`);
      err.status = 404;
      throw err;
    }

    const meBiz = await settingsRepository.fetchMainEngineBusiness(token, raw.external_business_id || businessId);
    const meSettings = (meBiz && typeof meBiz.settings === 'object' && meBiz.settings) ? meBiz.settings : {};

    const appUrl = process.env.APP_URL || 'http://localhost:5000';
    const platform = raw.platform || 'woocommerce';
    const platformVersion = raw.platform_version || (platform === 'custom' ? '1.0.0' : '11.3.1');

    const platformTag = platformVersion
      ? `${platform}-${String(platformVersion).replace(/\./g, '-')}`
      : platform;
    const webhookUrl = `${appUrl}/api/v1/inbound/webhook/${platformTag}/${raw.business_code}`;

    const parsedDnc = await settingsRepository.getDncList(businessId);
    const callingSchedules = await settingsRepository.getSchedules(businessId);
    const primarySchedule = callingSchedules.find((s) => s.is_active) || callingSchedules[0] || null;
    const activeDays = raw.active_calling_days ? raw.active_calling_days.split(',') : ['Sat','Sun','Mon','Tue','Wed','Thu','Fri'];

    return {
      business_id: raw.id,
      external_business_id: raw.external_business_id,
      business_name: meBiz?.name || undefined,
      business_code: raw.business_code,
      platform: platform,
      platform_version: platformVersion,
      webhook_url: webhookUrl,
      domain: raw.domain,
      email: meBiz?.email || '',
      phone: meBiz?.phone || '',
      allow_global_sip_fallback: Boolean(meBiz?.allow_global_sip_fallback),
      sip_login_prefix: meBiz?.sip_login_prefix ?? null,
      default_country_code: raw.default_country_code || '+880',
      timezone: raw.timezone || meBiz?.timezone || 'Asia/Dhaka',
      call_enabled: Boolean(raw.call_enabled),
      inbound_call_enabled: Boolean(raw.inbound_call_enabled || 0),
      inbound_flow_id: meSettings.inbound_flow_id ? Number(meSettings.inbound_flow_id) : Number(raw.default_flow_id || 101),
      inbound_fallback_mode: meSettings.inbound_fallback_mode || 'latest',
      instant_call: Boolean(raw.instant_call),
      concurrent_calls: Number(raw.concurrent_calls || 1),
      auto_retry: Boolean(raw.auto_retry),
      retry_delay_mins: Number(raw.retry_delay_mins || 5),
      call_delay_mins: Number(raw.call_delay_mins || 0),
      max_retry: Number(raw.max_retry || 2),
      default_flow_id: Number(raw.default_flow_id || 101),
      call_mode: normalizeCallMode(raw.call_mode),
      ai_call_instruction: raw.ai_call_instruction || DEFAULT_AI_CALL_INSTRUCTION,
      default_ai_call_instruction: DEFAULT_AI_CALL_INSTRUCTION,
      ai_call_voice: normalizeAiVoice(raw.ai_call_voice || DEFAULT_AI_CALL_VOICE),
      ai_call_max_duration_sec: normalizeAiMaxDuration(raw.ai_call_max_duration_sec || DEFAULT_AI_CALL_MAX_DURATION_SEC),
      ai_call_voices: AI_CALL_VOICES,
      callback_url: raw.callback_url || null,
      callback_secret: raw.callback_secret || null,
      dialyra_token: raw.dialyra_token || null,
      order_status_actions: (() => {
        if (!raw.order_status_actions) return {};
        try {
          const parsed = typeof raw.order_status_actions === 'string'
            ? JSON.parse(raw.order_status_actions)
            : raw.order_status_actions;
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
          return {};
        }
      })(),
      dnc_list: parsedDnc,
      calling_hours: {
        schedule_name: primarySchedule ? primarySchedule.name : (raw.schedule_name || 'Standard Calling Hours'),
        start_time: primarySchedule ? primarySchedule.start_time : (raw.calling_hours_start ? raw.calling_hours_start.substring(0, 5) : '09:00'),
        end_time: primarySchedule ? primarySchedule.end_time : (raw.calling_hours_end ? raw.calling_hours_end.substring(0, 5) : '21:00'),
        active_days: primarySchedule ? primarySchedule.active_days : activeDays,
        is_active: primarySchedule ? primarySchedule.is_active : (raw.schedule_active !== undefined ? Boolean(raw.schedule_active) : true)
      },
      calling_schedules: callingSchedules,
      updated_at: raw.updated_at
    };
  }

  /**
   * Update store settings with comprehensive validation and audit logging.
   * 
   * @param {number} businessId 
   * @param {Object} payload 
   * @param {Object} [actor] - Authenticated user details
   * @returns {Promise<Object>}
   */
  async updateSettings(businessId, payload = {}, actor = {}, token = null) {
    const updates = {};

    if (payload.call_enabled !== undefined) updates.call_enabled = payload.call_enabled ? 1 : 0;
    if (payload.inbound_call_enabled !== undefined) updates.inbound_call_enabled = payload.inbound_call_enabled ? 1 : 0;
    if (payload.instant_call !== undefined) updates.instant_call = payload.instant_call ? 1 : 0;
    if (payload.auto_retry !== undefined) updates.auto_retry = payload.auto_retry ? 1 : 0;

    if (payload.concurrent_calls !== undefined) {
      const cc = parseInt(payload.concurrent_calls, 10);
      updates.concurrent_calls = (!isNaN(cc) && cc > 0) ? Math.min(10, cc) : 1;
    }

    if (payload.retry_delay_mins !== undefined) {
      const rd = parseInt(payload.retry_delay_mins, 10);
      updates.retry_delay_mins = (!isNaN(rd) && rd >= 0) ? rd : 5;
    }

    if (payload.call_delay_mins !== undefined) {
      const cd = parseInt(payload.call_delay_mins, 10);
      updates.call_delay_mins = (!isNaN(cd) && cd >= 0) ? Math.min(1440, cd) : 0;
    }

    if (payload.max_retry !== undefined) {
      const mr = parseInt(payload.max_retry, 10);
      updates.max_retry = (!isNaN(mr) && mr >= 0) ? Math.min(5, mr) : 2;
    }

    if (payload.default_flow_id !== undefined) {
      const df = parseInt(payload.default_flow_id, 10);
      if (!isNaN(df) && df > 0) updates.default_flow_id = df;
    }

    if (payload.call_mode !== undefined) {
      updates.call_mode = normalizeCallMode(payload.call_mode);
    }

    if (payload.ai_call_instruction !== undefined) {
      updates.ai_call_instruction = payload.ai_call_instruction === null ? null : String(payload.ai_call_instruction);
    }

    if (payload.ai_call_voice !== undefined) {
      updates.ai_call_voice = normalizeAiVoice(payload.ai_call_voice);
    }

    if (payload.ai_call_max_duration_sec !== undefined) {
      updates.ai_call_max_duration_sec = normalizeAiMaxDuration(payload.ai_call_max_duration_sec);
    }

    if (payload.default_country_code !== undefined && payload.default_country_code.trim()) {
      let code = payload.default_country_code.trim();
      if (!code.startsWith('+')) code = '+' + code;
      updates.default_country_code = code;
    }

    if (payload.timezone !== undefined && String(payload.timezone).trim()) {
      const tz = String(payload.timezone).trim();
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
      } catch (_) {
        const err = new Error(`Invalid IANA timezone '${tz}'.`);
        err.status = 400;
        throw err;
      }
      updates.timezone = tz;
    }

    if (payload.domain !== undefined) {
      updates.domain = payload.domain ? payload.domain.trim().toLowerCase() : null;
    }

    if (payload.callback_url !== undefined) {
      if (payload.callback_url && String(payload.callback_url).trim()) {
        updates.callback_url = validateSafeWebhookUrl(String(payload.callback_url)).toString();
      } else {
        updates.callback_url = null;
      }
    }

    if (payload.callback_secret !== undefined) {
      updates.callback_secret = payload.callback_secret ? payload.callback_secret.trim() : null;
    }

    if (payload.dnc_list !== undefined) {
      const arr = Array.isArray(payload.dnc_list) ? payload.dnc_list : [];
      await settingsRepository.replaceDncList(businessId, arr);
    }

    if (payload.platform !== undefined) {
      const p = String(payload.platform).trim().toLowerCase();
      const valid = ['woocommerce', 'shopify', 'custom'];
      updates.platform = valid.includes(p) ? p : 'custom';
    }

    if (payload.platform_version !== undefined) {
      const pv = payload.platform_version ? String(payload.platform_version).trim() : null;
      updates.platform_version = pv;
    }

    if (payload.order_status_actions !== undefined) {
      const validActions = new Set(['no_action', 'do_call', 'dont_call']);
      const rawMap = payload.order_status_actions && typeof payload.order_status_actions === 'object' && !Array.isArray(payload.order_status_actions)
        ? payload.order_status_actions
        : {};
      const cleanMap = {};
      for (const [k, v] of Object.entries(rawMap)) {
        const key = String(k).trim();
        if (!key) continue;
        const label = typeof v === 'object' && v !== null ? String(v.label || key).trim() : key;
        const act = typeof v === 'object' && v !== null ? String(v.action || 'no_action') : String(v || 'no_action');
        cleanMap[key] = {
          label,
          action: validActions.has(act) ? act : 'no_action'
        };
      }
      updates.order_status_actions = JSON.stringify(cleanMap);
    }

    if (Object.keys(updates).length > 0) {
      await settingsRepository.updateSettings(businessId, updates);
    }

    // Handle nested calling_hours if provided
    if (payload.calling_hours && typeof payload.calling_hours === 'object') {
      await this.updateCallingHours(businessId, payload.calling_hours, actor, token);
    }

    // Sync shared fields (name, timezone, phone, default_flow_id, inbound_call_enabled, concurrent_calls, sip settings) to Main Engine
    const businessFields = {};
    const settingsFields = {};
    const inboundFields = {};
    if (payload.business_name !== undefined || payload.name !== undefined) {
      const bName = String(payload.business_name ?? payload.name).trim();
      if (bName) businessFields.name = bName;
    }
    if (updates.timezone) businessFields.timezone = updates.timezone;
    if (payload.phone !== undefined) businessFields.phone = String(payload.phone).trim();
    if (payload.email !== undefined) businessFields.email = payload.email ? String(payload.email).trim() : null;
    if (payload.allow_global_sip_fallback !== undefined) businessFields.allow_global_sip_fallback = Boolean(payload.allow_global_sip_fallback);

    if (updates.default_flow_id !== undefined) settingsFields.default_flow_id = updates.default_flow_id;
    if (updates.concurrent_calls !== undefined) settingsFields.max_concurrent_calls = updates.concurrent_calls;
    if (updates.inbound_call_enabled !== undefined) {
      settingsFields.inbound_call_enabled = Boolean(updates.inbound_call_enabled);
      inboundFields.enabled = Boolean(updates.inbound_call_enabled);
    }
    if (payload.inbound_flow_id !== undefined && payload.inbound_flow_id !== '') {
      const ifid = parseInt(payload.inbound_flow_id, 10);
      if (!isNaN(ifid) && ifid > 0) {
        settingsFields.inbound_flow_id = ifid;
        inboundFields.flow_id = ifid;
      }
    }
    if (payload.inbound_fallback_mode !== undefined || payload.inbound_fallback !== undefined) {
      const mode = String(payload.inbound_fallback_mode || payload.inbound_fallback).trim();
      if (mode) {
        settingsFields.inbound_fallback_mode = mode;
        inboundFields.fallback_mode = mode;
      }
    }
    if (Object.keys(businessFields).length > 0 || Object.keys(settingsFields).length > 0 || Object.keys(inboundFields).length > 0) {
      await settingsRepository.syncToMainEngine(token, businessId, { businessFields, settingsFields, inboundFields });
    }

    const changedKeys = Object.keys(updates).concat(payload.calling_hours ? ['calling_hours'] : []);
    await logService.logSuccess(`Store settings updated for business #${businessId} by ${actor.email || 'vendor'}: [${changedKeys.join(', ')}].`, {
      business_id: businessId,
      context: { updates, actor_id: actor.id, actor_email: actor.email }
    });

    return await this.getSettings(businessId, token);
  }

  /**
   * Update calling hours schedule.
   * 
   * @param {number} businessId 
   * @param {Object} hours 
   * @param {Object} [actor]
   */
  _parseTimeToMinutes(t) {
    if (!t || typeof t !== 'string' || !t.includes(':')) return null;
    const parts = t.trim().split(':');
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  }

  _normalizeScheduleInput(raw = {}, idx = 0) {
    const VALID_DAYS = ['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
    const name = String(raw.name || raw.schedule_name || `Schedule #${idx + 1}`).trim() || `Schedule #${idx + 1}`;
    const startRaw = String(raw.start_time || raw.startTime || '09:00').trim();
    const endRaw = String(raw.end_time || raw.endTime || '21:00').trim();
    const is_active = raw.is_active !== undefined ? Boolean(raw.is_active) : (raw.enabled !== undefined ? Boolean(raw.enabled) : true);
    const daysRaw = Array.isArray(raw.active_days) ? raw.active_days : (Array.isArray(raw.days) ? raw.days : ['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    const active_days = [...new Set(daysRaw.map((d) => String(d).trim()).filter((d) => VALID_DAYS.includes(d)))];

    const startMin = this._parseTimeToMinutes(startRaw);
    const endMin = this._parseTimeToMinutes(endRaw);
    if (startMin === null || endMin === null) {
      const err = new Error(`"${name}" has invalid time format. Use HH:MM (00:00-23:59).`);
      err.status = 400;
      throw err;
    }

    if (is_active) {
      if (active_days.length === 0) {
        const err = new Error(`"${name}" is enabled but has no valid weekdays selected.`);
        err.status = 400;
        throw err;
      }
      if (startMin >= endMin) {
        const err = new Error(`"${name}" has invalid hours: Start time (${startRaw.substring(0, 5)}) must be strictly earlier than End time (${endRaw.substring(0, 5)}).`);
        err.status = 400;
        throw err;
      }
    }

    const toHHMM = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
    const startHHMM = toHHMM(startMin);
    const endHHMM = toHHMM(endMin);
    return {
      id: raw.id,
      name,
      start_time: startHHMM,
      end_time: endHHMM,
      start_time_sql: `${startHHMM}:00`,
      end_time_sql: `${endHHMM}:00`,
      startMin,
      endMin,
      active_days,
      is_active
    };
  }

  validateSchedules(rawSchedules = []) {
    const normalized = rawSchedules.map((s, idx) => this._normalizeScheduleInput(s, idx));
    const enabled = normalized.filter((s) => s.is_active);

    for (let i = 0; i < enabled.length; i++) {
      for (let j = i + 1; j < enabled.length; j++) {
        const s1 = enabled[i];
        const s2 = enabled[j];
        const commonDays = s1.active_days.filter((d) => s2.active_days.includes(d));
        if (commonDays.length === 0) continue;

        if (Math.max(s1.startMin, s2.startMin) < Math.min(s1.endMin, s2.endMin)) {
          const err = new Error(
            `Schedule overlap: "${s1.name}" (${s1.start_time}-${s1.end_time}) overlaps with "${s2.name}" (${s2.start_time}-${s2.end_time}) on ${commonDays.join(', ')}.`
          );
          err.status = 400;
          err.code = 'SCHEDULE_OVERLAP';
          throw err;
        }
      }
    }

    return normalized;
  }

  async listCallingSchedules(businessId) {
    return settingsRepository.getSchedules(businessId);
  }

  async addCallingSchedule(businessId, scheduleInput = {}, actor = {}) {
    const existing = await settingsRepository.getSchedules(businessId);
    const candidate = this._normalizeScheduleInput(scheduleInput, existing.length);
    this.validateSchedules([...existing, candidate]);

    const created = await settingsRepository.createSchedule(businessId, candidate);
    await logService.logSuccess(`Calling schedule "${candidate.name}" added for business #${businessId}.`, {
      business_id: businessId,
      context: { schedule: created, actor_email: actor.email }
    });
    return { success: true, schedule: created, calling_schedules: await settingsRepository.getSchedules(businessId) };
  }

  async updateCallingSchedule(businessId, scheduleId, scheduleInput = {}, actor = {}) {
    const existing = await settingsRepository.getSchedules(businessId);
    const target = existing.find((s) => Number(s.id) === Number(scheduleId));
    if (!target) {
      const err = new Error(`Schedule #${scheduleId} not found.`);
      err.status = 404;
      throw err;
    }

    const merged = this._normalizeScheduleInput({ ...target, ...scheduleInput, id: target.id });
    const others = existing.filter((s) => Number(s.id) !== Number(scheduleId));
    this.validateSchedules([...others, merged]);

    const updated = await settingsRepository.updateScheduleById(businessId, scheduleId, merged);
    await logService.logSuccess(`Calling schedule #${scheduleId} ("${merged.name}") updated for business #${businessId}.`, {
      business_id: businessId,
      context: { schedule: updated, actor_email: actor.email }
    });
    return { success: true, schedule: updated, calling_schedules: await settingsRepository.getSchedules(businessId) };
  }

  async deleteCallingSchedule(businessId, scheduleId, actor = {}) {
    const deleted = await settingsRepository.deleteScheduleById(businessId, scheduleId);
    if (!deleted) {
      const err = new Error(`Schedule #${scheduleId} not found.`);
      err.status = 404;
      throw err;
    }
    await logService.logSuccess(`Calling schedule #${scheduleId} deleted for business #${businessId}.`, {
      business_id: businessId,
      context: { schedule_id: scheduleId, actor_email: actor.email }
    });
    return { success: true, deleted_id: Number(scheduleId), calling_schedules: await settingsRepository.getSchedules(businessId) };
  }

  /**
   * Update calling hours (supports either `{ schedules: [...] }` array with overlap check, or legacy single schedule object).
   */
  async updateCallingHours(businessId, hours = {}, actor = {}, token = null) {
    if (Array.isArray(hours.schedules)) {
      const validated = this.validateSchedules(hours.schedules);
      const saved = await settingsRepository.replaceSchedules(businessId, validated);

      await logService.logSuccess(`Calling schedules (${saved.length}) updated for business #${businessId}.`, {
        business_id: businessId,
        context: { count: saved.length, actor_email: actor.email }
      });

      const primary = saved.find((s) => s.is_active) || saved[0] || null;
      if (primary) {
        await settingsRepository.syncToMainEngine(token, businessId, {
          settingsFields: { calling_hours_start: primary.start_time, calling_hours_end: primary.end_time }
        });
      }
      return {
        success: true,
        calling_schedules: saved,
        calling_hours: primary ? {
          schedule_name: primary.name,
          start_time: primary.start_time,
          end_time: primary.end_time,
          active_days: primary.active_days,
          is_active: primary.is_active
        } : null
      };
    }

    const normalized = this._normalizeScheduleInput(hours, 0);
    await settingsRepository.updateCallingHours(businessId, {
      start_time: normalized.start_time_sql,
      end_time: normalized.end_time_sql,
      days: normalized.active_days,
      is_active: normalized.is_active ? 1 : 0
    });

    await logService.logSuccess(`Calling hours schedule updated for business #${businessId}: ${normalized.start_time}-${normalized.end_time} (${normalized.active_days.length} days active).`, {
      business_id: businessId,
      context: { start_time: normalized.start_time, end_time: normalized.end_time, days: normalized.active_days, actor_email: actor.email }
    });

    return {
      success: true,
      calling_hours: {
        start_time: normalized.start_time,
        end_time: normalized.end_time,
        active_days: normalized.active_days,
        is_active: normalized.is_active
      },
      calling_schedules: await settingsRepository.getSchedules(businessId)
    };
  }

  /**
   * Regenerate unique webhook secret business code.
   * Generates an unguessable 8-character hex string (e.g. 'c9f82a1b').
   * 
   * @param {number} businessId 
   * @param {Object} [actor]
   * @returns {Promise<Object>}
   */
  async regenerateBusinessCode(businessId, actor = {}) {
    let newCode;
    let attempts = 0;
    while (attempts < 5) {
      newCode = crypto.randomBytes(4).toString('hex');
      const exists = await settingsRepository.checkCodeExists(newCode);
      if (!exists) break;
      attempts++;
    }

    await settingsRepository.updateBusinessCode(businessId, newCode);

    await logService.logSuccess(`Webhook secret business code regenerated for business #${businessId}: '${newCode}' by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { new_code: newCode, actor_email: actor.email }
    });

    const settings = await this.getSettings(businessId);
    return {
      success: true,
      business_code: newCode,
      platform: settings.platform,
      platform_version: settings.platform_version,
      webhook_url: settings.webhook_url
    };
  }

  /**
   * Add a phone number to the Do-Not-Call (DNC) suppression list.
   * 
   * @param {number} businessId 
   * @param {Object} entry - { phone, reason }
   * @param {Object} [actor]
   * @returns {Promise<Object>}
   */
  async addDnc(businessId, { phone, reason }, actor = {}) {
    if (!phone || typeof phone !== 'string' || !phone.trim()) {
      const err = new Error('Phone number is required for DNC suppression.');
      err.status = 400;
      throw err;
    }

    const settings = await settingsRepository.getSettings(businessId);
    const defaultCountryCode = settings?.default_country_code || '+880';
    const cleanPhone = phone.trim();
    const normalized = normalizePhone(cleanPhone, defaultCountryCode) || cleanPhone;
    const digitsOnly = normalized.replace(/\D/g, '');
    if (digitsOnly.length < 6 || digitsOnly.length > 15) {
      const err = new Error('Valid phone number (6-15 digits) is required for DNC suppression.');
      err.status = 400;
      throw err;
    }
    const existing = await settingsRepository.findDncMatch(businessId, normalized);
    if (existing) {
      const dncList = await settingsRepository.getDncList(businessId);
      return { success: true, message: 'Phone number is already on the DNC list.', dnc_list: dncList };
    }

    const finalReason = (reason && reason.trim()) ? reason.trim() : 'Customer requested opt-out';
    const newEntry = await settingsRepository.addDncEntry(businessId, { phone: normalized, reason: finalReason });
    const dncList = await settingsRepository.getDncList(businessId);

    await logService.logSuccess(`DNC added for business #${businessId}: ${normalized} (${finalReason}) by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { phone: normalized, reason: finalReason, actor_email: actor.email }
    });

    return { success: true, added: newEntry, dnc_list: dncList };
  }

  /**
   * Remove a phone number from the Do-Not-Call (DNC) suppression list.
   * 
   * @param {number} businessId 
   * @param {string} phone 
   * @param {Object} [actor]
   * @returns {Promise<Object>}
   */
  async removeDnc(businessId, phone, actor = {}) {
    if (!phone || !String(phone).trim()) {
      const err = new Error('Phone number is required.');
      err.status = 400;
      throw err;
    }

    await settingsRepository.removeDncEntry(businessId, phone);
    const filtered = await settingsRepository.getDncList(businessId);

    await logService.logSuccess(`DNC removed for business #${businessId}: ${phone} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { phone, actor_email: actor.email }
    });

    return { success: true, removed: phone, dnc_list: filtered };
  }

  /**
   * Update default IVR Flow.
   * 
   * @param {number} businessId 
   * @param {number} flowId 
   * @param {Object} [actor]
   * @returns {Promise<Object>}
   */
  async changeDefaultFlow(businessId, flowId, actor = {}, token = null) {
    const fid = parseInt(flowId, 10);
    if (isNaN(fid) || fid <= 0) {
      const err = new Error('Valid default_flow_id is required.');
      err.status = 400;
      throw err;
    }

    await settingsRepository.updateDefaultFlow(businessId, fid);
    await settingsRepository.syncToMainEngine(token, businessId, {
      settingsFields: { default_flow_id: fid }
    });

    await logService.logSuccess(`Default IVR Flow changed to Flow #${fid} for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { default_flow_id: fid, actor_email: actor.email }
    });

    return {
      success: true,
      default_flow_id: fid,
      message: `Default IVR flow changed to Flow #${fid}.`
    };
  }

  /**
   * Update authenticated user's own profile (full_name, email) via Main Engine.
   */
  async updateProfile(token, { full_name, email } = {}, actor = {}) {
    const payload = {};
    if (full_name !== undefined) {
      const trimmed = String(full_name).trim();
      if (!trimmed) {
        const err = new Error('Full name cannot be empty.');
        err.status = 400;
        throw err;
      }
      payload.full_name = trimmed;
    }
    if (email !== undefined) {
      const normalized = String(email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
        const err = new Error('Invalid email format.');
        err.status = 400;
        throw err;
      }
      payload.email = normalized;
    }
    if (Object.keys(payload).length === 0) {
      const err = new Error('Provide at least one field to update: full_name or email.');
      err.status = 400;
      throw err;
    }

    const result = await settingsRepository.updateUserProfileInMainEngine(token, payload);
    await logService.logSuccess(`User profile updated for ${actor.email || 'authenticated user'}.`, {
      context: { user_id: actor.id, updated_fields: Object.keys(payload) }
    });
    return {
      success: true,
      message: result.message || 'User updated successfully',
      user: result.user || null
    };
  }

  async regenerateDialyraToken(token, businessId, actor = {}) {
    const raw = await settingsRepository.getSettings(businessId);
    const extBizId = raw?.external_business_id || businessId;
    const newToken = await settingsRepository.generateMainEngineAccessToken(
      token,
      extBizId,
      `Dialyra Biz #${extBizId}`
    );
    await settingsRepository.updateDialyraToken(businessId, newToken);
    await logService.logSuccess(`Main Engine Dialyra access token regenerated for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId
    });
    return { success: true, dialyra_token: newToken };
  }

  /**
   * Change user password via Main Engine.
   * 
   * @param {string} token 
   * @param {Object} params 
   * @param {Object} [actor]
   * @returns {Promise<Object>}
   */
  async changePassword(token, { current_password, new_password }, actor = {}) {
    if (!current_password) {
      const err = new Error('Current password is required.');
      err.status = 400;
      throw err;
    }

    if (!new_password || new_password.length < 8) {
      const err = new Error('New password must be at least 8 characters long.');
      err.status = 400;
      throw err;
    }

    if (!/[A-Za-z]/.test(new_password) || !/[0-9]/.test(new_password)) {
      const err = new Error('New password must contain at least one letter and one number.');
      err.status = 400;
      throw err;
    }

    if (current_password === new_password) {
      const err = new Error('New password cannot be the same as your current password.');
      err.status = 400;
      throw err;
    }

    const result = await settingsRepository.changePasswordInMainEngine(token, {
      current_password,
      new_password,
      idempotency_key: `pwd_chg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
    });

    await logService.logSuccess(`Security event: User password changed for ${actor.email || 'authenticated user'}.`, {
      context: { user_id: actor.id, email: actor.email }
    });

    return {
      success: true,
      message: result.message || 'Password changed successfully.'
    };
  }

  /**
   * Evaluate a store's settings row against current local time in its timezone.
   *
   * @param {Object} rawSettings - Row from business_settings joined with business_hours
   * @param {Date} [now=new Date()]
   * @returns {{ allowed: boolean, reason?: string }}
   */
  evaluateSchedule(rawSettings, now = new Date()) {
    if (!rawSettings) {
      return { allowed: false, reason: 'Store settings not found' };
    }

    // 24/7 Calling Override: dial anytime regardless of schedule hours
    if (rawSettings.instant_call) {
      return { allowed: true };
    }

    // If no active business_hours schedule is configured/enabled, allow 24/7
    if (!rawSettings.calling_hours_start || !rawSettings.calling_hours_end) {
      return { allowed: true };
    }

    const tz = rawSettings.timezone || 'Asia/Dhaka';
    let weekday;
    let currentTime;

    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      }).formatToParts(now);

      const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
      weekday = map.weekday;
      const hour = map.hour === '24' ? '00' : map.hour;
      currentTime = `${hour}:${map.minute}:${map.second}`;
    } catch (_) {
      return { allowed: true };
    }

    if (rawSettings.active_calling_days) {
      const allowedDays = String(rawSettings.active_calling_days).split(',').map(d => d.trim()).filter(Boolean);
      if (allowedDays.length > 0 && !allowedDays.includes(weekday)) {
        return { allowed: false, reason: `Outside active days (${weekday} not in ${rawSettings.active_calling_days})` };
      }
    }

    const start = String(rawSettings.calling_hours_start);
    const end = String(rawSettings.calling_hours_end);
    const inHours = start <= end
      ? (currentTime >= start && currentTime <= end)
      : (currentTime >= start || currentTime <= end);

    if (!inHours) {
      return { allowed: false, reason: `Outside calling hours (${currentTime} not in ${start}-${end} ${tz})` };
    }

    return { allowed: true };
  }

  /**
   * Check if a business is currently open for outbound AI calling.
   * Invoked directly by queued_cron and retry_cron.
   *
   * @param {number} businessId
   * @param {Date} [now=new Date()]
   * @returns {Promise<{ allowed: boolean, reason?: string, settings?: Object }>}
   */
  async isStoreScheduleOpen(businessId, now = new Date()) {
    const raw = await settingsRepository.getSettings(businessId);
    if (!raw) {
      return { allowed: false, reason: `Business #${businessId} not found` };
    }

    const schedules = await settingsRepository.getSchedules(businessId);
    const activeSchedules = schedules.filter((s) => s.is_active);
    if (activeSchedules.length === 0) {
      return { allowed: true, settings: raw };
    }

    let lastReason = 'Outside calling hours';
    for (const sched of activeSchedules) {
      const evaluation = this.evaluateSchedule({
        ...raw,
        calling_hours_start: `${sched.start_time}:00`,
        calling_hours_end: `${sched.end_time}:00`,
        active_calling_days: sched.active_days.join(',')
      }, now);
      if (evaluation.allowed) {
        return { allowed: true, matched_schedule: sched.name, settings: raw };
      }
      lastReason = evaluation.reason;
    }

    return { allowed: false, reason: lastReason, settings: raw };
  }
}

module.exports = new BusinessSettingsService();
