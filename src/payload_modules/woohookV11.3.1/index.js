'use strict';

/**
 * woohookV11.3.1 - Standalone Payload Adapter Module for WooCommerce 11.3.1
 * 
 * Architectural Invariants:
 * - Pure adapter / translation service.
 * - ZERO database access or backend core imports.
 * - Translates as much vendor information as possible from WooCommerce schema
 *   into our standardized Canonical Order DTO.
 * - The Determinator (core engine) performs universal required-field verification.
 */

const {
  extractCustomerName,
  extractCustomerPhone,
  extractFormattedAddress,
  normalizeLineItems,
  normalizeShippingLines,
  normalizeCouponLines
} = require('./normalizer');

class WooHookV11_3_1_Module {
  constructor() {
    this.system = 'woocommerce';
    this.version = '11.3.1';
    this.supportedMajorVersion = '11.x';
  }

  /**
   * Detect entity ('order' | 'product' | 'ping') and action ('create' | 'update' | 'delete' | 'restore' | 'ping')
   * from WooCommerce webhook topic/event headers and payload status.
   */
  detectTopic(headers = {}, payload = {}) {
    const topic = String(headers['x-wc-webhook-topic'] || '').toLowerCase().trim();
    const event = String(headers['x-wc-webhook-event'] || '').toLowerCase().trim();

    if (
      topic.includes('webhook_delivery') ||
      topic.includes('action.woocommerce_webhook_delivery') ||
      event === 'ping' ||
      (payload && typeof payload === 'object' && payload.webhook_id)
    ) {
      return { entity: 'ping', action: 'ping' };
    }

    if (topic.startsWith('product.') || event.startsWith('product.')) {
      const sub = (topic || event).split('.')[1] || 'created';
      if (sub === 'deleted' || sub === 'trashed') return { entity: 'product', action: 'delete' };
      if (sub === 'restored') return { entity: 'product', action: 'restore' };
      if (sub === 'updated') {
        return { entity: 'product', action: payload?.status === 'trash' ? 'delete' : 'update' };
      }
      return { entity: 'product', action: 'create' };
    }

    const orderSub = (topic || event).includes('.') ? (topic || event).split('.')[1] : (event || 'created');
    if (orderSub === 'deleted' || orderSub === 'trashed') return { entity: 'order', action: 'delete' };
    if (orderSub === 'restored') return { entity: 'order', action: 'restore' };
    if (orderSub === 'updated') {
      return { entity: 'order', action: payload?.status === 'trash' ? 'delete' : 'update' };
    }
    return { entity: 'order', action: 'create' };
  }

