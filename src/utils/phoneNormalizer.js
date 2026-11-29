'use strict';

/**
 * Phone Number Normalizer Utility
 * Sanitizes and normalizes incoming Bangladeshi and international phone numbers.
 */

function normalizePhone(rawPhone, defaultCountryCode = '+880') {
  if (!rawPhone || typeof rawPhone !== 'string') return null;

  // Remove spaces, dashes, parentheses
  let cleaned = rawPhone.replace(/[\s\-\(\)\.]/g, '').trim();

  // If already starts with '+', return
  if (cleaned.startsWith('+')) {
    return cleaned;
  }

  // If starts with '00', convert to '+'
  if (cleaned.startsWith('00')) {
    return '+' + cleaned.slice(2);
  }

  // If starts with '880' (without +), prepend '+'
  if (cleaned.startsWith('880')) {
    return '+' + cleaned;
  }

  // If starts with '01' (11 digits BD local number), replace leading '0' with '+880'
  if (/^01[3-9]\d{8}$/.test(cleaned)) {
    return '+880' + cleaned.slice(1);
  }

  // Fallback: prepend default country code if leading 0
  if (cleaned.startsWith('0')) {
    return defaultCountryCode + cleaned.slice(1);
  }

  return defaultCountryCode + cleaned;
}

module.exports = { normalizePhone };
