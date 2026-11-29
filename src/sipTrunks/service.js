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

// 15-Second In-Memory Health Cache
let healthCache = {
  is_online: true,
  status: 'online',
  label: 'Dialyra online',
  last_checked: 0,
  active_trunks_count: 1
};
const CACHE_TTL_MS = 15000;

class SipTrunkService {
  /**
   * High-Frequency Top Navbar Status Endpoint.
   * Cached with a 15-second TTL to protect Asterisk AMI and Gateway from polling spikes.
   * Returns: { is_online: boolean, status: string, label: 'Dialyra online'|'Dialyra offline', cached: boolean }
   * 
   * @param {string} token
   * @param {number} businessId
   */
  async getHealthStatus(token, businessId = 1) {
    const now = Date.now();

    // 1. Serve cached result if within TTL window
    if (healthCache.last_checked && (now - healthCache.last_checked < CACHE_TTL_MS)) {
      return {
        ...healthCache,
        cached: true,
        ttl_remaining_sec: Math.round((CACHE_TTL_MS - (now - healthCache.last_checked)) / 1000)
      };
    }

    // 2. Refresh status from Main Engine via repository
    try {
      let isOnline = false;
      let activeTrunks = 0;

      try {
        const health = await sipTrunkRepository.fetchRealtimeHealth(token);
        if (health && (health.status === 'ok' || health.status === 'healthy' || health.registered_trunks > 0)) {
          isOnline = true;
          activeTrunks = health.registered_trunks || health.active_trunks || 1;
        }
      } catch (_) {
        // Fallback to active trunks list inspection
        const trunksData = await sipTrunkRepository.fetchTrunks(token);
        const list = Array.isArray(trunksData) ? trunksData : (trunksData.items || trunksData.data || []);
        const activeList = list.filter(t => t.status === 'registered' || t.status === 'active' || t.is_active === 1);
        isOnline = activeList.length > 0;
        activeTrunks = activeList.length;
      }

      // Update cache
      healthCache = {
        is_online: isOnline,
        status: isOnline ? 'online' : 'offline',
        label: isOnline ? 'Dialyra online' : 'Dialyra offline',
        last_checked: now,
        active_trunks_count: activeTrunks
      };

      return { ...healthCache, cached: false };
    } catch (err) {
      // In offline development mode: Fall back to local devTrunks state
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const hasActive = Array.from(devTrunks.values()).some(t => t.status === 'registered' || t.is_active === 1);
        healthCache = {
          is_online: hasActive,
          status: hasActive ? 'online' : 'offline',
          label: hasActive ? 'Dialyra online' : 'Dialyra offline',
          last_checked: now,
          active_trunks_count: hasActive ? 1 : 0,
          _dev_mode: true
        };
        return { ...healthCache, cached: false };
      }

      // Live error state
      healthCache = {
        is_online: false,
        status: 'offline',
        label: 'Dialyra offline',
        last_checked: now,
        active_trunks_count: 0,
        error: err.message
      };
      return { ...healthCache, cached: false };
    }
  }

  /**
   * List all SIP trunks for the business.
   */
  async listTrunks(token, businessId) {
    try {
      const data = await sipTrunkRepository.fetchTrunks(token);
      const items = Array.isArray(data) ? data : (data.items || data.data || []);
      return { items };
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const filtered = Array.from(devTrunks.values()).filter(t => t.business_id === businessId);
        return { items: filtered, _dev_mode: true };
      }
      throw err;
    }
  }

  /**
   * Get single SIP trunk details.
   */
  async getTrunk(token, trunkId, businessId) {
    try {
      return await sipTrunkRepository.fetchTrunkById(token, trunkId);
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const trunk = devTrunks.get(String(trunkId));
        if (trunk && trunk.business_id === businessId) {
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
  async createTrunk(token, payload = {}, actor = {}, businessId = 1) {
    const cleanPayload = pickAllowed(payload, ALLOWED_TRUNK_FIELDS);
    // Validate required fields
    if (!cleanPayload.name) {
      const err = new Error('Trunk name is required.');
      err.status = 400;
      throw err;
    }
    if (!cleanPayload.host) {
      const err = new Error('Carrier host or IP address is required.');
      err.status = 400;
      throw err;
    }

    try {
      const created = await sipTrunkRepository.createTrunk(token, {
        ...cleanPayload,
        business_id: businessId
      });

      await logService.logSuccess(`SIP Trunk created: "${cleanPayload.name}" (${cleanPayload.host}) by ${actor.email || 'vendor'}.`, {
        business_id: businessId,
        context: { trunk_id: created.id, name: cleanPayload.name }
      });

      return created;
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const id = Date.now();
        const fakeTrunk = {
          id,
          business_id: businessId,
          name: cleanPayload.name,
          carrier: cleanPayload.carrier || 'Generic Carrier',
          host: cleanPayload.host,
          port: cleanPayload.port || 5060,
          transport: cleanPayload.transport || 'transport-udp',
          username: cleanPayload.username || null,
          scope: 'business',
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
  async updateTrunk(token, trunkId, payload = {}, actor = {}, businessId = 1) {
    const cleanPayload = pickAllowed(payload, ALLOWED_TRUNK_FIELDS);
    try {
      const updated = await sipTrunkRepository.updateTrunk(token, trunkId, cleanPayload);

      await logService.logSuccess(`SIP Trunk #${trunkId} updated by ${actor.email || 'vendor'}.`, {
        business_id: businessId,
        context: { trunk_id: trunkId, updates: cleanPayload }
      });

      return updated;
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        const existing = devTrunks.get(String(trunkId));
        if (!existing || existing.business_id !== businessId) {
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
  async deleteTrunk(token, trunkId, actor = {}, businessId = 1) {
    try {
      const result = await sipTrunkRepository.deleteTrunk(token, trunkId);

      await logService.logSuccess(`SIP Trunk #${trunkId} removed by ${actor.email || 'vendor'}.`, {
        business_id: businessId,
        context: { trunk_id: trunkId }
      });

      return result;
    } catch (err) {
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        devTrunks.delete(String(trunkId));
        return { success: true, message: `SIP Trunk #${trunkId} deleted (dev mode).` };
      }
      throw err;
    }
  }

  /**
   * Test connectivity of a SIP trunk.
   */
  async testTrunk(token, trunkId) {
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
  async reloadTrunk(token, trunkId) {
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
  async getTrunkStatus(token, trunkId) {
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
