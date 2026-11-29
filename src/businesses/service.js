'use strict';

const businessesRepository = require('./repository');
const authService = require('../auth/service');
const db = require('../config/database');
const logService = require('../log/service');

class BusinessesService {
  async listBusinesses(token, user) {
    const userId = user.role === 'superuser' ? null : user.id;
    const res = await businessesRepository.listBusinesses(token, userId);
    const items = Array.isArray(res) ? res : (res.items || res.data || []);
    const flowService = require('../flows/service');

    const enriched = await Promise.all(items.map(async (b) => {
      try {
        const flows = await flowService.listFlows(b.id);
        const def = flows.find((f) => f.isDefault || f.is_default) || flows[0] || null;
        return {
          ...b,
          flow_count: flows.length,
          default_flow_name: def ? def.name : undefined
        };
      } catch (_) {
        return b;
      }
    }));

    return Array.isArray(res) ? enriched : { ...res, items: enriched };
  }

  async getBusiness(token, id, user) {
    const business = await businessesRepository.getBusiness(token, id);
    const allowedIds = Array.isArray(user.allowed_business_ids) ? user.allowed_business_ids.map(Number) : [];
    const isAllowed = user.role === 'superuser'
      || Number(business.owner_user_id) === Number(user.id)
      || allowedIds.includes(Number(id));
    if (!isAllowed) {
      const err = new Error(`Forbidden: You do not have access to business #${id}.`);
      err.status = 403;
      throw err;
    }
    return business;
  }

  async createBusiness(token, payload, user) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.name !== 'string' || !payload.name.trim()) {
      const err = new Error('Business name is required.');
      err.status = 400;
      throw err;
    }
    const { pickAllowed } = require('../utils/validation');
    const cleanPayload = pickAllowed(payload, [
      'name', 'domain', 'email', 'phone', 'timezone',
      'allow_global_sip_fallback', 'sip_login_prefix', 'status'
    ]);

    const created = await businessesRepository.createBusiness(token, {
      ...cleanPayload,
      name: String(payload.name).trim(),
      owner_user_id: user.id,
      email: (typeof cleanPayload.email === 'string' && cleanPayload.email.trim()) ? cleanPayload.email.trim() : user.email
    });

    // Ensure local business_settings row exists in dialyra_management
    await authService.ensureLocalBusinessSettings([
      {
        id: created.id,
        name: created.name,
        slug: created.slug,
        domain: cleanPayload.domain || created.domain || `${created.slug}.com`
      }
    ]);

    // Sync timezone/phone/platform if provided at creation
    if (cleanPayload.timezone || cleanPayload.phone) {
      const fields = [];
      const vals = [];
      if (cleanPayload.timezone) { fields.push('timezone = ?'); vals.push(cleanPayload.timezone); }
      if (cleanPayload.phone) { fields.push('phone = ?'); vals.push(cleanPayload.phone); }
      if (fields.length > 0) {
        vals.push(created.id);
        await db.query(`UPDATE \`business_settings\` SET ${fields.join(', ')} WHERE \`business_id\` = ?`, vals).catch(() => {});
      }
    }

    await logService.logSuccess(`Business created via management API: "${created.name}" (#${created.id}).`, {
      business_id: created.id,
      context: { user_id: user.id, business_id: created.id, slug: created.slug }
    });

    return created;
  }

  async updateBusiness(token, id, payload, user) {
    await this.getBusiness(token, id, user);
    const { pickAllowed } = require('../utils/validation');
    const cleanPayload = pickAllowed(payload, [
      'name',
      'domain',
      'email',
      'phone',
      'timezone',
      'allow_global_sip_fallback',
      'sip_login_prefix',
      'status'
    ]);
    const updated = await businessesRepository.updateBusiness(token, id, cleanPayload);

    if (cleanPayload.domain !== undefined || cleanPayload.timezone !== undefined) {
      const fields = [];
      const vals = [];
      if (cleanPayload.domain !== undefined) {
        fields.push('domain = ?');
        vals.push(cleanPayload.domain ? String(cleanPayload.domain).trim() : null);
      }
      if (cleanPayload.timezone !== undefined) {
        fields.push('timezone = ?');
        vals.push(cleanPayload.timezone ? String(cleanPayload.timezone).trim() : 'Asia/Dhaka');
      }
      if (fields.length > 0) {
        vals.push(id);
        await db.query(`UPDATE \`business_settings\` SET ${fields.join(', ')} WHERE \`business_id\` = ?`, vals);
      }
    }

    return updated;
  }

  async deleteBusiness(token, id, user) {
    const bizId = Number(id);
    const target = await this.getBusiness(token, bizId, user);
    const result = await businessesRepository.deleteBusiness(token, bizId);

    // Transactional cleanup of all tenant tables lacking cascading FK to business_settings
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM `call_queue` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `call_history` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE `oi` FROM `order_items` oi INNER JOIN `orders` o ON oi.order_id = o.id WHERE o.`business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `orders` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `product_flow_list` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `products` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `log` WHERE `business_id` = ?', [bizId]);
      await conn.query('DELETE FROM `business_settings` WHERE `business_id` = ?', [bizId]);
      await conn.commit();
    } catch (txErr) {
      await conn.rollback().catch(() => {});
      throw txErr;
    } finally {
      conn.release();
    }

    await logService.logSuccess(`Business deleted: "${target.name}" (#${bizId}) by ${user.email || 'user'}.`, {
      context: { user_id: user.id, deleted_business_id: bizId }
    });
    return result;
  }
}

module.exports = new BusinessesService();
