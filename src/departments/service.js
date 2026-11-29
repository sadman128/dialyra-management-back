'use strict';

/**
 * Departments Service
 * Proxies department management to the Dialyra Main Engine (v2).
 * Delegates external HTTP operations to DepartmentsRepository.
 */

const departmentsRepository = require('./repository');
const logService = require('../log/service');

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
  /**
   * List all departments for the active business.
   */
  async listDepartments(businessId, token) {
    const remote = await departmentsRepository.fetchDepartments(businessId, token);
    if (remote && Array.isArray(remote.items)) {
      return remote;
    }

    // Graceful fallback during dev when Main Engine is disconnected
    return {
      items: Array.from(devDepartments.values()).filter(d => Number(d.business_id) === Number(businessId))
    };
  }

  /**
   * Get single department by ID.
   */
  async getDepartment(departmentId, token, businessId = null) {
    const remote = await departmentsRepository.fetchDepartmentById(departmentId, token);
    if (remote) {
      if (businessId && remote.business_id !== undefined && Number(remote.business_id) !== Number(businessId)) {
        const err = new Error(`Department #${departmentId} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devDepartments.get(Number(departmentId)) || Array.from(devDepartments.values()).find(d => String(d.id) === String(departmentId));
    if (!found || (businessId && Number(found.business_id) !== Number(businessId))) {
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
    if (!payload.name || !payload.name.trim()) {
      const err = new Error('Department name is required.');
      err.status = 400;
      throw err;
    }

    const body = {
      business_id: businessId,
      name: payload.name.trim(),
      description: payload.description || '',
      status: payload.status || 'active',
      strategy: payload.strategy || 'least_busy',
      metadata: payload.metadata || {
        queue_number: payload.queueNumber || '4003',
        timeout: parseInt(payload.timeout, 10) || 30,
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

    await logService.logSuccess(`Department '${result.name}' (ID #${result.id}) created for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { department_id: result.id, name: result.name }
    });

    return result;
  }

  /**
   * Update department in Main Engine.
   */
  async updateDepartment(departmentId, payload = {}, token, actor = {}, businessId = null) {
    const { pickAllowed } = require('../utils/validation');
    const cleanPayload = pickAllowed(payload, ['name', 'description', 'status', 'strategy', 'metadata']);
    const existing = devDepartments.get(Number(departmentId));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Department #${departmentId} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await departmentsRepository.updateDepartment(departmentId, cleanPayload, token);

    if (!remote && (!existing || (businessId && Number(existing.business_id) !== Number(businessId)))) {
      const err = new Error(`Department #${departmentId} not found.`);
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

    await logService.logSuccess(`Department #${departmentId} updated by ${actor.email || 'vendor'}.`, {
      context: { department_id: departmentId, updates: cleanPayload }
    });

    return result;
  }

  /**
   * Delete department in Main Engine.
   */
  async deleteDepartment(departmentId, token, actor = {}, businessId = null) {
    const existing = devDepartments.get(Number(departmentId));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Department #${departmentId} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await departmentsRepository.deleteDepartment(departmentId, token);

    devDepartments.delete(Number(departmentId));

    await logService.logSuccess(`Department #${departmentId} deleted by ${actor.email || 'vendor'}.`, {
      context: { department_id: departmentId }
    });

    return remote || { success: true, message: 'Department deleted successfully.', id: departmentId };
  }

  /**
   * List agents mapped to a department.
   */
  async listDepartmentAgents(departmentId, token) {
    const remote = await departmentsRepository.fetchDepartmentAgents(departmentId, token);
    return remote || { items: [] };
  }

  /**
   * Assign an agent to a department.
   */
  async addAgentToDepartment(departmentId, payload = {}, token) {
    if (!payload.agent_id) {
      const err = new Error('agent_id is required.');
      err.status = 400;
      throw err;
    }

    const body = {
      agent_id: Number(payload.agent_id),
      priority: Number(payload.priority || 1),
      is_active: payload.is_active !== undefined ? Boolean(payload.is_active) : true
    };

    const remote = await departmentsRepository.addAgentToDepartment(departmentId, body, token);

    return remote || {
      department_id: Number(departmentId),
      agent_id: Number(payload.agent_id),
      priority: Number(payload.priority || 1),
      is_active: true
    };
  }

  /**
   * Remove an agent from a department.
   */
  async removeAgentFromDepartment(departmentId, agentId, token) {
    const remote = await departmentsRepository.removeAgentFromDepartment(departmentId, agentId, token);

    return remote || {
      message: 'Agent removed from department',
      department_id: Number(departmentId),
      agent_id: Number(agentId)
    };
  }
}

module.exports = new DepartmentsService();
