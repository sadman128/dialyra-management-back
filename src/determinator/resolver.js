'use strict';

/**
 * Determinator Resolver Engine
 * 
 * 4-Tier SemVer Cascade:
 * - Tier 1: Exact patch match (e.g. 11.3.1 -> woohookV11.3.1)
 * - Tier 2: Minor match (e.g. 11.3.x -> woohookV11.3.1)
 * - Tier 3: Major line fallback (11.x -> woohookV11.3.1)
 * - Tier 4: Major boundary rejection (e.g. 12.x -> Strictly rejected)
 */

const path = require('path');

class ModuleResolver {
  constructor() {
    // Registry of loaded payload modules
    this.modules = {
      woocommerce: {
        '11.3.1': require('../payload_modules/woohookV11.3.1/index')
      },
      custom: {
        '1.0.0': require('../payload_modules/customV1.0.0/index')
      }
    };
  }

  /**
   * Resolve appropriate payload module based on system and version.
   * 
   * @param {string} system - e.g. "woocommerce", "custom"
   * @param {string} version - e.g. "11.3.1", "1.0.0"
   * @returns {Object} Payload module instance implementing IPayloadModule.
   */
  resolve(system, version) {
    const sys = String(system || '').toLowerCase();
    const ver = String(version || '').trim();

    if (sys === 'custom') {
      return this.modules.custom['1.0.0'];
    }

    if (sys !== 'woocommerce') {
      const err = new Error(`Unsupported platform '${system}'. Supported platforms: 'woocommerce', 'custom'.`);
      err.code = 'UNSUPPORTED_PLATFORM';
      err.statusCode = 400;
      throw err;
    }

    // Parse major and minor version numbers
    const parts = ver.split('.').map((p) => parseInt(p, 10));
    const major = !isNaN(parts[0]) ? parts[0] : 11;
    const minor = !isNaN(parts[1]) ? parts[1] : 3;

    // Strict Major Version Boundary: Reject 12.x and above
    if (major >= 12) {
      const err = new Error(
        `MODULE_VERSION_MISMATCH: WooCommerce ${version} requires a dedicated major version adapter. Active adapter supports 11.x only.`
      );
      err.code = 'MODULE_VERSION_MISMATCH';
      err.statusCode = 400;
      throw err;
    }

    // Tier 1: Exact match
    if (this.modules.woocommerce[ver]) {
      return this.modules.woocommerce[ver];
    }

    // Tier 2 & 3: 11.x fallback to woohookV11.3.1
    if (major === 11) {
      return this.modules.woocommerce['11.3.1'];
    }

    const err = new Error(`No compatible payload adapter found for ${system} ${version}`);
    err.code = 'ADAPTER_NOT_FOUND';
    err.statusCode = 400;
    throw err;
  }
}

module.exports = new ModuleResolver();
