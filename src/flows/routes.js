'use strict';

/**
 * Flow Management Routes
 * Exposes Flow REST endpoints for Frontend and Main Engine Proxying.
 */

const express = require('express');
const router = express.Router();
const flowService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { validateIntParam, requirePlainObject, pickAllowed } = require('../utils/validation');

const ALLOWED_FLOW_FIELDS = [
  'name', 'description', 'confirm_key', 'confirmKey', 'cancel_key', 'cancelKey',
  'transfer_key', 'transferKey', 'dtmf_map', 'key_mapping', 'dtmf_actions',
  'menus', 'nodes', 'edges', 'version', 'status', 'start_node_id', 'language', 'voice'
];
const ALLOWED_NODE_FIELDS = ['node_key', 'node_type', 'name', 'config', 'position_x', 'position_y', 'is_start'];
const ALLOWED_EDGE_FIELDS = ['source_node_id', 'target_node_id', 'condition_type', 'condition_value', 'priority', 'label'];

// Enforce JWT Authentication and active business context across all flow management endpoints
router.use(authenticate, requireBusinessContext);
router.param('id', validateIntParam('id', 'Flow ID'));
router.param('oldId', validateIntParam('oldId', 'Old Flow ID'));
router.param('nodeId', validateIntParam('nodeId', 'Flow Node ID'));
router.param('edgeId', validateIntParam('edgeId', 'Flow Edge ID'));

// GET /api/v1/flows - List all flows
router.get('/', async (req, res) => {
  try {
    const flows = await flowService.listFlows(req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(flows);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOWS_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/flows/create-and-publish - Atomically create, validate, and publish flow graph
router.post('/create-and-publish', requirePlainObject, async (req, res) => {
  try {
    const result = await flowService.createAndPublishFlow(
      req.body,
      req.externalBusinessId || req.businessId,
      req.token,
      req.businessId
    );
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 422).json({
      success: false,
      error: 'FLOW_CREATE_AND_PUBLISH_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/flows/:id - Get flow details
router.get('/:id', async (req, res) => {
  try {
    const flow = await flowService.getFlow(req.params.id, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(flow);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'FLOW_NOT_FOUND',
      message: err.message
    });
  }
});

// POST /api/v1/flows - Create new flow in Main Engine
router.post('/', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_FLOW_FIELDS);
    const result = await flowService.createFlow({
      ...cleanPayload,
      business_id: req.externalBusinessId || req.businessId
    }, req.token);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_CREATION_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/flows/:id - Update flow in Main Engine
router.put('/:id', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_FLOW_FIELDS);
    const result = await flowService.updateFlow(req.params.id, cleanPayload, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/flows/:id - Delete flow in Main Engine
router.delete('/:id', async (req, res) => {
  try {
    const result = await flowService.deleteFlow(req.params.id, req.externalBusinessId || req.businessId, req.token, req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_DELETE_FAILED',
      message: err.message
    });
  }
});

// -----------------------------------------------------------------------------
// Flow Graph: Nodes Endpoints
// -----------------------------------------------------------------------------

// GET /api/v1/flows/:id/nodes - List nodes for a flow
router.get('/:id/nodes', async (req, res) => {
  try {
    const nodes = await flowService.getFlowNodes(req.params.id, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(nodes);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_NODES_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/flows/:id/nodes - Add node to a flow
router.post('/:id/nodes', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_NODE_FIELDS);
    const node = await flowService.createFlowNode(req.params.id, cleanPayload, req.externalBusinessId || req.businessId, req.token);
    return res.status(201).json(node);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'FLOW_NODE_CREATE_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/flows/nodes/:nodeId - Get individual node details
router.get('/nodes/:nodeId', async (req, res) => {
  try {
    const node = await flowService.getFlowNode(req.params.nodeId, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(node);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'FLOW_NODE_NOT_FOUND',
      message: err.message
    });
  }
});

// PUT /api/v1/flows/nodes/:nodeId - Update individual node
router.put('/nodes/:nodeId', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_NODE_FIELDS);
    const updated = await flowService.updateFlowNode(req.params.nodeId, cleanPayload, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'FLOW_NODE_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/flows/nodes/:nodeId - Delete node
router.delete('/nodes/:nodeId', async (req, res) => {
  try {
    const result = await flowService.deleteFlowNode(req.params.nodeId, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_NODE_DELETE_FAILED',
      message: err.message
    });
  }
});

// -----------------------------------------------------------------------------
// Flow Graph: Edges Endpoints
// -----------------------------------------------------------------------------

// GET /api/v1/flows/:id/edges - List edges for a flow
router.get('/:id/edges', async (req, res) => {
  try {
    const edges = await flowService.getFlowEdges(req.params.id, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(edges);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_EDGES_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/flows/:id/edges - Add edge to a flow
router.post('/:id/edges', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_EDGE_FIELDS);
    const edge = await flowService.createFlowEdge(req.params.id, cleanPayload, req.externalBusinessId || req.businessId, req.token);
    return res.status(201).json(edge);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'FLOW_EDGE_CREATE_FAILED',
      message: err.message
    });
  }
});

// PUT /api/v1/flows/edges/:edgeId - Update individual edge
router.put('/edges/:edgeId', requirePlainObject, async (req, res) => {
  try {
    const cleanPayload = pickAllowed(req.body, ALLOWED_EDGE_FIELDS);
    const updated = await flowService.updateFlowEdge(req.params.edgeId, cleanPayload, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(updated);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'FLOW_EDGE_UPDATE_FAILED',
      message: err.message
    });
  }
});

// DELETE /api/v1/flows/edges/:edgeId - Delete edge
router.delete('/edges/:edgeId', async (req, res) => {
  try {
    const result = await flowService.deleteFlowEdge(req.params.edgeId, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOW_EDGE_DELETE_FAILED',
      message: err.message
    });
  }
});

// -----------------------------------------------------------------------------
// Flow Graph: Validate & Publish Endpoints
// -----------------------------------------------------------------------------

// POST /api/v1/flows/:id/validate - Validate flow topology
router.post('/:id/validate', async (req, res) => {
  try {
    const validation = await flowService.validateFlow(req.params.id, req.externalBusinessId || req.businessId, req.token);
    return res.status(200).json(validation);
  } catch (err) {
    return res.status(err.status || 422).json({
      success: false,
      error: 'FLOW_VALIDATION_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/flows/:id/publish - Publish flow
router.post('/:id/publish', async (req, res) => {
  try {
    const payload = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? pickAllowed(req.body, ALLOWED_FLOW_FIELDS) : undefined;
    const published = await flowService.publishFlow(req.params.id, req.externalBusinessId || req.businessId, req.token, payload);
    return res.status(200).json(published);
  } catch (err) {
    return res.status(err.status || 422).json({
      success: false,
      error: 'FLOW_PUBLISH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/flows/:id/replace/:oldId - Replace an old published flow after publishing a new version
router.post('/:id/replace/:oldId', async (req, res) => {
  try {
    const result = await flowService.replacePublishedFlow(
      req.params.id,
      req.params.oldId,
      req.externalBusinessId || req.businessId,
      req.token,
      req.businessId
    );
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'FLOW_REPLACE_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
