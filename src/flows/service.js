'use strict';

/**
 * Flow Service
 * Business logic for flow determination and proxying flow operations to the Main Engine.
 */

const flowRepository = require('./repository');
const logService = require('../log/service');
const { envInt } = require('../config/env');

// In-memory flow cache with TTL to avoid redundant HTTP hops on callback resolution
const flowCache = new Map();
const FLOW_CACHE_TTL_MS = envInt('FLOW_CACHE_TTL_MS', 5 * 60 * 1000, { min: 1000 }); // 5 minutes
const FLOW_FALLBACK_CACHE_TTL_MS = envInt('FLOW_FALLBACK_CACHE_TTL_MS', 60 * 1000, { min: 1000 }); // 1 minute

// In-memory fallback stores for local offline development
const devNodes = new Map(); // flowId -> Map(nodeId -> node)
const devEdges = new Map(); // flowId -> Map(edgeId -> edge)
let nextDevNodeId = 1000;
let nextDevEdgeId = 2000;

class FlowService {
  _allowOfflineFallback() {
    return process.env.NODE_ENV !== 'production';
  }

  _clearFlowCache(flowId) {
    const prefix = `${Number(flowId)}:`;
    for (const key of flowCache.keys()) {
      if (String(key).startsWith(prefix)) flowCache.delete(key);
    }
  }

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
  async listFlows(businessId, token = null) {
    let defaultFlowId = 101;
    try {
      const settingsRepo = require('../businessSettings/repository');
      const bs = await settingsRepo.getSettings(businessId);
      if (bs && bs.default_flow_id) defaultFlowId = Number(bs.default_flow_id);
    } catch (_) {}

    try {
      const result = await flowRepository.fetchFlowsFromMainEngine(businessId, token);
      const items = result.items || result || [];
      return items.map((f) => ({
        ...f,
        is_default: Number(f.id) === defaultFlowId,
        isDefault: Number(f.id) === defaultFlowId
      }));
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine flow fetch offline (${err.message}). Serving fallback catalog.`, {
        business_id: businessId
      });

      return [
        {
          id: 101,
          business_id: businessId ?? null,
          name: 'Standard Order Confirmation Flow',
          version: '1.4',
          status: 'active',
          is_default: true,
          confirmKey: '1',
          cancelKey: '2'
        },
        {
          id: 102,
          business_id: businessId ?? null,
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
  async getFlow(flowId, businessId = null, token = null) {
    const fid = Number(flowId);
    const cacheKey = `${fid}:${businessId ?? 'global'}`;
    const cached = flowCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      if (businessId && cached.data?.business_id != null && Number(cached.data.business_id) !== Number(businessId)) {
        const err = new Error(`Flow #${fid} not found.`);
        err.status = 404;
        throw err;
      }
      return cached.data;
    }

    try {
      const rawFlow = await flowRepository.fetchFlowByIdFromMainEngine(fid, token);
      const flow = rawFlow?.flow || rawFlow;
      if (flow) {
        if (businessId && flow.business_id != null && Number(flow.business_id) !== Number(businessId)) {
          const err = new Error(`Flow #${fid} not found.`);
          err.status = 404;
          throw err;
        }
        flowCache.set(cacheKey, { data: flow, expiresAt: Date.now() + FLOW_CACHE_TTL_MS });
        return flow;
      }
    } catch (err) {
      if (err.status === 404 && businessId) {
        const listed = await this.listFlows(businessId, token).catch(() => ({ items: [] }));
        const matched = (listed?.items || []).find((f) => Number(f.id) === fid);
        if (matched) {
          flowCache.set(cacheKey, { data: matched, expiresAt: Date.now() + FLOW_CACHE_TTL_MS });
          return matched;
        }
      }
      if (err.status || !this._allowOfflineFallback()) throw err;
      // Non-production offline fallback only for connection failures
    }

