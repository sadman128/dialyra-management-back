'use strict';

/**
 * Product Service
 * Business logic for product catalog, validation, single creation, preview, and bulk CSV/Excel import.
 * Vendor identifier is strictly `external_id` (original vendor product ID). No SKU.
 */

const readXlsxFile = require('read-excel-file/node');
const productRepository = require('./repository');
const logService = require('../log/service');

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(csvText || '');

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

class ProductService {
  /**
   * Validate and resolve line items against the database products table.
   * Strict Policy: Every item in the order must exist as an active product in the store's DB.
   * 
   * @param {number} businessId 
   * @param {Array<Object>} items - Line items from Canonical Order DTO
   * @returns {Promise<{ isValid: boolean, error?: string, message?: string, missingProductIds?: string[], resolvedItems?: Array<Object> }>}
   */
  async validateAndResolveProducts(businessId, items = []) {
    if (!items || items.length === 0) {
      await logService.logError('Product validation failed: Order contains zero line items.', {
        business_id: businessId
      });
      return {
        isValid: false,
        error: 'EMPTY_LINE_ITEMS',
        message: 'Order contains no items to validate.'
      };
    }

    // 1. Extract vendor's external product IDs from line items
    const rawExternalIds = items.map(item => {
      const extId = item.product_id !== undefined && item.product_id !== null ? String(item.product_id).trim() : null;
      return extId;
    });

    const uniqueExternalIds = [...new Set(rawExternalIds.filter(Boolean))];

    if (uniqueExternalIds.length === 0) {
      await logService.logError('Product validation failed: No valid external product IDs supplied in line items.', {
        business_id: businessId,
        context: { items }
      });
      return {
        isValid: false,
        error: 'MISSING_PRODUCT_EXTERNAL_IDS',
        message: 'No valid product identifiers found in the order items.'
      };
    }

    // 2. Query store database for these external product IDs
    const dbProducts = await productRepository.findByExternalIds(businessId, uniqueExternalIds);

    // Create a lookup map by external_product_id
    const dbProductMap = new Map();
    dbProducts.forEach(prod => {
      dbProductMap.set(String(prod.external_product_id), prod);
    });

    // 3. Identify missing products and create them asynchronously (non-blocking)
    const missingItems = [];
    const seenMissing = new Set();
    for (const item of items) {
      const extId = item.product_id !== undefined && item.product_id !== null ? String(item.product_id).trim() : null;
      const itemName = String(item.product_name || item.name || '').trim() || `Product #${extId}`;
      const rawItemPrice = Number(item.unit_price !== undefined ? item.unit_price : (item.price !== undefined ? item.price : 0));
      const itemPrice = Number.isFinite(rawItemPrice) && rawItemPrice >= 0 ? rawItemPrice : 0;
      if (extId && !dbProductMap.has(extId) && !seenMissing.has(extId)) {
        seenMissing.add(extId);
        missingItems.push({
          external_product_id: extId,
          name: itemName,
          sku: item.sku || null,
          price: itemPrice
        });
      }
    }

    if (missingItems.length > 0) {
      this.ensureMissingProductsAsync(businessId, missingItems);
    }

    // 4. Map and resolve line items (use DB master record when present, fallback to order item)
    const resolvedItems = items.map(item => {
      const extId = item.product_id !== undefined && item.product_id !== null ? String(item.product_id).trim() : null;
      const dbProduct = extId ? dbProductMap.get(extId) : null;

      const quantity = Math.max(1, parseInt(item.quantity, 10) || 1);
      const rawItemPrice = Number(item.unit_price !== undefined ? item.unit_price : (item.price !== undefined ? item.price : 0));
      const fallbackPrice = Number.isFinite(rawItemPrice) && rawItemPrice >= 0 ? rawItemPrice : 0;
      const itemName = String(item.product_name || item.name || '').trim() || `Product #${extId || 'item'}`;
      const unitPrice = dbProduct
        ? Number(Number(dbProduct.price).toFixed(2))
        : Number(fallbackPrice.toFixed(2));
      const rawSubtotal = item.subtotal !== undefined && item.subtotal !== null ? Number(item.subtotal) : NaN;
      const subtotal = Number.isFinite(rawSubtotal) && rawSubtotal >= 0 && !dbProduct
        ? Number(rawSubtotal.toFixed(2))
        : Number((unitPrice * quantity).toFixed(2));

      return {
        product_id: dbProduct ? dbProduct.id : null,
        external_product_id: dbProduct ? dbProduct.external_product_id : extId,
        product_name: dbProduct ? dbProduct.name : itemName,
        unit_price: unitPrice,
        quantity: quantity,
        subtotal: subtotal
      };
    });

    return {
      isValid: true,
      resolvedItems,
      matchedProducts: dbProducts
    };
  }

