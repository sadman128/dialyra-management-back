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

    // Verify numeric plausibility (ITU-T E.164 standard: 7 to 15 digits)
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      return {
        isValid: false,
        error: 'INVALID_CUSTOMER_PHONE',
        field: 'customer_phone',
        message: `Validation failed: '${rawPhone}' is not a plausible phone number (must contain between 7 and 15 digits).`
      };
    }

    // 4. Required: Delivery Address (Physical delivery location)
    const address = dto.delivery_address !== undefined && dto.delivery_address !== null
      ? String(dto.delivery_address).trim()
      : '';

    if (!address || address.length < 3 || /^[\s\.\-_,]+$/.test(address)) {
      return {
        isValid: false,
        error: 'MISSING_DELIVERY_ADDRESS',
        field: 'delivery_address',
        message: 'Validation failed: Physical delivery address is required for order fulfillment.'
      };
    }

    // 5. Required: Order Line Items (At least 1 item with product identifier & quantity > 0)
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

      const qty = Number(item.quantity);
      if (isNaN(qty) || qty <= 0) {
        return {
          isValid: false,
          error: 'INVALID_ITEM_QUANTITY',
          field: `items[${i}].quantity`,
          message: `Validation failed: Quantity for product '${item.product_name || prodId}' must be greater than 0.`
        };
      }
    }

    // 6. Required: Final Order Total Given by Vendor
    if (dto.order_total === undefined || dto.order_total === null || String(dto.order_total).trim() === '') {
      return {
        isValid: false,
        error: 'MISSING_ORDER_TOTAL',
        field: 'order_total',
        message: 'Validation failed: The final order total given by vendor is missing.'
      };
    }

    const totalNum = Number(dto.order_total);
    if (isNaN(totalNum) || totalNum < 0) {
      return {
        isValid: false,
        error: 'INVALID_ORDER_TOTAL',
        field: 'order_total',
        message: 'Validation failed: The order total must be a valid non-negative number.'
      };
    }

    // All essential fields are present and valid!
    return {
      isValid: true
    };
  }
}

module.exports = new CanonicalOrderValidator();
