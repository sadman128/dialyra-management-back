'use strict';

/**
 * customV1.0.0 - Standalone Payload Adapter Module for Custom Integrations
 * 
 * Architectural Invariants:
 * - Pure adapter / translation service.
 * - ZERO database access or backend core imports.
 * - Maps custom e-commerce payloads (ERP, in-house stores, custom APIs)
 *   into our standardized Canonical Order DTO.
 * - Determinator performs universal required-field verification.
 */

class CustomV1_0_0_Module {
  constructor() {
    this.system = 'custom';
    this.version = '1.0.0';
    this.supportedMajorVersion = '1.x';
  }

  /**
   * Detect entity and action from custom headers or payload.
   */
  detectTopic(headers = {}, payload = {}) {
    const headerEvent = String(headers['x-custom-webhook-event'] || '').toLowerCase().trim();
    if (headerEvent === 'ping' || (payload && typeof payload === 'object' && (payload.ping || String(payload.entity || '').toLowerCase().trim() === 'ping'))) {
      return { entity: 'ping', action: 'ping' };
    }
    const rawEntity = String(payload?.entity || (headerEvent.startsWith('product.') ? 'product' : 'order')).toLowerCase();
    const entity = rawEntity === 'product' ? 'product' : 'order';
    const rawAction = String(
      payload?.action || payload?.event || (headerEvent.includes('.') ? headerEvent.split('.')[1] : headerEvent) || 'create'
    ).toLowerCase().trim();

    if (rawAction === 'delete' || rawAction === 'deleted') return { entity, action: 'delete' };
    if (rawAction === 'restore' || rawAction === 'restored') return { entity, action: 'restore' };
    if (rawAction === 'update' || rawAction === 'updated') return { entity, action: 'update' };
    return { entity, action: 'create' };
  }

