'use strict';

/**
 * Determinator Canonical Order Validator
 * 
 * Invariant:
 * Universal validation engine that inspects the translated Canonical Order DTO.
 * It is completely platform-agnostic (does not care whether the source was
 * WooCommerce, Shopify, Magento, or a custom webhook).
 * 
 * Verifies that the translated DTO contains all essential attributes
 * required for Dialyra order fulfillment and voice AI call origination.
 */

class CanonicalOrderValidator {
  /**
   * Validate that the translated Canonical Order DTO contains all required fields.
   * 
   * @param {Object} dto - The translated Canonical Order DTO from any payload module.
   * @returns {{ isValid: boolean, error?: string, field?: string, message?: string }}
   */
  validateCanonicalOrder(dto) {
    if (!dto || typeof dto !== 'object') {
      return {
        isValid: false,
        error: 'INVALID_CANONICAL_DTO',
        field: 'dto',
        message: 'The adapter module failed to produce a valid Canonical Order DTO object.'
      };
    }

    // 1. Required: External Order ID
    const orderId = dto.external_order_id !== undefined && dto.external_order_id !== null
      ? String(dto.external_order_id).trim()
      : '';

    if (!orderId || orderId.length === 0) {
      return {
        isValid: false,
        error: 'MISSING_ORDER_ID',
        field: 'external_order_id',
        message: 'Validation failed: The order identifier is missing from the translated order data.'
      };
    }

    // 2. Required: Customer Name
    const customerName = dto.customer_name !== undefined && dto.customer_name !== null
      ? String(dto.customer_name).trim()
      : '';

    if (!customerName || /^[\s\.\-_,]+$/.test(customerName)) {
      return {
        isValid: false,
        error: 'MISSING_CUSTOMER_NAME',
        field: 'customer_name',
        message: 'Validation failed: Customer name is required for order fulfillment.'
      };
    }

    // 3. Required: Customer Phone Number
    const rawPhone = dto.customer_phone !== undefined && dto.customer_phone !== null
      ? String(dto.customer_phone).trim()
      : '';

    if (!rawPhone || rawPhone.length === 0) {
      return {
        isValid: false,
        error: 'MISSING_CUSTOMER_PHONE',
        field: 'customer_phone',
        message: 'Validation failed: Customer phone number is required for voice calling.'
      };
    }

    // Verify BD 11-digit mobile number (accepts 11-digit local 01XXXXXXXXX or 13-digit 8801XXXXXXXXX)
    const digits = rawPhone.replace(/\D/g, '');
    const isValid11 = digits.length === 11 || (digits.startsWith('880') && digits.length === 13);
    if (!isValid11) {
      return {
        isValid: false,
        error: 'INVALID_CUSTOMER_PHONE',
        field: 'customer_phone',
        message: `Validation failed: '${rawPhone}' must be an 11-digit phone number (or 13 digits with 880 prefix).`
      };
    }

    // 4. Required: Order Line Items (At least 1 item with product identifier)
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      return {
        isValid: false,
        error: 'MISSING_ORDER_ITEMS',
        field: 'items',
        message: 'Validation failed: The order must contain at least 1 line item.'
      };
    }

    for (let i = 0; i < dto.items.length; i++) {
      const item = dto.items[i];
      if (!item || typeof item !== 'object') {
        return {
          isValid: false,
          error: 'INVALID_ITEM_STRUCTURE',
          field: `items[${i}]`,
          message: `Validation failed: Line item at index ${i} has an invalid data structure.`
        };
      }

      const prodId = item.product_id !== undefined && item.product_id !== null ? String(item.product_id).trim() : '';
      if (!prodId) {
        return {
          isValid: false,
          error: 'MISSING_PRODUCT_IDENTIFIER',
          field: `items[${i}].product_id`,
          message: `Validation failed: Line item '${item.product_name || `Item #${i+1}`}' is missing a product identifier.`
        };
      }
    }

    if (dto.order_total !== undefined && dto.order_total !== null && String(dto.order_total).trim() !== '') {
      const totalNum = Number(dto.order_total);
      if (isNaN(totalNum) || totalNum < 0) {
        return {
          isValid: false,
          error: 'INVALID_ORDER_TOTAL',
          field: 'order_total',
          message: 'Validation failed: The order total must be a valid non-negative number.'
        };
      }
    }

    // All essential fields are present and valid!
    return {
      isValid: true
    };
  }
}

module.exports = new CanonicalOrderValidator();
