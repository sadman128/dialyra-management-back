'use strict';

/**
 * Test Tools Service
 * 
 * Business logic for originating real-world test phone calls to verify IVR flows,
 * TTS speech synthesis, and DTMF keypad detection on physical handsets.
 * 
 * Rules:
 * - Phone numbers are strictly normalized to E.164 international format (+880 for BD).
 * - Delegates channel origination to TestToolsRepository.
 * - Generates real-time telemetry steps for the frontend console.
 */

const testToolsRepository = require('./repository');
const logService = require('../log/service');
const db = require('../config/database');
const { sanitizeId } = require('../utils/validation');

class TestToolsService {
  /**
   * Normalize input phone number to standard E.164.
   * 
   * @param {string} rawPhone
   * @returns {string} E.164 normalized phone e.g. "+8801712345678"
   */
  normalizePhoneNumber(rawPhone) {
    if (!rawPhone || typeof rawPhone !== 'string') {
      const err = new Error('Destination phone number is required.');
      err.status = 400;
      throw err;
    }

    // Strip whitespace, hyphens, parentheses
    const cleaned = rawPhone.replace(/[\s\-\(\)]/g, '').trim();

    if (!cleaned) {
      const err = new Error('Destination phone number cannot be empty.');
      err.status = 400;
      throw err;
    }

    // Bangladesh local format: 01xxxxxxxxx (11 digits)
    if (/^01[3-9]\d{8}$/.test(cleaned)) {
      return `+88${cleaned}`;
    }

    // Bangladesh without plus: 8801xxxxxxxxx (13 digits)
    if (/^8801[3-9]\d{8}$/.test(cleaned)) {
      return `+${cleaned}`;
    }

    // Already E.164 format: +8801xxxxxxxxx
    if (/^\+8801[3-9]\d{8}$/.test(cleaned)) {
      return cleaned;
    }

    // Generic international E.164: + followed by 7-15 digits
    if (/^\+[1-9]\d{6,14}$/.test(cleaned)) {
      return cleaned;
    }

    const err = new Error(`Invalid destination phone number '${rawPhone}'. Expected valid 11-digit Bangladesh mobile or international E.164 format.`);
    err.status = 400;
    throw err;
  }

  /**
   * Originate a live test call to a destination phone number.
   * 
   * @param {string} token - Authenticated Bearer JWT
   * @param {Object} params
   * @param {string} params.phone - Handset phone number
   * @param {number|string} [params.flow_id] - IVR flow to execute
   * @param {string} [params.customer_name] - Mock customer name
   * @param {string} [params.order_id] - Mock order ID
   * @param {string} [params.order_total] - Mock total in BDT
   * @param {number|string} [params.sip_trunk_id] - Carrier trunk ID
   * @param {Object} actor - Authenticated user details
   * @param {number} businessId - Active business scope
   * @returns {Promise<Object>}
   */
  async originateTestCall(token, params = {}, actor = {}, businessId) {
    const bizId = sanitizeId(businessId);
    if (!bizId) {
      const err = new Error('Valid business context is required.');
      err.status = 403;
      throw err;
    }
    const normalizedPhone = this.normalizePhoneNumber(params.phone);

    let fid = 101;
    if (params.flow_id !== undefined && params.flow_id !== null && String(params.flow_id).trim() !== '') {
      const parsedFlowId = sanitizeId(params.flow_id);
      if (!parsedFlowId) {
        const err = new Error('flow_id must be a positive integer.');
        err.status = 400;
        throw err;
      }
      fid = parsedFlowId;
    }

    const customerName = (typeof params.customer_name === 'string' && params.customer_name.trim()) ? params.customer_name.trim() : (actor.full_name || 'Store Tester');
    const orderTotal = (typeof params.order_total === 'string' || typeof params.order_total === 'number') ? String(params.order_total) : '1500';

    const [bsRows] = await db.query(
      'SELECT `dialyra_token` FROM `business_settings` WHERE `external_business_id` = ? OR `id` = ? LIMIT 1',
      [bizId, bizId]
    );
    const accessToken = bsRows?.[0]?.dialyra_token || token;

    const callPayload = {
      phone: normalizedPhone,
      flow_id: fid,
      customer_name: customerName,
      order_total: orderTotal,
    };

    try {
      const result = await testToolsRepository.originateCall(accessToken, callPayload);

      await logService.logSuccess(`Test call dispatched to ${normalizedPhone} (Flow #${fid}) by ${actor.email || 'vendor'}.`, {
        business_id: bizId,
        context: { phone: normalizedPhone, flow_id: fid }
      });

      return {
        success: true,
        status: result.status || 'initiated',
        call_id: result.call_id || result.id || `test_call_${Date.now()}`,
        phone: normalizedPhone,
        flow_id: fid,
        customer_name: customerName,
        telemetry: [
          `1. Validating phone normalization (${normalizedPhone}) — PASS`,
          `2. Dialing recipient handset... [SIP INVITE sent]`,
          `3. Dispatched to Main Engine runtime (Flow #${fid})`
        ]
      };
    } catch (err) {
      await logService.logError(`Test call failed for ${normalizedPhone} (Flow #${fid}): ${err.message}`, {
        business_id: bizId,
        context: { phone: normalizedPhone, flow_id: fid }
      });
      throw err;
    }
  }
}

module.exports = new TestToolsService();
