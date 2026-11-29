'use strict';

/**
 * URL & SSRF Security Guards
 * Validates outbound webhook / callback URLs against private IPv4/IPv6 ranges,
 * link-local metadata endpoints (169.254.169.254), loopback hosts, and unsafe protocols.
 */

const dns = require('dns').promises;
const net = require('net');

function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const cleanIp = ip.startsWith('::ffff:') ? ip.substring(7) : ip;
  const version = net.isIP(cleanIp);
  if (version === 4) {
    const parts = cleanIp.split('.').map((n) => parseInt(n, 10));
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true;                         // 0.0.0.0/8 ("this network")
    if (a === 10) return true;                        // 10.0.0.0/8 (RFC1918)
    if (a === 127) return true;                       // 127.0.0.0/8 (Loopback)
    if (a === 169 && b === 254) return true;          // 169.254.0.0/16 (Link-local / Cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168) return true;          // 192.168.0.0/16 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true;// 100.64.0.0/10 (CGNAT)
    if (a >= 224) return true;                        // Multicast / reserved
    return false;
  }
  if (version === 6) {
    const lower = cleanIp.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // Link-local fe80::/10
    return false;
  }
  return true;
}

/**
 * Validate URL format, protocol, and block internal/metadata SSRF hosts synchronously.
 *
 * @param {string} rawUrl
 * @param {Object} [opts]
 * @returns {URL}
 */
function validateSafeWebhookUrl(rawUrl, opts = {}) {
  const allowPrivate = opts.allowPrivate !== undefined
    ? Boolean(opts.allowPrivate)
    : (process.env.NODE_ENV !== 'production' && process.env.ALLOW_PRIVATE_WEBHOOK_URLS === 'true');

  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    const err = new Error('Webhook URL must be a non-empty string.');
    err.status = 400;
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    const err = new Error('Invalid webhook URL format.');
    err.status = 400;
    throw err;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Webhook URL must use http:// or https:// protocol.');
    err.status = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('Webhook URL must not embed credentials.');
    err.status = 400;
    throw err;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    if (
      hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname.endsWith('.local')
      || hostname.endsWith('.internal')
      || hostname === 'metadata.google.internal'
      || hostname === 'metadata'
    ) {
      const err = new Error('Webhook URL targeting internal or localhost host is forbidden.');
      err.status = 400;
      throw err;
    }

    // Block numeric decimal/hex/octal IP obfuscations or private IP literals
    if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
      const err = new Error('Webhook URL targeting private or link-local IP address is forbidden.');
      err.status = 400;
      throw err;
    }
    if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
      const err = new Error('Numeric/hexadecimal IP host literals are forbidden.');
      err.status = 400;
      throw err;
    }
  }

  return parsed;
}

/**
 * Perform DNS resolution check right before outbound dispatch (defends against DNS rebinding).
 *
 * @param {string} rawUrl
 * @param {Object} [opts]
 */
async function assertPublicWebhookTarget(rawUrl, opts = {}) {
  const parsed = validateSafeWebhookUrl(rawUrl, opts);
  const allowPrivate = opts.allowPrivate !== undefined
    ? Boolean(opts.allowPrivate)
    : (process.env.NODE_ENV !== 'production' && process.env.ALLOW_PRIVATE_WEBHOOK_URLS === 'true');
  if (allowPrivate) return parsed;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      const err = new Error('Webhook URL resolves to private/internal IP address.');
      err.status = 400;
      throw err;
    }
    return parsed;
  }

  const records = await dns.lookup(hostname, { all: true }).catch(() => []);
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      const err = new Error('Webhook hostname resolves to private/internal IP address.');
      err.status = 400;
      throw err;
    }
  }
  return parsed;
}

module.exports = {
  isPrivateOrReservedIp,
  validateSafeWebhookUrl,
  assertPublicWebhookTarget
};
