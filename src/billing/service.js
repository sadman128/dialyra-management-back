'use strict';

/**
 * Billing Service
 * Business logic for prepaid wallet balance inspections.
 * 
 * Rules:
 * - Wallet balances are strictly managed by Main Engine administrators.
 * - This service provides read-only authenticated balance access for merchants.
 * - Multi-tenant isolation: strictly verifies user identity and business scoping.
 * - Delegates all external network queries to BillingRepository.
 */

const billingRepository = require('./repository');
const logService = require('../log/service');
const { envInt } = require('../config/env');

const BALANCE_CACHE_TTL_MS = envInt('BILLING_BALANCE_CACHE_TTL_MS', 30 * 60 * 1000, { min: 1000 }); // 30 minutes per user
const userBalanceCache = new Map();

class BillingService {
  /**
   * Fetch current prepaid balance and credit status for the authenticated user and business.
   * Cached per user for 30 minutes unless `forceSync` is true.
   * 
   * @param {string} token - Authenticated Bearer JWT
   * @param {Object} user - Decoded user profile { id, email, role }
   * @param {number} businessId - Active business scope
   * @param {boolean} [forceSync=false] - Bypass cache and sync from Main Engine
   * @returns {Promise<Object>} Formatted wallet balance DTO
   */
  async getBalance(token, user = {}, businessId = 1, forceSync = false) {
    if (!token) {
      const err = new Error('Authentication token is required to inspect wallet balance.');
      err.status = 401;
      throw err;
    }

    const cacheKey = String(user.id || user.email || token);
    if (!forceSync) {
      const cached = userBalanceCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }
    }

    try {
      const data = await billingRepository.fetchMyCredits(token);

      await logService.logSuccess(`Wallet balance retrieved for user #${user.id} (${user.email}) in business #${businessId}: ${data.balance} ${data.unit || 'BDT'}.`, {
        business_id: businessId,
        context: { user_id: user.id, email: user.email, balance: data.balance }
      });

      const result = {
        success: true,
        balance: data.balance || '0.00',
        available_credit: data.available_credit || data.balance || '0.00',
        unit: data.unit || 'BDT',
        billing_account: data.billing_account || {
          business_id: businessId,
          stuff_user_id: user.id,
          wallet_exists: true,
          ready_for_billing: true
        }
      };
      userBalanceCache.set(cacheKey, { data: result, expiresAt: Date.now() + BALANCE_CACHE_TTL_MS });
      return result;
    } catch (err) {
      // Offline Development Fallback: Only outside production when Main Engine is disconnected
      if (
        process.env.NODE_ENV !== 'production'
        && err.message
        && (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))
      ) {
        return {
          success: true,
          balance: '2450.00',
          available_credit: '2450.00',
          unit: 'BDT',
          billing_account: {
            source: 'primary_business_owner',
            business_id: businessId,
            stuff_user_id: user.id || 1,
            wallet_exists: true,
            ready_for_billing: true,
            max_daily_budget_cents: null,
            auto_recharge_threshold_cents: null,
            _dev_fallback: true
          }
        };
      }

      await logService.logCaution(`Billing balance fetch error: ${err.message}`, {
        business_id: businessId,
        context: { error: err.message, status: err.status }
      });

      throw err;
    }
  }
}

module.exports = new BillingService();