  /**
   * Parse and translate custom incoming JSON payload into Canonical Order/Product DTO.
   * 
   * @param {Object|string} rawBody - Parsed or raw JSON body.
   * @param {Object} [headers={}] - Incoming HTTP request headers.
   * @returns {Object} Parse result object.
   */
  parseRequest(rawBody, headers = {}) {
    // 1. Parse Body if JSON string
    let payload = rawBody;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(rawBody);
      } catch (err) {
        return {
          success: false,
          error: 'INVALID_JSON_PAYLOAD',
          field: 'body',
          message: 'The request body is malformed or invalid JSON.'
        };
      }
    }

    // 2. Detect Topic & Action
    const { entity, action } = this.detectTopic(headers, payload);
    if (entity === 'ping') {
      return {
        success: true,
        entity: 'ping',
        action: 'ping',
        isPing: true,
        webhook_id: (payload && payload.webhook_id) || 'ping_ok',
        message: 'Handshake ping recognized.'
      };
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        success: false,
        error: 'INVALID_PAYLOAD_BODY',
        field: 'body',
        message: 'The webhook payload must be a non-empty JSON object.'
      };
    }

    if (entity === 'product') {
      const extProdId = payload.external_product_id ?? payload.product_id ?? payload.id;
      if (extProdId === undefined || extProdId === null || String(extProdId).trim() === '') {
        return {
          success: false,
          error: 'MISSING_PRODUCT_ID',
          field: 'external_product_id',
          message: 'Product webhook payload must contain external_product_id or id.'
        };
      }
      return {
        success: true,
        entity: 'product',
        action,
        isPing: false,
        data: {
          external_product_id: String(extProdId).trim(),
          name: payload.name ? String(payload.name).trim() : `Product #${extProdId}`,
          sku: payload.sku ? String(payload.sku).trim() : null,
          price: Number.isFinite(Number(payload.price)) && Number(payload.price) >= 0 ? Number(payload.price) : 0,
          description: payload.description ? String(payload.description) : null,
          is_active: action !== 'delete'
        }
      };
    }

    // 3. Reject non-scalar / array injection cleanly with 400
    const asStringField = (val, fieldName) => {
      if (val === undefined || val === null) return null;
      if (typeof val !== 'string' && typeof val !== 'number') {
        const err = new Error(`Field '${fieldName}' must be a valid text string.`);
        err.status = 400;
        err.code = 'INVALID_FIELD_TYPE';
        throw err;
      }
      return String(val).trim() || null;
    };

    // Extract Order Identifier
    const rawOrderId = payload.external_order_id !== undefined ? payload.external_order_id
      : (payload.order_id !== undefined ? payload.order_id : payload.id);
    const externalOrderId = asStringField(rawOrderId, 'external_order_id');

    // 4. Extract Customer Information

    const customer = (payload.customer && typeof payload.customer === 'object' && !Array.isArray(payload.customer)) ? payload.customer : {};
    const rawCustomerName = payload.customer_name !== undefined ? payload.customer_name
      : (payload.name !== undefined ? payload.name
        : (customer.name !== undefined ? customer.name
          : ((customer.first_name !== undefined || customer.last_name !== undefined)
              ? `${asStringField(customer.first_name, 'customer.first_name') || ''} ${asStringField(customer.last_name, 'customer.last_name') || ''}`
              : null)));
    const customerName = asStringField(rawCustomerName, 'customer_name');

    const rawCustomerPhone = payload.customer_phone !== undefined ? payload.customer_phone
      : (payload.phone !== undefined ? payload.phone : customer.phone);
    const customerPhone = asStringField(rawCustomerPhone, 'customer_phone');

    // 5. Extract Delivery Address (null or empty address is accepted)
    const shipping = (payload.shipping_address && typeof payload.shipping_address === 'object' && !Array.isArray(payload.shipping_address))
      ? payload.shipping_address
      : ((payload.shipping && typeof payload.shipping === 'object' && !Array.isArray(payload.shipping)) ? payload.shipping : {});
    let deliveryAddress = asStringField(
      payload.delivery_address !== undefined ? payload.delivery_address : payload.address,
      'delivery_address'
    );
    if (!deliveryAddress) {
      const parts = [
        shipping.address_1 || shipping.street,
        shipping.address_2,
        shipping.city,
        shipping.state,
        shipping.postcode || shipping.zip,
        shipping.country
      ].filter((p) => typeof p === 'string' || typeof p === 'number')
        .map((p) => String(p).trim())
        .filter(Boolean);
      if (parts.length > 0) {
        deliveryAddress = parts.join(', ');
      }
    }

    // 6. Extract Line Items
    const rawItems = payload.items || payload.line_items || payload.products || [];
    const normalizedItems = [];
    if (Array.isArray(rawItems)) {
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue;
        const extProdId = item.external_product_id !== undefined && item.external_product_id !== null
          ? String(item.external_product_id).trim()
          : (item.product_id !== undefined && item.product_id !== null
              ? String(item.product_id).trim()
              : (item.id !== undefined ? String(item.id).trim() : ''));

        const parsedQty = Number(item.quantity !== undefined ? item.quantity : (item.qty !== undefined ? item.qty : 1));
        const qty = Number.isFinite(parsedQty) && parsedQty >= 0 ? parsedQty : 1;
        const unitPrice = item.unit_price !== undefined && item.unit_price !== null
          ? String(item.unit_price).trim()
          : (item.price !== undefined && item.price !== null ? String(item.price).trim() : '0');

        const parsedUnit = parseFloat(unitPrice);
        const safeUnit = Number.isFinite(parsedUnit) && parsedUnit >= 0 ? parsedUnit : 0;
        const subtotal = item.subtotal !== undefined && item.subtotal !== null
          ? String(item.subtotal).trim()
          : String(safeUnit * qty);

        const itemOut = {
          external_product_id: extProdId,
          product_id: extProdId,
          product_name: String(item.product_name || item.name || item.title || `Item #${extProdId}`).trim(),
          quantity: qty,
          unit_price: unitPrice,
          subtotal: subtotal
        };
        if (item.size !== undefined && item.size !== null && String(item.size).trim()) {
          itemOut.size = String(item.size).trim();
        }
        if (item.color !== undefined && item.color !== null && String(item.color).trim()) {
          itemOut.color = String(item.color).trim();
        }
        if (Array.isArray(item.meta_data)) {
          itemOut.meta_data = item.meta_data;
        }
        normalizedItems.push(itemOut);
      }
    }

    // 7. Order Financial Totals & AI Call Context Fields (default to "0" when omitted)
    const asAmountString = (...candidates) => {
      for (const val of candidates) {
        if (val === undefined || val === null || val === '') continue;
        const n = Number(val);
        if (Number.isFinite(n) && n >= 0) return n.toFixed(2).replace(/\.00$/, '');
      }
      return '0';
    };

    const rawTotal = payload.order_total !== undefined ? payload.order_total
      : (payload.total !== undefined ? payload.total : payload.amount);
    const orderTotal = asStringField(rawTotal, 'order_total');
    const shippingAmount = asAmountString(payload.delivery_charge, payload.shipping_amount, payload.shipping_total);
    const discountAmount = asAmountString(payload.discount, payload.discount_amount, payload.discount_total);
    const subtotalAmount = asAmountString(payload.subtotal, payload.subtotal_amount);
    const advancePaid = asAmountString(payload.advance_paid);
    const expectedDelivery = asStringField(payload.expected_delivery, 'expected_delivery');

    // 8. Assemble Canonical Order DTO
    const canonicalDTO = {
      external_order_id: externalOrderId,
      customer_name: customerName,
      customer_phone: customerPhone,
      order_total: orderTotal,
      currency: payload.currency ? String(payload.currency).toUpperCase() : 'BDT',
      payment_method: payload.payment_method ? String(payload.payment_method).toLowerCase() : 'cod',
      delivery_address: deliveryAddress,
      advance_paid: advancePaid,
      expected_delivery: expectedDelivery,
      items: normalizedItems,

      order: {
        external_id: externalOrderId,
        order_number: payload.order_number ? String(payload.order_number) : externalOrderId,
        status: payload.status ? String(payload.status) : 'processing',
        currency: payload.currency ? String(payload.currency).toUpperCase() : 'BDT',
        total_amount: orderTotal,
        subtotal_amount: subtotalAmount,
        shipping_amount: shippingAmount,
        discount_amount: discountAmount,
        advance_paid: advancePaid,
        payment_method: payload.payment_method ? String(payload.payment_method) : 'cod',
        customer_note: payload.customer_note ? String(payload.customer_note).trim() : null,
        created_at: payload.created_at || new Date().toISOString()
      },

      customer: {
        id: customer.id ? String(customer.id) : null,
        name: customerName,
        phone: customerPhone,
        email: customer.email || payload.email || null,
        shipping_address: {
          address_1: deliveryAddress || ''
        }
      },

      shipping_lines: payload.shipping_lines || [],
      coupon_lines: payload.coupon_lines || [],
      raw_meta_data: payload.meta_data || []
    };

    return {
      success: true,
      entity: 'order',
      action,
      isPing: false,
      data: canonicalDTO
    };
  }

  /**
   * Format HTTP response for custom webhook callers.
   * 
   * @param {Object} result 
   * @returns {Object} { statusCode, headers, body }
   */
  formatReply(result = {}) {
    if (result.isPing) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: {
          code: 'webhook_active',
          message: 'Custom webhook handshake verified successfully by Dialyra.',
          webhook_id: result.webhook_id || null
        }
      };
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: {
        code: 'order_received',
        status: result.order_status || 'created',
        order_id: String(result.order_id || ''),
        message: 'Order received and recorded in Dialyra.'
      }
    };
  }
}

module.exports = new CustomV1_0_0_Module();
