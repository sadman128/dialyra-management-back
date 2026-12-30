'use strict';

/**
 * Business Settings Repository
 * Database access for business_settings, business_hours, and Main Engine password updates.
 */

const db = require('../config/database');
const { safeParseJsonResponse } = require('../utils/engineClient');

const { MAIN_ENGINE_URL } = require('../config/env');

class BusinessSettingsRepository {
  /**
   * Fetch full settings including business_hours schedule.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object|null>}
   */
  async getSettings(businessId) {
    const [rows] = await db.query(`
      SELECT 
        bs.*,
        bh.id AS schedule_id,
        bh.name AS schedule_name,
        bh.start_time AS calling_hours_start,
        bh.end_time AS calling_hours_end,
        bh.is_active AS schedule_active,
        GROUP_CONCAT(bhd.day_of_week ORDER BY FIELD(bhd.day_of_week, 'Sat','Sun','Mon','Tue','Wed','Thu','Fri')) AS active_calling_days
      FROM \`business_settings\` bs
      LEFT JOIN \`business_hours\` bh ON bs.id = bh.business_id AND bh.is_active = 1
      LEFT JOIN \`business_hour_days\` bhd ON bh.id = bhd.business_hour_id
      WHERE bs.id = ?
      GROUP BY bs.id, bh.id
      LIMIT 1
    `, [businessId]);

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Update core business_settings fields.
   * 
   * @param {number} businessId 
   * @param {Object} fields 
   * @returns {Promise<boolean>}
   */
  async updateSettings(businessId, fields = {}) {
    const allowed = [
      'domain', 'default_country_code', 'timezone', 'call_enabled',
      'inbound_call_enabled', 'instant_call', 'concurrent_calls', 'auto_retry',
      'retry_delay_mins', 'call_delay_mins', 'max_retry', 'default_flow_id',
      'call_mode', 'ai_call_instruction', 'ai_call_voice', 'ai_call_max_duration_sec',
      'callback_url', 'callback_secret', 'platform', 'platform_version',
      'order_status_actions'
    ];

    const updates = [];
    const values = [];

    for (const key of allowed) {
      if (fields[key] !== undefined) {
        updates.push(`\`${key}\` = ?`);
        if (key === 'order_status_actions' && fields[key] !== null && typeof fields[key] === 'object') {
          values.push(JSON.stringify(fields[key]));
        } else {
          values.push(fields[key]);
        }
      }
    }

    if (updates.length === 0) return false;

    values.push(businessId);
    const [result] = await db.query(`
      UPDATE \`business_settings\`
      SET ${updates.join(', ')}, \`updated_at\` = NOW()
      WHERE \`id\` = ?
    `, values);

    return result.affectedRows > 0;
  }

  async getDncList(businessId) {
    const [rows] = await db.query(
      'SELECT id, business_id, phone, reason, added_at FROM `dnc_list` WHERE `business_id` = ? ORDER BY `id` DESC',
      [businessId]
    );
    return rows;
  }

  async findDncMatch(businessId, normalizedPhone) {
    const targetDigits = String(normalizedPhone || '').replace(/\D/g, '');
    if (!targetDigits) return null;
    const rows = await this.getDncList(businessId);
    return rows.find((r) => String(r.phone || '').replace(/\D/g, '') === targetDigits) || null;
  }

  async addDncEntry(businessId, { phone, reason }) {
    const [result] = await db.query(
      'INSERT INTO `dnc_list` (`business_id`, `phone`, `reason`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `reason` = VALUES(`reason`)',
      [businessId, phone, reason]
    );
    const [rows] = await db.query(
      'SELECT id, business_id, phone, reason, added_at FROM `dnc_list` WHERE `business_id` = ? AND `phone` = ? LIMIT 1',
      [businessId, phone]
    );
    return rows[0] || { id: result.insertId, business_id: businessId, phone, reason };
  }

  async removeDncEntry(businessId, phone) {
    const targetDigits = String(phone || '').replace(/\D/g, '');
    const rows = await this.getDncList(businessId);
    const match = rows.find((r) => String(r.phone || '').replace(/\D/g, '') === targetDigits);
    if (!match) return false;
    const [result] = await db.query('DELETE FROM `dnc_list` WHERE `id` = ? AND `business_id` = ?', [match.id, businessId]);
    return result.affectedRows > 0;
  }

  async replaceDncList(businessId, entries = []) {
    await db.query('DELETE FROM `dnc_list` WHERE `business_id` = ?', [businessId]);
    for (const item of entries) {
      const phone = typeof item === 'string' ? item : (item.phone || item.normalizedPhone);
      const reason = typeof item === 'object' ? (item.reason || 'Customer requested opt-out') : 'Customer requested opt-out';
      if (phone) {
        await this.addDncEntry(businessId, { phone: String(phone).trim(), reason });
      }
    }
    return this.getDncList(businessId);
  }

  async getSchedules(businessId) {
    const [rows] = await db.query(`
      SELECT
        bh.id,
        bh.business_id,
        bh.name,
        bh.start_time,
        bh.end_time,
        bh.is_active,
        GROUP_CONCAT(bhd.day_of_week ORDER BY FIELD(bhd.day_of_week, 'Sat','Sun','Mon','Tue','Wed','Thu','Fri')) AS active_days
      FROM \`business_hours\` bh
      LEFT JOIN \`business_hour_days\` bhd ON bh.id = bhd.business_hour_id
      WHERE bh.business_id = ?
      GROUP BY bh.id
      ORDER BY bh.id ASC
    `, [businessId]);

    return rows.map((r) => ({
      id: r.id,
      business_id: r.business_id,
      name: r.name,
      start_time: r.start_time ? String(r.start_time).substring(0, 5) : '09:00',
      end_time: r.end_time ? String(r.end_time).substring(0, 5) : '21:00',
      active_days: r.active_days ? String(r.active_days).split(',').filter(Boolean) : [],
      is_active: Boolean(r.is_active)
    }));
  }

  async replaceSchedules(businessId, schedules = []) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM `business_hours` WHERE `business_id` = ?', [businessId]);

      for (const s of schedules) {
        const [ins] = await conn.query(
          'INSERT INTO `business_hours` (`business_id`, `name`, `start_time`, `end_time`, `is_active`) VALUES (?, ?, ?, ?, ?)',
          [businessId, s.name, s.start_time_sql, s.end_time_sql, s.is_active ? 1 : 0]
        );
        if (s.active_days.length > 0) {
          const dayRows = s.active_days.map((d) => [ins.insertId, businessId, d]);
          await conn.query(
            'INSERT INTO `business_hour_days` (`business_hour_id`, `business_id`, `day_of_week`) VALUES ?',
            [dayRows]
          );
        }
      }

      await conn.commit();
      return this.getSchedules(businessId);
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async createSchedule(businessId, s) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        'INSERT INTO `business_hours` (`business_id`, `name`, `start_time`, `end_time`, `is_active`) VALUES (?, ?, ?, ?, ?)',
        [businessId, s.name, s.start_time_sql, s.end_time_sql, s.is_active ? 1 : 0]
      );
      if (s.active_days.length > 0) {
        const dayRows = s.active_days.map((d) => [ins.insertId, businessId, d]);
        await conn.query(
          'INSERT INTO `business_hour_days` (`business_hour_id`, `business_id`, `day_of_week`) VALUES ?',
          [dayRows]
        );
      }
      await conn.commit();
      const all = await this.getSchedules(businessId);
      return all.find((item) => item.id === ins.insertId) || null;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async updateScheduleById(businessId, scheduleId, s) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [upd] = await conn.query(
        'UPDATE `business_hours` SET `name` = ?, `start_time` = ?, `end_time` = ?, `is_active` = ?, `updated_at` = NOW() WHERE `id` = ? AND `business_id` = ?',
        [s.name, s.start_time_sql, s.end_time_sql, s.is_active ? 1 : 0, scheduleId, businessId]
      );
      if (upd.affectedRows === 0) {
        await conn.rollback();
        return null;
      }
      await conn.query('DELETE FROM `business_hour_days` WHERE `business_hour_id` = ?', [scheduleId]);
      if (s.active_days.length > 0) {
        const dayRows = s.active_days.map((d) => [scheduleId, businessId, d]);
        await conn.query(
          'INSERT INTO `business_hour_days` (`business_hour_id`, `business_id`, `day_of_week`) VALUES ?',
          [dayRows]
        );
      }
      await conn.commit();
      const all = await this.getSchedules(businessId);
      return all.find((item) => item.id === Number(scheduleId)) || null;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async deleteScheduleById(businessId, scheduleId) {
    const [res] = await db.query('DELETE FROM `business_hours` WHERE `id` = ? AND `business_id` = ?', [scheduleId, businessId]);
    return res.affectedRows > 0;
  }

