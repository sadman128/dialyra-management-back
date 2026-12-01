'use strict';

/**
 * Inbound Webhook Routes
 * 
 * Flow:
 * 1. FIRST-GATE SECURITY: Check secret :business_code against database -> 404 "no business found" if absent.
 * 2. DETERMINATOR: Auto-detect vendor platform & SemVer cascade to adapter module.
 * 3. CRUCIAL FIELDS GUARD: Strict validation of essential customer and address attributes.
 * 4. PRODUCT VALIDATION: Strict catalog verification -> All items must exist in store DB (by external_product_id).
 * 5. ORDER CREATION: Persist order and line items to `orders` and `order_items` tables.
 * 6. AUDIT LOGGING: Log every event (success, error, caution) to the `log` table.
 * 7. RESPONSE: Return HTTP 200 OK only after successful order creation in the database.
 * 
 * Endpoint: POST /api/v1/inbound/webhook/:business_code
 */

const express = require('express');
const router = express.Router();
const db = require('../../config/database');
const detector = require('../../determinator/detector');
const resolver = require('../../determinator/resolver');
const determinatorValidator = require('../../determinator/validator');
const productService = require('../../products/service');
const orderService = require('../../orders/service');
const flowService = require('../../flows/service');
const logService = require('../../log/service');
const { normalizePhone } = require('../../utils/phoneNormalizer');

// In-Flight Order Lock: Tracks orders currently being processed to prevent simultaneous retry race conditions
const inFlightOrders = new Set();

/**
 * Common inbound webhook request handler.
 * Supports both /webhook/:platform_tag/:business_code and /webhook/:business_code.
 */
