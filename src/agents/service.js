'use strict';

/**
 * Agents Service
 * Proxies call-center agent management and availability to the Dialyra Main Engine (v2).
 * Delegates external network operations to AgentsRepository.
 */

const agentsRepository = require('./repository');
const logService = require('../log/service');
const { sanitizeId, pickAllowed } = require('../utils/validation');
const { envInt } = require('../config/env');

const AGENT_DEFAULT_MAX_CONCURRENT_CALLS = envInt('AGENT_DEFAULT_MAX_CONCURRENT_CALLS', 1, { min: 1 });
const AGENT_MAX_CONCURRENT_CALLS = envInt('AGENT_MAX_CONCURRENT_CALLS', 20, { min: 1 });
const AGENT_CALL_DEFAULT_TIMEOUT_SEC = envInt('AGENT_CALL_DEFAULT_TIMEOUT_SEC', 30, { min: 5 });
const AGENT_CALL_MIN_TIMEOUT_SEC = envInt('AGENT_CALL_MIN_TIMEOUT_SEC', 5, { min: 1 });
const AGENT_CALL_MAX_TIMEOUT_SEC = envInt('AGENT_CALL_MAX_TIMEOUT_SEC', 120, { min: 5 });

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
  _requireBusinessId(businessId) {
    const id = sanitizeId(businessId);
    if (!id) {
      const err = new Error('Valid business context is required.');
      err.status = 403;
      throw err;
    }
    return id;
  }

  /**
   * List active users with active `agent` membership in the active business.
   */
  async listEligibleUsers(businessId, token) {
    const bizId = this._requireBusinessId(businessId);
    const [usersRes, agentsRes] = await Promise.all([
      agentsRepository.fetchUsers(token),
      this.listAgents(bizId, token).catch(() => ({ items: [] }))
    ]);

    const existingAgents = Array.isArray(agentsRes?.items) ? agentsRes.items : [];
    const agentByUserId = new Map();
    for (const ag of existingAgents) {
      if (ag.user_id) agentByUserId.set(Number(ag.user_id), Number(ag.id));
    }

    const rawItems = Array.isArray(usersRes?.items) ? usersRes.items : [];
    const eligible = [];

    for (const entry of rawItems) {
      const user = entry?.user || entry;
      if (!user || !user.id || String(user.status || '').toLowerCase() !== 'active') continue;

      const memberships = Array.isArray(entry?.memberships) ? entry.memberships : null;
      if (memberships) {
        const hasAgentMembership = memberships.some(
          (m) =>
            Number(m.business_id) === bizId &&
            String(m.membership_role || '').toLowerCase() === 'agent' &&
            String(m.membership_status || '').toLowerCase() === 'active'
        );
        if (!hasAgentMembership) continue;
      }

      const uid = Number(user.id);
      const boundAgentId = agentByUserId.get(uid) || null;
      eligible.push({
        id: uid,
        full_name: user.full_name || user.name || user.email || `User #${uid}`,
        email: user.email || '',
        role: user.role || 'general',
        already_agent: Boolean(boundAgentId),
        agent_id: boundAgentId
      });
    }

    return { items: eligible };
  }

  /**
   * Create a new general user with active `agent` membership in the active business.
   */
  async createAgentUser(businessId, payload = {}, token) {
    const bizId = this._requireBusinessId(businessId);
    const fullName = typeof payload.full_name === 'string' ? payload.full_name.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    const password = typeof payload.password === 'string' ? payload.password : '';

    if (!fullName) {
      const err = new Error('Full name is required.');
      err.status = 400;
      throw err;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const err = new Error('Valid email is required.');
      err.status = 400;
      throw err;
    }
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      const err = new Error('Password must be at least 8 characters and include a letter and a number.');
      err.status = 400;
      throw err;
    }

    return agentsRepository.createUser(
      {
        full_name: fullName,
        email,
        password,
        role: 'general',
        business_id: bizId,
        membership_role: 'agent'
      },
      token
    );
  }

  /**
   * List all agents for the active business.
   */
  async listAgents(businessId, token) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await agentsRepository.fetchAgents(bizId, token);
    const remoteList = remote && (Array.isArray(remote.items) ? remote.items : Array.isArray(remote.agents) ? remote.agents : null);
    if (remoteList) {
      return { ...remote, items: remoteList };
    }

    // Graceful fallback for local dev when Main Engine is disconnected
    return {
      items: Array.from(devAgents.values()).filter(a => Number(a.business_id) === bizId)
    };
  }

  /**
   * Get single agent by ID.
   */
  async getAgent(agentId, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await agentsRepository.fetchAgentById(agentId, token);
    if (remote) {
      if (remote.business_id !== undefined && Number(remote.business_id) !== bizId) {
        const err = new Error(`Agent #${agentId} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devAgents.get(Number(agentId)) || Array.from(devAgents.values()).find(a => String(a.id) === String(agentId));
    if (!found || Number(found.business_id) !== bizId) {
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
    const bizId = this._requireBusinessId(businessId);
    const userId = sanitizeId(payload.user_id);
    if (!userId) {
      const err = new Error('user_id is required and must reference an eligible agent user.');
      err.status = 400;
      throw err;
    }
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      const err = new Error('Agent name is required.');
      err.status = 400;
      throw err;
    }
    const rawExt = payload.sip_extension ?? payload.extension;
    const sipExt = rawExt !== undefined && rawExt !== null && String(rawExt).trim() !== ''
      ? String(rawExt).trim()
      : null;
    if (sipExt && !/^\d{2,16}$/.test(sipExt)) {
      const err = new Error('sip_extension must be 2 to 16 digits.');
      err.status = 400;
      throw err;
    }
    const maxCalls = payload.max_concurrent_calls !== undefined
      ? parseInt(payload.max_concurrent_calls, 10)
      : AGENT_DEFAULT_MAX_CONCURRENT_CALLS;
    if (Number.isNaN(maxCalls) || maxCalls < 1 || maxCalls > AGENT_MAX_CONCURRENT_CALLS) {
      const err = new Error(`max_concurrent_calls must be between 1 and ${AGENT_MAX_CONCURRENT_CALLS}.`);
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: bizId,
      user_id: userId,
      name: payload.name.trim(),
      email: (typeof payload.email === 'string' && payload.email.trim()) ? payload.email.trim() : `agent_${Date.now()}@store.com`,
      phone: typeof payload.phone === 'string' ? payload.phone.trim() || null : null,
      ...(sipExt ? { sip_extension: sipExt } : {}),
      status: payload.status || 'active',
      availability_status: payload.availability_status || 'offline',
      max_concurrent_calls: maxCalls,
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

    await logService.logSuccess(`Agent '${result.name}' (ID #${result.id}, Ext: ${result.sip_extension || 'N/A'}) created for business #${bizId} by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { agent_id: result.id, name: result.name }
    });

    return result;
  }

  /**
   * Update agent in Main Engine.
   */
  async updateAgent(agentId, payload = {}, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const cleanPayload = pickAllowed(payload, ['name', 'phone', 'status', 'availability_status', 'max_concurrent_calls', 'skills']);
    if (cleanPayload.name !== undefined && (typeof cleanPayload.name !== 'string' || !cleanPayload.name.trim())) {
      const err = new Error('Agent name must be a non-empty string.');
      err.status = 400;
      throw err;
    }
    const existing = await this.getAgent(agentId, token, bizId);
    const remote = await agentsRepository.updateAgent(agentId, cleanPayload, token);

    const result = remote || {
      ...existing,
      ...cleanPayload,
      id: existing.id,
      business_id: existing.business_id,
      updated_at: new Date().toISOString()
    };

    const devExisting = devAgents.get(Number(agentId));
    if (devExisting && Number(devExisting.business_id) === bizId) {
      Object.assign(devExisting, cleanPayload, { updated_at: new Date().toISOString() });
    }

    await logService.logSuccess(`Agent #${agentId} updated by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { agent_id: agentId, updates: cleanPayload }
    });

    return result;
  }

  /**
   * Delete/deactivate agent in Main Engine.
   */
  async deleteAgent(agentId, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    await this.getAgent(agentId, token, bizId);
    const remote = await agentsRepository.deleteAgent(agentId, token);

    devAgents.delete(Number(agentId));

    await logService.logSuccess(`Agent #${agentId} deleted by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { agent_id: agentId }
    });

    return remote || { success: true, message: 'Agent deleted successfully.', id: agentId };
  }

  /**
   * Set agent availability status (available, busy, offline, paused).
   */
  async setAvailability(agentId, availabilityStatus, reason = null, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const valid = ['available', 'busy', 'offline', 'paused', 'after_call_work'];
    const normalized = String(availabilityStatus || '').toLowerCase().trim();

    if (!valid.includes(normalized)) {
      const err = new Error(`Invalid availability status '${availabilityStatus}'. Expected: ${valid.join(', ')}`);
      err.status = 400;
      throw err;
    }

    await this.getAgent(agentId, token, bizId);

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

  /**
   * Originate an agent-side outbound call from a local SIP extension.
   */
  async originateCall(businessId, payload = {}, token, opts = {}) {
    const bizId = this._requireBusinessId(businessId);
    const localBusinessId = Number(opts.localBusinessId || bizId) || bizId;
    const fromExtension = typeof payload.from_extension === 'string' ? payload.from_extension.trim() : '';
    let to = typeof payload.to === 'string' ? payload.to.trim() : '';
    const toType = payload.to_type === 'extension' ? 'extension' : 'external_number';
    if (toType === 'external_number') {
      to = to.replace(/[\s\-()]/g, '').replace(/^\+?88(01[3-9]\d{8})$/, '$1');
    }
    const timeoutSeconds = Math.max(
      AGENT_CALL_MIN_TIMEOUT_SEC,
      Math.min(AGENT_CALL_MAX_TIMEOUT_SEC, Number(payload.timeout_seconds || AGENT_CALL_DEFAULT_TIMEOUT_SEC))
    );

    if (!fromExtension) {
      const err = new Error('from_extension (agent SIP extension) is required.');
      err.status = 400;
      throw err;
    }
    if (!to) {
      const err = new Error('Destination phone number or extension (to) is required.');
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: bizId,
      from_extension: fromExtension,
      to,
      to_type: toType,
      timeout_seconds: timeoutSeconds
    };

    const remote = await agentsRepository.originateCall(body, token);
    if (!remote) {
      const err = new Error('Main Engine unreachable. Cannot originate agent call.');
      err.status = 503;
      throw err;
    }

    // Record agent call in local call_history if an order can be linked
    if (remote.call_session_id) {
      try {
        const db = require('../config/database');
        const callHistoryService = require('../callHistory/service');
        let matchedOrder = null;
        const explicitOrderId = Number(payload.order_id);
        if (Number.isInteger(explicitOrderId) && explicitOrderId > 0) {
          const [rows] = await db.query(
            'SELECT id, retry_count FROM `orders` WHERE `id` = ? AND `business_id` = ? LIMIT 1',
            [explicitOrderId, localBusinessId]
          );
          matchedOrder = rows[0] || null;
        }
        if (!matchedOrder && toType === 'external_number') {
          const digits = to.replace(/\D/g, '');
          const tail = digits.length >= 10 ? digits.slice(-10) : digits;
          if (tail) {
            const [rows] = await db.query(
              'SELECT id, retry_count FROM `orders` WHERE `business_id` = ? AND `customer_phone` LIKE ? ORDER BY `id` DESC LIMIT 1',
              [localBusinessId, `%${tail}`]
            );
            matchedOrder = rows[0] || null;
          }
        }
        if (matchedOrder) {
          await callHistoryService.recordCall({
            businessId: localBusinessId,
            orderId: matchedOrder.id,
            callSessionId: String(remote.call_session_id),
            attemptNumber: (Number(matchedOrder.retry_count) || 0) + 1,
            callStatus: 'completed',
            customerResponse: 'agent_call',
            dtmfKey: null,
            durationSeconds: 0,
            billsec: 0,
            costAmount: 0.00
          });
        }
      } catch (histErr) {
        console.warn('[AgentsService] Failed to record agent call in call_history:', histErr.message);
      }
    }

    await logService.logSuccess(
      `Agent call originated from Ext #${fromExtension} to ${to} (${toType}).`,
      { business_id: bizId, context: { from_extension: fromExtension, to, to_type: toType, call_session_id: remote.call_session_id } }
    ).catch(() => {});

    return remote;
  }
}

module.exports = new AgentsService();
