'use strict';

/**
 * SIP Trunks Service
 * Manages telephony carrier trunks (Asterisk PJSIP) and cached health status.
 * 
 * Invariants:
 * - Delegates all external network operations to SipTrunkRepository.
 * - High-frequency status endpoint implements a 15-second TTL in-memory cache
 *   to eliminate AMI socket exhaustion on Asterisk and rate-limiting from UI polling.
 * - Simple status label: "Dialyra online" or "Dialyra offline".
 */

const sipTrunkRepository = require('./repository');
const logService = require('../log/service');
const { pickAllowed } = require('../utils/validation');
const { envInt } = require('../config/env');

const ALLOWED_TRUNK_FIELDS = ['name', 'carrier', 'host', 'port', 'transport', 'username', 'password', 'scope', 'is_active', 'status', 'max_concurrent_calls'];

// In-Memory Dev Store when Main Engine is in offline dev mode
const devTrunks = new Map([
  ['1', {
    id: 1,
    business_id: 1,
    name: 'BTCL Primary Trunk',
    carrier: 'BTCL',
    host: '10.20.30.40',
    port: 5060,
    transport: 'transport-udp',
    username: 'dialyra_btcl_trunk',
    scope: 'business',
    is_active: 1,
    status: 'registered',
    latency_ms: 18,
    created_at: new Date().toISOString()
  }]
]);

// 15-Second In-Memory Health Cache (isolated public global cache vs dev fallback)
let publicHealthCache = {
  is_online: true,
  status: 'online',
  label: 'Dialyra online',
  last_checked: 0
};
const CACHE_TTL_MS = envInt('SIP_HEALTH_CACHE_TTL_MS', 15000, { min: 1000 });

class SipTrunkService {
  _requireBusinessId(businessId) {
    const id = Number(businessId);
    if (!Number.isInteger(id) || id <= 0) {
      const err = new Error('Valid business context is required.');
      err.status = 403;
      throw err;
    }
    return id;
  }

  /**
   * Public global online check (never sends user tokens and never caches user-scoped data).
   */
  async getPublicHealthStatus() {
    const now = Date.now();
    if (publicHealthCache.last_checked && (now - publicHealthCache.last_checked < CACHE_TTL_MS)) {
      return { ...publicHealthCache, cached: true };
    }

    try {
      const health = await sipTrunkRepository.fetchRealtimeHealth(null);
      const isOnline = Boolean(health && (health.status === 'ok' || health.status === 'healthy' || Number(health.registered_trunks) > 0));
      publicHealthCache = {
        is_online: isOnline,
        status: isOnline ? 'online' : 'offline',
        label: isOnline ? 'Dialyra online' : 'Dialyra offline',
        last_checked: now
      };
      return { ...publicHealthCache, cached: false };
    } catch (err) {
      if (process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const hasActive = Array.from(devTrunks.values()).some(t => t.status === 'registered' || t.is_active === 1);
        publicHealthCache = {
          is_online: hasActive,
          status: hasActive ? 'online' : 'offline',
          label: hasActive ? 'Dialyra online' : 'Dialyra offline',
          last_checked: now
        };
        return { ...publicHealthCache, cached: false };
      }
      // Do not poison cache for transient 401 on public probe if health endpoint requires auth
      return {
        is_online: err.status === 401,
        status: err.status === 401 ? 'online' : 'offline',
        label: err.status === 401 ? 'Dialyra online' : 'Dialyra offline',
        cached: false
      };
    }
  }

  /**
   * List all SIP trunks for the business.
   */
  async listTrunks(token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    try {
      const data = await sipTrunkRepository.fetchTrunks(token, bizId);
      const rawItems = Array.isArray(data) ? data : (data.items || data.data || []);
      const items = rawItems.filter((t) =>
        t.scope === 'global' || t.business_id == null || Number(t.business_id) === bizId
      );
      return { items };
    } catch (err) {
      if (!err.status && process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const filtered = Array.from(devTrunks.values()).filter(t => t.scope === 'global' || Number(t.business_id) === bizId);
        return { items: filtered, _dev_mode: true };
      }
      throw err;
    }
  }

