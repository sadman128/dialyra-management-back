'use strict';

/**
 * Phone Number Normalizer Utility
 * Sanitizes and normalizes incoming Bangladeshi and international phone numbers.
 */

function normalizePhone(rawPhone, defaultCountryCode = '+880') {
  if (!rawPhone || typeof rawPhone !== 'string') return null;

  // Remove spaces, dashes, parentheses, dots
  const cleaned = rawPhone.replace(/[\s\-\(\)\.]/g, '').trim();
  if (!cleaned || !/\d/.test(cleaned)) return null;

  // Strip stray characters except leading '+' and digits
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return null;

  if (hasPlus) {
    return `+${digits}`;
  }

  // If starts with '00', convert to '+'
  if (digits.startsWith('00')) {
    const rest = digits.slice(2);
    return rest ? `+${rest}` : null;
  }

  // BD country-specific prefix rules when BD default or clear 8801[3-9]... pattern
  if (digits.startsWith('880') && digits.length >= 11) {
    return `+${digits}`;
  }

  // If starts with '01' (11 digits BD local number), replace leading '0' with '+880'
  if ((defaultCountryCode === '+880' || !defaultCountryCode) && /^01[3-9]\d{8}$/.test(digits)) {
    return `+880${digits.slice(1)}`;
  }

  // Fallback: prepend default country code if leading 0
  const prefix = defaultCountryCode || '+880';
  if (digits.startsWith('0')) {
    return prefix + digits.slice(1);
  }

  return prefix + digits;
}

/**
 * Format any phone number into strict 11-digit BD dial format: 01XXXXXXXXX.
 * - Strips non-digits and any leading country code (+88, 0088, or random prefix).
 * - If 10 digits starting with '1' (missing leading '0'), prepends '0'.
 * - If >= 11 digits, uses last 11 digits when starting with '01', otherwise '0' + last 10 digits when starting with '1'.
 */
function formatBdDialPhone(rawPhone) {
  const digits = String(rawPhone ?? '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length >= 11 && digits.slice(-11).startsWith('01')) return digits.slice(-11);
  const last10 = digits.slice(-10);
  return digits.length >= 10 && last10.startsWith('1') ? `0${last10}` : digits.slice(-11);
}

module.exports = { normalizePhone, formatBdDialPhone };
