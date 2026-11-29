'use strict';

/**
 * Extensions Service
 * Proxies SIP extension provisioning and agent binding to the Dialyra Main Engine (v2).
 * Delegates external network operations to ExtensionsRepository.
 */

const extensionsRepository = require('./repository');
const logService = require('../log/service');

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
  /**
   * List all SIP extensions for the active business.
   */
  async listExtensions(businessId, token) {
    const remote = await extensionsRepository.fetchExtensions(businessId, token);
    if (remote && Array.isArray(remote.items)) {
      return remote;
    }

    // Dev fallback when Main Engine is disconnected
    return {
      items: Array.from(devExtensions.values()).filter(e => Number(e.business_id) === Number(businessId))
    };
  }

  /**
   * Get single extension by ID.
   */
  async getExtension(id, token, businessId = null) {
    const remote = await extensionsRepository.fetchExtensionById(id, token);
    if (remote) {
      if (businessId && remote.business_id !== undefined && Number(remote.business_id) !== Number(businessId)) {
        const err = new Error(`Extension #${id} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devExtensions.get(Number(id)) || Array.from(devExtensions.values()).find(e => String(e.id) === String(id) || String(e.extension) === String(id));
    if (!found || (businessId && Number(found.business_id) !== Number(businessId))) {
      const err = new Error(`Extension #${id} not found.`);
      err.status = 404;
      throw err;
    }
    return found;
  }

  /**
   * Provision a new SIP extension in Main Engine.
   */
  async createExtension(businessId, payload = {}, token, actor = {}) {
    const extNumber = payload.extension || payload.number;
    if (!extNumber || !String(extNumber).trim()) {
      const err = new Error('Extension number is required.');
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: businessId,
      user_id: payload.user_id || actor.id || 1,
      extension: String(extNumber).trim(),
      password: payload.password || `sip_sec_${Math.random().toString(36).substring(2, 10)}`,
      display_name: payload.display_name || payload.targetName || `Extension ${extNumber}`,
      transport: payload.transport || 'transport-udp',
      context: payload.context || 'dialyra-ivr',
      allow: payload.allow || 'ulaw,alaw',
      dtmf_mode: payload.dtmf_mode || 'rfc4733',
      max_contacts: 1,
      qualify_frequency: 30,
      remove_existing: true
    };

    const remote = await extensionsRepository.createExtension(body, token);

    const result = remote || {
      id: Date.now(),
      ...body,
      status: 'active',
      created_at: new Date().toISOString()
    };

    devExtensions.set(result.id, result);

    await logService.logSuccess(`SIP Extension #${result.extension} provisioned for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { extension_id: result.id, extension: result.extension }
    });

    return result;
  }

  /**
   * Update SIP extension in Main Engine.
   */
  async updateExtension(id, payload = {}, token, actor = {}, businessId = null) {
    const { pickAllowed } = require('../utils/validation');
    const cleanPayload = pickAllowed(payload, ['extension', 'password', 'display_name', 'transport', 'context', 'allow', 'dtmf_mode', 'status']);
    const existing = devExtensions.get(Number(id));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Extension #${id} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await extensionsRepository.updateExtension(id, cleanPayload, token);

    if (!remote && (!existing || (businessId && Number(existing.business_id) !== Number(businessId)))) {
      const err = new Error(`Extension #${id} not found.`);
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

    await logService.logSuccess(`SIP Extension #${id} updated by ${actor.email || 'vendor'}.`, {
      context: { extension_id: id, updates: cleanPayload }
    });

    return result;
  }

  /**
   * Delete SIP extension from Asterisk / Main Engine.
   */
  async deleteExtension(id, token, actor = {}, businessId = null) {
    const existing = devExtensions.get(Number(id));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Extension #${id} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await extensionsRepository.deleteExtension(id, token);

    devExtensions.delete(Number(id));

    await logService.logSuccess(`SIP Extension #${id} deleted by ${actor.email || 'vendor'}.`, {
      context: { extension_id: id }
    });

    return remote || { success: true, message: 'Extension deleted successfully.', id };
  }

  /**
   * Bind SIP extension to an Agent.
   */
  async bindExtensionToAgent(id, agentId, token) {
    if (!agentId) {
      const err = new Error('agent_id is required to bind extension.');
      err.status = 400;
      throw err;
    }

    const remote = await extensionsRepository.bindExtensionToAgent(id, agentId, token);

    const existing = devExtensions.get(Number(id));
    if (existing) {
      existing.agent_id = Number(agentId);
      existing.is_bound = true;
    }

    return remote || {
      extension_id: Number(id),
      agent_id: Number(agentId),
      is_bound: true
    };
  }
}

module.exports = new ExtensionsService();