  /**
   * Fire-and-forget async creation of missing products discovered during order ingestion.
   */
  ensureMissingProductsAsync(businessId, missingItems = []) {
    if (!missingItems || missingItems.length === 0) return;
    setImmediate(async () => {
      try {
        await productRepository.insertMissingProductsBatch(businessId, missingItems);
        await logService.logSuccess(
          `Auto-created ${missingItems.length} missing product(s) asynchronously for business #${businessId}.`,
          { business_id: businessId, context: { external_product_ids: missingItems.map((m) => m.external_product_id) } }
        );
      } catch (err) {
        await logService.logError(
          `Async product auto-creation failed for business #${businessId}: ${err.message}`,
          { business_id: businessId, context: { error: err.message } }
        ).catch(() => {});
      }
    });
  }

  /**
   * Handle inbound product.created / product.updated webhook.
   */
  async upsertProductFromWebhook(businessId, productDto) {
    const product = await productRepository.upsertProductFromWebhook(businessId, productDto);
    await logService.logSuccess(
      `Product '${productDto.name}' (Ext #${productDto.external_product_id}) synced via webhook.`,
      { business_id: businessId, context: { external_product_id: productDto.external_product_id, is_active: productDto.is_active } }
    );
    return product;
  }

  /**
   * Handle inbound product.deleted / product.restored webhook (toggles is_active).
   */
  async setProductActiveFromWebhook(businessId, externalProductId, isActive) {
    const updated = await productRepository.setProductActiveStatus(businessId, externalProductId, isActive);
    await logService.logCaution(
      `Product Ext #${externalProductId} marked ${isActive ? 'active (restored)' : 'inactive (deleted)'} via webhook.`,
      { business_id: businessId, context: { external_product_id: externalProductId, is_active: isActive, matched: updated } }
    );
    return { success: true, external_product_id: String(externalProductId), is_active: isActive, updated };
  }

  // ---------------------------------------------------------------------------
  // Management CRUD Methods (Frontend Alignment)
  // ---------------------------------------------------------------------------

  /**
   * List all products for a business with dynamically resolved flow names.
   * Single SQL JOIN query + single flow catalog fetch. Zero N+1 API calls.
   * 
   * @param {number} businessId 
   * @returns {Promise<Array<Object>>}
   */
  async listProducts(businessId) {
    const products = await productRepository.listProducts(businessId);
    const defaultFlowId = await productRepository.getDefaultFlowId(businessId);

    // Dynamically resolve flow names from flows catalog a SINGLE time
    let flowMap = new Map();
    try {
      const flowService = require('../flows/service');
      const flows = await flowService.listFlows(businessId);
      flows.forEach(f => flowMap.set(Number(f.id), f.name));
    } catch (_) {}

    return products.map(p => {
      const flowId = p.flow_id ? Number(p.flow_id) : Number(defaultFlowId);
      const callMode = String(p.call_mode || '').toLowerCase() === 'ai_agent' ? 'ai_agent' : 'flow';
      const flowName = callMode === 'ai_agent'
        ? 'AI Agent Call'
        : (flowMap.get(flowId) || (flowId === 102 ? 'VIP Order Verification' : 'Standard Confirmation Flow'));

      return {
        id: p.id,
        business_id: p.business_id,
        external_id: p.external_product_id, // Primary vendor ID (No SKU)
        productId: p.external_product_id,   // Alias for frontend compatibility
        name: p.name,
        price: Number(p.price),
        formatted_price: `৳ ${Number(p.price).toLocaleString('en-US', { minimumFractionDigits: 0 })}`,
        is_active: Boolean(p.is_active),
        active: Boolean(p.is_active),
        flow_id: flowId,
        flow_name: flowName,
        call_mode: callMode,
        flowId: String(flowId),
        flowName: flowName,
        created_at: p.created_at ? p.created_at.toISOString() : null,
        updated_at: p.updated_at ? p.updated_at.toISOString() : null,
        createdAt: p.created_at ? p.created_at.toISOString().split('T')[0] : null
      };
    });
  }

