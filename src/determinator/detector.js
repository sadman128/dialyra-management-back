'use strict';

/**
 * Determinator Detector Engine
 * 
 * 3-Tier Platform & Version Detection:
 * 1. URL Path Platform Tag (e.g. /webhook/woocommerce-11-3-1/:code or /webhook/custom/:code)
 * 2. Store Database Configuration (req.business.platform & req.business.platform_version)
 * 3. HTTP Request Headers & Payload Fingerprinting (x-wc-webhook-source, User-Agent, body shape)
 */

class WebhookDetector {
  /**
   * Parse platform tag into system and semver string.
   * Examples:
   *  - 'woocommerce-11-3-1' -> { system: 'woocommerce', version: '11.3.1' }
   *  - 'woocommerce11-3-1'  -> { system: 'woocommerce', version: '11.3.1' }
   *  - 'woocommerce-11.3.1' -> { system: 'woocommerce', version: '11.3.1' }
   *  - 'woocommerce'        -> { system: 'woocommerce', version: '11.3.1' }
   *  - 'shopify-2026-10'    -> { system: 'shopify', version: '2026.10' }
   *  - 'custom'             -> { system: 'custom', version: '1.0.0' }
   * 
   * @param {string} tag 
   * @returns {{ system: string, version: string }|null}
   */
  parsePlatformTag(tag) {
    if (!tag || typeof tag !== 'string') return null;
    const clean = tag.trim().toLowerCase();
    if (!clean) return null;

    if (clean === 'custom') {
      return { system: 'custom', version: '1.0.0' };
    }

    // Match leading letters (system name), optional separator (- or _), and version
    // E.g. "woocommerce-11-3-1", "woocommerce11-3-1", "shopify-2026-10"
    const match = clean.match(/^([a-z]+)(?:[-_]([0-9].*)|([0-9].*))?$/);
    if (match) {
      const system = match[1];
      const rawVer = match[2] || match[3];
      let version = '11.3.1'; // Standard default baseline for WooCommerce
      if (rawVer) {
        version = rawVer.replace(/[-_]/g, '.');
      }
      return { system, version };
    }

    return { system: clean, version: '1.0.0' };
  }

  /**
   * Sniff system and version using the 3-Tier detection hierarchy.
   * 
   * @param {Object} req - Express request object.
   * @returns {{ system: string, version: string }}
   */
  detect(req) {
    // -------------------------------------------------------------------------
    // TIER 1: Path Platform Tag (Explicit URL parameter)
    // -------------------------------------------------------------------------
    const tag = req.params?.platform_tag || req.platform_tag || req.query?.platform_tag;
    if (tag) {
      const parsed = this.parsePlatformTag(tag);
      if (parsed) {
        return parsed;
      }
    }

    // -------------------------------------------------------------------------
    // TIER 2: Merchant Store Settings (From authenticated business record)
    // -------------------------------------------------------------------------
    if (req.business && req.business.platform) {
      const sys = String(req.business.platform).toLowerCase().trim();
      let ver = req.business.platform_version ? String(req.business.platform_version).trim() : null;
      if (!ver) {
        ver = sys === 'custom' ? '1.0.0' : '11.3.1';
      }
      return {
        system: sys,
        version: ver
      };
    }

    // -------------------------------------------------------------------------
    // TIER 3: HTTP Header & Payload Fingerprint Sniffing (Fallback)
    // -------------------------------------------------------------------------
    const headers = req.headers || {};
    const body = req.body || {};
    const query = req.query || {};

    const userAgent = String(headers['user-agent'] || '');
    const wcSource = headers['x-wc-webhook-source'];
    const wcTopic = headers['x-wc-webhook-topic'];
    const wcVersionHeader = headers['x-wc-webhook-version'];

    let isWooCommerce = 
      Boolean(wcSource) || 
      Boolean(wcTopic) || 
      userAgent.toLowerCase().includes('woocommerce') || 
      userAgent.toLowerCase().includes('hookshot') ||
      query.platform === 'woocommerce';

    if (!isWooCommerce) {
      if (
        (body.order_key && String(body.order_key).toLowerCase().startsWith('wc_')) ||
        (Array.isArray(body.line_items) && body.billing && (body.id || body.total)) ||
        (body.webhook_id !== undefined && Object.keys(body).length <= 3)
      ) {
        isWooCommerce = true;
      }
    }

    if (isWooCommerce) {
      let version = '11.3.1';

      const uaMatch = userAgent.match(/WooCommerce\/([0-9]+(?:\.[0-9]+)*)/i);
      if (uaMatch && uaMatch[1]) {
        version = uaMatch[1];
      } else if (wcVersionHeader) {
        version = String(wcVersionHeader).trim();
      }

      return {
        system: 'woocommerce',
        version: version
      };
    }

    // Unrecognized platform
    return {
      system: 'unknown',
      version: 'unknown'
    };
  }
}

module.exports = new WebhookDetector();