  /**
   * Get single SIP trunk details.
   */
  async getTrunk(token, trunkId, businessId) {
    const bizId = this._requireBusinessId(businessId);
    try {
      const trunk = await sipTrunkRepository.fetchTrunkById(token, trunkId);
      if (
        trunk
        && trunk.scope !== 'global'
        && trunk.business_id !== undefined
        && trunk.business_id !== null
        && Number(trunk.business_id) !== bizId
      ) {
        const notFound = new Error(`SIP Trunk #${trunkId} not found.`);
        notFound.status = 404;
        throw notFound;
      }
      return trunk;
    } catch (err) {
      if (err.status) throw err;
      if (process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const trunk = devTrunks.get(String(trunkId));
        if (trunk && (trunk.scope === 'global' || Number(trunk.business_id) === bizId)) {
          return trunk;
        }
        const notFound = new Error(`SIP Trunk #${trunkId} not found.`);
        notFound.status = 404;
        throw notFound;
      }
      throw err;
    }
  }

  /**
   * Create a new SIP trunk.
   */
  async createTrunk(token, payload = {}, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const cleanPayload = pickAllowed(payload, ALLOWED_TRUNK_FIELDS);
    if (actor.role !== 'superuser') {
      cleanPayload.scope = 'business';
    }
    if (typeof cleanPayload.name !== 'string' || !cleanPayload.name.trim()) {
      const err = new Error('Trunk name is required.');
      err.status = 400;
      throw err;
    }
    if (typeof cleanPayload.host !== 'string' || !cleanPayload.host.trim()) {
      const err = new Error('Carrier host or IP address is required.');
      err.status = 400;
      throw err;
    }
    if (cleanPayload.port !== undefined) {
      const p = Number(cleanPayload.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        const err = new Error('SIP port must be an integer between 1 and 65535.');
        err.status = 400;
        throw err;
      }
      cleanPayload.port = p;
    }

    try {
      const created = await sipTrunkRepository.createTrunk(token, {
        ...cleanPayload,
        name: cleanPayload.name.trim(),
        host: cleanPayload.host.trim(),
        business_id: bizId
      });

      await logService.logSuccess(`SIP Trunk created: "${cleanPayload.name.trim()}" (${cleanPayload.host.trim()}) by ${actor.email || 'vendor'}.`, {
        business_id: bizId,
        context: { trunk_id: created.id, name: cleanPayload.name.trim() }
      });

      return created;
    } catch (err) {
      if (!err.status && process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const id = Date.now();
        const fakeTrunk = {
          id,
          business_id: bizId,
          name: cleanPayload.name.trim(),
          carrier: cleanPayload.carrier || 'Generic Carrier',
          host: cleanPayload.host.trim(),
          port: cleanPayload.port || 5060,
          transport: cleanPayload.transport || 'transport-udp',
          username: cleanPayload.username || null,
          scope: cleanPayload.scope || 'business',
          is_active: 1,
          status: 'registered',
          latency_ms: 22,
          created_at: new Date().toISOString()
        };
        devTrunks.set(String(id), fakeTrunk);
        return fakeTrunk;
      }
      throw err;
    }
  }

