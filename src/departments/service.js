'use strict';

/**
 * Departments Service
 * Proxies department management to the Dialyra Main Engine (v2).
 * Delegates external HTTP operations to DepartmentsRepository.
 */

const departmentsRepository = require('./repository');
const logService = require('../log/service');
const agentsService = require('../agents/service');
const { sanitizeId, pickAllowed } = require('../utils/validation');

const VALID_STRATEGIES = new Set(['round_robin', 'least_busy', 'priority', 'random', 'skill_based', 'simultaneous', 'least_recent', 'sequential']);

const devDepartments = new Map([
  [1, {
    id: 1,
    business_id: 1,
    name: 'Customer Support',
    description: 'General customer inquiries & order confirmation desk',
    status: 'active',
    strategy: 'round_robin',
    metadata: { queue_number: '4001', timeout: 30, fallback: 'voicemail' },
    created_at: new Date().toISOString()
  }],
  [2, {
    id: 2,
    business_id: 1,
    name: 'Order Escalations',
    description: 'Urgent delivery disputes and customer escalations',
    status: 'active',
    strategy: 'simultaneous',
    metadata: { queue_number: '4002', timeout: 20, fallback: 'supervisor' },
    created_at: new Date().toISOString()
  }]
]);

class DepartmentsService {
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
   * List all departments for the active business.
   */
  async listDepartments(businessId, token) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await departmentsRepository.fetchDepartments(bizId, token);
    if (remote && Array.isArray(remote.items)) {
      return remote;
    }

    // Graceful fallback during dev when Main Engine is disconnected
    return {
      items: Array.from(devDepartments.values()).filter(d => Number(d.business_id) === bizId)
    };
  }

  /**
   * Get single department by ID.
   */
  async getDepartment(departmentId, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const remote = await departmentsRepository.fetchDepartmentById(departmentId, token);
    if (remote) {
      if (remote.business_id !== undefined && Number(remote.business_id) !== bizId) {
        const err = new Error(`Department #${departmentId} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devDepartments.get(Number(departmentId)) || Array.from(devDepartments.values()).find(d => String(d.id) === String(departmentId));
    if (!found || Number(found.business_id) !== bizId) {
      const err = new Error(`Department #${departmentId} not found.`);
      err.status = 404;
      throw err;
    }
    return found;
  }

  /**
   * Create a new department in Main Engine.
   */
  async createDepartment(businessId, payload = {}, token, actor = {}) {
    const bizId = this._requireBusinessId(businessId);
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      const err = new Error('Department name is required.');
      err.status = 400;
      throw err;
    }
    const strategy = payload.strategy ? String(payload.strategy).trim() : 'least_busy';
    if (!VALID_STRATEGIES.has(strategy)) {
      const err = new Error(`Invalid routing strategy '${strategy}'.`);
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: bizId,
      name: payload.name.trim(),
      description: typeof payload.description === 'string' ? payload.description : '',
      status: payload.status || 'active',
      strategy,
      metadata: payload.metadata || {
        queue_number: payload.queueNumber || '4003',
        timeout: Math.max(5, Math.min(300, parseInt(payload.timeout, 10) || 30)),
        fallback: payload.fallback || 'voicemail'
      }
    };

    const remote = await departmentsRepository.createDepartment(body, token);

    const result = remote || {
      id: Date.now(),
      ...body,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    devDepartments.set(result.id, result);

    await logService.logSuccess(`Department '${result.name}' (ID #${result.id}) created for business #${bizId} by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { department_id: result.id, name: result.name }
    });

    return result;
  }

  /**
   * Update department in Main Engine.
   */
  async updateDepartment(departmentId, payload = {}, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const cleanPayload = pickAllowed(payload, ['name', 'description', 'status', 'strategy', 'metadata']);
    if (cleanPayload.name !== undefined && (typeof cleanPayload.name !== 'string' || !cleanPayload.name.trim())) {
      const err = new Error('Department name must be a non-empty string.');
      err.status = 400;
      throw err;
    }
    if (cleanPayload.strategy !== undefined && !VALID_STRATEGIES.has(String(cleanPayload.strategy).trim())) {
      const err = new Error(`Invalid routing strategy '${cleanPayload.strategy}'.`);
      err.status = 400;
      throw err;
    }
    const existing = await this.getDepartment(departmentId, token, bizId);
    const remote = await departmentsRepository.updateDepartment(departmentId, cleanPayload, token);

    const result = remote || {
      ...existing,
      ...cleanPayload,
      id: existing.id,
      business_id: existing.business_id,
      updated_at: new Date().toISOString()
    };

    const devExisting = devDepartments.get(Number(departmentId));
    if (devExisting && Number(devExisting.business_id) === bizId) {
      Object.assign(devExisting, cleanPayload, { updated_at: new Date().toISOString() });
    }

    await logService.logSuccess(`Department #${departmentId} updated by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { department_id: departmentId, updates: cleanPayload }
    });

    return result;
  }

  /**
   * Delete department in Main Engine.
   */
  async deleteDepartment(departmentId, token, actor = {}, businessId) {
    const bizId = this._requireBusinessId(businessId);
    await this.getDepartment(departmentId, token, bizId);
    const remote = await departmentsRepository.deleteDepartment(departmentId, token);

    devDepartments.delete(Number(departmentId));

    await logService.logSuccess(`Department #${departmentId} deleted by ${actor.email || 'vendor'}.`, {
      business_id: bizId,
      context: { department_id: departmentId }
    });

    return remote || { success: true, message: 'Department deleted successfully.', id: departmentId };
  }

  /**
   * List agents mapped to a department.
   */
  async listDepartmentAgents(departmentId, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    await this.getDepartment(departmentId, token, bizId);
    const remote = await departmentsRepository.fetchDepartmentAgents(departmentId, token);
    return remote || { items: [] };
  }

  /**
   * Assign an agent to a department.
   */
  async addAgentToDepartment(departmentId, payload = {}, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const agentId = sanitizeId(payload.agent_id);
    if (!agentId) {
      const err = new Error('agent_id must be a positive integer.');
      err.status = 400;
      throw err;
    }

    await this.getDepartment(departmentId, token, bizId);
    await agentsService.getAgent(agentId, token, bizId);

    const body = {
      agent_id: agentId,
      priority: Math.max(1, parseInt(payload.priority, 10) || 1),
      is_active: payload.is_active !== undefined ? Boolean(payload.is_active) : true
    };

    const remote = await departmentsRepository.addAgentToDepartment(departmentId, body, token);

    return remote || {
      department_id: Number(departmentId),
      agent_id: agentId,
      priority: body.priority,
      is_active: body.is_active
    };
  }

  /**
   * Remove an agent from a department.
   */
  async removeAgentFromDepartment(departmentId, agentId, token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const aid = sanitizeId(agentId);
    if (!aid) {
      const err = new Error('agent_id must be a positive integer.');
      err.status = 400;
      throw err;
    }
    await this.getDepartment(departmentId, token, bizId);
    await agentsService.getAgent(aid, token, bizId);
    const remote = await departmentsRepository.removeAgentFromDepartment(departmentId, aid, token);

    return remote || {
      message: 'Agent removed from department',
      department_id: Number(departmentId),
      agent_id: aid
    };
  }
}

module.exports = new DepartmentsService();