  /**
   * Parse and translate incoming WooCommerce webhook payload into Canonical Order/Product DTO.
   * 
   * @param {Object|string} rawBody - The parsed or raw JSON body.
   * @param {Object} headers - Incoming HTTP request headers.
   * @returns {Object} Parse result object.
   */
  parseRequest(rawBody, headers = {}) {
    // 1. Parse Root JSON Structure (if string) before topic status inspection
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
        webhook_id: (payload && payload.webhook_id) || null,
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

    // 3. Product Topic Translation
    if (entity === 'product') {
      const extProdId = payload.id !== undefined && payload.id !== null ? String(payload.id).trim() : null;
      if (!extProdId) {
        return {
          success: false,
          error: 'MISSING_PRODUCT_ID',
          field: 'id',
          message: 'Product webhook payload must contain id.'
        };
      }
      const rawPrice = payload.price !== undefined && payload.price !== ''
        ? payload.price
        : (payload.regular_price !== undefined && payload.regular_price !== '' ? payload.regular_price : 0);
      return {
        success: true,
        entity: 'product',
        action,
        isPing: false,
        data: {
          external_product_id: extProdId,
          name: payload.name ? String(payload.name).trim() : `Product #${extProdId}`,
          sku: payload.sku ? String(payload.sku).trim() : null,
          price: Number(rawPrice) || 0,
          description: payload.short_description || payload.description || null,
          is_active: action !== 'delete' && payload.status !== 'trash'
        }
      };
    }

    // -------------------------------------------------------------------------
    // 3. Extract & Translate as Much Vendor Information as Available
    // -------------------------------------------------------------------------
    const externalOrderId = payload.id !== undefined && payload.id !== null
      ? String(payload.id).trim()
      : (payload.number ? String(payload.number).trim() : null);

    const billing = payload.billing || {};
    const shipping = payload.shipping || {};

    // Customer Name (billing / shipping)
    const customerName = extractCustomerName(billing, shipping);

    // Customer Phone (billing / shipping)
    const phoneData = extractCustomerPhone(billing, shipping);

    // Delivery Address
    const formattedAddress = extractFormattedAddress(shipping, billing);

    // Order Line Items
    const itemResult = normalizeLineItems(payload.line_items || []);

    // Vendor Financial Total
    const orderTotal = payload.total !== undefined && payload.total !== null && String(payload.total).trim() !== ''
      ? String(payload.total).trim()
      : null;

    // Optional lines
    const shippingLines = normalizeShippingLines(payload.shipping_lines || []);
    const couponLines = normalizeCouponLines(payload.coupon_lines || []);

    // -------------------------------------------------------------------------
    // 4. Assemble Comprehensive Canonical Order DTO
    // -------------------------------------------------------------------------
    const canonicalDTO = {
      // Top-level fast indexed fields for core backend
      external_order_id: externalOrderId,
      customer_name: customerName,
      customer_phone: phoneData.phone || null,
      order_total: orderTotal,
      currency: payload.currency ? String(payload.currency).toUpperCase() : 'BDT',
      payment_method: payload.payment_method ? String(payload.payment_method).toLowerCase() : 'cod',
      delivery_address: formattedAddress,
      items: itemResult.items,

      // Rich nested structures
      order: {
        external_id: externalOrderId,
        order_number: payload.number ? String(payload.number) : externalOrderId,
        order_key: payload.order_key ? String(payload.order_key) : null,
        status: payload.status ? String(payload.status) : 'processing',
        currency: payload.currency ? String(payload.currency).toUpperCase() : 'BDT',
        total_amount: orderTotal,
        subtotal_amount: payload.subtotal !== undefined ? String(payload.subtotal) : '0.00',
        discount_amount: payload.discount_total !== undefined ? String(payload.discount_total) : '0.00',
        shipping_amount: payload.shipping_total !== undefined ? String(payload.shipping_total) : '0.00',
        tax_amount: payload.total_tax !== undefined ? String(payload.total_tax) : '0.00',
        payment_method: payload.payment_method ? String(payload.payment_method) : 'cod',
        payment_method_title: payload.payment_method_title ? String(payload.payment_method_title) : null,
        customer_note: payload.customer_note ? String(payload.customer_note).trim() : null,
        created_at: payload.date_created || payload.date_created_gmt || null,
        modified_at: payload.date_modified || payload.date_modified_gmt || null
      },

      customer: {
        id: payload.customer_id !== undefined ? String(payload.customer_id) : null,
        name: customerName,
        phone: phoneData.phone || null,
        email: (billing.email || shipping.email || payload.email || '').trim() || null,
        billing_address: {
          first_name: billing.first_name || '',
          last_name: billing.last_name || '',
          company: billing.company || '',
          address_1: billing.address_1 || '',
          address_2: billing.address_2 || '',
          city: billing.city || '',
          state: billing.state || '',
          postcode: billing.postcode || '',
          country: billing.country || 'BD',
          email: billing.email || '',
          phone: billing.phone || ''
        },
        shipping_address: {
          first_name: shipping.first_name || '',
          last_name: shipping.last_name || '',
          company: shipping.company || '',
          address_1: shipping.address_1 || '',
          address_2: shipping.address_2 || '',
          city: shipping.city || '',
          state: shipping.state || '',
          postcode: shipping.postcode || '',
          country: shipping.country || 'BD',
          phone: shipping.phone || billing.phone || ''
        }
      },

      shipping_lines: shippingLines,
      coupon_lines: couponLines,
      raw_meta_data: Array.isArray(payload.meta_data) ? payload.meta_data : []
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
   * Format the HTTP response back to WooCommerce.
   * 
   * @param {Object} result - Execution outcome.
   * @returns {Object} { statusCode, headers, body }
   */
  formatReply(result = {}) {
    if (result.isPing) {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: {
          code: 'webhook_active',
          message: 'Webhook handshake verified successfully by Dialyra.',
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

module.exports = new WooHookV11_3_1_Module();
