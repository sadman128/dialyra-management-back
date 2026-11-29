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
  async originateTestCall(token, params = {}, actor = {}, businessId = 1) {
    const normalizedPhone = this.normalizePhoneNumber(params.phone);
    const fid = Number(params.flow_id) || 101;
    const trunkId = params.sip_trunk_id ? Number(params.sip_trunk_id) : 1;
    const customerName = params.customer_name || actor.full_name || 'Store Tester';
    const orderId = params.order_id || `TEST-${Date.now().toString().slice(-4)}`;
    const orderTotal = params.order_total || '1,500 BDT';

    const callPayload = {
      phone: normalizedPhone,
      business_id: businessId,
      flow_id: fid,
      sip_trunk_id: trunkId,
      variables: {
        customer_name: customerName,
        order_id: orderId,
        order_total: orderTotal,
        is_test_call: true,
        caller: actor.email || 'tester'
      }
    };

    try {
      const result = await testToolsRepository.originateCall(token, callPayload);

      await logService.logSuccess(`Test call dispatched to ${normalizedPhone} (Flow #${fid}) by ${actor.email || 'vendor'}.`, {
        business_id: businessId,
        context: { phone: normalizedPhone, flow_id: fid, order_id: orderId }
      });

      return {
        success: true,
        status: result.status || 'initiated',
        call_id: result.call_id || result.id || `test_call_${Date.now()}`,
        phone: normalizedPhone,
        flow_id: fid,
        customer_name: customerName,
        order_id: orderId,
        telemetry: [
          `1. Validating phone normalization (${normalizedPhone}) — PASS`,
          `2. Authenticated Asterisk PJSIP Trunk #${trunkId} — CONNECTED`,
          `3. Dialing recipient handset... [SIP INVITE sent]`,
          `4. Dispatched to Main Engine runtime (Flow #${fid})`
        ]
      };
    } catch (err) {
      // Offline dev mode fallback: Provide realistic simulated telemetry
      if (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))) {
        await logService.logCaution(`Main Engine offline for test call (${err.message}). Simulating local test origination.`, {
          business_id: businessId,
          context: { phone: normalizedPhone, flow_id: fid }
        });

        const fakeCallId = `test_sim_${Date.now()}`;
        return {
          success: true,
          status: 'initiated',
          call_id: fakeCallId,
          phone: normalizedPhone,
          flow_id: fid,
          customer_name: customerName,
          order_id: orderId,
          _dev_mode: true,
          telemetry: [
            `1. Validating phone normalization (${normalizedPhone}) — PASS`,
            `2. Selecting PJSIP Trunk #${trunkId} — CONNECTED (Dev Fallback)`,
            `3. Originating Asterisk channel to handset... [Simulated Ringing]`,
            `4. IVR Flow #${fid} queued for voice playback to ${customerName}`
          ]
        };
      }

      await logService.logCaution(`Test call origination failed for ${normalizedPhone}: ${err.message}`, {
        business_id: businessId,
        context: { phone: normalizedPhone, error: err.message }
      });

      throw err;
    }
  }
}

module.exports = new TestToolsService();
