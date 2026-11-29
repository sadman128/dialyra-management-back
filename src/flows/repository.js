'use strict';

/**
 * Flow Repository
 * 
 * Invariants:
 * - Flows are owned and stored exclusively by the Dialyra Main Engine / Gateway.
 * - Local database only stores product-to-flow mappings (`product_flow_list`) and store `default_flow_id`.
 * - All Flow CRUD operations proxy directly to the Main Engine (`MAIN_ENGINE_URL`).
 */

const db = require('../config/database');
const { safeParseJsonResponse } = require('../utils/engineClient');

const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class FlowRepository {
  /**
   * Helper to make HTTP requests to the Main Engine / Telephony Gateway.
   */
  async _requestMainEngine(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const bearerToken = options.token || MAIN_ENGINE_TOKEN;
    const headers = {
      'Content-Type': 'application/json',
      ...(bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {}),
      ...(options.headers || {})
    };

    try {
      const fetchOpts = { ...options, headers };
      delete fetchOpts.token;
      delete fetchOpts.timeoutMs;
      const res = await fetch(url, {
        ...fetchOpts,
        signal: AbortSignal.timeout(options.timeoutMs || 15000)
      });

      const data = await safeParseJsonResponse(res);

      if (!res.ok) {
        const errorMsg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
        const error = new Error(`Main Engine error: ${errorMsg}`);
        error.status = res.status;
        error.data = data;
        throw error;
      }

      return data;
    } catch (err) {
      if (err.status) throw err;
      throw new Error(`Failed to communicate with Main Engine at ${MAIN_ENGINE_URL}: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Local Database Queries (Flow Overrides & Default Flow)
  // ---------------------------------------------------------------------------

  /**
   * Search `product_flow_list` for business and product IDs.
   * Checks what flow is mapped to the product in product_flow_list.
   * 
   * @param {number} businessId 
   * @param {Array<number>} internalProductIds 
   * @returns {Promise<Object|null>}
   */
  async getFlowMappingForProducts(businessId, internalProductIds) {
    if (!internalProductIds || internalProductIds.length === 0) {
      return null;
    }

    const [rows] = await db.query(`
      SELECT 
        pfl.flow_id, 
        pfl.product_id, 
        p.name AS product_name 
      FROM \`product_flow_list\` pfl
      JOIN \`products\` p ON pfl.product_id = p.id
      WHERE pfl.business_id = ? 
        AND pfl.product_id IN (?)
      LIMIT 1
    `, [businessId, internalProductIds]);

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Update the default flow for a business in `business_settings`.
   * 
   * @param {number} businessId 
   * @param {number} defaultFlowId 
   */
  async updateDefaultFlow(businessId, defaultFlowId) {
    const [result] = await db.query(`
      UPDATE \`business_settings\` 
      SET \`default_flow_id\` = ? 
      WHERE \`business_id\` = ?
    `, [Number(defaultFlowId), businessId]);

    return result.affectedRows > 0;
  }

  // ---------------------------------------------------------------------------
  // 2. Main Engine Flow CRUD Proxy (Main Engine owns flows)
  // ---------------------------------------------------------------------------

  /**
   * Fetch all flows from Main Engine.
   * Proxies to GET /api/v2/flows?business_id=...
   */
  async fetchFlowsFromMainEngine(businessId, token = null) {
    const query = businessId ? `?business_id=${businessId}` : '';
    return this._requestMainEngine(`/api/v2/flows${query}`, { method: 'GET', token });
  }

  /**
   * Fetch a single flow by ID from Main Engine.
   * Proxies to GET /api/v2/flows/:id
   */
  async fetchFlowByIdFromMainEngine(flowId, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}`, { method: 'GET', token });
  }

  /**
   * Create a new flow in Main Engine.
   * Proxies to POST /api/v2/flows
   */
  async createFlowInMainEngine(flowData, token = null) {
    return this._requestMainEngine('/api/v2/flows', {
      method: 'POST',
      body: JSON.stringify(flowData),
      token
    });
  }

  /**
   * Update a flow in Main Engine.
   * Proxies to PUT /api/v2/flows/:id
   */
  async updateFlowInMainEngine(flowId, flowData, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}`, {
      method: 'PUT',
      body: JSON.stringify(flowData),
      token
    });
  }

  /**
   * Delete a flow from Main Engine.
   * Proxies to DELETE /api/v2/flows/:id
   */
  async deleteFlowFromMainEngine(flowId, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Reassign local references (products & pre-queue orders) away from a deleted flow
   * to the business's default flow.
   */
  async reassignDeletedFlowReferences(businessId, deletedFlowId, defaultFlowId) {
    const bizId = Number(businessId);
    const delId = Number(deletedFlowId);
    const defId = Number(defaultFlowId);
    if (!bizId || !delId) return;

    // Remove product_flow_list overrides pointing to deleted flow so products inherit default_flow_id
    await db.query(
      'DELETE FROM `product_flow_list` WHERE `business_id` = ? AND `flow_id` = ?',
      [bizId, delId]
    );

    if (defId && defId !== delId) {
      await db.query(
        "UPDATE `orders` SET `resolved_flow_id` = ? WHERE `business_id` = ? AND `resolved_flow_id` = ? AND `call_status` IN ('no_auto_call', 'pending', 'dnc')",
        [defId, bizId, delId]
      );
      await db.query(
        "UPDATE `call_queue` SET `flow_id` = ?, `updated_at` = NOW() WHERE `business_id` = ? AND `flow_id` = ? AND `status` IN ('queued', 'retry')",
        [defId, bizId, delId]
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Flow Nodes & Edges Graph Proxy (Main Engine v2)
  // ---------------------------------------------------------------------------

  /**
   * Fetch all nodes for a flow.
   * Proxies to GET /api/v2/flows/:id/nodes
   */
  async fetchFlowNodes(flowId, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/nodes`, { method: 'GET', token });
  }

  /**
   * Create a new flow node.
   * Proxies to POST /api/v2/flows/:id/nodes
   */
  async createFlowNode(flowId, nodeData, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/nodes`, {
      method: 'POST',
      body: JSON.stringify(nodeData),
      token
    });
  }

  /**
   * Fetch a flow node by ID.
   * Proxies to GET /api/v2/flow-nodes/:id
   */
  async fetchFlowNodeById(nodeId, token = null) {
    return this._requestMainEngine(`/api/v2/flow-nodes/${nodeId}`, { method: 'GET', token });
  }

  /**
   * Update an existing flow node.
   * Proxies to PUT /api/v2/flow-nodes/:id
   */
  async updateFlowNode(nodeId, nodeData, token = null) {
    return this._requestMainEngine(`/api/v2/flow-nodes/${nodeId}`, {
      method: 'PUT',
      body: JSON.stringify(nodeData),
      token
    });
  }

  /**
   * Delete a flow node.
   * Proxies to DELETE /api/v2/flow-nodes/:id
   */
  async deleteFlowNode(nodeId, token = null) {
    return this._requestMainEngine(`/api/v2/flow-nodes/${nodeId}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Fetch all edges for a flow.
   * Proxies to GET /api/v2/flows/:id/edges
   */
  async fetchFlowEdges(flowId, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/edges`, { method: 'GET', token });
  }

  /**
   * Fetch a single edge by ID.
   * Proxies to GET /api/v2/flow-edges/:id
   */
  async fetchFlowEdgeById(edgeId, token = null) {
    return this._requestMainEngine(`/api/v2/flow-edges/${edgeId}`, { method: 'GET', token });
  }

  /**
   * Create a new flow edge.
   * Proxies to POST /api/v2/flows/:id/edges
   */
  async createFlowEdge(flowId, edgeData, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/edges`, {
      method: 'POST',
      body: JSON.stringify(edgeData),
      token
    });
  }

  /**
   * Update an existing flow edge.
   * Proxies to PUT /api/v2/flow-edges/:id
   */
  async updateFlowEdge(edgeId, edgeData, token = null) {
    return this._requestMainEngine(`/api/v2/flow-edges/${edgeId}`, {
      method: 'PUT',
      body: JSON.stringify(edgeData),
      token
    });
  }

  /**
   * Delete a flow edge.
   * Proxies to DELETE /api/v2/flow-edges/:id
   */
  async deleteFlowEdge(edgeId, token = null) {
    return this._requestMainEngine(`/api/v2/flow-edges/${edgeId}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Validate flow graph prior to publishing.
   * Proxies to POST /api/v2/flows/:id/validate
   */
  async validateFlowInMainEngine(flowId, token = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/validate`, {
      method: 'POST',
      token
    });
  }

  /**
   * Publish flow graph atomically.
   * Proxies to POST /api/v2/flows/:id/publish
   */
  async publishFlowInMainEngine(flowId, token = null, payload = null) {
    return this._requestMainEngine(`/api/v2/flows/${flowId}/publish`, {
      method: 'POST',
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      token
    });
  }
}

module.exports = new FlowRepository();
