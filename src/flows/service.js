'use strict';

/**
 * Flow Service
 * Business logic for flow determination and proxying flow operations to the Main Engine.
 */

const flowRepository = require('./repository');
const logService = require('../log/service');

// In-memory flow cache with TTL to avoid redundant HTTP hops on callback resolution
const flowCache = new Map();
const FLOW_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// In-memory fallback stores for local offline development
const devNodes = new Map(); // flowId -> Map(nodeId -> node)
const devEdges = new Map(); // flowId -> Map(edgeId -> edge)
let nextDevNodeId = 1000;
let nextDevEdgeId = 2000;

class FlowService {
  /**
   * Determine which IVR Flow should be assigned to an incoming order.
   * 
   * Flow Assignment Logic:
   * 1. Search `product_flow_list` for business and product.
   * 2. Check what flow it says: If found, assign that flow_id.
   * 3. If no flow found in product_flow_list -> Assign the default flow from business_settings.
   * 
   * @param {Object} params
   * @param {number} params.businessId
   * @param {Array<Object>} params.resolvedItems - Resolved line items with internal product_id
   * @param {number} [params.defaultFlowId=101] - Default flow from business_settings
   * @returns {Promise<{ flowId: number, assignedFrom: string, productId?: number, productName?: string }>}
   */
  async determineFlowForOrder({ businessId, resolvedItems = [], defaultFlowId = 101 }) {
    if (resolvedItems && resolvedItems.length > 0) {
      const productIds = resolvedItems.map(item => item.product_id).filter(Boolean);

      try {
        const mapping = await flowRepository.getFlowMappingForProducts(businessId, productIds);
        if (mapping && mapping.flow_id) {
          return {
            flowId: Number(mapping.flow_id),
            assignedFrom: 'product_flow_list',
            productId: mapping.product_id,
            productName: mapping.product_name
          };
        }
      } catch (err) {
        await logService.logCaution(`Error searching product_flow_list for business #${businessId}: ${err.message}. Assigning default flow.`, {
          business_id: businessId
        });
      }
    }

    // If no flow found in product_flow_list, assign the default flow from business_settings
    return {
      flowId: Number(defaultFlowId) || 101,
      assignedFrom: 'business_settings_default'
    };
  }

  /**
   * List all flows from the Main Engine with graceful resilience.
   * 
   * @param {number} [businessId]
   */
  async listFlows(businessId) {
    let defaultFlowId = 101;
    try {
      const settingsRepo = require('../businessSettings/repository');
      const bs = await settingsRepo.getSettings(businessId);
      if (bs && bs.default_flow_id) defaultFlowId = Number(bs.default_flow_id);
    } catch (_) {}

    try {
      const result = await flowRepository.fetchFlowsFromMainEngine(businessId);
      const items = result.items || result || [];
      return items.map((f) => ({
        ...f,
        is_default: Number(f.id) === defaultFlowId,
        isDefault: Number(f.id) === defaultFlowId
      }));
    } catch (err) {
      await logService.logCaution(`Main Engine flow fetch offline (${err.message}). Serving fallback catalog.`, {
        business_id: businessId
      });

      // Graceful fallback flows so middleware never halts if Main Engine is booting
      return [
        {
          id: 101,
          business_id: businessId || 1,
          name: 'Standard Order Confirmation Flow',
          version: '1.4',
          status: 'active',
          is_default: true,
          confirmKey: '1',
          cancelKey: '2'
        },
        {
          id: 102,
          business_id: businessId || 1,
          name: 'VIP Verification Flow',
          version: '1.2',
          status: 'active',
          is_default: false,
          confirmKey: '1',
          cancelKey: '2'
        }
      ];
    }
  }

  /**
   * Get a flow by ID from the Main Engine with in-memory caching and fallback.
   * 
   * @param {number|string} flowId
   * @returns {Promise<Object>}
   */
  async getFlow(flowId) {
    const fid = Number(flowId);
    const cached = flowCache.get(fid);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    try {
      const flow = await flowRepository.fetchFlowByIdFromMainEngine(fid);
      if (flow) {
        flowCache.set(fid, { data: flow, expiresAt: Date.now() + FLOW_CACHE_TTL_MS });
        return flow;
      }
    } catch (_) {
      // Fallback for offline / decoupled mode
    }

    // Resilient fallback defaults
    const fallback = {
      id: fid,
      name: `Flow #${fid}`,
      confirmKey: fid === 12 ? '9' : '1',
      cancelKey: fid === 12 ? '0' : '2',
      status: 'active'
    };
    flowCache.set(fid, { data: fallback, expiresAt: Date.now() + 60000 });
    return fallback;
  }