async function handleInboundWebhook(req, res) {
  const { business_code, platform_tag } = req.params;
  req.platform_tag = platform_tag || null;

  // ---------------------------------------------------------------------------
  // 🔒 STEP 1: STRICT SECURITY GATE - Validate Business Secret Code in Database
  // ---------------------------------------------------------------------------
  let business;
  try {
    const [rows] = await db.query(`
      SELECT 
        bs.*,
        bs.id AS business_id,
        bh.name AS schedule_name,
        bh.start_time AS calling_hours_start,
        bh.end_time AS calling_hours_end,
        GROUP_CONCAT(bhd.day_of_week ORDER BY FIELD(bhd.day_of_week, 'Sat','Sun','Mon','Tue','Wed','Thu','Fri')) AS active_calling_days
      FROM \`business_settings\` bs
      LEFT JOIN \`business_hours\` bh ON bs.id = bh.business_id AND bh.is_active = 1
      LEFT JOIN \`business_hour_days\` bhd ON bh.id = bhd.business_hour_id
      WHERE bs.business_code = ?
      GROUP BY bs.id, bh.id
      LIMIT 1
    `, [business_code]);

    // If business code does NOT exist in database, log error and reject immediately
    if (!rows || rows.length === 0) {
      await logService.logError(`Rejected inbound webhook: Unknown business code '${business_code}'. No business found in database.`, {
        context: { business_code, platform_tag, ip: req.ip }
      });

      return res.status(404).json({
        success: false,
        error: 'BUSINESS_NOT_FOUND',
        message: 'no business found'
      });
    }

    business = rows[0];
    req.business = business;

  } catch (dbErr) {
    await logService.logError(`Database failure during business verification for code '${business_code}': ${dbErr.message}`, {
      context: { business_code, error: dbErr.message }
    });

    return res.status(500).json({
      success: false,
      error: 'DATABASE_ERROR',
      message: 'Failed to query database for business verification.'
    });
  }

  // ---------------------------------------------------------------------------
  // STEP 2: Determinator Platform & Version Detection
  // ---------------------------------------------------------------------------
  let system;
  let version;
  let moduleInstance;

  try {
    const detection = detector.detect(req);
    system = detection.system;
    version = detection.version;

    // STEP 3: Determinator Resolve Adapter Module
    moduleInstance = resolver.resolve(system, version);

  } catch (detErr) {
    const statusCode = detErr.statusCode || 400;
    await logService.logError(`Determinator rejected request for store '${business.domain}': ${detErr.message}`, {
      business_id: business.business_id,
      context: { error_code: detErr.code, message: detErr.message, platform_tag }
    });

    return res.status(statusCode).json({
      success: false,
      error: detErr.code || 'DETERMINATOR_ERROR',
      message: detErr.message
    });
  }

  // ---------------------------------------------------------------------------
  // STEP 4: Adapter Module: Translate as Much Vendor Information as Possible
  // ---------------------------------------------------------------------------
  try {
    const parseResult = moduleInstance.parseRequest(req.body, req.headers);

    // Scenario A: Webhook Handshake Ping
    if (parseResult.isPing) {
      await logService.logSuccess(`Webhook handshake ping verified successfully for store '${business.domain}' (${system} v${version}).`, {
        business_id: business.business_id,
        context: { webhook_id: parseResult.webhook_id, system, version }
      });

      return res.status(200).json({ ok: true });
    }

    // Scenario B: Payload Syntax / Parsing Failure
    if (!parseResult.success) {
      await logService.logError(`Inbound order syntax error for store '${business.domain}': ${parseResult.message} (Field: ${parseResult.field})`, {
        business_id: business.business_id,
        context: {
          field: parseResult.field,
          error: parseResult.error,
          message: parseResult.message
        }
      });

      return res.status(400).json({
        success: false,
        error: parseResult.error,
        field: parseResult.field || null,
        message: parseResult.message || `Inbound order rejected: ${parseResult.error}`
      });
    }

    const dto = parseResult.data;

    // -------------------------------------------------------------------------
    // STEP 5: Determinator Check: HAVE WE GOT ALL THE REQUIRED FIELDS?
    // Universal verification across all e-commerce platforms (WooCommerce, Shopify, etc.)
    // -------------------------------------------------------------------------
    const requiredCheck = determinatorValidator.validateCanonicalOrder(dto);
    if (!requiredCheck.isValid) {
      await logService.logError(`Inbound order missing required field for store '${business.domain}': ${requiredCheck.message} (Field: ${requiredCheck.field})`, {
        business_id: business.business_id,
        context: {
          field: requiredCheck.field,
          error: requiredCheck.error,
          message: requiredCheck.message
        }
      });

      return res.status(400).json({
        success: false,
        error: requiredCheck.error,
        field: requiredCheck.field || null,
        message: requiredCheck.message
      });
    }

    // In-Flight Concurrency Guard: Drop simultaneous webhook retries while order is processing
    const inFlightKey = `${business.business_id}:${dto.external_order_id}`;
    if (inFlightOrders.has(inFlightKey)) {
      return res.status(200).json({
        code: 'order_received',
        status: 'already_processing',
        order_id: String(dto.external_order_id),
        note: 'Order is currently being processed.'
      });
    }

    inFlightOrders.add(inFlightKey);
    try {
      const normalizedPhone = normalizePhone(dto.customer_phone, business.default_country_code || '+880');

      // -------------------------------------------------------------------------
      // STEP 5: Product Validation (Strict Catalog Verification)
      // -------------------------------------------------------------------------
      // Check if every line item's external product ID exists in the store's database
      const productCheck = await productService.validateAndResolveProducts(business.business_id, dto.items);

      if (!productCheck.isValid) {
        // productService already logged the detailed error to `log` table
        return res.status(400).json({
          success: false,
          error: productCheck.error,
          message: productCheck.message,
          missing_product_ids: productCheck.missingProductIds || []
        });
      }

      // -------------------------------------------------------------------------
      // STEP 6: Flow Determination (Search product_flow_list, fallback to default)
      // -------------------------------------------------------------------------
      const flowDecision = await flowService.determineFlowForOrder({
        businessId: business.business_id,
        resolvedItems: productCheck.resolvedItems,
        defaultFlowId: business.default_flow_id
      });
      const resolvedFlowId = flowDecision.flowId;
      const assignedFromProductFlow = flowDecision.assignedFrom === 'product_flow_list';

      // -------------------------------------------------------------------------
      // STEP 7: Order Creation & Database Persistence (Atomic Transaction)
      // -------------------------------------------------------------------------
      const orderResult = await orderService.createOrder({
        business,
        dto,
        resolvedItems: productCheck.resolvedItems,
        normalizedPhone,
        resolvedFlowId
      });

      // -------------------------------------------------------------------------
      // Scenario C: Duplicate Order Detected
      // -------------------------------------------------------------------------
      if (orderResult.alreadyExists) {
        return res.status(200).json({
          code: 'order_received',
          status: 'already_recorded',
          order_id: String(dto.external_order_id),
          db_order_id: orderResult.orderId,
          note: 'Order already recorded in Dialyra.'
        });
      }

      // -------------------------------------------------------------------------
      // Scenario D: Successful Order Creation Terminal Summary Box
      // -------------------------------------------------------------------------
      console.log('\n========================================================');
      console.log(`📦 [ORDER CREATED SUCCESSFULLY IN DATABASE]`);
      console.log(`📦 Store Domain       : ${business.domain} (ID #${business.business_id})`);
      console.log(`📦 Dialyra Order ID   : #${orderResult.orderId}`);
      console.log(`📦 Vendor Order #     : ${dto.external_order_id}`);
      console.log(`📦 Customer Name      : ${dto.customer_name}`);
      console.log(`📦 Customer Phone     : ${normalizedPhone} (Raw: ${dto.customer_phone})`);
      console.log(`📦 Delivery Address   : ${dto.delivery_address || 'N/A'}`);
      console.log(`📦 Assigned IVR Flow  : Flow #${resolvedFlowId} ${assignedFromProductFlow ? '[Mapped in product_flow_list]' : '[Store Default Flow]'}`);
      console.log(`📦 Call Queue Status  : ${(orderResult.callStatus || 'pending').toUpperCase()} ${orderResult.queued ? '(Enqueued in call_queue)' : '(Auto-call disabled)'}`);
      console.log(`📦 Order Total        : ৳ ${dto.order_total} ${dto.currency} [Vendor Value]`);
      console.log(`📦 Line Items (${productCheck.resolvedItems.length})      :`);
      productCheck.resolvedItems.forEach((item, idx) => {
        console.log(`📦   ${idx + 1}. [DB ID: ${item.product_id} | Ext ID: ${item.external_product_id}] ${item.product_name} x ${item.quantity} = ৳ ${item.subtotal} (Catalog Price: ৳${item.unit_price})`);
      });
      console.log('========================================================\n');

      // -------------------------------------------------------------------------
      // STEP 8: HTTP 200 OK Response (Only after successful DB order creation)
      // -------------------------------------------------------------------------
      return res.status(200).json({
        code: 'order_created',
        status: 'created',
        order_id: String(dto.external_order_id),
        db_order_id: orderResult.orderId,
        business_id: business.business_id,
        customer_name: dto.customer_name,
        customer_phone: normalizedPhone,
        order_total: dto.order_total,
        items_count: productCheck.resolvedItems.length,
        resolved_flow_id: resolvedFlowId,
        call_status: orderResult.callStatus || 'pending',
        queued: Boolean(orderResult.queued),
        message: 'Order successfully created and recorded in Dialyra.'
      });
    } finally {
      inFlightOrders.delete(inFlightKey);
    }

  } catch (err) {
    console.error(`\n❌ [WEBHOOK ERROR] Processing failure: ${err.message}\n`, err.stack);
    await logService.logError(`Unexpected webhook processing failure: ${err.message}`, {
      business_id: business ? business.business_id : null,
      context: { error: err.message, stack: err.stack }
    });

    return res.status(err.status || err.statusCode || 500).json({
      success: false,
      error: err.code || 'ORDER_PROCESSING_FAILED',
      message: err.message
    });
  }
}

// -----------------------------------------------------------------------------
// Route Mounts
// -----------------------------------------------------------------------------
// Primary: Encodes platform & version directly in the path (e.g. /webhook/woocommerce-11-3-1/c9f82a1b)
router.post('/webhook/:platform_tag/:business_code', handleInboundWebhook);

// Backward Compatibility: Fallback for unversioned webhook calls (uses store's configured platform)
router.post('/webhook/:business_code', handleInboundWebhook);

module.exports = router;
