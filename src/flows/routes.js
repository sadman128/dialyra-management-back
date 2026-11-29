'use strict';

/**
 * Flow Management Routes
 * Exposes Flow REST endpoints for Frontend and Main Engine Proxying.
 */

const express = require('express');
const router = express.Router();
const flowService = require('./service');
const { authenticate } = require('../auth/middleware');
const { validateIntParam } = require('../utils/validation');

// Enforce JWT Authentication across all flow management endpoints
router.use(authenticate);
router.param('id', validateIntParam('id', 'Flow ID'));
router.param('nodeId', validateIntParam('nodeId', 'Flow Node ID'));
router.param('edgeId', validateIntParam('edgeId', 'Flow Edge ID'));

// GET /api/v1/flows - List all flows
router.get('/', async (req, res) => {
  try {
    const businessId = req.businessId;
    const flows = await flowService.listFlows(businessId);
    return res.status(200).json(flows);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'FLOWS_FETCH_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/flows/:id - Get flow details
router.get('/:id', async (req, res) => {
  try {
    const flow = await flowService.getFlow(req.params.id);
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
router.post('/', async (req, res) => {
  try {
    const result = await flowService.createFlow(req.body);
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
router.put('/:id', async (req, res) => {
  try {
    const result = await flowService.updateFlow(req.params.id, req.body);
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
    const result = await flowService.deleteFlow(req.params.id, req.businessId);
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
    const nodes = await flowService.getFlowNodes(req.params.id);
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
router.post('/:id/nodes', async (req, res) => {
  try {
    const node = await flowService.createFlowNode(req.params.id, req.body);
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
    const node = await flowService.getFlowNode(req.params.nodeId);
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
router.put('/nodes/:nodeId', async (req, res) => {
  try {
    const updated = await flowService.updateFlowNode(req.params.nodeId, req.body);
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
    const result = await flowService.deleteFlowNode(req.params.nodeId);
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
    const edges = await flowService.getFlowEdges(req.params.id);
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
router.post('/:id/edges', async (req, res) => {
  try {
    const edge = await flowService.createFlowEdge(req.params.id, req.body);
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
router.put('/edges/:edgeId', async (req, res) => {
  try {
    const updated = await flowService.updateFlowEdge(req.params.edgeId, req.body);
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
    const result = await flowService.deleteFlowEdge(req.params.edgeId);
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
    const validation = await flowService.validateFlow(req.params.id);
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
    const published = await flowService.publishFlow(req.params.id);
    return res.status(200).json(published);
  } catch (err) {
    return res.status(err.status || 422).json({
      success: false,
      error: 'FLOW_PUBLISH_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
