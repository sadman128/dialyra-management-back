'use strict';

/**
 * Order Service
 * Business logic for persisting validated inbound orders and items to database.
 */

const crypto = require('crypto');
const orderRepository = require('./repository');
const logService = require('../log/service');
const db = require('../config/database');
const engineClient = require('../utils/engineClient');
const storeCallback = require('../utils/storeCallback');
const duplicateChecker = require('../calls/inbound/duplicateChecker');

class OrderService {
  /**
   * Resolve mapped action ('no_action' | 'do_call' | 'dont_call') for an external order status.
   */
  _resolveExternalStatusAction(business, externalOrderStatus) {
    if (!externalOrderStatus || !business?.order_status_actions) return 'no_action';
    try {
      const map = typeof business.order_status_actions === 'string'
        ? JSON.parse(business.order_status_actions)
        : business.order_status_actions;
      const entry = map && map[String(externalOrderStatus).trim()];
      const action = entry && typeof entry === 'object' ? entry.action : entry;
      if (action === 'do_call' || action === 'dont_call') return action;
    } catch (_) {}
    return 'no_action';
  }

  /**
   * Create an inbound order and its items in the database.
   * 
   * @param {Object} business - Business entity from business_settings
   * @param {Object} dto - Canonical Order DTO from module normalizer
   * @param {Array<Object>} resolvedItems - Products resolved by ProductService
   * @param {string} normalizedPhone - E.164 formatted phone number
   * @param {number} resolvedFlowId - IVR Flow ID (default or VIP override)
   * @returns {Promise<Object>}
   */
  async createOrder({ business, dto, resolvedItems, normalizedPhone, resolvedFlowId, callMode = null }) {
    const businessId = business.business_id;
    const externalOrderId = String(dto.external_order_id);

    // 1. Idempotency Check: Verify if order was already recorded
    const existing = await orderRepository.findByExternalOrderId(businessId, externalOrderId);
    if (existing) {
      await logService.logCaution(
        `Duplicate order received: Vendor Order #${externalOrderId} is already recorded in Dialyra (Internal DB ID: #${existing.id}).`,
        {
          business_id: businessId,
          context: {
            external_order_id: externalOrderId,
            existing_order_id: existing.id,
            call_status: existing.call_status
          }
        }
      );

      return {
        alreadyExists: true,
        orderId: existing.id,
        externalOrderId,
        callStatus: existing.call_status,
        message: 'Order already recorded in Dialyra.'
      };
    }

    // 2. Check if Auto-Call is enabled and verify DNC (Do-Not-Call) suppression
    let isDnc = false;
    let dncReason = '';
    if (business.dnc_list) {
      try {
        const dncArr = typeof business.dnc_list === 'string' ? JSON.parse(business.dnc_list) : business.dnc_list;
        if (Array.isArray(dncArr)) {
          const targetDigits = normalizedPhone.replace(/\D/g, '');
          const match = dncArr.find(entry => {
            const entryPhone = typeof entry === 'string' ? entry : (entry.phone || entry.normalizedPhone);
            return entryPhone && String(entryPhone).replace(/\D/g, '') === targetDigits;
          });
          if (match) {
            isDnc = true;
            dncReason = typeof match === 'object' ? match.reason || 'Customer requested opt-out' : 'Customer requested opt-out';
          }
        }
      } catch (_) {}
    } else {
      try {
        const settingsRepository = require('../businessSettings/repository');
        const match = await settingsRepository.findDncMatch(businessId, normalizedPhone);
        if (match) {
          isDnc = true;
          dncReason = match.reason || 'Customer requested opt-out';
        }
      } catch (_) {}
    }

    const externalOrderStatus = dto.external_order_status || dto.order?.status || null;
    const statusAction = this._resolveExternalStatusAction(business, externalOrderStatus);

    const wantsAutoCall = !isDnc && statusAction !== 'dont_call' && (
      statusAction === 'do_call' || business.call_enabled === 1 || business.call_enabled === true
    );

    const runCreate = async () => {
      let autoCallOn = wantsAutoCall;
      let callStatus;
      let suppressedByActivePhone = null;

      if (isDnc) {
        callStatus = 'dnc';
        autoCallOn = false;
      } else if (statusAction === 'dont_call') {
        callStatus = 'call_suppressed';
        autoCallOn = false;
      } else if (wantsAutoCall) {
        suppressedByActivePhone = await orderRepository.findActiveCallOrderByPhone(
          businessId,
          normalizedPhone,
          externalOrderId
        );
        if (suppressedByActivePhone) {
          callStatus = 'no_auto_call';
          autoCallOn = false;
        } else {
          callStatus = 'queued';
          autoCallOn = true;
        }
      } else {
        callStatus = 'no_auto_call';
        autoCallOn = false;
      }
      const callDelayMins = Math.max(0, parseInt(business.call_delay_mins, 10) || 0);

      // Prepare Order Record Data
      const orderRecord = {
        business_id: businessId,
        external_order_id: externalOrderId,
        external_order_status: externalOrderStatus,
        customer_name: dto.customer_name,
        customer_phone: normalizedPhone,
        delivery_address: dto.delivery_address || null,
        order_total: dto.order_total || '0.00',
        call_status: callStatus,
        resolved_flow_id: resolvedFlowId,
        call_mode: callMode === 'ai_agent' ? 'ai_agent' : (business.call_mode === 'ai_agent' ? 'ai_agent' : 'flow'),
        order_data: dto,
        enqueueCall: autoCallOn,
        callDelayMins,
        callback_status: isDnc ? 'not_required' : 'pending'
      };

      // 3. Atomically Insert Order, Items, and Call Queue
      const orderId = await orderRepository.createOrderWithItems(orderRecord, resolvedItems);

      if (suppressedByActivePhone) {
        await logService.logCaution(
          `[INBOUND] Duplicate active call on ${normalizedPhone} (Order #${suppressedByActivePhone.external_order_id} is '${suppressedByActivePhone.call_status}'). Saved Order #${externalOrderId} as 'no_auto_call'.`,
          {
            business_id: businessId,
            context: {
              order_id: orderId,
              external_order_id: externalOrderId,
              active_order_id: suppressedByActivePhone.external_order_id,
              active_call_status: suppressedByActivePhone.call_status,
              phone: normalizedPhone
            }
          }
        ).catch(() => {});
      }

      return { orderId, autoCallOn, callStatus };
    };

    try {
      const { orderId, autoCallOn, callStatus } = wantsAutoCall
        ? await duplicateChecker.runSerializedPhone(business.business_code || businessId, normalizedPhone, runCreate)
        : await runCreate();

      // 4. Log Success
      await logService.logSuccess(
        `Order created successfully: Vendor #${externalOrderId} -> Dialyra DB #${orderId} with ${resolvedItems.length} line items (Total: ৳${dto.order_total}).`,
        {
          business_id: businessId,
          context: {
            order_id: orderId,
            external_order_id: externalOrderId,
            customer_name: dto.customer_name,
            customer_phone: normalizedPhone,
            items_count: resolvedItems.length,
            order_total: dto.order_total,
            flow_id: resolvedFlowId,
            dnc_suppressed: isDnc
          }
        }
      );

      // Log Call Queue / DNC status
      if (isDnc) {
        await logService.logCaution(
          `Automated call suppressed for Order #${orderId} (Vendor #${externalOrderId}): Customer phone ${normalizedPhone} is on the store's Do-Not-Call (DNC) list (${dncReason}).`,
          {
            business_id: businessId,
            context: { order_id: orderId, phone: normalizedPhone, reason: dncReason }
          }
        );
      } else if (autoCallOn) {
        await logService.logSuccess(
          `Order #${orderId} (Vendor #${externalOrderId}) moved to call_queue with status 'queued' (Flow #${resolvedFlowId}).`,
          {
            business_id: businessId,
            context: { order_id: orderId, status: 'queued', flow_id: resolvedFlowId, phone: normalizedPhone }
          }
        );
      } else {
        await logService.logCaution(
          `Auto-call is disabled for store '${business.domain}'. Order #${orderId} saved as 'pending' without queueing.`,
          {
            business_id: businessId,
            context: { order_id: orderId, status: 'pending' }
          }
        );
      }

      storeCallback.dispatch(business, {
        event: 'dialyra.order_received',
        order_id: externalOrderId,
        dialyra_order_id: orderId,
        customer_phone: normalizedPhone,
        call_status: callStatus,
        message: isDnc
          ? 'Order received in Dialyra. Calling suppressed (number is on DNC list).'
          : autoCallOn
            ? 'Order received in Dialyra and queued for confirmation call.'
            : 'Order received in Dialyra (auto-call is disabled).'
      }, orderId).catch(() => {});

      return {
        success: true,
        orderId,
        externalOrderId,
        status: 'created',
        callStatus,
        queued: autoCallOn,
        dncSuppressed: isDnc,
        message: isDnc
          ? 'Order created successfully. Outbound calling suppressed (number is on DNC list).'
          : 'Order created successfully in Dialyra.'
      };

    } catch (err) {
      // Race condition safety guard: Check for ER_DUP_ENTRY
      if (err.code === 'ER_DUP_ENTRY') {
        const doubleChecked = await orderRepository.findByExternalOrderId(businessId, externalOrderId);
        await logService.logCaution(
          `Concurrent duplicate order detected for #${externalOrderId}. Responded cleanly.`,
          { business_id: businessId }
        );

        return {
          alreadyExists: true,
          orderId: doubleChecked ? doubleChecked.id : null,
          externalOrderId,
          message: 'Order already recorded in Dialyra (concurrent request).'
        };
      }

      await logService.logError(
        `Database transaction failure while creating order #${externalOrderId}: ${err.message}`,
        {
          business_id: businessId,
          context: { external_order_id: externalOrderId, error: err.message }
        }
      );
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Management & History Methods (Frontend Alignment)
  // ---------------------------------------------------------------------------

  /**
   * List paginated orders.
   */
  async listOrders(businessId, query = {}) {
    const result = await orderRepository.listOrders(businessId, query);
    return {
      data: result.data.map(order => ({
        id: order.id,
        businessId: order.business_id,
        externalOrderId: order.external_order_id,
        externalOrderStatus: order.external_order_status || null,
        customerName: order.customer_name,
        customerPhone: order.customer_phone,
        deliveryAddress: order.delivery_address,
        orderTotal: `৳${Number(order.order_total).toLocaleString('en-US', { minimumFractionDigits: 0 })}`,
        rawTotal: Number(order.order_total),
        callStatus: order.call_status,
        retryCount: order.retry_count,
        resolvedFlowId: order.resolved_flow_id,
        callMode: order.call_mode === 'ai_agent' ? 'ai_agent' : 'flow',
        aiSummary: order.ai_summary || null,
        aiRequests: (() => {
          if (!order.ai_requests) return [];
          if (Array.isArray(order.ai_requests)) return order.ai_requests;
          try { const p = JSON.parse(order.ai_requests); return Array.isArray(p) ? p : []; } catch { return []; }
        })(),
        createdAt: order.created_at ? order.created_at.toISOString() : null
      })),
      total: result.total,
      page: result.page,
      limit: result.limit
    };
  }

  /**
   * Get detailed order by ID with line items.
   */
  async getOrderDetails(businessId, orderId) {
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      throw new Error(`Order #${orderId} not found.`);
    }
    return order;
  }

  /**
   * List all call_queue rows (all statuses) for a business.
   */
  async listCallQueue(businessId) {
    const rows = await orderRepository.listCallQueue(businessId);
    return rows.map((r) => ({
      id: r.id,
      business_id: r.business_id,
      order_id: r.order_id,
      external_order_id: r.external_order_id || null,
      customer_name: r.customer_name || 'Customer',
      phone: r.customer_phone,
      flow_id: r.flow_id,
      call_id: r.call_id,
      status: r.status,
      order_call_status: r.order_call_status,
      attempts: Number(r.attempt_count || 0),
      max_attempts: Number(r.max_retry ?? 2) + 1,
      next_attempt_at: r.next_attempt_at ? new Date(r.next_attempt_at).toISOString() : null,
      updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null
    }));
  }

  /**
   * Change the resolved_flow_id for an order (only before moving to call_queue).
   */
  async updateOrderFlow(businessId, orderId, flowId, callMode = 'flow') {
    const mode = String(callMode || '').toLowerCase().trim() === 'ai_agent' ? 'ai_agent' : 'flow';
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }
    const parsedFlow = mode === 'ai_agent'
      ? (parseInt(flowId, 10) > 0 ? parseInt(flowId, 10) : (Number(order.resolved_flow_id) || 101))
      : parseInt(flowId, 10);
    if (mode !== 'ai_agent' && (isNaN(parsedFlow) || parsedFlow <= 0)) {
      const err = new Error('Valid positive flow_id is required.');
      err.status = 400;
      throw err;
    }
    if (['queued', 'calling', 'engaged', 'confirmed', 'cancelled', 'transferred'].includes(order.call_status)) {
      const err = new Error(`Flow cannot be changed while order status is '${order.call_status}'.`);
      err.status = 400;
      throw err;
    }
    const queueEntry = await orderRepository.getQueueEntryByOrderId(orderId);
    if (queueEntry && ['queued', 'engaged'].includes(queueEntry.status)) {
      const err = new Error(`Flow cannot be changed while order is '${queueEntry.status}' in call queue.`);
      err.status = 400;
      throw err;
    }
    await orderRepository.updateOrderFlow(businessId, orderId, parsedFlow, mode);
    await logService.logSuccess(
      mode === 'ai_agent'
        ? `Updated call mode to AI Agent Call for Order #${orderId}.`
        : `Updated flow to #${parsedFlow} for Order #${orderId}.`,
      {
        business_id: businessId,
        context: { order_id: orderId, flow_id: parsedFlow, call_mode: mode }
      }
    );
    return { success: true, order_id: orderId, resolved_flow_id: parsedFlow, call_mode: mode };
  }