  /**
   * Update calling hours schedule and active days.
   * 
   * @param {number} businessId 
   * @param {Object} schedule 
   * @param {string} schedule.start_time - e.g. "09:00:00"
   * @param {string} schedule.end_time - e.g. "21:00:00"
   * @param {Array<string>} schedule.days - e.g. ["Sat","Sun","Mon","Tue","Wed","Thu","Fri"]
   * @param {boolean} [schedule.is_active=true]
   */
  async updateCallingHours(businessId, { start_time, end_time, days = [], is_active = 1 }) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // Check if schedule exists
      const [existing] = await conn.query(
        'SELECT id FROM `business_hours` WHERE `business_id` = ? LIMIT 1',
        [businessId]
      );

      let scheduleId;
      if (existing.length > 0) {
        scheduleId = existing[0].id;
        await conn.query(`
          UPDATE \`business_hours\`
          SET \`start_time\` = ?, \`end_time\` = ?, \`is_active\` = ?, \`updated_at\` = NOW()
          WHERE \`id\` = ?
        `, [start_time, end_time, is_active ? 1 : 0, scheduleId]);
      } else {
        const [insertRes] = await conn.query(`
          INSERT INTO \`business_hours\` (\`business_id\`, \`name\`, \`start_time\`, \`end_time\`, \`is_active\`)
          VALUES (?, 'Standard Calling Hours', ?, ?, ?)
        `, [businessId, start_time, end_time, is_active ? 1 : 0]);
        scheduleId = insertRes.insertId;
      }