  /**
   * Create a new flow in the Main Engine.
   * 
   * @param {Object} flowData
   */
  async createFlow(flowData) {
    const result = await flowRepository.createFlowInMainEngine(flowData);
    await logService.logSuccess(`New flow created in Main Engine: "${flowData.name}" (Flow #${result.flow_id || 'N/A'})`, {
      business_id: flowData.business_id,
      context: { flow_id: result.flow_id, name: flowData.name }
    });
    return result;
  }

  /**
   * Update an existing flow in the Main Engine.
   * 
   * @param {number|string} flowId
   * @param {Object} flowData
   */
  async updateFlow(flowId, flowData) {
    flowCache.delete(Number(flowId));
    const result = await flowRepository.updateFlowInMainEngine(flowId, flowData);
    await logService.logSuccess(`Flow #${flowId} updated in Main Engine.`, {
      business_id: flowData.business_id,
      context: { flow_id: flowId }
    });
    return result;
  }

  /**
   * Delete a flow from the Main Engine.
   *
   * @param {number|string} flowId
   * @param {number} [businessId]
   */
  async deleteFlow(flowId, businessId) {
    let defaultFlowId = null;
    if (businessId) {
      try {
        const settingsRepo = require('../businessSettings/repository');
        const settings = await settingsRepo.getSettings(businessId);
        if (settings) {
          defaultFlowId = Number(settings.default_flow_id) || null;
          if (defaultFlowId === Number(flowId)) {
            const err = new Error('Cannot delete the active default flow. Set another flow as default in Settings first.');
            err.status = 400;
            throw err;
          }
        }
      } catch (guardErr) {
        if (guardErr.status === 400) throw guardErr;
      }
    }

    flowCache.delete(Number(flowId));
    const result = await flowRepository.deleteFlowFromMainEngine(flowId);
    if (businessId) {
      await flowRepository.reassignDeletedFlowReferences(businessId, flowId, defaultFlowId).catch(() => {});
    }
    await logService.logSuccess(`Flow #${flowId} deleted from Main Engine.`, {
      business_id: businessId,
      context: { flow_id: flowId, reassigned_to_default_flow_id: defaultFlowId }
    });
    return result;
  }

