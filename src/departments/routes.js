'use strict';

/**
 * Departments Routes
 * REST API for managing telephony departments and queue routing.
 */

const express = require('express');
const router = express.Router();
const departmentsService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject } = require('../utils/validation');

router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'Department ID'));
router.param('agent_id', validateIntParam('agent_id', 'Agent ID'));

// GET /api/v1/departments - List all departments
router.get('/', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await departmentsService.listDepartments(req.externalBusinessId || req.businessId, token);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'DEPARTMENTS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/departments - Create department
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const created = await departmentsService.createDepartment(req.externalBusinessId || req.businessId, req.body, token, req.user);
    return res.status(201).json(created);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DEPARTMENT_CREATION_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/departments/:id - Get department details
router.get('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const dept = await departmentsService.getDepartment(req.params.id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(dept);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'DEPARTMENT_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/departments/:id - Update department
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const updated = await departmentsService.updateDepartment(req.params.id, req.body, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DEPARTMENT_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/departments/:id - Delete department
router.delete('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await departmentsService.deleteDepartment(req.params.id, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'DEPARTMENT_DELETION_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/departments/:id/agents - List agents in department
router.get('/:id/agents', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const agents = await departmentsService.listDepartmentAgents(req.params.id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(agents);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'DEPARTMENT_AGENTS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/departments/:id/agents - Map agent to department
router.post('/:id/agents', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await departmentsService.addAgentToDepartment(req.params.id, req.body, token, req.externalBusinessId || req.businessId);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_MAPPING_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/departments/:id/agents/:agent_id - Remove agent from department
router.delete('/:id/agents/:agent_id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await departmentsService.removeAgentFromDepartment(req.params.id, req.params.agent_id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_UNMAPPING_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