    // Resilient non-production offline fallback defaults
    const fallback = {
      id: fid,
      business_id: businessId ?? null,
      name: `Flow #${fid}`,
      confirmKey: fid === 12 ? '9' : '1',
      cancelKey: fid === 12 ? '0' : '2',
      status: 'active'
    };
    flowCache.set(cacheKey, { data: fallback, expiresAt: Date.now() + FLOW_FALLBACK_CACHE_TTL_MS });
    return fallback;
  }

  /**
   * Create a new flow in the Main Engine.
   * 
   * @param {Object} flowData
   */
  async createFlow(flowData, token = null) {
    const result = await flowRepository.createFlowInMainEngine(flowData, token);
    const createdId = result?.flow_id || result?.id;
    await logService.logSuccess(`New flow created in Main Engine: "${flowData.name}" (Flow #${createdId || 'N/A'})`, {
      business_id: flowData.business_id,
      context: { flow_id: createdId, name: flowData.name }
    });
    return result;
  }

  /**
   * Update an existing flow in the Main Engine.
   * 
   * @param {number|string} flowId
   * @param {Object} flowData
   */
  async updateFlow(flowId, flowData, businessId = null, token = null) {
    if (businessId) {
      await this.getFlow(flowId, businessId, token);
    }
    this._clearFlowCache(flowId);
    const result = await flowRepository.updateFlowInMainEngine(flowId, flowData, token);
    await logService.logSuccess(`Flow #${flowId} updated in Main Engine.`, {
      business_id: businessId || flowData.business_id,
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
  async deleteFlow(flowId, businessId, token = null, localBusinessId = businessId) {
    let defaultFlowId = null;
    if (businessId) {
      await this.getFlow(flowId, businessId, token);
      try {
        const settingsRepo = require('../businessSettings/repository');
        const settings = await settingsRepo.getSettings(localBusinessId);
        if (settings) {
          defaultFlowId = Number(settings.default_flow_id) || null;
          if (defaultFlowId === Number(flowId)) {
            const err = new Error('Cannot delete the active default flow. Set another flow as default in Settings first.');
            err.status = 400;
            throw err;
          }
        }
      } catch (guardErr) {
        if (guardErr.status) throw guardErr;
        await logService.logCaution(`Could not fetch business settings for flow delete guard: ${guardErr.message}`, { business_id: localBusinessId });
      }
    }

    this._clearFlowCache(flowId);
    const result = await flowRepository.deleteFlowFromMainEngine(flowId, token);
    if (localBusinessId) {
      if (defaultFlowId !== null) {
        await flowRepository.reassignDeletedFlowReferences(localBusinessId, flowId, defaultFlowId).catch((err) => {
          logService.logCaution(`Failed to reassign product references after deleting flow #${flowId}: ${err.message}`, { business_id: localBusinessId, context: { flow_id: flowId } });
        });
      } else {
        await logService.logCaution(`No default flow found for business #${localBusinessId} — skipping product reference reassignment after deleting flow #${flowId}. Products may reference a deleted flow.`, { business_id: localBusinessId, context: { flow_id: flowId } });
      }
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

  /**
   * Replace an old published flow with a newly published flow:
   * migrates default_flow_id, product assignments, pending orders, and queued calls,
   * then archives/deletes the old flow in Main Engine.
   */
  async replacePublishedFlow(newFlowId, oldFlowId, businessId, token = null, localBusinessId = businessId) {
    const newId = Number(newFlowId);
    const oldId = Number(oldFlowId);
    if (!newId || !oldId || newId === oldId) {
      return { success: true, replaced: false };
    }

    if (businessId) {
      await this.getFlow(newId, businessId, token);
      await this.getFlow(oldId, businessId, token);
    }

    if (localBusinessId) {
      await flowRepository.migrateFlowReferences(localBusinessId, oldId, newId);
    }

    this._clearFlowCache(oldId);
    this._clearFlowCache(newId);
    await flowRepository.deleteFlowFromMainEngine(oldId, token);

    await logService.logSuccess(
      `Published Flow #${newId} replaced previous Flow #${oldId} (migrated default/product references).`,
      {
        business_id: businessId,
        context: { new_flow_id: newId, old_flow_id: oldId }
      }
    );

    return {
      success: true,
      replaced: true,
      new_flow_id: newId,
      old_flow_id: oldId
    };
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Nodes Proxy & Dev Fallback
  // ---------------------------------------------------------------------------

  /**
   * List nodes for a flow.
   * @param {number|string} flowId
   */
  async getFlowNodes(flowId, businessId = null, token = null) {
    const fid = Number(flowId);
    if (businessId) await this.getFlow(fid, businessId, token);
    try {
      const result = await flowRepository.fetchFlowNodes(fid, token);
      return result.items || result || [];
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine getFlowNodes offline (${err.message}). Serving local memory fallback.`, {
        business_id: businessId,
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
  async createFlowNode(flowId, nodeData, businessId = null, token = null) {
    const fid = Number(flowId);
    if (businessId) await this.getFlow(fid, businessId, token);
    try {
      return await flowRepository.createFlowNode(fid, { ...(nodeData || {}), ...(businessId ? { business_id: businessId } : {}) }, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine createFlowNode offline (${err.message}). Persisting to dev memory store.`, {
        business_id: businessId,
        context: { flow_id: fid, node_key: nodeData.node_key }
      });
      const nodeId = nextDevNodeId++;
      const node = {
        id: nodeId,
        flow_id: fid,
        business_id: businessId ?? null,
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
  async getFlowNode(nodeId, businessId = null, token = null) {
    const nid = Number(nodeId);
    try {
      const node = await flowRepository.fetchFlowNodeById(nid, token);
      if (businessId && node) {
        if (node.business_id != null && Number(node.business_id) !== Number(businessId)) {
          const err = new Error(`Flow node #${nid} not found.`);
          err.status = 404;
          throw err;
        }
        if (node.flow_id) {
          await this.getFlow(node.flow_id, businessId, token);
        }
      }
      return node;
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      for (const nodeMap of devNodes.values()) {
        if (nodeMap.has(nid)) {
          const found = nodeMap.get(nid);
          if (businessId && found.business_id != null && Number(found.business_id) !== Number(businessId)) {
            const notFound = new Error(`Flow node #${nid} not found.`);
            notFound.status = 404;
            throw notFound;
          }
          return found;
        }
      }
      const notFound = new Error(`Flow node #${nid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  /**
   * Update a node by ID.
   * @param {number|string} nodeId
   * @param {Object} nodeData
   */
  async updateFlowNode(nodeId, nodeData, businessId = null, token = null) {
    const nid = Number(nodeId);
    if (businessId) await this.getFlowNode(nid, businessId, token);
    try {
      return await flowRepository.updateFlowNode(nid, nodeData, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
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
      const notFound = new Error(`Flow node #${nid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  /**
   * Delete a node by ID.
   * @param {number|string} nodeId
   */
  async deleteFlowNode(nodeId, businessId = null, token = null) {
    const nid = Number(nodeId);
    if (businessId) await this.getFlowNode(nid, businessId, token);
    try {
      return await flowRepository.deleteFlowNode(nid, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      for (const nodeMap of devNodes.values()) {
        if (nodeMap.has(nid)) {
          nodeMap.delete(nid);
          return { message: 'Flow node deleted', id: nid };
        }
      }
      const notFound = new Error(`Flow node #${nid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Edges Proxy & Dev Fallback
  // ---------------------------------------------------------------------------

  /**
   * List edges for a flow.
   * @param {number|string} flowId
   */
  async getFlowEdges(flowId, businessId = null, token = null) {
    const fid = Number(flowId);
    if (businessId) await this.getFlow(fid, businessId, token);
    try {
      const result = await flowRepository.fetchFlowEdges(fid, token);
      return result.items || result || [];
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine getFlowEdges offline (${err.message}). Serving local memory fallback.`, {
        business_id: businessId,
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
  async createFlowEdge(flowId, edgeData, businessId = null, token = null) {
    const fid = Number(flowId);
    if (businessId) await this.getFlow(fid, businessId, token);
    try {
      return await flowRepository.createFlowEdge(fid, { ...(edgeData || {}), ...(businessId ? { business_id: businessId } : {}) }, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine createFlowEdge offline (${err.message}). Persisting to dev memory store.`, {
        business_id: businessId,
        context: { flow_id: fid, source: edgeData.source_node_id, target: edgeData.target_node_id }
      });
      const edgeId = nextDevEdgeId++;
      const edge = {
        id: edgeId,
        flow_id: fid,
        business_id: businessId ?? null,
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

  async getFlowEdge(edgeId, businessId = null, token = null) {
    const eid = Number(edgeId);
    try {
      const edge = await flowRepository.fetchFlowEdgeById(eid, token);
      if (businessId && edge) {
        if (edge.business_id != null && Number(edge.business_id) !== Number(businessId)) {
          const notFound = new Error(`Flow edge #${eid} not found.`);
          notFound.status = 404;
          throw notFound;
        }
        if (edge.flow_id) {
          await this.getFlow(edge.flow_id, businessId, token);
        }
      }
      return edge;
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      for (const edgeMap of devEdges.values()) {
        if (edgeMap.has(eid)) {
          const found = edgeMap.get(eid);
          if (businessId && found.business_id != null && Number(found.business_id) !== Number(businessId)) {
            const notFound = new Error(`Flow edge #${eid} not found.`);
            notFound.status = 404;
            throw notFound;
          }
          return found;
        }
      }
      const notFound = new Error(`Flow edge #${eid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  /**
   * Update an edge by ID.
   * @param {number|string} edgeId
   * @param {Object} edgeData
   */
  async updateFlowEdge(edgeId, edgeData, businessId = null, token = null) {
    const eid = Number(edgeId);
    if (businessId) {
      await this.getFlowEdge(eid, businessId, token);
    }
    try {
      return await flowRepository.updateFlowEdge(eid, edgeData, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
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
      const notFound = new Error(`Flow edge #${eid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  /**
   * Delete an edge by ID.
   * @param {number|string} edgeId
   */
  async deleteFlowEdge(edgeId, businessId = null, token = null) {
    const eid = Number(edgeId);
    if (businessId) {
      await this.getFlowEdge(eid, businessId, token);
    }
    try {
      return await flowRepository.deleteFlowEdge(eid, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      for (const edgeMap of devEdges.values()) {
        if (edgeMap.has(eid)) {
          edgeMap.delete(eid);
          return { message: 'Flow edge deleted', id: eid };
        }
      }
      const notFound = new Error(`Flow edge #${eid} not found.`);
      notFound.status = 404;
      throw notFound;
    }
  }

  // ---------------------------------------------------------------------------
  // Flow Graph: Validate & Publish
  // ---------------------------------------------------------------------------

  /**
   * Validate flow topology.
   * @param {number|string} flowId
   */
  async validateFlow(flowId, businessId = null, token = null) {
    const fid = Number(flowId);
    if (businessId) {
      await this.getFlow(fid, businessId, token);
    }
    try {
      return await flowRepository.validateFlowInMainEngine(fid, token);
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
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
  async publishFlow(flowId, businessId = null, token = null, payload = null) {
    const fid = Number(flowId);
    if (businessId) {
      await this.getFlow(fid, businessId, token);
    }
    this._clearFlowCache(fid);
    try {
      const result = await flowRepository.publishFlowInMainEngine(fid, token, payload);
      await logService.logSuccess(`Flow #${fid} published successfully in Main Engine.`, {
        business_id: businessId,
        context: { flow_id: fid }
      });
      return result;
    } catch (err) {
      if (err.status || !this._allowOfflineFallback()) throw err;
      await logService.logCaution(`Main Engine publishFlow offline (${err.message}). Simulating successful local publish.`, {
        business_id: businessId,
        context: { flow_id: fid }
      });
      return {
        message: 'Flow published successfully',
        flow: {
          id: fid,
          business_id: businessId ?? null,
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
   * Create and publish a flow graph atomically in Main Engine (WP-Dialyra parity).
   * Optionally replaces an older flow (migrating default_flow_id & product assignments and deleting the old flow).
   */
  async createAndPublishFlow(payload, businessId, token = null, localBusinessId = businessId) {
    const flowMeta = payload?.flow || {};
    const flowName = String(flowMeta.name || 'Order Confirmation Flow').trim();
    const dedupeKey = `${Number(businessId) || 0}:${flowName.toLowerCase()}`;
    if (!this._inFlightPublish) this._inFlightPublish = new Map();
    if (this._inFlightPublish.has(dedupeKey)) {
      return this._inFlightPublish.get(dedupeKey);
    }

    const work = (async () => {
    const mainPayload = {
      flow: {
        business_id: Number(businessId),
        name: flowName,
        description: String(flowMeta.description || '').trim()
      },
      start_node_key: String(payload?.start_node_key || ''),
      nodes: Array.isArray(payload?.nodes) ? payload.nodes : [],
      edges: Array.isArray(payload?.edges) ? payload.edges : []
    };

    const result = await flowRepository.createAndPublishFlowInMainEngine(mainPayload, token);
    const newFlowId = Number(result?.flow?.id ?? result?.id ?? result?.flow_id ?? 0);

    const replaceIds = [payload?.replace_flow_id, payload?.cleanup_draft_id]
      .map((v) => Number(v))
      .filter((v) => v > 0 && v !== newFlowId);
    const uniqueReplaceIds = Array.from(new Set(replaceIds));

    if (newFlowId) {
      this._clearFlowCache(newFlowId);
    }

    if (uniqueReplaceIds.length > 0) {
      for (const oldId of uniqueReplaceIds) {
        if (localBusinessId && newFlowId) {
          try {
            await flowRepository.migrateFlowReferences(localBusinessId, oldId, newFlowId);
          } catch (migErr) {
            await logService.logCaution(`Failed migrating flow references ${oldId} -> ${newFlowId}: ${migErr.message}`, {
              business_id: localBusinessId,
              context: { old_flow_id: oldId, new_flow_id: newFlowId, error: migErr.message }
            }).catch(() => {});
          }
        }
        this._clearFlowCache(oldId);
        try {
          await flowRepository.deleteFlowFromMainEngine(oldId, token);
        } catch (delErr) {
          await logService.logCaution(`Failed deleting replaced flow #${oldId} from Main Engine: ${delErr.message}`, {
            business_id: localBusinessId,
            context: { old_flow_id: oldId, new_flow_id: newFlowId, error: delErr.message }
          }).catch(() => {});
        }
      }
    }

    await logService.logSuccess(
      `Flow "${mainPayload.flow.name}" created and published atomically (Flow #${newFlowId || 'N/A'}).`,
      {
        business_id: businessId,
        context: { flow_id: newFlowId, replaced_flow_ids: uniqueReplaceIds }
      }
    );

    return result;
    })();

    this._inFlightPublish.set(dedupeKey, work);
    try {
      return await work;
    } finally {
      this._inFlightPublish.delete(dedupeKey);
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

    // 1b. Check Flow Builder `menus` definitions if present
    if (Array.isArray(flow?.menus)) {
      for (const menu of flow.menus) {
        const actions = Array.isArray(menu?.dtmfActions) ? menu.dtmfActions : [];
        for (const act of actions) {
          const actKey = String(act?.key ?? '').trim();
          if (actKey === rawKey) {
            const label = String(act?.businessAction || act?.nextStep || '').toLowerCase();
            if (label.includes('confirm') || label.includes('accept')) return { outcome: 'confirmed', isTerminal: true };
            if (label.includes('cancel') || label.includes('reject')) return { outcome: 'cancelled', isTerminal: true };
            if (label.includes('transfer') || label.includes('agent')) return { outcome: 'transferred', isTerminal: true };
            if (label.includes('reschedul')) return { outcome: 'rescheduled', isTerminal: false };
          }
        }
      }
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
          const rawBranchKey = branch.key ?? branch.digit ?? branch.dtmf ?? '';
          if (String(rawBranchKey).trim() === rawKey) {
            const action = String(branch.action || branch.intent || branch.outcome || '').toLowerCase();
            if (action.includes('confirm') || action.includes('accept')) return { outcome: 'confirmed', isTerminal: true };
            if (action.includes('cancel') || action.includes('reject')) return { outcome: 'cancelled', isTerminal: true };
            if (action.includes('transfer') || action.includes('agent')) return { outcome: 'transferred', isTerminal: true };
            if (action.includes('reschedul')) return { outcome: 'rescheduled', isTerminal: false };
            if (action) return { outcome: action, isTerminal: ['confirmed', 'cancelled', 'transferred'].includes(action) };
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
          return { outcome: 'rescheduled', isTerminal: false, targetNodeId: edge.target_node_id };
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
      outcome: 'invalid_input',
      isTerminal: false
    };
  }

  /**
   * Resolve an ordered multi-menu DTMF sequence + runtime timeline by walking the
   * actual flow graph from start_node_id.
   *
   * @param {number|string} flowId
   * @param {Array<string>} dtmfSequence
   * @param {Object} [opts]
   * @param {Object} [opts.timeline]
   * @param {string|null} [opts.token]
   * @param {number|null} [opts.businessId]
   * @returns {Promise<{ outcome: string, isTerminal: boolean, targetNodeId?: number }>}
   */
  async resolveDtmfSequence(flowId, dtmfSequence = [], opts = {}) {
    const steps = (Array.isArray(dtmfSequence) ? dtmfSequence : [dtmfSequence])
      .map((entry) => {
        if (entry && typeof entry === 'object') {
          const digit = String(entry.digit ?? entry.digits ?? entry.value ?? '').trim();
          const nodeId = entry.nodeId != null && String(entry.nodeId).trim() !== ''
            ? String(entry.nodeId).trim()
            : (entry.node_id != null && String(entry.node_id).trim() !== '' ? String(entry.node_id).trim() : null);
          return digit ? { digit, nodeId } : null;
        }
        const digit = String(entry ?? '').trim();
        return digit ? { digit, nodeId: null } : null;
      })
      .filter(Boolean);
    const seq = steps.map((s) => s.digit);
    const { timeline = null, token = null, businessId = null } = opts || {};

    const actions = Array.isArray(timeline?.actions) ? timeline.actions : [];
    const dtmfEvents = Array.isArray(timeline?.dtmf_events) ? timeline.dtmf_events : [];
    const playedNodeIds = new Set();
    for (const a of actions) {
      if (!a) continue;
      const t = String(a.event_type || a.payload?.event_type || '').toLowerCase();
      if (['node.executed', 'node.entered', 'playback_completed', 'dtmf.wait_started'].includes(t) && a.node_id != null) {
        playedNodeIds.add(String(a.node_id));
      }
    }
    for (const e of dtmfEvents) {
      if (!e) continue;
      const t = String(e.event_type || '').toLowerCase();
      if (t === 'dtmf.wait_started' && e.node_id != null) {
        playedNodeIds.add(String(e.node_id));
      }
    }

    const seenTransferKeys = new Set();
    const transferOutcomes = [];
    for (const a of actions) {
      if (!a) continue;
      const rawT = String(a.event_type || a.payload?.event_type || '').toLowerCase();
      const normT = rawT.replace('.', '_');
      if (!['transfer_connected', 'transfer_completed', 'transfer_failed', 'transfer_timeout'].includes(normT)) {
        continue;
      }
      // Deduplicate runtime + ami shadow copies for the same transfer_session_id
      const txSessionId = a.payload?.transfer_session_id ?? a.payload?.trace_id ?? a.timestamp ?? '';
      const dedupeKey = `${normT}:${txSessionId}`;
      if (txSessionId && seenTransferKeys.has(dedupeKey)) continue;
      if (txSessionId) seenTransferKeys.add(dedupeKey);
      transferOutcomes.push(normT === 'transfer_completed' ? 'transfer_connected' : normT);
    }
    const hasTransferConnected = transferOutcomes.includes('transfer_connected');
    const hangupAction = [...actions].reverse().find((a) => {
      if (!a) return false;
      const t = String(a.event_type || a.payload?.event_type || '').toLowerCase();
      return t === 'hangup_detected' || t === 'hangup';
    });
    const flowFailedAction = [...actions]
      .reverse()
      .find((a) => a && (a.event_type === 'flow.failed' || a.event_type === 'call.failed'));
    const terminalVerdict = hangupAction
      ? 'hangup'
      : (flowFailedAction ? 'failed' : (transferOutcomes.length > 0 && !hasTransferConnected ? 'transfer_failed' : 'no_input'));

    if (seq.length === 0) {
      if (hasTransferConnected) return { outcome: 'transferred', isTerminal: true };
      if (hangupAction) return { outcome: 'hangup', isTerminal: false };
      if (flowFailedAction || transferOutcomes.length > 0) return { outcome: 'failed', isTerminal: false };
      return { outcome: 'no_input', isTerminal: false };
    }

    const fid = Number(flowId) || 101;
    let flow = null;
    try {
      flow = await this.getFlow(fid, businessId, token);
    } catch (_) {
      flow = null;
    }

    let nodes = [];
    let edges = [];
    try {
      const rawNodes = (flow && flow.nodes !== undefined) ? flow.nodes : await this.getFlowNodes(fid, businessId, token).catch(() => []);
      nodes = Array.isArray(rawNodes) ? rawNodes : (Array.isArray(rawNodes?.items) ? rawNodes.items : (Array.isArray(rawNodes?.data) ? rawNodes.data : []));
      const rawEdges = (flow && flow.edges !== undefined) ? flow.edges : await this.getFlowEdges(fid, businessId, token).catch(() => []);
      edges = Array.isArray(rawEdges) ? rawEdges : (Array.isArray(rawEdges?.items) ? rawEdges.items : (Array.isArray(rawEdges?.data) ? rawEdges.data : []));
    } catch (_) {}

    if (nodes.length === 0 || edges.length === 0) {
      if (hasTransferConnected) return { outcome: 'transferred', isTerminal: true };
      if (hangupAction || flowFailedAction || transferOutcomes.length > 0) {
        return { outcome: terminalVerdict, isTerminal: false };
      }
      // Without flow graph nodes/edges, do not guess key meaning (e.g. never assume '1' == confirmed)
      return { outcome: 'unrecognized', isTerminal: false };
    }

    const nodeById = new Map();
    const nodeByKey = new Map();
    for (const n of nodes) {
      if (n.id != null) nodeById.set(String(n.id), n);
      if (n.node_key) nodeByKey.set(String(n.node_key), n);
    }

    const getTargetNode = (edge) => {
      if (!edge) return null;
      if (edge.target_node_id != null && nodeById.has(String(edge.target_node_id))) {
        return nodeById.get(String(edge.target_node_id));
      }
      if (edge.target_node_key && nodeByKey.has(String(edge.target_node_key))) {
        return nodeByKey.get(String(edge.target_node_key));
      }
      return null;
    };

    const getOutgoingEdges = (node) =>
      edges
        .filter((e) => {
          const matchId = node.id != null && e.source_node_id != null && String(e.source_node_id) === String(node.id);
          const matchKey = node.node_key && e.source_node_key && String(e.source_node_key) === String(node.node_key);
          return matchId || matchKey;
        })
        .sort((a, b) => Number(a.priority || 1) - Number(b.priority || 1));

    let current =
      (flow?.start_node_id != null && nodeById.get(String(flow.start_node_id))) ||
      nodes.find((n) => n.is_start) ||
      nodeByKey.get('menu_main_menu_message') ||
      nodes[0];

    let seqIdx = 0;
    let lastOutcome = null;
    let transferIdx = 0;
    const MAX_STEPS = 100;

    for (let step = 0; step < MAX_STEPS && current; step++) {
      const nType = String(current.node_type || '').toLowerCase();
      const cfg = current.config || {};
      const outEdges = getOutgoingEdges(current);

      if (nType === 'set_variable') {
        const key = String(cfg.key || '').toLowerCase();
        const val = String(cfg.value || cfg.variables?.order_action || '').toLowerCase().trim();
        if (key === 'order_action' || cfg.variables?.order_action !== undefined) {
          if (val === 'confirmed' || val === 'confirm') lastOutcome = 'confirmed';
          else if (val === 'cancelled' || val === 'cancel') lastOutcome = 'cancelled';
        }
        const nextEdge = outEdges.find((e) => String(e.condition_type || 'always') === 'always') || outEdges[0];
        current = getTargetNode(nextEdge);
        continue;
      }

      if (nType === 'transfer_call') {
        if (transferIdx < transferOutcomes.length) {
          const txOutcome = transferOutcomes[transferIdx++];
          if (txOutcome === 'transfer_connected') {
            return { outcome: 'transferred', isTerminal: true, targetNodeId: current.id };
          }
          const failEdge = outEdges.find((e) => String(e.condition_type || '') === txOutcome) ||
            outEdges.find((e) => ['transfer_failed', 'transfer_timeout'].includes(String(e.condition_type || '')));
          if (failEdge) {
            current = getTargetNode(failEdge);
            continue;
          }
          return { outcome: hangupAction ? 'hangup' : txOutcome, isTerminal: false, targetNodeId: current.id };
        }
        if (hasTransferConnected) {
          return { outcome: 'transferred', isTerminal: true, targetNodeId: current.id };
        }
        if (hangupAction) {
          return { outcome: 'hangup', isTerminal: false, targetNodeId: current.id };
        }
        if (flowFailedAction) {
          return { outcome: 'failed', isTerminal: false, targetNodeId: current.id };
        }
        return { outcome: 'transferred', isTerminal: true, targetNodeId: current.id };
      }

      if (nType === 'gather_input') {
        if (seqIdx >= steps.length) {
          return lastOutcome
            ? { outcome: lastOutcome, isTerminal: ['confirmed', 'cancelled', 'transferred'].includes(lastOutcome) }
            : { outcome: terminalVerdict, isTerminal: false };
        }
        const dtmfStep = steps[seqIdx++];
        // Verify digit came from THIS played gather_input node when nodeId is available
        if (dtmfStep.nodeId != null) {
          const currentId = current.id != null ? String(current.id) : null;
          if (playedNodeIds.size > 0 && !playedNodeIds.has(dtmfStep.nodeId)) {
            return {
              outcome: terminalVerdict !== 'no_input' ? terminalVerdict : 'unrecognized',
              isTerminal: false
            };
          }
          if (currentId && dtmfStep.nodeId !== currentId) {
            const actualNode = nodeById.get(dtmfStep.nodeId);
            if (!actualNode || String(actualNode.node_type || '').toLowerCase() !== 'gather_input') {
              return {
                outcome: terminalVerdict !== 'no_input' ? terminalVerdict : 'unrecognized',
                isTerminal: false
              };
            }
            // Re-anchor evaluation strictly to the actual node where the customer pressed the key
            current = actualNode;
            seqIdx--;
            continue;
          }
        }
        const digit = dtmfStep.digit;
        const dtmfEdge = outEdges.find(
          (e) => String(e.condition_type || '') === 'dtmf' && String(e.condition_value || '').trim() === digit
        );
        if (dtmfEdge) {
          current = getTargetNode(dtmfEdge);
          continue;
        }
        const invalidEdge = outEdges.find((e) => String(e.condition_type || '') === 'invalid_input');
        if (invalidEdge) {
          current = getTargetNode(invalidEdge);
          continue;
        }
        return {
          outcome: terminalVerdict !== 'no_input' ? terminalVerdict : 'invalid_input',
          isTerminal: false
        };
      }

      if (nType === 'hangup') {
        if (lastOutcome) {
          return { outcome: lastOutcome, isTerminal: ['confirmed', 'cancelled', 'transferred'].includes(lastOutcome) };
        }
        return { outcome: hangupAction ? 'hangup' : 'failed', isTerminal: false };
      }

      const alwaysEdge = outEdges.find((e) => String(e.condition_type || 'always') === 'always') || outEdges[0];
      current = getTargetNode(alwaysEdge);
    }

    if (hasTransferConnected) return { outcome: 'transferred', isTerminal: true };
    if (lastOutcome) {
      return { outcome: lastOutcome, isTerminal: ['confirmed', 'cancelled', 'transferred'].includes(lastOutcome) };
    }
    return { outcome: terminalVerdict, isTerminal: false };
  }
}

module.exports = new FlowService();