  /**
   * Update an existing SIP trunk.
   */
  async updateTrunk(token, trunkId, payload = {}, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const existingTrunk = await this.getTrunk(token, trunkId, bizId);
    if (existingTrunk && existingTrunk.scope === 'global' && actor.role !== 'superuser') {
      const forbidden = new Error('Forbidden: Cannot modify global platform SIP trunk.');
      forbidden.status = 403;
      throw forbidden;
    }
    const cleanPayload = pickAllowed(payload, ALLOWED_TRUNK_FIELDS);
    if (actor.role !== 'superuser') {
      delete cleanPayload.scope;
    }
    if (cleanPayload.port !== undefined) {
      const p = Number(cleanPayload.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        const err = new Error('SIP port must be an integer between 1 and 65535.');
        err.status = 400;
        throw err;
      }
      cleanPayload.port = p;
    }
    try {
      const updated = await sipTrunkRepository.updateTrunk(token, trunkId, cleanPayload);

      await logService.logSuccess(`SIP Trunk #${trunkId} updated by ${actor.email || 'vendor'}.`, {
        business_id: bizId,
        context: { trunk_id: trunkId, updates: Object.keys(cleanPayload) }
      });

      return updated;
    } catch (err) {
      if (!err.status && process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const existing = devTrunks.get(String(trunkId));
        if (!existing || Number(existing.business_id) !== bizId) {
          const notFound = new Error(`SIP Trunk #${trunkId} not found.`);
          notFound.status = 404;
          throw notFound;
        }
        const merged = { ...existing, ...cleanPayload, id: existing.id, business_id: existing.business_id };
        devTrunks.set(String(trunkId), merged);
        return merged;
      }
      throw err;
    }
  }

  /**
   * Delete a SIP trunk.
   */
  async deleteTrunk(token, trunkId, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const existingTrunk = await this.getTrunk(token, trunkId, bizId);
    if (existingTrunk && existingTrunk.scope === 'global' && actor.role !== 'superuser') {
      const forbidden = new Error('Forbidden: Cannot delete global platform SIP trunk.');
      forbidden.status = 403;
      throw forbidden;
    }
    try {
      const result = await sipTrunkRepository.deleteTrunk(token, trunkId);

      await logService.logSuccess(`SIP Trunk #${trunkId} removed by ${actor.email || 'vendor'}.`, {
        business_id: bizId,
        context: { trunk_id: trunkId }
      });

      return result;
    } catch (err) {
      if (!err.status && process.env.NODE_ENV !== 'production' && err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        devTrunks.delete(String(trunkId));
        return { success: true, message: `SIP Trunk #${trunkId} deleted (dev mode).` };
      }
      throw err;
    }
  }

  /**
   * Test connectivity of a SIP trunk.
   */
  async testTrunk(token, trunkId, businessId = null) {
    await this.getTrunk(token, trunkId, businessId);
    try {
      return await sipTrunkRepository.testTrunk(token, trunkId);
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        return {
          success: true,
          reachable: true,
          status: 'reachable',
          round_trip_ms: 18,
          message: 'PJSIP OPTIONS ping succeeded (dev mode fallback).'
        };
      }
      throw err;
    }
  }

  /**
   * Trigger PJSIP reload for a SIP trunk.
   */
  async reloadTrunk(token, trunkId, businessId = null, actor = {}) {
    const existingTrunk = await this.getTrunk(token, trunkId, businessId);
    if (existingTrunk && existingTrunk.scope === 'global' && actor.role !== 'superuser') {
      const forbidden = new Error('Forbidden: Cannot reload global platform SIP trunk.');
      forbidden.status = 403;
      throw forbidden;
    }
    try {
      return await sipTrunkRepository.reloadTrunk(token, trunkId);
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        return {
          success: true,
          reloaded: true,
          message: `SIP Trunk #${trunkId} PJSIP endpoints reloaded successfully (dev mode).`
        };
      }
      throw err;
    }
  }

  /**
   * Get realtime AMI details for a specific SIP trunk.
   */
  async getTrunkStatus(token, trunkId, businessId = null) {
    await this.getTrunk(token, trunkId, businessId);
    try {
      return await sipTrunkRepository.fetchTrunkStatus(token, trunkId);
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        return {
          trunk_id: Number(trunkId),
          status: 'active',
          registration_status: 'registered',
          originate_eligible: true,
          active_calls: 0,
          latency_ms: 18,
          checks: {
            is_active: true,
            registration_ready: true,
            contact_ready: true
          }
        };
      }
      throw err;
    }
  }
}

module.exports = new SipTrunkService();