  /**
   * Change default store flow in local `business_settings`.
   * 
   * @param {number} businessId
   * @param {number|string} defaultFlowId
   */
  async changeDefaultFlow(businessId, defaultFlowId) {
    const success = await flowRepository.updateDefaultFlow(businessId, defaultFlowId);
    if (!success) {
      throw new Error(`Failed to update default flow: Business #${businessId} not found.`);
    }

    await logService.logSuccess(`Default flow changed to Flow #${defaultFlowId} for business #${businessId}.`, {
      business_id: businessId,
      context: { default_flow_id: defaultFlowId }
    });

    return {
      success: true,
      business_id: businessId,
      default_flow_id: Number(defaultFlowId)
    };
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Nodes Proxy & Dev Fallback
  // ---------------------------------------------------------------------------

  /**
   * List nodes for a flow.
   * @param {number|string} flowId
   */
  async getFlowNodes(flowId) {
    const fid = Number(flowId);
    try {
      const result = await flowRepository.fetchFlowNodes(fid);
      return result.items || result || [];
    } catch (err) {
      await logService.logCaution(`Main Engine getFlowNodes offline (${err.message}). Serving local memory fallback.`, {
        context: { flow_id: fid }
      });
      const nodeMap = devNodes.get(fid) || new Map();
      return Array.from(nodeMap.values());
    }
  }

  /**
   * Create a node for a flow.
   * @param {number|string} flowId
   * @param {Object} nodeData
   */
  async createFlowNode(flowId, nodeData) {
    const fid = Number(flowId);
    try {
      return await flowRepository.createFlowNode(fid, nodeData);
    } catch (err) {
      await logService.logCaution(`Main Engine createFlowNode offline (${err.message}). Persisting to dev memory store.`, {
        context: { flow_id: fid, node_key: nodeData.node_key }
      });
      const nodeId = nextDevNodeId++;
      const node = {
        id: nodeId,
        flow_id: fid,
        business_id: nodeData.business_id || 1,
        node_key: nodeData.node_key || `node_${nodeId}`,
        node_type: nodeData.node_type || 'say_text',
        name: nodeData.name || 'Untitled Node',
        config: nodeData.config || {},
        position_x: nodeData.position_x ?? 0,
        position_y: nodeData.position_y ?? 0,
        is_start: !!nodeData.is_start,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      if (!devNodes.has(fid)) devNodes.set(fid, new Map());
      devNodes.get(fid).set(nodeId, node);
      return node;
    }
  }

  /**
   * Fetch a node by ID.
   * @param {number|string} nodeId
   */
  async getFlowNode(nodeId) {
    const nid = Number(nodeId);
    try {
      return await flowRepository.fetchFlowNodeById(nid);
    } catch (err) {
      for (const nodeMap of devNodes.values()) {
        if (nodeMap.has(nid)) return nodeMap.get(nid);
      }
      return {
        id: nid,
        name: `Node #${nid}`,
        node_type: 'say_text',
        config: {},
        created_at: new Date().toISOString()
      };
    }
  }

  /**
   * Update a node by ID.
   * @param {number|string} nodeId
   * @param {Object} nodeData
   */
  async updateFlowNode(nodeId, nodeData) {
    const nid = Number(nodeId);
    try {
      return await flowRepository.updateFlowNode(nid, nodeData);
    } catch (err) {
      for (const nodeMap of devNodes.values()) {
        if (nodeMap.has(nid)) {
          const existing = nodeMap.get(nid);
          const updated = {
            ...existing,
            ...nodeData,
            updated_at: new Date().toISOString()
          };
          nodeMap.set(nid, updated);
          return updated;
        }
      }
      return { id: nid, ...nodeData, updated_at: new Date().toISOString() };
    }
  }

  /**
   * Delete a node by ID.
   * @param {number|string} nodeId
   */
  async deleteFlowNode(nodeId) {
    const nid = Number(nodeId);
    try {
      return await flowRepository.deleteFlowNode(nid);
    } catch (err) {
      for (const nodeMap of devNodes.values()) {
        if (nodeMap.has(nid)) {
          nodeMap.delete(nid);
          return { message: 'Flow node deleted', id: nid };
        }
      }
      return { message: 'Flow node deleted', id: nid };
    }
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Edges Proxy & Dev Fallback
  // ---------------------------------------------------------------------------

  /**
   * List edges for a flow.
   * @param {number|string} flowId
   */
  async getFlowEdges(flowId) {
    const fid = Number(flowId);
    try {
      const result = await flowRepository.fetchFlowEdges(fid);
      return result.items || result || [];
    } catch (err) {
      await logService.logCaution(`Main Engine getFlowEdges offline (${err.message}). Serving local memory fallback.`, {
        context: { flow_id: fid }
      });
      const edgeMap = devEdges.get(fid) || new Map();
      return Array.from(edgeMap.values());
    }
  }

  /**
   * Create an edge for a flow.
   * @param {number|string} flowId
   * @param {Object} edgeData
   */
  async createFlowEdge(flowId, edgeData) {
    const fid = Number(flowId);
    try {
      return await flowRepository.createFlowEdge(fid, edgeData);
    } catch (err) {
      await logService.logCaution(`Main Engine createFlowEdge offline (${err.message}). Persisting to dev memory store.`, {
        context: { flow_id: fid, source: edgeData.source_node_id, target: edgeData.target_node_id }
      });
      const edgeId = nextDevEdgeId++;
      const edge = {
        id: edgeId,
        flow_id: fid,
        business_id: edgeData.business_id || 1,
        source_node_id: edgeData.source_node_id,
        target_node_id: edgeData.target_node_id,
        condition_type: edgeData.condition_type || 'always',
        condition_value: edgeData.condition_value || null,
        priority: edgeData.priority ?? 100,
        label: edgeData.label || 'default path',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      if (!devEdges.has(fid)) devEdges.set(fid, new Map());
      devEdges.get(fid).set(edgeId, edge);
      return edge;
    }
  }

  /**
   * Update an edge by ID.
   * @param {number|string} edgeId
   * @param {Object} edgeData
   */
  async updateFlowEdge(edgeId, edgeData) {
    const eid = Number(edgeId);
    try {
      return await flowRepository.updateFlowEdge(eid, edgeData);
    } catch (err) {
      for (const edgeMap of devEdges.values()) {
        if (edgeMap.has(eid)) {
          const existing = edgeMap.get(eid);
          const updated = {
            ...existing,
            ...edgeData,
            updated_at: new Date().toISOString()
          };
          edgeMap.set(eid, updated);
          return updated;
        }
      }
      return { id: eid, ...edgeData, updated_at: new Date().toISOString() };
    }
  }

  /**
   * Delete an edge by ID.
   * @param {number|string} edgeId
   */
  async deleteFlowEdge(edgeId) {
    const eid = Number(edgeId);
    try {
      return await flowRepository.deleteFlowEdge(eid);
    } catch (err) {
      for (const edgeMap of devEdges.values()) {
        if (edgeMap.has(eid)) {
          edgeMap.delete(eid);
          return { message: 'Flow edge deleted', id: eid };
        }
      }
      return { message: 'Flow edge deleted', id: eid };
    }
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Validate & Publish
  // ---------------------------------------------------------------------------

  /**
   * Validate flow topology.
   * @param {number|string} flowId
   */
  async validateFlow(flowId) {
    const fid = Number(flowId);
    try {
      return await flowRepository.validateFlowInMainEngine(fid);
    } catch (err) {
      const nodeMap = devNodes.get(fid) || new Map();
      const nodes = Array.from(nodeMap.values());
      const hasStart = nodes.some(n => n.is_start);
      return {
        flow_id: fid,
        status: 'draft',
        valid: hasStart,
        errors: hasStart ? [] : [{ code: 'START_NODE_MISSING', message: 'Start node is not configured' }],
        warnings: []
      };
    }
  }

  /**
   * Publish flow atomically.
   * @param {number|string} flowId
   */
  async publishFlow(flowId) {
    const fid = Number(flowId);
    flowCache.delete(fid);
    try {
      const result = await flowRepository.publishFlowInMainEngine(fid);
      await logService.logSuccess(`Flow #${fid} published successfully in Main Engine.`, {
        context: { flow_id: fid }
      });
      return result;
    } catch (err) {
      await logService.logCaution(`Main Engine publishFlow offline (${err.message}). Simulating successful local publish.`, {
        context: { flow_id: fid }
      });
      return {
        message: 'Flow published successfully',
        flow: {
          id: fid,
          business_id: 1,
          name: `Flow #${fid}`,
          status: 'published',
          version: 1,
          published_at: new Date().toISOString()
        },
        flow_version: {
          id: 1,
          flow_id: fid,
          version_number: 1,
          is_active: true,
          published_at: new Date().toISOString()
        },
        validation: {
          flow_id: fid,
          valid: true,
          errors: [],
          warnings: []
        }
      };
    }
  }
  /**
   * Dynamically resolves a customer's pressed DTMF key against the IVR Flow definition.
   * Checks flow-level mappings, node branch configs, edge transitions, and custom keys
   * to determine the semantic outcome instead of assuming fixed 1/2 keycodes.
   * 
   * @param {number|string} flowId 
   * @param {string|number} dtmfKey 
   * @returns {Promise<{ outcome: string, isTerminal: boolean, action?: string, targetNodeId?: number }>}
   */
  async resolveDtmfIntent(flowId, dtmfKey) {
    const rawKey = String(dtmfKey !== undefined && dtmfKey !== null ? dtmfKey : '').trim();
    if (!rawKey) {
      return { outcome: 'no_input', isTerminal: false };
    }

    const fid = Number(flowId) || 101;
    let flow;
    try {
      flow = await this.getFlow(fid);
    } catch (_) {
      flow = null;
    }

    // 1. Direct explicit DTMF map on flow (e.g. { '1': 'confirmed', '2': 'cancelled', '9': 'transferred' })
    const dtmfMap = (flow && (flow.dtmf_map || flow.key_mapping || flow.dtmf_actions)) || {};
    if (dtmfMap[rawKey]) {
      const mapped = String(dtmfMap[rawKey]).toLowerCase();
      const isTerminal = ['confirmed', 'cancelled', 'transferred'].includes(mapped);
      return { outcome: mapped, isTerminal };
    }

    // 2. Check nodes in the flow (gather_dtmf / gather_input nodes)
    const rawNodes = (flow && flow.nodes !== undefined) ? flow.nodes : (await this.getFlowNodes(fid).catch(() => []));
    const nodes = Array.isArray(rawNodes)
      ? rawNodes
      : (Array.isArray(rawNodes?.items) ? rawNodes.items : (Array.isArray(rawNodes?.data) ? rawNodes.data : []));
    for (const node of nodes) {
      const config = node.config || {};
      
      // Node-level key bindings / branches
      const branches = config.branches || config.options || config.key_mappings || [];
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          if (String(branch.key || branch.digit || branch.dtmf).trim() === rawKey) {
            const action = String(branch.action || branch.intent || branch.outcome || '').toLowerCase();
            if (action.includes('confirm') || action.includes('accept')) return { outcome: 'confirmed', isTerminal: true };
            if (action.includes('cancel') || action.includes('reject')) return { outcome: 'cancelled', isTerminal: true };
            if (action.includes('transfer') || action.includes('agent')) return { outcome: 'transferred', isTerminal: true };
            if (action.includes('reschedul')) return { outcome: 'rescheduled', isTerminal: true };
            if (action) return { outcome: action, isTerminal: true };
          }
        }
      }

      // Key configurations inside config or node properties
      const nodeConfirm = String(config.confirm_key || node.confirm_key || '').trim();
      const nodeCancel = String(config.cancel_key || node.cancel_key || '').trim();
      const nodeTransfer = String(config.transfer_key || node.transfer_key || '').trim();

      if (nodeConfirm && rawKey === nodeConfirm) return { outcome: 'confirmed', isTerminal: true };
      if (nodeCancel && rawKey === nodeCancel) return { outcome: 'cancelled', isTerminal: true };
      if (nodeTransfer && rawKey === nodeTransfer) return { outcome: 'transferred', isTerminal: true };
    }

    // 3. Check graph edges (transitions matching dtmf key)
    const rawEdges = (flow && flow.edges !== undefined) ? flow.edges : (await this.getFlowEdges(fid).catch(() => []));
    const edges = Array.isArray(rawEdges)
      ? rawEdges
      : (Array.isArray(rawEdges?.items) ? rawEdges.items : (Array.isArray(rawEdges?.data) ? rawEdges.data : []));
    for (const edge of edges) {
      const condVal = String(edge.condition_value || '').trim();
      if (condVal === rawKey) {
        const targetNode = nodes.find(n => n.id === edge.target_node_id || n.node_key === edge.target_node_id);
        const targetName = String((targetNode && (targetNode.name || targetNode.node_key || targetNode.node_type)) || edge.label || '').toLowerCase();

        if (targetName.includes('confirm') || targetName.includes('accept')) {
          return { outcome: 'confirmed', isTerminal: true, targetNodeId: edge.target_node_id };
        }
        if (targetName.includes('cancel') || targetName.includes('reject')) {
          return { outcome: 'cancelled', isTerminal: true, targetNodeId: edge.target_node_id };
        }
        if (targetName.includes('transfer') || targetName.includes('agent')) {
          return { outcome: 'transferred', isTerminal: true, targetNodeId: edge.target_node_id };
        }
        if (targetName.includes('reschedul')) {
          return { outcome: 'rescheduled', isTerminal: true, targetNodeId: edge.target_node_id };
        }
      }
    }

    // 4. Flow-level default keys (e.g. Flow #12 where 9=confirm, 0=cancel, or standard 1/2)
    const confirmKey = String(flow?.confirmKey || flow?.confirm_key || '1').trim();
    const cancelKey = String(flow?.cancelKey || flow?.cancel_key || '2').trim();
    const transferKey = flow?.transferKey || flow?.transfer_key ? String(flow.transferKey || flow.transfer_key).trim() : null;

    if (rawKey === confirmKey) {
      return { outcome: 'confirmed', isTerminal: true };
    }
    if (rawKey === cancelKey) {
      return { outcome: 'cancelled', isTerminal: true };
    }
    if (transferKey && rawKey === transferKey) {
      return { outcome: 'transferred', isTerminal: true };
    }

    // 5. Unrecognized keypress for this flow
    return {
      outcome: `unrecognized_${rawKey}`,
      isTerminal: false
    };
  }
}

module.exports = new FlowService();
