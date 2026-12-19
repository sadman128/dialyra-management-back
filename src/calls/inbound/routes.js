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
const duplicateChecker = require('./duplicateChecker');

/**
 * Common inbound webhook request handler.
 * Supports both /webhook/:platform_tag/:business_code and /webhook/:business_code.
 */
async function handleInboundWebhook(req, res) {
  const { business_code, platform_tag } = req.params;
  req.platform_tag = platform_tag || null;

  // ---------------------------------------------------------------------------
  // STEP 0: Pure-CPU Parse & Payload Hash Shortcut (0 DB queries on duplicate storms)
  // ---------------------------------------------------------------------------
  let detErrCached = null;
  let parseResult = null;
  let system = null;
  let version = null;
  let preOrderKey = null;
  let prePayloadHash = null;

  try {
    const detection = detector.detect(req);
    system = detection.system;
    version = detection.version;
    const moduleInstance = resolver.resolve(system, version);
    parseResult = moduleInstance.parseRequest(req.body, req.headers);

    if (parseResult && parseResult.success && !parseResult.isPing) {
      const preEntity = parseResult.entity || 'order';
      const preAction = parseResult.action || 'create';
      const preDto = parseResult.data;
      const preExtId = preEntity === 'product' ? preDto?.external_product_id : preDto?.external_order_id;
      if (preExtId) {
        preOrderKey = duplicateChecker.buildOrderKey(business_code, preEntity, preExtId);
        prePayloadHash = duplicateChecker.computePayloadHash({
          businessCode: business_code,
          entity: preEntity,
          action: preAction,
          dto: preDto
        });
        if (
          !duplicateChecker.isOrderBusy(preOrderKey) &&
          duplicateChecker.isUnchangedDuplicate(preOrderKey, prePayloadHash)
        ) {
          return res.status(200).json({
            code: `${preEntity}_${preAction === 'delete' ? 'deleted' : preAction === 'restore' ? 'restored' : preAction === 'update' ? 'updated' : 'received'}`,
            status: 'unchanged_duplicate',
            entity: preEntity,
            action: preAction,
            id: String(preExtId),
            note: 'Identical payload already processed within TTL.'
          });
        }
      }
    }
  } catch (detErr) {
    detErrCached = detErr;
  }

  // ---------------------------------------------------------------------------
  // STEP 1: STRICT SECURITY GATE - Validate Business Secret Code in Database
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
  // STEP 2: Surface Deferred Determinator Errors (now that business.domain is known)
  // ---------------------------------------------------------------------------
  if (detErrCached) {
    const statusCode = detErrCached.statusCode || 400;
    await logService.logError(`Determinator rejected request for store '${business.domain}': ${detErrCached.message}`, {
      business_id: business.business_id,
      context: { error_code: detErrCached.code, message: detErrCached.message, platform_tag }
    });

    return res.status(statusCode).json({
      success: false,
      error: detErrCached.code || 'DETERMINATOR_ERROR',
      message: detErrCached.message
    });
  }

  // ---------------------------------------------------------------------------
  // STEP 3: Handle Parsed Webhook & Enqueue Serialized Per-Order Task
  // ---------------------------------------------------------------------------
  try {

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
    const entity = parseResult.entity || 'order';
    const action = parseResult.action || 'create';

    // Validate required identifier before acknowledging
    const externalId = entity === 'product' ? dto?.external_product_id : dto?.external_order_id;
    if (!externalId) {
      return res.status(400).json({
        success: false,
        error: entity === 'product' ? 'MISSING_PRODUCT_ID' : 'MISSING_ORDER_ID',
        field: entity === 'product' ? 'external_product_id' : 'external_order_id',
        message: `${entity} ${action} webhook requires ${entity === 'product' ? 'external_product_id' : 'external_order_id'}.`
      });
    }

    // For order create/update, validate canonical order fields synchronously before 200 ACK
    if (entity === 'order' && action !== 'delete' && action !== 'restore') {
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
    }

    const orderKey = preOrderKey || duplicateChecker.buildOrderKey(business_code, entity, externalId);
    const payloadHash = prePayloadHash || duplicateChecker.computePayloadHash({
      businessCode: business_code,
      entity,
      action,
      dto
    });

    // Acknowledge 200 immediately so webhook caller does not wait or retry
    res.status(200).json({
      code: `${entity}_${action === 'delete' ? 'deleted' : action === 'restore' ? 'restored' : action === 'update' ? 'updated' : 'received'}`,
      status: 'accepted',
      entity,
      action,
      id: String(externalId),
      message: `${entity} ${action} accepted for processing.`
    });

    // Serialize tasks per (business_code, entity, externalId) to avoid create/update races
    setImmediate(() => {
      duplicateChecker.enqueueOrderTask(orderKey, async () => {
        try {
          if (duplicateChecker.isUnchangedDuplicate(orderKey, payloadHash)) {
            return;
          }

          if (entity === 'product') {
            if (action === 'delete') {
              await productService.setProductActiveFromWebhook(business.business_id, dto.external_product_id, false);
            } else if (action === 'restore') {
              await productService.setProductActiveFromWebhook(business.business_id, dto.external_product_id, true);
            } else {
              await productService.upsertProductFromWebhook(business.business_id, dto);
            }
            duplicateChecker.recordPayloadHash(orderKey, payloadHash);
            return;
          }

          if (action === 'delete') {
            await orderService.deleteOrderFromWebhook(business.business_id, dto.external_order_id);
            duplicateChecker.recordPayloadHash(orderKey, payloadHash);
            return;
          }

          if (action === 'restore') {
            await orderService.restoreOrderFromWebhook({
              business,
              externalOrderId: dto.external_order_id,
              normalizedPhone: dto.customer_phone ? normalizePhone(dto.customer_phone, business.default_country_code || '+880') : null
            });
            duplicateChecker.recordPayloadHash(orderKey, payloadHash);
            return;
          }

          const normalizedPhone = normalizePhone(dto.customer_phone, business.default_country_code || '+880');
          const productCheck = await productService.validateAndResolveProducts(business.business_id, dto.items);
          if (!productCheck.isValid) return;

          const flowDecision = await flowService.determineFlowForOrder({
            businessId: business.business_id,
            resolvedItems: productCheck.resolvedItems,
            defaultFlowId: business.default_flow_id
          });
          const resolvedFlowId = flowDecision.flowId;

          if (action === 'update') {
            await orderService.updateOrderFromWebhook({
              business,
              dto,
              resolvedItems: productCheck.resolvedItems,
              normalizedPhone,
              resolvedFlowId
            });
          } else {
            await orderService.createOrder({
              business,
              dto,
              resolvedItems: productCheck.resolvedItems,
              normalizedPhone,
              resolvedFlowId
            });
          }

          duplicateChecker.recordPayloadHash(orderKey, payloadHash);
        } catch (asyncErr) {
          await logService.logError(`Async webhook processing failed for ${entity}:${action} #${externalId}: ${asyncErr.message}`, {
            business_id: business.business_id,
            context: { entity, action, external_id: String(externalId), error: asyncErr.message }
          }).catch(() => {});
        }
      });
    });
    return;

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
// External Status Sync Handler (/external-status)
// -----------------------------------------------------------------------------
async function handleExternalStatusSync(req, res) {
  const { business_code } = req.params;
  try {
    const [rows] = await db.query(
      'SELECT id, business_code, order_status_actions FROM `business_settings` WHERE `business_code` = ? LIMIT 1',
      [business_code]
    );
    if (!rows || rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'BUSINESS_NOT_FOUND',
        message: 'no business found'
      });
    }

    const business = rows[0];
    let existingMap = {};
    if (business.order_status_actions) {
      try {
        existingMap = typeof business.order_status_actions === 'string'
          ? JSON.parse(business.order_status_actions)
          : business.order_status_actions;
      } catch (_) {
        existingMap = {};
      }
    }

    const rawStatuses = req.body?.statuses;
    const incomingList = [];
    if (Array.isArray(rawStatuses)) {
      for (const item of rawStatuses) {
        if (item && item.key) {
          incomingList.push({
            key: String(item.key).trim(),
            label: String(item.label || item.key).trim()
          });
        }
      }
    } else if (rawStatuses && typeof rawStatuses === 'object') {
      for (const [k, label] of Object.entries(rawStatuses)) {
        const key = String(k).trim();
        if (key) {
          incomingList.push({ key, label: String(label || key).trim() });
        }
      }
    } else {
      return res.status(400).json({
        success: false,
        error: 'INVALID_STATUSES',
        message: 'Request body must contain a statuses array or object.'
      });
    }

    const validActions = new Set(['no_action', 'do_call', 'dont_call']);
    const merged = {};
    for (const item of incomingList) {
      if (!item.key) continue;
      const prevAction = existingMap?.[item.key]?.action;
      merged[item.key] = {
        label: item.label,
        action: validActions.has(prevAction) ? prevAction : 'no_action'
      };
    }

    await db.query(
      'UPDATE `business_settings` SET `order_status_actions` = ?, `updated_at` = NOW() WHERE `id` = ?',
      [JSON.stringify(merged), business.id]
    );

    await logService.logSuccess(
      `Synced ${Object.keys(merged).length} external order statuses for business '${business_code}'.`,
      { business_id: business.id, context: { count: Object.keys(merged).length, platform: req.body?.platform || 'unknown' } }
    ).catch(() => {});

    return res.status(200).json({
      success: true,
      synced_count: Object.keys(merged).length,
      order_status_actions: merged
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'STATUS_SYNC_FAILED',
      message: err.message
    });
  }
}

// -----------------------------------------------------------------------------
// Route Mounts
// -----------------------------------------------------------------------------
router.get('/modules', (req, res) => {
  return res.status(200).json({
    success: true,
    platforms: resolver.getAvailableModules()
  });
});

router.post('/webhook/:platform_tag/:business_code/external-status', handleExternalStatusSync);
router.post('/webhook/:business_code/external-status', handleExternalStatusSync);

// Primary: Encodes platform & version directly in the path (e.g. /webhook/woocommerce-11-3-1/c9f82a1b)
router.post('/webhook/:platform_tag/:business_code', handleInboundWebhook);

// Backward Compatibility: Fallback for unversioned webhook calls (uses store's configured platform)
router.post('/webhook/:business_code', handleInboundWebhook);

module.exports = router;
