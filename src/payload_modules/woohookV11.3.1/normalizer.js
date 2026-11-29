'use strict';

/**
 * Normalizer utility for woohookV11.3.1
 * Pure functions, zero external dependencies, zero database access.
 */

/**
 * Extracts and validates customer name from billing/shipping.
 * Returns null if no valid name can be determined.
 */
function safeText(val) {
  return (typeof val === 'string' || typeof val === 'number') ? String(val).trim() : '';
}

function extractCustomerName(billing = {}, shipping = {}) {
  const firstName = safeText(billing.first_name) || safeText(shipping.first_name);
  const lastName = safeText(billing.last_name) || safeText(shipping.last_name);
  const fullName = `${firstName} ${lastName}`.trim();

  // If both first and last name are empty or punctuation only, return null
  if (!fullName || /^[\s.\-_,]+$/.test(fullName)) {
    return null;
  }

  return fullName;
}

/**
 * Extracts and validates customer phone.
 * Returns { phone: string|null, isValid: boolean, digits: string }
 */
function extractCustomerPhone(billing = {}, shipping = {}) {
  const raw = safeText(billing.phone) || safeText(shipping.phone);
  if (!raw) {
    return { phone: null, isValid: false, digits: '' };
  }

  // Strip non-digits to verify numeric plausibility
  const digits = raw.replace(/\D/g, '');

  // An international phone number has between 7 and 15 digits (ITU-T E.164)
  const isValid = digits.length >= 7 && digits.length <= 15;

  return {
    phone: raw,
    isValid,
    digits
  };
}

/**
 * Extracts and validates full delivery address.
 * An order must have at least an address_1 or street/area.
 * Returns formatted string or null if missing/empty.
 */
function extractFormattedAddress(shipping = {}, billing = {}) {
  // Use shipping address first, fallback to billing
  const addr = safeText(shipping.address_1).length > 0 ? shipping : billing;

  const address1 = safeText(addr.address_1);
  const address2 = safeText(addr.address_2);
  const city = safeText(addr.city);
  const state = safeText(addr.state);
  const postcode = (addr.postcode || '').trim();
  const country = (addr.country || '').trim();

  // If there is no street address (address_1 is empty), it is not a deliverable address
  if (!address1 || /^[\s\.\-_,]+$/.test(address1)) {
    return null;
  }

  const parts = [address1, address2, city, state, postcode, country].filter(
    (p) => typeof p === 'string' && p.length > 0
  );

  const formatted = parts.join(', ');
  return formatted.length >= 3 ? formatted : null;
}

/**
 * Normalizes line items and validates each item.
 * Returns { items: Array, isValid: boolean, error?: string }
 */
function normalizeLineItems(rawItems = []) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items: [], isValid: false, error: 'MISSING_ORDER_ITEMS' };
  }

  const items = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') {
      return { items: [], isValid: false, error: 'INVALID_ITEM_STRUCTURE' };
    }

    const productId = String(item.product_id || item.id || '').trim();
    const variationId = String(item.variation_id || 0).trim();
    const productName = (item.name || item.product_name || '').trim();
    const sku = (item.sku && String(item.sku).trim().length > 0) ? String(item.sku).trim() : productId;
    const quantity = Number(item.quantity);

    // Each line item must have a valid name
    if (!productName || productName.length === 0) {
      return { items: [], isValid: false, error: 'EMPTY_PRODUCT_NAME' };
    }

    // Each line item must have a quantity > 0
    if (isNaN(quantity) || quantity <= 0) {
      return { items: [], isValid: false, error: 'INVALID_ITEM_QUANTITY' };
    }

    // Use vendor's provided financial figures (voucher/offer/discounts applied by vendor)
    const rawSubtotal = item.subtotal !== undefined && item.subtotal !== null && !isNaN(Number(item.subtotal))
      ? Number(item.subtotal)
      : (item.total !== undefined && item.total !== null && !isNaN(Number(item.total)) ? Number(item.total) : null);

    const rawPrice = item.price !== undefined && item.price !== null && !isNaN(Number(item.price))
      ? Number(item.price)
      : (rawSubtotal !== null ? Number((rawSubtotal / quantity).toFixed(2)) : 0.00);

    const calculatedSubtotal = rawSubtotal !== null ? rawSubtotal : Number((rawPrice * quantity).toFixed(2));
    const metaData = Array.isArray(item.meta_data) ? item.meta_data : [];

    items.push({
      product_id: productId || sku || `item_${i + 1}`,
      variation_id: variationId,
      sku: sku || productId,
      product_name: productName,
      quantity,
      unit_price: String(rawPrice.toFixed(2)),
      subtotal: String(calculatedSubtotal.toFixed(2)),
      total: String(calculatedSubtotal.toFixed(2)),
      meta_data: metaData
    });
  }

  return { items, isValid: true };
}

/**
 * Normalizes courier shipping lines.
 */
function normalizeShippingLines(rawLines = []) {
  if (!Array.isArray(rawLines)) return [];

  return rawLines.map((s) => ({
    id: String(s.id || ''),
    method_title: String(s.method_title || ''),
    method_id: String(s.method_id || ''),
    total: s.total !== undefined && !isNaN(Number(s.total)) ? String(s.total) : '0.00'
  }));
}

/**
 * Normalizes coupon discount lines.
 */
function normalizeCouponLines(rawCoupons = []) {
  if (!Array.isArray(rawCoupons)) return [];

  return rawCoupons.map((c) => ({
    id: String(c.id || ''),
    code: String(c.code || ''),
    discount: c.discount !== undefined && !isNaN(Number(c.discount)) ? String(c.discount) : '0.00',
    discount_tax: c.discount_tax !== undefined && !isNaN(Number(c.discount_tax)) ? String(c.discount_tax) : '0.00'
  }));
}

module.exports = {
  extractCustomerName,
  extractCustomerPhone,
  extractFormattedAddress,
  normalizeLineItems,
  normalizeShippingLines,
  normalizeCouponLines
};