  /**
   * Push a new external order status directly to the connected store (/order-status)
   * and persist it in Dialyra's orders.external_order_status.
   */
  async updateExternalOrderStatus(businessId, orderId, externalOrderStatus) {
    const cleanStatus = String(externalOrderStatus || '').trim();
    if (!cleanStatus) {
      const err = new Error('external_order_status is required.');
      err.status = 400;
      throw err;
    }

    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }

    const businessSettingsService = require('../businessSettings/service');
    const settings = await businessSettingsService.getSettings(businessId);

    // Callback URL and /order-status endpoint are optional: try if configured, never raise an error if missing or unreachable
    if (settings?.callback_url) {
      const orderStatusUrl = String(settings.callback_url).replace(/\/order-callback(\?.*)?$/i, '/order-status$1');
      const targetUrl = orderStatusUrl === settings.callback_url
        ? `${settings.callback_url.replace(/\/+$/, '')}/order-status`
        : orderStatusUrl;

      const res = await storeCallback.dispatchToUrl(targetUrl, settings.callback_secret, {
        order_id: order.external_order_id || String(order.id),
        status: cleanStatus,
        note: 'Status updated from Dialyra Management.'
      }).catch((err) => ({ ok: false, error: err.message }));

      if (!res?.ok) {
        await logService.logCaution(
          `Optional /order-status sync skipped/failed for Order #${orderId} (${res?.error || `HTTP ${res?.statusCode}`}). Local status updated.`,
          { business_id: businessId, context: { order_id: orderId, target_url: targetUrl } }
        ).catch(() => {});
      }
    }

