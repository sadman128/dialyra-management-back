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

module.exports = { normalizePhone };
