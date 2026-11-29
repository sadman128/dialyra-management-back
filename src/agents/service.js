'use strict';

/**
 * Agents Service
 * Proxies call-center agent management and availability to the Dialyra Main Engine (v2).
 * Delegates external network operations to AgentsRepository.
 */

const agentsRepository = require('./repository');
const logService = require('../log/service');

const devAgents = new Map([
  [1, {
    id: 1,
    business_id: 1,
    user_id: 1,
    name: 'Sadman Kabir',
    email: 'sadman@store.com',
    phone: '+8801711223344',
    sip_extension: '101',
    sip_username: 'agent_101',
    status: 'active',
    availability_status: 'available',
    metadata: { role: 'Lead Dispatcher', department: 'Customer Support' }
  }],
  [2, {
    id: 2,
    business_id: 1,
    user_id: 2,
    name: 'Customer Rep B',
    email: 'rep2@store.com',
    phone: '+8801711223355',
    sip_extension: '102',
    sip_username: 'agent_102',
    status: 'active',
    availability_status: 'busy',
    metadata: { role: 'Tier-1 Support', department: 'Customer Support' }
  }],
  [3, {
    id: 3,
    business_id: 1,
    user_id: 3,
    name: 'Senior Desk Lead',
    email: 'lead@store.com',
    phone: '+8801711223366',
    sip_extension: '103',
    sip_username: 'agent_103',
    status: 'active',
    availability_status: 'offline',
    metadata: { role: 'Escalations', department: 'Order Escalations' }
  }]
]);

class AgentsService {
  /**
   * List all agents for the active business.
   */
  async listAgents(businessId, token) {
    const remote = await agentsRepository.fetchAgents(businessId, token);
    if (remote && Array.isArray(remote.items)) {
      return remote;
    }

    // Graceful fallback for local dev when Main Engine is disconnected
    return {
      items: Array.from(devAgents.values()).filter(a => Number(a.business_id) === Number(businessId))
    };
  }

  /**
   * Get single agent by ID.
   */
  async getAgent(agentId, token, businessId = null) {
    const remote = await agentsRepository.fetchAgentById(agentId, token);
    if (remote) {
      if (businessId && remote.business_id !== undefined && Number(remote.business_id) !== Number(businessId)) {
        const err = new Error(`Agent #${agentId} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devAgents.get(Number(agentId)) || Array.from(devAgents.values()).find(a => String(a.id) === String(agentId));
    if (!found || (businessId && Number(found.business_id) !== Number(businessId))) {
      const err = new Error(`Agent #${agentId} not found.`);
      err.status = 404;
      throw err;
    }
    return found;
  }

  /**
   * Create an agent in Main Engine.
   */
  async createAgent(businessId, payload = {}, token, actor = {}) {
    if (!payload.name || !payload.name.trim()) {
      const err = new Error('Agent name is required.');
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: businessId,
      user_id: payload.user_id || actor.id || 1,
      name: payload.name.trim(),
      email: payload.email ? payload.email.trim() : `agent_${Date.now()}@store.com`,
      phone: payload.phone || null,
      sip_extension: payload.sip_extension || payload.extension || null,
      status: payload.status || 'active',
      availability_status: payload.availability_status || 'offline',
      max_concurrent_calls: parseInt(payload.max_concurrent_calls, 10) || 1,
      skills: payload.skills || {},
      metadata: payload.metadata || {
        role: payload.role || 'Support Agent',
        department: payload.department || 'General'
      }
    };

    const remote = await agentsRepository.createAgent(body, token);

    const result = remote || {
      id: Date.now(),
      ...body,
      sip_username: body.sip_extension ? `agent_${body.sip_extension}` : null,
      created_at: new Date().toISOString()
    };

    devAgents.set(result.id, result);

    await logService.logSuccess(`Agent '${result.name}' (ID #${result.id}, Ext: ${result.sip_extension || 'N/A'}) created for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { agent_id: result.id, name: result.name }
    });

    return result;
  }

  /**
   * Update agent in Main Engine.
   */
  async updateAgent(agentId, payload = {}, token, actor = {}, businessId = null) {
    const { pickAllowed } = require('../utils/validation');
    const cleanPayload = pickAllowed(payload, ['name', 'email', 'phone', 'sip_extension', 'status', 'availability_status', 'max_concurrent_calls', 'skills', 'metadata']);
    const existing = devAgents.get(Number(agentId));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Agent #${agentId} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await agentsRepository.updateAgent(agentId, cleanPayload, token);

    if (!remote && (!existing || (businessId && Number(existing.business_id) !== Number(businessId)))) {
      const err = new Error(`Agent #${agentId} not found.`);
      err.status = 404;
      throw err;
    }

    const result = remote || {
      ...existing,
      ...cleanPayload,
      id: existing.id,
      business_id: existing.business_id,
      updated_at: new Date().toISOString()
    };

    if (existing && (!businessId || Number(existing.business_id) === Number(businessId))) {
      Object.assign(existing, cleanPayload, { updated_at: new Date().toISOString() });
    }

    await logService.logSuccess(`Agent #${agentId} updated by ${actor.email || 'vendor'}.`, {
      context: { agent_id: agentId, updates: cleanPayload }
    });

    return result;
  }

  /**
   * Delete/deactivate agent in Main Engine.
   */
  async deleteAgent(agentId, token, actor = {}, businessId = null) {
    const existing = devAgents.get(Number(agentId));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Agent #${agentId} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await agentsRepository.deleteAgent(agentId, token);

    devAgents.delete(Number(agentId));

    await logService.logSuccess(`Agent #${agentId} deleted by ${actor.email || 'vendor'}.`, {
      context: { agent_id: agentId }
    });

    return remote || { success: true, message: 'Agent deleted successfully.', id: agentId };
  }

  /**
   * Set agent availability status (available, busy, offline, paused).
   */
  async setAvailability(agentId, availabilityStatus, reason = null, token) {
    const valid = ['available', 'busy', 'offline', 'paused', 'after_call_work'];
    const normalized = String(availabilityStatus).toLowerCase().trim();

    if (!valid.includes(normalized)) {
      const err = new Error(`Invalid availability status '${availabilityStatus}'. Expected: ${valid.join(', ')}`);
      err.status = 400;
      throw err;
    }

    const remote = await agentsRepository.setAvailability(agentId, {
      availability_status: normalized,
      reason: reason || null
    }, token);

    return remote || {
      agent_id: Number(agentId),
      availability_status: normalized,
      reason,
      updated_at: new Date().toISOString()
    };
  }
}

module.exports = new AgentsService();
