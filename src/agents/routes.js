'use strict';

/**
 * Agents Routes
 * REST API for managing telephony call-center agents and real-time availability.
 */

const express = require('express');
const router = express.Router();
const agentsService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject } = require('../utils/validation');

router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'Agent ID'));

// GET /api/v1/agents - List all agents
router.get('/', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await agentsService.listAgents(req.externalBusinessId || req.businessId, token);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'AGENTS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/agents - Create agent
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const created = await agentsService.createAgent(req.externalBusinessId || req.businessId, req.body, token, req.user);
    return res.status(201).json(created);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_CREATION_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/agents/eligible-users - List users with active `agent` membership in business
router.get('/eligible-users', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await agentsService.listEligibleUsers(req.externalBusinessId || req.businessId, token);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'ELIGIBLE_USERS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/agents/users - Create a general user with `agent` membership
router.post('/users', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const created = await agentsService.createAgentUser(req.externalBusinessId || req.businessId, req.body, token);
    return res.status(201).json(created);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_USER_CREATION_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/agents/calls/originate - Originate an agent-side call from a local SIP extension
router.post('/calls/originate', requirePlainObject, async (req, res) => {
  try {
    const token = req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await agentsService.originateCall(
      req.externalBusinessId || req.businessId,
      req.body,
      token,
      { localBusinessId: req.businessId }
    );
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_CALL_ORIGINATE_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/agents/:id - Get agent details
router.get('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const agent = await agentsService.getAgent(req.params.id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(agent);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'AGENT_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/agents/:id - Update agent
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const updated = await agentsService.updateAgent(req.params.id, req.body, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/agents/:id - Delete agent
router.delete('/:id', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await agentsService.deleteAgent(req.params.id, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AGENT_DELETION_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/agents/:id/availability - Set availability status
router.post('/:id/availability', requirePlainObject, async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const { availability_status, status, reason } = req.body;
    const targetStatus = availability_status || status;
    const result = await agentsService.setAvailability(req.params.id, targetStatus, reason, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AVAILABILITY_UPDATE_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