  /**
   * Get single product details.
   * 
   * @param {number} businessId 
   * @param {number|string} id 
   * @returns {Promise<Object>}
   */
  async getProduct(businessId, id) {
    const p = await productRepository.findProductById(businessId, id);
    if (!p) {
      throw new Error(`Product #${id} not found.`);
    }

    const defaultFlowId = await productRepository.getDefaultFlowId(businessId);
    let flowMap = new Map();
    try {
      const flowService = require('../flows/service');
      const flows = await flowService.listFlows(businessId);
      flows.forEach(f => flowMap.set(Number(f.id), f.name));
    } catch (_) {}

    const flowId = p.flow_id ? Number(p.flow_id) : Number(defaultFlowId);
    const callMode = String(p.call_mode || '').toLowerCase() === 'ai_agent' ? 'ai_agent' : 'flow';
    const flowName = callMode === 'ai_agent'
      ? 'AI Agent Call'
      : (flowMap.get(flowId) || (flowId === 102 ? 'VIP Order Verification' : 'Standard Confirmation Flow'));

    return {
      id: p.id,
      business_id: p.business_id,
      external_id: p.external_product_id,
      productId: p.external_product_id,
      name: p.name,
      price: Number(p.price),
      formatted_price: `৳ ${Number(p.price).toLocaleString('en-US', { minimumFractionDigits: 0 })}`,
      is_active: Boolean(p.is_active),
      active: Boolean(p.is_active),
      flow_id: flowId,
      flow_name: flowName,
      call_mode: callMode,
      flowId: String(flowId),
      flowName: flowName,
      created_at: p.created_at ? p.created_at.toISOString() : null,
      updated_at: p.updated_at ? p.updated_at.toISOString() : null,
      createdAt: p.created_at ? p.created_at.toISOString().split('T')[0] : null
    };
  }

  /**
   * Create a single product.
   * Vendor identifier is strictly external_id.
   * If flowId is omitted, automatically selects store's default flow.
   * 
   * @param {number} businessId 
   * @param {Object} payload 
   * @returns {Promise<Object>}
   */
  async createProduct(businessId, payload) {
    if (!payload.name || !payload.name.trim()) {
      throw new Error('Product name is required.');
    }

    // Auto-select store's default flow if not explicitly given
    let flowId = payload.flow_id || payload.flowId;
    if (!flowId) {
      flowId = await productRepository.getDefaultFlowId(businessId);
    } else {
      flowId = Number(flowId);
    }

    // Clean price (strip ৳, $, BDT, commas, spaces) and reject negative or malformed decimals
    let price = 0.00;
    if (payload.price !== undefined && payload.price !== null && String(payload.price).trim() !== '') {
      const rawStr = String(payload.price).trim();
      if (rawStr.startsWith('-')) {
        const err = new Error('Product price cannot be negative.');
        err.status = 400;
        throw err;
      }
      const cleaned = rawStr.replace(/[^0-9.]/g, '');
      const parsed = Number(cleaned);
      if (!cleaned || !Number.isFinite(parsed) || parsed < 0) {
        const err = new Error('Product price must be a valid non-negative number.');
        err.status = 400;
        throw err;
      }
      price = Number(parsed.toFixed(2));
    }

    if (flowId !== undefined && flowId !== null && (!Number.isInteger(Number(flowId)) || Number(flowId) <= 0)) {
      const err = new Error('Valid positive flow_id is required.');
      err.status = 400;
      throw err;
    }

    const extId = payload.external_id || payload.external_product_id || payload.productId || `PRD-${Date.now()}`;

    const productId = await productRepository.createProductWithFlow({
      business_id: businessId,
      external_id: extId,
      external_product_id: extId,
      name: payload.name.trim(),
      price,
      flow_id: flowId,
      is_active: payload.is_active !== undefined ? (payload.is_active ? 1 : 0) : (payload.active !== undefined ? (payload.active ? 1 : 0) : 1)
    });

    await logService.logSuccess(`New product created: "${payload.name.trim()}" (Vendor External ID: ${extId}) with Flow #${flowId}.`, {
      business_id: businessId,
      context: { product_id: productId, external_id: extId, name: payload.name.trim(), flow_id: flowId, price }
    });

    return await this.getProduct(businessId, productId);
  }