    await orderRepository.updateExternalOrderStatus(businessId, orderId, cleanStatus);

    let queuedNow = false;
    const statusAction = this._resolveExternalStatusAction(settings, cleanStatus);
    if (statusAction === 'do_call' && !['confirmed', 'cancelled', 'transferred', 'dnc', 'deleted', 'calling'].includes(order.call_status)) {
      const existingQueue = await orderRepository.getQueueEntryByOrderId(orderId);
      if (!existingQueue) {
        await orderRepository.requeueOrderCall(businessId, orderId, { mode: 'retry' });
        queuedNow = true;
      }
    }

    await logService.logSuccess(
      `Updated store external status to '${cleanStatus}' for Order #${orderId} (${order.external_order_id}).`,
      { business_id: businessId, context: { order_id: orderId, external_order_id: order.external_order_id, external_order_status: cleanStatus, queued: queuedNow } }
    );

    return {
      success: true,
      order_id: String(orderId),
      external_order_status: cleanStatus,
      queued: queuedNow
    };
  }

  /**
   * Manually enqueue an order with status 'no_auto_call' (or 'pending') into call_queue.
   */
  async enqueueManualCall(businessId, orderId) {
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }
    if (!['no_auto_call', 'pending', 'call_suppressed'].includes(order.call_status)) {
      const err = new Error(`Order #${orderId} has status '${order.call_status}' and cannot be started as a new manual call.`);
      err.status = 400;
      throw err;
    }
    await orderRepository.requeueOrderCall(businessId, orderId, { mode: 'manual' });
    await logService.logSuccess(`Manual call queued for Order #${orderId} (${order.external_order_id}).`, {
      business_id: businessId,
      context: { order_id: orderId, external_order_id: order.external_order_id }
    });
    return {
      success: true,
      queued: true,
      orderId: String(orderId),
      message: 'Order moved to call_queue for calling.'
    };
  }

  /**
   * Update an existing order from an inbound webhook (or create if not yet recorded).
   */
  async updateOrderFromWebhook({ business, dto, resolvedItems, normalizedPhone, resolvedFlowId }) {
    const businessId = business.business_id;
    const externalOrderId = String(dto.external_order_id);
    const externalOrderStatus = dto.external_order_status || dto.order?.status || null;
    const existing = await orderRepository.findByExternalOrderId(businessId, externalOrderId);
    if (!existing) {
      return this.createOrder({ business, dto, resolvedItems, normalizedPhone, resolvedFlowId });
    }

    await orderRepository.updateOrderWithItemsAndQueue(
      businessId,
      existing.id,
      {
        external_order_status: externalOrderStatus,
        customer_name: dto.customer_name,
        customer_phone: normalizedPhone,
        delivery_address: dto.delivery_address || null,
        order_total: dto.order_total || '0.00',
        resolved_flow_id: resolvedFlowId,
        order_data: dto
      },
      resolvedItems
    );

    if (existing.call_status === 'deleted') {
      return this.restoreOrderFromWebhook({ business, existing, normalizedPhone, resolvedFlowId });
    }

    const statusAction = this._resolveExternalStatusAction(business, externalOrderStatus);
    const terminalOrActive = new Set(['confirmed', 'cancelled', 'transferred', 'dnc', 'deleted', 'calling']);
    let finalCallStatus = existing.call_status;
    let updateMessage = 'Order details updated in Dialyra.';

    if (statusAction === 'dont_call' && !terminalOrActive.has(existing.call_status) && existing.call_status !== 'call_suppressed') {
      try {
        await orderRepository.removeFromQueue(businessId, existing.id);
        finalCallStatus = 'call_suppressed';
        updateMessage = `Call suppressed: store order status changed to '${externalOrderStatus}'.`;
      } catch (err) {
        if (err.status !== 409) throw err;
      }
    } else if (
      statusAction === 'do_call' &&
      !terminalOrActive.has(existing.call_status)
    ) {
      await duplicateChecker.runSerializedPhone(business.business_code || businessId, normalizedPhone, async () => {
        const existingQueue = await orderRepository.getQueueEntryByOrderId(existing.id);
        if (!existingQueue) {
          const activeOrder = await orderRepository.findActiveCallOrderByPhone(businessId, normalizedPhone, externalOrderId);
          if (activeOrder) {
            updateMessage = `Do-call skipped: phone already has active call on Order #${activeOrder.external_order_id}.`;
          } else {
            await orderRepository.requeueOrderCall(businessId, existing.id, { mode: 'retry' });
            finalCallStatus = 'queued';
            updateMessage = `Call queued: external status '${externalOrderStatus}' is mapped to do_call.`;
          }
        }
      });
    }

    await logService.logSuccess(
      `Order #${existing.id} (Vendor #${externalOrderId}) updated via webhook (${finalCallStatus}).`,
      { business_id: businessId, context: { order_id: existing.id, external_order_id: externalOrderId, external_order_status: externalOrderStatus, call_status: finalCallStatus } }
    );

    return {
      updated: true,
      orderId: existing.id,
      externalOrderId,
      externalOrderStatus,
      callStatus: finalCallStatus,
      message: updateMessage
    };
  }

  /**
   * Restore a deleted order to 'queued' (if auto-call is enabled) or 'no_auto_call'.
   */
  async restoreOrderFromWebhook({ business, existing, externalOrderId, normalizedPhone, resolvedFlowId }) {
    const businessId = business.business_id;
    const order = existing || await orderRepository.findByExternalOrderId(businessId, String(externalOrderId));
    if (!order) {
      return { success: true, restored: false, message: 'Order not found for restore.' };
    }

    const autoCallOn = business.call_enabled === 1 || business.call_enabled === true;
    const callStatus = autoCallOn ? 'queued' : 'no_auto_call';
    const callDelayMins = Math.max(0, parseInt(business.call_delay_mins, 10) || 0);

    await orderRepository.restoreOrderAndMaybeQueue(businessId, order.id, {
      callStatus,
      enqueueCall: autoCallOn,
      customerPhone: normalizedPhone || order.customer_phone,
      flowId: resolvedFlowId || order.resolved_flow_id || business.default_flow_id,
      callDelayMins
    });

    await logService.logSuccess(
      `Order #${order.id} (Vendor #${order.external_order_id}) restored via webhook with status '${callStatus}'.`,
      { business_id: businessId, context: { order_id: order.id, call_status: callStatus } }
    );

    storeCallback.dispatch(business, {
      event: 'dialyra.order_restored',
      order_id: order.external_order_id || String(order.id),
      dialyra_order_id: order.id,
      customer_phone: normalizedPhone || order.customer_phone,
      call_status: callStatus,
      message: `Order restored in Dialyra with status '${callStatus}'.`
    }, order.id).catch(() => {});

    return {
      restored: true,
      orderId: order.id,
      externalOrderId: order.external_order_id,
      callStatus,
      message: `Order restored with status '${callStatus}'.`
    };
  }

  /**
   * Soft-delete an order ('deleted') and remove it from call_queue via webhook.
   */
  async deleteOrderFromWebhook(businessId, externalOrderId) {
    const res = await orderRepository.softDeleteOrderAndDequeue(businessId, externalOrderId);
    await logService.logCaution(
      res
        ? `Order #${res.orderId} (Vendor #${externalOrderId}) marked 'deleted' and removed from call_queue via webhook.`
        : `Delete webhook ignored: Vendor Order #${externalOrderId} not found in business #${businessId}.`,
      { business_id: businessId, context: { external_order_id: String(externalOrderId), deleted: Boolean(res) } }
    );
    if (res) {
      storeCallback.dispatch(businessId, {
        event: 'dialyra.order_deleted',
        order_id: String(externalOrderId),
        dialyra_order_id: res.orderId,
        call_status: 'deleted',
        message: 'Order marked deleted and removed from call queue in Dialyra.'
      }, res.orderId).catch(() => {});
    }
    return {
      success: true,
      deleted: Boolean(res),
      orderId: res?.orderId || null,
      externalOrderId: String(externalOrderId)
    };
  }

  /**
   * Remove an order from call_queue and set its call_status to 'no_auto_call'.
   */
  async removeFromQueue(businessId, orderId) {
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }
    await orderRepository.removeFromQueue(businessId, orderId);
    await logService.logSuccess(`Order #${orderId} (${order.external_order_id}) removed from call_queue (marked call_suppressed).`, {
      business_id: businessId,
      context: { order_id: orderId, external_order_id: order.external_order_id }
    });
    return {
      success: true,
      orderId: String(orderId),
      call_status: 'call_suppressed',
      message: 'Order removed from call_queue.'
    };
  }

  /**
   * Hang up an active ('calling'/'engaged') call for an order, clear its queue slot, and release capacity.
   */
  async hangupOrderCall(businessId, orderId) {
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }

    const [queueRows] = await db.query(
      'SELECT `id`, `status`, `call_id` FROM `call_queue` WHERE `order_id` = ? AND `business_id` = ? LIMIT 1',
      [orderId, businessId]
    );
    const queueRow = queueRows[0] || null;

    const [bsRows] = await db.query(
      'SELECT `dialyra_token` FROM `business_settings` WHERE `id` = ? LIMIT 1',
      [businessId]
    );
    const dialyraToken = bsRows?.[0]?.dialyra_token || null;

    if (queueRow?.call_id) {
      await engineClient.hangupCall(queueRow.call_id, 15000, dialyraToken).catch((err) => {
        console.warn(`[Orders] Hangup call #${queueRow.call_id} warning: ${err.message}`);
      });
    }

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      if (queueRow) {
        const [delRes] = await conn.query('DELETE FROM `call_queue` WHERE `id` = ?', [queueRow.id]);
        if (delRes.affectedRows > 0 && queueRow.status === 'engaged') {
          await conn.query(
            'UPDATE `call_concurrency` SET `active_calls` = GREATEST(0, `active_calls` - 1), `updated_at` = NOW() WHERE `business_id` = ?',
            [businessId]
          );
        }
      }
      await conn.query(
        `UPDATE \`orders\`
         SET \`call_status\` = 'failed', \`next_retry_at\` = NULL, \`updated_at\` = NOW()
         WHERE \`id\` = ? AND \`business_id\` = ? AND \`call_status\` NOT IN ('confirmed', 'cancelled', 'transferred', 'dnc')`,
        [orderId, businessId]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    await logService.logCaution(
      `Manual hangup triggered for Order #${orderId} (${order.external_order_id})${queueRow?.call_id ? ` [Call #${queueRow.call_id}]` : ''}.`,
      { business_id: businessId, context: { order_id: orderId, call_id: queueRow?.call_id || null } }
    );

    return {
      success: true,
      orderId: String(orderId),
      call_id: queueRow?.call_id || null,
      call_status: 'failed',
      message: 'Call hung up and slot released.'
    };
  }

  /**
   * Trigger a manual call retry for an order (allowed only on retryable/unanswered statuses).
   */
  async retryOrderCall(businessId, orderId) {
    const order = await orderRepository.findOrderWithItems(businessId, orderId);
    if (!order) {
      const err = new Error(`Order #${orderId} not found.`);
      err.status = 404;
      throw err;
    }
    if (['confirmed', 'cancelled', 'transferred', 'dnc', 'queued', 'calling'].includes(order.call_status)) {
      const err = new Error(`Order #${orderId} has status '${order.call_status}' and cannot be retried.`);
      err.status = 400;
      throw err;
    }

    await orderRepository.requeueOrderCall(businessId, orderId, { mode: 'retry' });
    await logService.logSuccess(`Manual call retry scheduled for Order #${orderId}.`, {
      business_id: businessId,
      context: { order_id: orderId }
    });

    return {
      success: true,
      queued: true,
      orderId: String(orderId),
      message: 'Call successfully re-queued for delivery.'
    };
  }

  /**
   * Find an order by internal ID, external_order_id, or phone.
   * 
   * @param {string|number} orderIdentifier 
   * @param {string} [phone] 
   * @returns {Promise<Object|null>}
   */
  async findOrder(orderIdentifier, phone, opts = {}) {
    return await orderRepository.findOrderByIdentifier(orderIdentifier, phone, opts);
  }

  /**
   * Fetch business settings for retry and callback rules.
   * 
   * @param {number} businessId 
   * @returns {Promise<Object|null>}
   */
  async getBusinessSettings(businessId) {
    return await orderRepository.getBusinessSettings(businessId);
  }

  /**
   * Transition order state and call_queue based on telephony outcome.
   * Encapsulates order domain business logic.
   * 
   * @param {Object} order 
   * @param {Object} outcomeData 
   * @returns {Promise<Object>}
   */
  async handleCallOutcome(order, {
    customerResponse,
    orderCallStatus,
    isTerminal,
    settings,
    attemptNumber,
    dtmfKey,
    durationSeconds = 0,
    billsec = 0,
    recordingUrl = null,
    callSessionId,
    aiSummary = null,
    aiRequests = null
  }) {
    // 1. Calculate Retry Policy (computed in MySQL clock to prevent UTC/local skew)
    let shouldRetry = false;
    let delayMins = 0;

    if (!isTerminal) {
      const autoRetryEnabled = Boolean(settings.auto_retry);
      const maxRetries = Number(settings.max_retry ?? 2);
      delayMins = Math.max(0, Number(settings.retry_delay_mins || 5));

      if (autoRetryEnabled && attemptNumber <= maxRetries) {
        shouldRetry = true;
      } else {
        shouldRetry = false;
        if (customerResponse === 'hangup') {
          orderCallStatus = 'hangup';
        } else if (['no_answer', 'no_input', 'unrecognized'].includes(customerResponse)) {
          orderCallStatus = 'no_answer';
        } else {
          orderCallStatus = 'failed';
        }
      }
    }

    // 2. Sync external_order_status ONLY when confirmed or cancelled
    const externalStatusMap = {
      confirmed: 'dialyra-confirm',
      cancelled: 'dialyra-cancelled'
    };
    const syncedExternalStatus = settings.callback_url ? (externalStatusMap[orderCallStatus] || null) : null;

    // 3. Commit Order & Queue State Atomically in Order Repository (+ release engine slot if engaged)
    await orderRepository.updateOrderCallOutcome(order.id, {
      orderCallStatus,
      attemptCount: attemptNumber,
      shouldRetry,
      delayMins,
      externalOrderStatus: syncedExternalStatus,
      aiSummary,
      aiRequests
    });

    // 3. Log Order Transition
    await logService.logSuccess(
      `Call outcome processed for Order #${order.id} (${order.external_order_id}): Outcome='${customerResponse}', DTMF='${dtmfKey || 'none'}', Status='${orderCallStatus}', Duration=${durationSeconds}s.`,
      {
        business_id: order.business_id,
        context: {
          order_id: order.id,
          external_order_id: order.external_order_id,
          call_session_id: callSessionId,
          customer_response: customerResponse,
          order_call_status: orderCallStatus,
          attempt: attemptNumber,
          should_retry: shouldRetry
        }
      }
    );

    // 4. Outbound Merchant Callback (Fire & Forget / Async)
    if (settings.callback_url) {
      const outcomeEventMap = {
        confirmed: 'dialyra.call_confirmed',
        cancelled: 'dialyra.call_cancelled',
        transferred: 'dialyra.call_transferred',
        retry_scheduled: 'dialyra.retry_scheduled',
        failed: 'dialyra.call_failed'
      };
      const eventName = outcomeEventMap[orderCallStatus] || 'dialyra.call_completed';
      let noteMsg = orderCallStatus === 'retry_scheduled'
        ? `Call attempt #${attemptNumber} ended (${customerResponse}). Retry scheduled in ${delayMins}m.`
        : `Call attempt #${attemptNumber} finished: ${orderCallStatus} (response: ${customerResponse}${dtmfKey ? `, DTMF: ${dtmfKey}` : ''}, duration: ${durationSeconds}s).`;

      const safeAiRequests = Array.isArray(aiRequests) ? aiRequests : [];
      if (aiSummary) {
        noteMsg += `\nAI Summary: ${aiSummary}`;
      }
      if (safeAiRequests.length > 0) {
        const formattedReqs = safeAiRequests
          .map((r) => `- ${String(r?.type || 'other').replace(/_/g, ' ')}: ${r?.detail ?? ''}`)
          .join('\n');
        noteMsg += `\nAI call change requests:\n${formattedReqs}`;
      }

      storeCallback.dispatch(settings, {
        event: eventName,
        order_id: order.external_order_id || String(order.id),
        dialyra_order_id: order.id,
        call_session_id: callSessionId,
        customer_phone: order.customer_phone,
        customer_response: customerResponse,
        call_status: orderCallStatus,
        dtmf_key: dtmfKey,
        attempt_number: attemptNumber,
        should_retry: shouldRetry,
        retry_delay_mins: shouldRetry ? delayMins : null,
        duration_seconds: durationSeconds,
        billsec,
        recording_url: recordingUrl,
        ...(aiSummary ? { ai_summary: aiSummary } : {}),
        ...(safeAiRequests.length > 0 ? { ai_requests: safeAiRequests } : {}),
        message: noteMsg
      }, order.id).catch(() => {});
    }

    return {
      order_id: order.id,
      external_order_id: order.external_order_id,
      customer_response: customerResponse,
      order_call_status: orderCallStatus,
      attempt: attemptNumber,
      should_retry: shouldRetry,
      retry_delay_mins: shouldRetry ? delayMins : null
    };
  }
}

module.exports = new OrderService();
