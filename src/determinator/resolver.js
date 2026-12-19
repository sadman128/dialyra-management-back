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

const fs = require('fs');
const path = require('path');

function compareSemverDesc(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

class ModuleResolver {
  constructor() {
    this.modules = this._discoverModules();
  }

  /**
   * Dynamically scan backend/src/payload_modules/<dir>/index.js at boot.
   * Groups loaded adapters by `system` and `version` with zero hardcoding.
   */
  _discoverModules() {
    const registry = {};
    const modulesDir = path.join(__dirname, '..', 'payload_modules');
    if (!fs.existsSync(modulesDir)) return registry;

    const entries = fs.readdirSync(modulesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const indexPath = path.join(modulesDir, entry.name, 'index.js');
      if (!fs.existsSync(indexPath)) continue;

      try {
        const mod = require(indexPath);
        const sys = String(mod?.system || '').toLowerCase().trim();
        const ver = String(mod?.version || '').trim();
        if (!sys || !ver || typeof mod.parseRequest !== 'function') {
          console.warn(`[Determinator] Skipping invalid payload module at ${entry.name}`);
          continue;
        }
        if (!registry[sys]) registry[sys] = {};
        registry[sys][ver] = mod;
      } catch (err) {
        console.warn(`[Determinator] Failed to load payload module ${entry.name}: ${err.message}`);
      }
    }
    return registry;
  }

  /**
   * Return available platforms and sorted versions for frontend dropdowns.
   * @returns {Record<string, string[]>}
   */
  getAvailableModules() {
    const result = {};
    for (const [sys, versionsMap] of Object.entries(this.modules)) {
      result[sys] = Object.keys(versionsMap).sort(compareSemverDesc);
    }
    return result;
  }

  /**
   * Resolve appropriate payload module based on system and version.
   * 
   * @param {string} system - e.g. "woocommerce", "custom"
   * @param {string} version - e.g. "11.3.1", "1.0.0"
   * @returns {Object} Payload module instance implementing IPayloadModule.
   */
  resolve(system, version) {
    const sys = String(system || '').toLowerCase().trim();
    const ver = String(version || '').trim();
    const platformModules = this.modules[sys];

    if (!platformModules) {
      const supported = Object.keys(this.modules).map((s) => `'${s}'`).join(', ');
      const err = new Error(`Unsupported platform '${system}'. Supported platforms: ${supported || 'none'}.`);
      err.code = 'UNSUPPORTED_PLATFORM';
      err.statusCode = 400;
      throw err;
    }

    // Custom modules: exact version match required; fallback only if that module file is missing
    if (sys === 'custom') {
      if (ver && platformModules[ver]) {
        return platformModules[ver];
      }
      const available = Object.keys(platformModules).sort(compareSemverDesc);
      if (available.length > 0 && !ver) {
        return platformModules[available[0]];
      }
      if (available.length > 0 && ver) {
        const err = new Error(`Custom module version '${ver}' is not installed. Available: ${available.join(', ')}.`);
        err.code = 'MODULE_VERSION_MISMATCH';
        err.statusCode = 400;
        throw err;
      }
    }

    // WooCommerce: 4-Tier SemVer Cascade with 12.x+ boundary rejection
    if (sys === 'woocommerce') {
      const parts = ver.split('.').map((p) => parseInt(p, 10));
      const major = !isNaN(parts[0]) ? parts[0] : 11;

      if (major >= 12) {
        const err = new Error(
          `MODULE_VERSION_MISMATCH: WooCommerce ${version} requires a dedicated major version adapter. Active adapter supports 11.x only.`
        );
        err.code = 'MODULE_VERSION_MISMATCH';
        err.statusCode = 400;
        throw err;
      }

      if (platformModules[ver]) {
        return platformModules[ver];
      }

      if (major === 11 && platformModules['11.3.1']) {
        return platformModules['11.3.1'];
      }
    }

    // Generic exact match for any other dynamically added platform
    if (ver && platformModules[ver]) {
      return platformModules[ver];
    }

    const err = new Error(`No compatible payload adapter found for ${system} ${version}`);
    err.code = 'ADAPTER_NOT_FOUND';
    err.statusCode = 400;
    throw err;
  }
}

module.exports = new ModuleResolver();