      // Replace active days
      await conn.query('DELETE FROM `business_hour_days` WHERE `business_hour_id` = ?', [scheduleId]);

      if (days && days.length > 0) {
        const dayRows = days.map(d => [scheduleId, businessId, d]);
        await conn.query(`
          INSERT INTO \`business_hour_days\` (\`business_hour_id\`, \`business_id\`, \`day_of_week\`)
          VALUES ?
        `, [dayRows]);
      }

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Check whether a business code is already in use by any store.
   * 
   * @param {string} code 
   * @returns {Promise<boolean>}
   */
  async checkCodeExists(code) {
    const [rows] = await db.query(
      'SELECT id FROM `business_settings` WHERE `business_code` = ? LIMIT 1',
      [code]
    );
    return rows.length > 0;
  }

  /**
   * Regenerate unique secret webhook business code.
   * 
   * @param {number} businessId 
   * @param {string} newCode 
   */
  async updateBusinessCode(businessId, newCode) {
    const [result] = await db.query(
      'UPDATE `business_settings` SET `business_code` = ?, `updated_at` = NOW() WHERE `id` = ?',
      [newCode, businessId]
    );
    return result.affectedRows > 0;
  }

  /**
   * Update default IVR flow ID.
   * 
   * @param {number} businessId 
   * @param {number} flowId 
   */
  async updateDefaultFlow(businessId, flowId) {
    const [result] = await db.query(
      'UPDATE `business_settings` SET `default_flow_id` = ?, `updated_at` = NOW() WHERE `id` = ?',
      [flowId, businessId]
    );
    return result.affectedRows > 0;
  }

  async getDncList(businessId) {
    const [rows] = await db.query(
      'SELECT id, business_id, phone, reason, added_at FROM `dnc_list` WHERE `business_id` = ? ORDER BY `id` DESC',
      [businessId]
    );
    return rows;
  }

  async findDncMatch(businessId, normalizedPhone) {
    const targetDigits = String(normalizedPhone || '').replace(/\D/g, '');
    if (!targetDigits) return null;
    const rows = await this.getDncList(businessId);
    return rows.find((r) => String(r.phone || '').replace(/\D/g, '') === targetDigits) || null;
  }

  async addDncEntry(businessId, { phone, reason }) {
    const [result] = await db.query(
      'INSERT INTO `dnc_list` (`business_id`, `phone`, `reason`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `reason` = VALUES(`reason`)',
      [businessId, phone, reason]
    );
    const [rows] = await db.query(
      'SELECT id, business_id, phone, reason, added_at FROM `dnc_list` WHERE `business_id` = ? AND `phone` = ? LIMIT 1',
      [businessId, phone]
    );
    return rows[0] || { id: result.insertId, business_id: businessId, phone, reason };
  }

  async removeDncEntry(businessId, phone) {
    const targetDigits = String(phone || '').replace(/\D/g, '');
    const rows = await this.getDncList(businessId);
    const match = rows.find((r) => String(r.phone || '').replace(/\D/g, '') === targetDigits);
    if (!match) return false;
    const [result] = await db.query('DELETE FROM `dnc_list` WHERE `id` = ? AND `business_id` = ?', [match.id, businessId]);
    return result.affectedRows > 0;
  }

