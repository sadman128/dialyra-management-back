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
    if (user.role !== 'superuser' && Number(business.owner_user_id) !== Number(user.id)) {
      const err = new Error(`Forbidden: You do not have access to business #${id}.`);
      err.status = 403;
      throw err;
    }
    return business;
  }

  async createBusiness(token, payload, user) {
    if (!payload || !payload.name || !String(payload.name).trim()) {
      const err = new Error('Business name is required.');
      err.status = 400;
      throw err;
    }

    const created = await businessesRepository.createBusiness(token, {
      ...payload,
      name: String(payload.name).trim(),
      owner_user_id: user.id,
      email: payload.email || user.email
    });

    // Ensure local business_settings row exists in dialyra_management
    await authService.ensureLocalBusinessSettings([
      {
        id: created.id,
        name: created.name,
        slug: created.slug,
        domain: payload.domain || created.domain || `${created.slug}.com`
      }
    ]);

    await logService.logSuccess(`Business created via management API: "${created.name}" (#${created.id}).`, {
      business_id: created.id,
      context: { user_id: user.id, business_id: created.id, slug: created.slug }
    });

    return created;
  }

  async updateBusiness(token, id, payload, user) {
    await this.getBusiness(token, id, user);
    const updated = await businessesRepository.updateBusiness(token, id, payload);

    if (payload.domain || payload.timezone) {
      const fields = [];
      const vals = [];
      if (payload.domain) { fields.push('domain = ?'); vals.push(payload.domain); }
      if (payload.timezone) { fields.push('timezone = ?'); vals.push(payload.timezone); }
      if (fields.length > 0) {
        vals.push(id);
        await db.query(`UPDATE business_settings SET ${fields.join(', ')} WHERE business_id = ?`, vals);
      }
    }

    return updated;
  }

  async deleteBusiness(token, id, user) {
    const target = await this.getBusiness(token, id, user);
    const result = await businessesRepository.deleteBusiness(token, id);
    await db.query('DELETE FROM `business_settings` WHERE `business_id` = ?', [Number(id)]);
    await logService.logSuccess(`Business deleted: "${target.name}" (#${id}) by ${user.email || 'user'}.`, {
      context: { user_id: user.id, deleted_business_id: Number(id) }
    });
    return result;
  }
}

module.exports = new BusinessesService();
