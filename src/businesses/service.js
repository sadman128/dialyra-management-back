'use strict';

const businessesRepository = require('./repository');
const authService = require('../auth/service');
const db = require('../config/database');
const logService = require('../log/service');

class BusinessesService {
  async listBusinesses(token, user) {
    const userId = user.role === 'superuser' ? null : user.id;
    let res;
    try {
      res = await businessesRepository.listBusinesses(token, userId);
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        return { items: [] };
      }
      throw err;
    }
    const items = Array.isArray(res) ? res : (res.items || res.data || []);
    const flowService = require('../flows/service');

    const [bsRows] = await db.query('SELECT `external_business_id`, `domain`, `call_enabled`, `timezone` FROM `business_settings`');
    const bsMap = new Map(bsRows.map((r) => [Number(r.external_business_id), r]));

    const enriched = await Promise.all(items.map(async (b) => {
      const localBs = bsMap.get(Number(b.id));
      try {
        const flows = await flowService.listFlows(b.id);
        const publishedFlows = flows.filter((f) => f.status === 'published');
        const def = publishedFlows.find((f) => f.isDefault || f.is_default) || publishedFlows[0] || null;
        return {
          ...b,
          domain: b.domain || localBs?.domain || undefined,
          timezone: localBs?.timezone || b.timezone,
          call_enabled: localBs ? Boolean(localBs.call_enabled) : undefined,
          flow_count: publishedFlows.length,
          default_flow_name: def ? def.name : undefined
        };
      } catch (_) {
        return {
          ...b,
          domain: b.domain || localBs?.domain || undefined,
          timezone: localBs?.timezone || b.timezone,
          call_enabled: localBs ? Boolean(localBs.call_enabled) : undefined
        };
      }
    }));

    enriched.sort((a, b) => Number(a.id) - Number(b.id));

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

    const cleanName = String(payload.name).trim();
    const generatedSlug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'store';
    const slug = `${generatedSlug}-${Date.now().toString(36).slice(-4)}`;

    const created = await businessesRepository.createBusiness(token, {
      ...cleanPayload,
      name: cleanName,
      slug,
      owner_user_id: user.id,
      email: (typeof cleanPayload.email === 'string' && cleanPayload.email.trim()) ? cleanPayload.email.trim() : user.email
    });

    // Ensure local business_settings row exists in dialyra_management with owner user_id
    await authService.ensureLocalBusinessSettings([
      {
        id: created.id,
        name: created.name,
        slug: created.slug || slug,
        domain: cleanPayload.domain || created.domain || `${created.slug || slug}.com`
      }
    ], user.id);

    // Sync timezone/phone/platform if provided at creation
    if (cleanPayload.timezone || cleanPayload.phone) {
      const fields = [];
      const vals = [];
      if (cleanPayload.timezone) { fields.push('timezone = ?'); vals.push(cleanPayload.timezone); }
      if (cleanPayload.phone) { fields.push('phone = ?'); vals.push(cleanPayload.phone); }
      if (fields.length > 0) {
        vals.push(created.id);
        await db.query(`UPDATE \`business_settings\` SET ${fields.join(', ')} WHERE \`external_business_id\` = ?`, vals).catch(() => {});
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
        await db.query(`UPDATE \`business_settings\` SET ${fields.join(', ')} WHERE \`external_business_id\` = ?`, vals);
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
      const [bsRows] = await conn.query('SELECT `id` FROM `business_settings` WHERE `external_business_id` = ? LIMIT 1', [bizId]);
      const localBizId = bsRows.length > 0 ? Number(bsRows[0].id) : bizId;
      await conn.query('DELETE FROM `call_queue` WHERE `business_id` = ?', [localBizId]);
      await conn.query('DELETE FROM `call_history` WHERE `business_id` = ?', [localBizId]);
      await conn.query('DELETE `oi` FROM `order_items` oi INNER JOIN `orders` o ON oi.order_id = o.id WHERE o.`business_id` = ?', [localBizId]);
      await conn.query('DELETE FROM `orders` WHERE `business_id` = ?', [localBizId]);
      await conn.query('DELETE FROM `product_flow_list` WHERE `business_id` = ?', [localBizId]);
      await conn.query('DELETE FROM `products` WHERE `business_id` = ?', [localBizId]);
      await conn.query('DELETE FROM `log` WHERE `business_id` = ?', [localBizId]);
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