  async replaceDncList(businessId, entries = []) {
    await db.query('DELETE FROM `dnc_list` WHERE `business_id` = ?', [businessId]);
    for (const item of entries) {
      const phone = typeof item === 'string' ? item : (item.phone || item.normalizedPhone);
      const reason = typeof item === 'object' ? (item.reason || 'Customer requested opt-out') : 'Customer requested opt-out';
      if (phone) {
        await this.addDncEntry(businessId, { phone: String(phone).trim(), reason });
      }
    }
    return this.getDncList(businessId);
  }

  async fetchMainEngineBusiness(token, businessId) {
    const authHeaders = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
    try {
      const res = await fetch(`${MAIN_ENGINE_URL}/businesses/${encodeURIComponent(businessId)}`, {
        method: 'GET',
        headers: authHeaders
      });
      if (!res.ok) return null;
      return await safeParseJsonResponse(res);
    } catch (_) {
      return null;
    }
  }

  async syncToMainEngine(token, businessId, { businessFields = null, settingsFields = null, inboundFields = null } = {}) {
    const authHeaders = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };

    try {
      const [bsRows] = await db.query(
        'SELECT `external_business_id` FROM `business_settings` WHERE `id` = ? LIMIT 1',
        [businessId]
      );
      const targetExtId = bsRows.length > 0 && bsRows[0].external_business_id ? bsRows[0].external_business_id : businessId;

      if (businessFields && Object.keys(businessFields).length > 0) {
        const res = await fetch(`${MAIN_ENGINE_URL}/businesses/${encodeURIComponent(targetExtId)}`, {
          method: 'PUT',
          headers: authHeaders,
          body: JSON.stringify(businessFields)
        });
        if (!res.ok) {
          const errBody = await safeParseJsonResponse(res);
          const err = new Error(errBody.message || errBody.error || `Failed to update business (${res.status})`);
          err.status = res.status;
          throw err;
        }
      }
      if (settingsFields && Object.keys(settingsFields).length > 0) {
        await fetch(`${MAIN_ENGINE_URL}/businesses/${encodeURIComponent(targetExtId)}/settings`, {
          method: 'PUT',
          headers: authHeaders,
          body: JSON.stringify(settingsFields)
        });
      }
      if (inboundFields && Object.keys(inboundFields).length > 0) {
        await fetch(`${MAIN_ENGINE_URL}/businesses/${encodeURIComponent(targetExtId)}/inbound-call-config`, {
          method: 'PUT',
          headers: authHeaders,
          body: JSON.stringify(inboundFields)
        });
      }
    } catch (err) {
      if (err.status) throw err;
      console.warn(`[SETTINGS SYNC] Non-fatal Main Engine sync warning for business #${businessId}:`, err.message);
    }
  }

  /**
   * Update authenticated user's profile (full_name, email) via Main Engine API v2.
   * Spec: PUT /auth/users
   */
  async updateUserProfileInMainEngine(token, payload) {
    const url = `${MAIN_ENGINE_URL}/auth/users`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify(payload)
    });

    const data = await safeParseJsonResponse(res);
    if (!res.ok) {
      const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /**
   * Change authenticated user's own password via Main Engine API v2.
   * Spec: PUT /auth/users/password
   */
  async changePasswordInMainEngine(token, { current_password, new_password, idempotency_key }) {
    const url = `${MAIN_ENGINE_URL}/auth/users/password`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        current_password,
        new_password,
        idempotency_key: idempotency_key || `pwd_${Date.now()}`
      })
    });

    const data = await safeParseJsonResponse(res);
    if (!res.ok) {
      const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /**
   * Generate a per-business Main Engine access token via POST /access-tokens.
   */
  async generateMainEngineAccessToken(token, externalBusinessId, name = 'Dialyra Management') {
    const url = `${MAIN_ENGINE_URL}/access-tokens`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      },
      body: JSON.stringify({
        name,
        business_id: Number(externalBusinessId),
        expires_days: 365,
        scopes: ['calls:originate', 'calls:read']
      })
    });

    const data = await safeParseJsonResponse(res);
    if (!res.ok || !data?.token) {
      const msg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
      const err = new Error(`Failed to generate Dialyra token: ${msg}`);
      err.status = res.status || 502;
      throw err;
    }
    return data.token;
  }

  /**
   * Persist dialyra_token in business_settings.
   */
  async updateDialyraToken(businessId, dialyraToken) {
    await db.query(
      'UPDATE `business_settings` SET `dialyra_token` = ?, `updated_at` = NOW() WHERE `id` = ?',
      [dialyraToken, businessId]
    );
    return dialyraToken;
  }
}

module.exports = new BusinessSettingsRepository();
