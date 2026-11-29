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
   * Parse and translate incoming WooCommerce webhook payload into Canonical Order DTO.
   * 
   * @param {Object|string} rawBody - The parsed or raw JSON body.
   * @param {Object} headers - Incoming HTTP request headers.
   * @returns {Object} Parse result object.
   */
  parseRequest(rawBody, headers = {}) {
    // -------------------------------------------------------------------------
    // 1. Detect Handshake Ping (WooCommerce webhook verification)
    // -------------------------------------------------------------------------
    const topic = String(headers['x-wc-webhook-topic'] || '').toLowerCase();
    const event = String(headers['x-wc-webhook-event'] || '').toLowerCase();

    if (
      topic.includes('webhook_delivery') ||
      topic.includes('action.woocommerce_webhook_delivery') ||
      event === 'ping' ||
      (rawBody && typeof rawBody === 'object' && rawBody.webhook_id)
    ) {
      return {
        success: true,
        isPing: true,
        webhook_id: (rawBody && rawBody.webhook_id) || null,
        message: 'Handshake ping recognized.'
      };
    }

    // -------------------------------------------------------------------------
    // 2. Parse Root JSON Structure
    // -------------------------------------------------------------------------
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

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        success: false,
        error: 'INVALID_PAYLOAD_BODY',
        field: 'body',
        message: 'The webhook payload must be a non-empty JSON object.'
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