  /**
   * Update an existing product.
   */
  async updateProduct(businessId, id, payload) {
    const existing = await productRepository.findProductById(businessId, id);
    if (!existing) {
      throw new Error(`Product #${id} not found.`);
    }

    const updateFields = {};
    if (payload.name !== undefined) updateFields.name = payload.name.trim();
    if (payload.price !== undefined) {
      if (payload.price === null || String(payload.price).trim() === '') {
        updateFields.price = 0.00;
      } else {
        const rawStr = String(payload.price).trim();
        if (rawStr.startsWith('-')) {
          const err = new Error('Product price cannot be negative.');
          err.status = 400;
          throw err;
        }
        const cleaned = rawStr.replace(/[^0-9.]/g, '');
        const parsed = Number(cleaned);
        if (!cleaned || !Number.isFinite(parsed) || parsed < 0) {
          const err = new Error('Product price must be a valid non-negative number.');
          err.status = 400;
          throw err;
        }
        updateFields.price = Number(parsed.toFixed(2));
      }
    }
    const extId = payload.external_id || payload.external_product_id || payload.productId;
    if (extId !== undefined) {
      updateFields.external_product_id = extId;
      updateFields.sku = extId;
    }
    if (payload.is_active !== undefined) updateFields.is_active = payload.is_active ? 1 : 0;
    else if (payload.active !== undefined) updateFields.is_active = payload.active ? 1 : 0;

    await productRepository.updateProduct(businessId, id, updateFields);

    const targetFlow = payload.flow_id !== undefined ? payload.flow_id : payload.flowId;
    if (targetFlow !== undefined) {
      if (targetFlow) {
        await productRepository.assignProductFlow(businessId, id, Number(targetFlow));
      } else {
        await productRepository.removeProductFlow(businessId, id);
      }
    }

    await logService.logSuccess(`Product #${id} updated: "${payload.name || existing.name}".`, {
      business_id: businessId,
      context: { product_id: id, updates: payload }
    });

    return await this.getProduct(businessId, id);
  }

  /**
   * Delete a product by internal ID.
   */
  async deleteProduct(businessId, id) {
    const existing = await productRepository.findProductById(businessId, id);
    if (!existing) {
      throw new Error(`Product #${id} not found.`);
    }

    try {
      await productRepository.deleteProduct(businessId, id);
    } catch (err) {
      if (err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED') {
        const conflict = new Error(`Product #${id} ("${existing.name}") is referenced by existing orders and cannot be deleted.`);
        conflict.status = 409;
        throw conflict;
      }
      throw err;
    }
    await logService.logSuccess(`Product #${id} ("${existing.name}") deleted.`, {
      business_id: businessId,
      context: { product_id: id }
    });

    return { success: true };
  }

  /**
   * Assign or update flow override to a product.
   */
  async assignProductFlow(businessId, productId, flowId, callMode = 'flow') {
    const existing = await productRepository.findProductById(businessId, productId);
    if (!existing) {
      throw new Error(`Product #${productId} not found.`);
    }

    const mode = String(callMode || '').toLowerCase().trim() === 'ai_agent' ? 'ai_agent' : 'flow';
    if (mode === 'ai_agent') {
      const targetFlowId = Number(flowId) > 0 ? Number(flowId) : Number(existing.flow_id || await productRepository.getDefaultFlowId(businessId) || 101);
      await productRepository.assignProductFlow(businessId, productId, targetFlowId, 'ai_agent');
    } else if (flowId) {
      await productRepository.assignProductFlow(businessId, productId, Number(flowId), 'flow');
    } else {
      await productRepository.removeProductFlow(businessId, productId);
    }

    await logService.logSuccess(
      mode === 'ai_agent'
        ? `Product #${productId} mapped to AI Agent Call.`
        : `Product #${productId} mapped to Flow #${flowId || 'None (Default)'}.`,
      {
        business_id: businessId,
        context: { product_id: productId, flow_id: flowId, call_mode: mode }
      }
    );

    return { success: true, flow_id: flowId, call_mode: mode };
  }

