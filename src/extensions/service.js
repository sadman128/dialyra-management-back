'use strict';

/**
 * Extensions Service
 * Proxies SIP extension provisioning and agent binding to the Dialyra Main Engine (v2).
 * Delegates external network operations to ExtensionsRepository.
 */

const crypto = require('crypto');
const extensionsRepository = require('./repository');
const logService = require('../log/service');
const agentsService = require('../agents/service');
const { sanitizeId, pickAllowed } = require('../utils/validation');

function sanitizeExtensionRecord(ext) {
  if (!ext || typeof ext !== 'object') return ext;
  const { password, sip_password, ...safe } = ext;
  return safe;
}

const devExtensions = new Map([
  [1, {
    id: 1,
    business_id: 1,
    extension: '101',
    display_name: 'Sadman Kabir (Desk 101)',
    transport: 'transport-udp',
    context: 'dialyra-ivr',
    is_bound: true,
    agent_id: 1,
    status: 'active'
  }],
  [2, {
    id: 2,
    business_id: 1,
    extension: '102',
    display_name: 'Customer Rep B (Desk 102)',
    transport: 'transport-udp',
    context: 'dialyra-ivr',
    is_bound: true,
    agent_id: 2,
    status: 'active'
  }],
  [3, {
    id: 3,
    business_id: 1,
    extension: '103',
    display_name: 'Senior Desk Lead (Desk 103)',
    transport: 'transport-udp',
    context: 'dialyra-ivr',
    is_bound: true,
    agent_id: 3,
    status: 'active'
  }]
]);

class ExtensionsService {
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
   * List all SIP extensions for the active business.
   */
  async listExtensions(businessId, token) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await extensionsRepository.fetchExtensions(bizId, token);
    if (remote && Array.isArray(remote.items)) {
      return {
        ...remote,
        items: remote.items.map(sanitizeExtensionRecord)
      };
    }

    // Dev fallback when Main Engine is disconnected
    return {
      items: Array.from(devExtensions.values())
        .filter(e => Number(e.business_id) === bizId)
        .map(sanitizeExtensionRecord)
    };
  }

  /**
   * Get single extension by ID.
   */
  async getExtension(id, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await extensionsRepository.fetchExtensionById(id, token);
    if (remote) {
      if (remote.business_id !== undefined && Number(remote.business_id) !== bizId) {
        const err = new Error(`Extension #${id} not found.`);
        err.status = 404;
        throw err;
      }
      return sanitizeExtensionRecord(remote);
    }

    const found = devExtensions.get(Number(id)) || Array.from(devExtensions.values()).find(e => String(e.id) === String(id) || String(e.extension) === String(id));
    if (!found || Number(found.business_id) !== bizId) {
      const err = new Error(`Extension #${id} not found.`);
      err.status = 404;
      throw err;
    }
    return sanitizeExtensionRecord(found);
  }

  /**
   * Provision a new SIP extension in Main Engine.
   */
  async createExtension(businessId, payload = {}, token, actor = {}) {
    const bizId = this._requireBusinessId(businessId);
    const extNumber = payload.extension || payload.number;
    if (typeof extNumber !== 'string' || !extNumber.trim()) {
      const err = new Error('Extension number is required.');
      err.status = 400;
      throw err;
    }
    const cleanExt = extNumber.trim();
    const generatedSecret = `sip_${crypto.randomBytes(12).toString('hex')}`;

    const body = {
      business_id: bizId,
      ...(payload.user_id ? { user_id: Number(payload.user_id) } : {}),
      extension: cleanExt,
      password: (typeof payload.password === 'string' && payload.password.trim()) ? payload.password : generatedSecret,
      display_name: (typeof payload.display_name === 'string' && payload.display_name.trim()) ? payload.display_name.trim() : `Extension ${cleanExt}`,
      type: payload.type === 'Department' ? 'Department' : 'Agent',
      transport: payload.transport || 'transport-udp',
      context: payload.context || 'dialyra-ivr',
      allow: payload.allow || 'ulaw,alaw',
      dtmf_mode: payload.dtmf_mode || 'rfc4733',
      max_contacts: 1,
      qualify_frequency: 30,
      remove_existing: true
    };

    const remote = await extensionsRepository.createExtension(body, token);

    const { password: _omitted, ...safeBody } = body;
    const result = remote || {
      id: Date.now(),
      ...safeBody,
      status: 'active',
      created_at: new Date().toISOString()
    };

    devExtensions.set(result.id, sanitizeExtensionRecord(result));

    await logService.logSuccess(`SIP Extension #${result.extension} provisioned for business #${bizId} by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { extension_id: result.id, extension: result.extension }
    });

    return sanitizeExtensionRecord(result);
  }

  /**
   * Update SIP extension in Main Engine.
   */
  async updateExtension(id, payload = {}, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const cleanPayload = pickAllowed(payload, ['extension', 'password', 'display_name', 'type', 'transport', 'context', 'allow', 'dtmf_mode', 'status', 'is_active']);
    const existing = await this.getExtension(id, token, bizId);
    const remote = await extensionsRepository.updateExtension(id, cleanPayload, token);

    const { password: _omit, ...safeUpdates } = cleanPayload;
    const result = remote || {
      ...existing,
      ...safeUpdates,
      id: existing.id,
      business_id: existing.business_id,
      updated_at: new Date().toISOString()
    };

    const devExisting = devExtensions.get(Number(id));
    if (devExisting && Number(devExisting.business_id) === bizId) {
      Object.assign(devExisting, safeUpdates, { updated_at: new Date().toISOString() });
    }

    await logService.logSuccess(`SIP Extension #${id} updated by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { extension_id: id, updates: Object.keys(cleanPayload) }
    });

    return sanitizeExtensionRecord(result);
  }

  /**
   * Delete SIP extension from Asterisk / Main Engine.
   */
  async deleteExtension(id, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    await this.getExtension(id, token, bizId);
    const remote = await extensionsRepository.deleteExtension(id, token);

    devExtensions.delete(Number(id));

    await logService.logSuccess(`SIP Extension #${id} deleted by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { extension_id: id }
    });

    return remote || { success: true, message: 'Extension deleted successfully.', id };
  }

  /**
   * Bind SIP extension to an Agent.
   */
  async bindExtensionToAgent(id, agentId, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const aid = sanitizeId(agentId);
    if (!aid) {
      const err = new Error('agent_id must be a positive integer.');
      err.status = 400;
      throw err;
    }

    const ext = await this.getExtension(id, token, bizId);
    const agent = await agentsService.getAgent(aid, token, bizId);
    const targetUserId = agent?.user_id ? Number(agent.user_id) : aid;
    let remote;
    try {
      remote = await extensionsRepository.bindExtensionToAgent(id, targetUserId, token);
    } catch (err) {
      const extNumber = ext?.extension || ext?.extension_number;
      if (extNumber && err.status && err.status >= 400 && err.status < 500) {
        remote = await extensionsRepository.assignExtensionToAgent(aid, extNumber, token, true);
      } else {
        throw err;
      }
    }

    const existing = devExtensions.get(Number(id));
    if (existing) {
      existing.agent_id = aid;
      existing.is_bound = true;
    }

    return remote || {
      extension_id: Number(id),
      agent_id: aid,
      is_bound: true
    };
  }
}

module.exports = new ExtensionsService();
