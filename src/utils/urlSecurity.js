'use strict';

/**
 * URL & SSRF Security Guards
 * Validates outbound webhook / callback URLs against private IPv4/IPv6 ranges,
 * link-local metadata endpoints (169.254.169.254), loopback hosts, and unsafe protocols.
 */

const dns = require('dns').promises;
const net = require('net');

function isPrivateOrReservedIpv4Parts(parts) {
  if (!Array.isArray(parts) || parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return true;
  }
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

/**
 * Parse IPv6 literal (with :: compression or trailing IPv4 dotted quad) into 8 16-bit hextets.
 * Returns null on malformed input.
 */
function parseIpv6Hextets(raw) {
  if (!raw || typeof raw !== 'string') return null;
  // Reject zone identifiers like fe80::1%eth0
  if (raw.includes('%')) return null;

  let ip = raw.toLowerCase();
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Str = ip.slice(lastColon + 1);
    if (net.isIP(ipv4Str) !== 4) return null;
    const p = ipv4Str.split('.').map((n) => parseInt(n, 10));
    const hi = ((p[0] << 8) | p[1]).toString(16);
    const lo = ((p[2] << 8) | p[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroup = (seg) => {
    if (!seg) return [];
    const parts = seg.split(':');
    if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
    return parts.map((p) => parseInt(p, 16));
  };

  if (doubleColonParts.length === 1) {
    const words = parseGroup(ip);
    return words && words.length === 8 ? words : null;
  }

  const left = parseGroup(doubleColonParts[0]);
  const right = parseGroup(doubleColonParts[1]);
  if (!left || !right) return null;
  const zeroFill = 8 - (left.length + right.length);
  if (zeroFill < 1) return null;
  return [...left, ...new Array(zeroFill).fill(0), ...right];
}

function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const cleanIp = ip.startsWith('::ffff:') && net.isIP(ip.substring(7)) === 4
    ? ip.substring(7)
    : ip;
  const version = net.isIP(cleanIp);
  if (version === 4) {
    const parts = cleanIp.split('.').map((n) => parseInt(n, 10));
    return isPrivateOrReservedIpv4Parts(parts);
  }
  if (version === 6) {
    const w = parseIpv6Hextets(cleanIp);
    if (!w) return true;

    const allZero = w.every((v) => v === 0);
    if (allZero) return true; // ::/128 Unspecified

    const isLoopback = w.slice(0, 7).every((v) => v === 0) && w[7] === 1;
    if (isLoopback) return true; // ::1/128 Loopback

    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) and NAT64 (64:ff9b::/96)
    const isIpv4Mapped = w.slice(0, 5).every((v) => v === 0) && w[5] === 0xffff;
    const isIpv4Compatible = w.slice(0, 6).every((v) => v === 0);
    const isNat64 = w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((v) => v === 0);
    if (isIpv4Mapped || isIpv4Compatible || isNat64) {
      const v4Parts = [(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff];
      return isPrivateOrReservedIpv4Parts(v4Parts);
    }

    // 6to4 (2002::/16) embeds IPv4 in w[1], w[2]
    if (w[0] === 0x2002) {
      const v4Parts = [(w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff];
      if (isPrivateOrReservedIpv4Parts(v4Parts)) return true;
    }

    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return true; // Local-use NAT64 64:ff9b:1::/48
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // Discard 100::/64
    if (w[0] === 0x2001 && w[1] === 0x0000) return true; // Teredo 2001::/32
    if ((w[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((w[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((w[0] & 0xffc0) === 0xfec0) return true; // Deprecated site-local fec0::/10
    if ((w[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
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

  let records;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch (_) {
    const err = new Error('Unable to resolve webhook hostname.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error('Webhook hostname resolved to no IP addresses.');
    err.status = 400;
    throw err;
  }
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