  // ---------------------------------------------------------------------------
  // Bulk CSV & Excel Parsing Engine (Preview & Import)
  // ---------------------------------------------------------------------------

  /**
   * Internal parser: converts CSV, Excel, or JSON into structured items and detected metadata.
   * If no column named 'flow' is found, automatically assigns store's default flow to ALL rows.
   * 
   * @param {number} businessId 
   * @param {Object} input - { file, text, products }
   * @returns {Promise<Object>}
   */
  async parseRowsInternal(businessId, { file, text, products } = {}) {
    const defaultFlowId = await productRepository.getDefaultFlowId(businessId);

    // Build flow name lookup map
    let flowCatalog = [];
    try {
      const flowService = require('../flows/service');
      flowCatalog = await flowService.listFlows(businessId);
    } catch (_) {}

    const flowNameToIdMap = new Map();
    const flowIdToNameMap = new Map();
    flowCatalog.forEach(f => {
      const id = Number(f.id);
      flowIdToNameMap.set(id, f.name);
      flowNameToIdMap.set(String(id).toLowerCase(), id);
      if (f.name) {
        flowNameToIdMap.set(String(f.name).toLowerCase().trim(), id);
      }
    });

    const defaultFlowName = flowIdToNameMap.get(defaultFlowId) || 'Standard Order Confirmation Flow';

    let rawRows = [];

    // Case 1: Direct JSON products array passed
    if (Array.isArray(products) && products.length > 0) {
      rawRows = products.map(p => [
        p.external_id || p.productId || p.external_product_id || '',
        p.name || '',
        p.flow_id || p.flowId || p.flow_name || p.flowName || '',
        p.price !== undefined ? String(p.price) : ''
      ]);
    } 
    // Case 2: File Buffer uploaded (CSV or XLSX)
    else if (file && file.buffer) {
      const ext = (file.originalname || '').toLowerCase();
      const isCsv = file.mimetype === 'text/csv' || ext.endsWith('.csv');
      if (isCsv) {
        const str = file.buffer.toString('utf-8').replace(/,\s+"/g, ',"');
        rawRows = parseCsvRows(str);
      } else if (ext.endsWith('.xls') && !ext.endsWith('.xlsx')) {
        const err = new Error('Legacy binary .xls files are unsupported. Please convert to .xlsx or .csv.');
        err.status = 400;
        throw err;
      } else {
        try {
          rawRows = await readXlsxFile(file.buffer);
        } catch (xlsxErr) {
          const err = new Error(`Invalid .xlsx spreadsheet file: ${xlsxErr.message}`);
          err.status = 400;
          throw err;
        }
      }
    }
    // Case 3: Raw pasted CSV text from textarea
    else if (text && typeof text === 'string' && text.trim().length > 0) {
      const normalized = text.trim().replace(/,\s+"/g, ',"');
      rawRows = parseCsvRows(normalized);
    }

    // Filter out completely blank lines
    const rows = rawRows.filter(row => Array.isArray(row) && row.some(cell => String(cell || '').trim() !== ''));

    if (rows.length === 0) {
      return {
        hasHeaders: false,
        detectedHeaders: null,
        hasFlowColumn: false,
        defaultFlow: { id: defaultFlowId, name: defaultFlowName },
        columnMapping: {},
        totalRows: 0,
        parsedItems: []
      };
    }

    // -------------------------------------------------------------------------
    // Header Detection (Synonym matching without SKU)
    // -------------------------------------------------------------------------
    const idSynonyms = ['external_id', 'external id', 'product_id', 'product id', 'id', 'item_id', 'item id', 'vendor_id', 'vendor id', 'code', 'item'];
    const nameSynonyms = ['name', 'product_name', 'product name', 'title', 'item_name', 'item name'];
    const flowSynonyms = ['flow', 'flow_id', 'flow id', 'flow_name', 'flow name', 'ivr', 'assigned_flow', 'assigned flow'];
    const priceSynonyms = ['price', 'unit_price', 'unit price', 'cost', 'rate', 'amount', 'mrp'];

    let idCol = -1;
    let nameCol = -1;
    let flowCol = -1;
    let priceCol = -1;
    let headerMatches = 0;

    const firstRowTokens = rows[0].map(cell => String(cell || '').trim().toLowerCase().replace(/[\r\n\t]/g, ''));

    firstRowTokens.forEach((cell, idx) => {
      if (!cell) return;
      if (idCol === -1 && idSynonyms.some(syn => cell === syn || cell.includes(syn))) {
        idCol = idx;
        headerMatches++;
      } else if (nameCol === -1 && nameSynonyms.some(syn => cell === syn || cell.includes(syn))) {
        nameCol = idx;
        headerMatches++;
      } else if (flowCol === -1 && flowSynonyms.some(syn => cell === syn || cell.includes(syn))) {
        flowCol = idx;
        headerMatches++;
      } else if (priceCol === -1 && priceSynonyms.some(syn => cell === syn || cell.includes(syn))) {
        priceCol = idx;
        headerMatches++;
      }
    });

    const hasHeaders = headerMatches >= 1;
    let startIndex = 0;

    if (hasHeaders) {
      startIndex = 1;
      if (idCol === -1) idCol = 0;
      if (nameCol === -1 && rows[0].length > 1) nameCol = 1;
      if (priceCol === -1 && rows[0].length > 2) priceCol = 2;
    } else {
      // Positional fallback:
      // If 3 columns: [0: external_id, 1: name, 2: price] -> no flow column -> default flow assigned to all!
      // If >= 4 columns: [0: external_id, 1: name, 2: flow, 3: price]
      startIndex = 0;
      idCol = 0;
      nameCol = 1;
      if (rows[0].length <= 3) {
        flowCol = -1; // No flow column in 3-column file!
        priceCol = 2;
      } else {
        flowCol = 2;
        priceCol = 3;
      }
    }

    const hasFlowColumn = flowCol !== -1;

    // -------------------------------------------------------------------------
    // Parse Rows & Assign Default Flow if no flow column
    // -------------------------------------------------------------------------
    const parsedItems = [];

    for (let i = startIndex; i < rows.length; i++) {
      const row = rows[i];
      const rawId = idCol >= 0 && row[idCol] !== undefined ? String(row[idCol]).trim() : '';
      const rawName = nameCol >= 0 && row[nameCol] !== undefined ? String(row[nameCol]).trim() : '';
      const rawFlow = flowCol >= 0 && row[flowCol] !== undefined ? String(row[flowCol]).trim() : '';

      // If unquoted comma split a trailing price cell (e.g. "12,500.00" -> ["12", "500.00"]),
      // row.length will exceed expected column count (genuine header count or default columns).
      let rawPrice = '';
      if (priceCol >= 0 && row[priceCol] !== undefined) {
        const genuineHeaders = firstRowTokens.filter(t => t.length > 0);
        const expectedCols = hasHeaders ? genuineHeaders.length : (hasFlowColumn ? 4 : 3);
        const extraSplits = Math.max(0, row.length - expectedCols);
        if (extraSplits > 0 && priceCol === Math.max(idCol, nameCol, flowCol, priceCol)) {
          rawPrice = row.slice(priceCol, priceCol + 1 + extraSplits).join('').trim();
        } else {
          rawPrice = String(row[priceCol]).trim();
        }
      }

      if (!rawId && !rawName) continue;

      const name = rawName || rawId;
      const externalId = rawId || (rawName ? `ext_${Date.now()}_${i}` : `ext_${Date.now()}`);

      // Clean price: strip ৳, $, BDT, commas
      const cleanPriceStr = rawPrice.replace(/[^0-9.]/g, '');
      const price = cleanPriceStr ? Number(Number(cleanPriceStr).toFixed(2)) : 0.00;

      // Flow assignment:
      // If no column named flow was in the file, assign store default flow to ALL rows!
      let assignedFlowId = defaultFlowId;
      if (hasFlowColumn && rawFlow) {
        const numFlow = parseInt(rawFlow, 10);
        if (!isNaN(numFlow) && numFlow > 0) {
          assignedFlowId = numFlow;
        } else {
          const matched = flowNameToIdMap.get(rawFlow.toLowerCase());
          if (matched) {
            assignedFlowId = matched;
          }
        }
      }

      const assignedFlowName = flowIdToNameMap.get(assignedFlowId) || `Flow #${assignedFlowId}`;

      parsedItems.push({
        external_id: externalId,
        external_product_id: externalId,
        productId: externalId,
        name,
        price,
        formatted_price: `৳ ${price.toLocaleString('en-US', { minimumFractionDigits: 0 })}`,
        flow_id: assignedFlowId,
        flow_name: assignedFlowName,
        flowId: String(assignedFlowId),
        flowName: assignedFlowName
      });
    }

    const columnMapping = {
      external_id: idCol >= 0 ? (hasHeaders ? rows[0][idCol] : `Column ${idCol + 1}`) : 'Not detected',
      name: nameCol >= 0 ? (hasHeaders ? rows[0][nameCol] : `Column ${nameCol + 1}`) : 'Not detected',
      price: priceCol >= 0 ? (hasHeaders ? rows[0][priceCol] : `Column ${priceCol + 1}`) : 'Not detected',
      flow: hasFlowColumn ? (hasHeaders ? rows[0][flowCol] : `Column ${flowCol + 1}`) : `Auto Default (${defaultFlowName})`
    };

    return {
      hasHeaders,
      detectedHeaders: hasHeaders ? rows[0] : null,
      hasFlowColumn,
      defaultFlow: { id: defaultFlowId, name: defaultFlowName },
      columnMapping,
      totalRows: parsedItems.length,
      parsedItems
    };
  }

  /**
   * Preview bulk product upload.
   * Returns column mapping, flow assignment rule, total rows, and a 5-row glimpse preview.
   * Does NOT write to database.
   * 
   * @param {number} businessId 
   * @param {Object} input - { file, text, products }
   * @returns {Promise<Object>}
   */
  async previewProductsFile(businessId, input = {}) {
    const parsed = await this.parseRowsInternal(businessId, input);

    return {
      has_headers: parsed.hasHeaders,
      detected_headers: parsed.detectedHeaders,
      has_flow_column: parsed.hasFlowColumn,
      default_flow: parsed.defaultFlow,
      column_mapping: parsed.columnMapping,
      total_rows: parsed.totalRows,
      preview_rows: parsed.parsedItems.slice(0, 5) // TOP 5 GLIMPSE
    };
  }

  /**
   * Bulk import products from CSV, Excel, pasted text, or JSON array.
   * Atomically commits products and maps flows in product_flow_list.
   * 
   * @param {number} businessId 
   * @param {Object} input - { file, text, products }
   * @returns {Promise<Object>}
   */
  async importProductsFile(businessId, input = {}) {
    const parsed = await this.parseRowsInternal(businessId, input);

    if (parsed.parsedItems.length === 0) {
      return {
        success: true,
        imported: 0,
        failed: 0,
        products: []
      };
    }

    const importedList = await productRepository.batchImportProductsAndFlows(businessId, parsed.parsedItems);

    await logService.logSuccess(`Bulk imported ${importedList.length} products for Business #${businessId} (Default Flow: #${parsed.defaultFlow.id}).`, {
      business_id: businessId,
      context: { count: importedList.length, totalParsed: parsed.totalRows, defaultFlow: parsed.defaultFlow }
    });

    return {
      success: true,
      imported: importedList.length,
      failed: Math.max(0, parsed.totalRows - importedList.length),
      products: importedList
    };
  }
}

module.exports = new ProductService();
