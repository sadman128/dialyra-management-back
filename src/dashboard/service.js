'use strict';

/**
 * Dashboard Service
 * 
 * Strict Domain Service & Senior Software Engineering Patterns:
 * Consumes consolidated SQL JOIN queries from DashboardRepository, instantiates
 * strongly typed custom DTOs, and encapsulates business calculation rules.
 * 
 * Benefits:
 * - Reduced database roundtrips from 14+ queries to 2 queries per dashboard load.
 * - Custom DTOs enforce data contracts and defend against runtime mutations or malformed payloads.
 */

const dashboardRepository = require('./repository');
const billingService = require('../billing/service');
const {
  TimeframeStatsDTO,
  WalletRunwayDTO,
  RecentCallDTO,
  DashboardMetricsDTO,
  DashboardSummaryDTO
} = require('./dto');

class DashboardService {
  /**
   * Compute comprehensive dashboard metrics using custom DTOs and unified JOINs.
   * 
   * @param {string} token - Authenticated Bearer JWT
   * @param {Object} user - Decoded JWT user profile
   * @param {number} businessId - Active store context
   * @returns {Promise<DashboardMetricsDTO>}
   */
  async getDashboardMetrics(token, user = {}, businessId = 1) {
    const targetBusinessId = (businessId === null || businessId === undefined)
      ? 0
      : (parseInt(businessId, 10) || 0);

    // 1. Concurrently fetch unified metrics row (JOIN), recent calls (JOIN), and wallet credits
    const [row, rawCalls, billingResult] = await Promise.all([
      dashboardRepository.getUnifiedMetrics(targetBusinessId),
      dashboardRepository.getRecentCalls(targetBusinessId, 5),
      token ? billingService.getBalance(token, user, targetBusinessId).catch(() => null) : null
    ]);

    const inQueueCount = Number(row.in_queue || 0);

    // Peak metadata
    const todayPeak = (row.peak_today_count && row.peak_today_count > 0) ? {
      label: `at ${String(row.peak_today_hour).padStart(2, '0')}:00`,
      count: Number(row.peak_today_count)
    } : null;

    const periodicPeak = (row.peak_day_count && row.peak_day_count > 0) ? {
      label: row.peak_day_name,
      count: Number(row.peak_day_count)
    } : null;

    // 2. Instantiate strongly-typed custom TimeframeStatsDTO for each period
    const todayDTO = new TimeframeStatsDTO({
      timeframeKey: 'today',
      confirmed: row.today_confirmed,
      noAnswer: row.today_no_answer,
      cancelled: row.today_cancelled,
      inQueue: inQueueCount,
      totalCalls: row.today_total,
      confirmedRevenue: row.today_confirmed_revenue,
      cancelledRevenue: row.today_cancelled_revenue,
      avgDurationSec: row.today_avg_duration,
      peak: todayPeak
    });

    const weekDTO = new TimeframeStatsDTO({
      timeframeKey: 'last_week',
      confirmed: row.week_confirmed,
      noAnswer: row.week_no_answer,
      cancelled: row.week_cancelled,
      inQueue: inQueueCount,
      totalCalls: row.week_total,
      confirmedRevenue: row.week_confirmed_revenue,
      cancelledRevenue: row.week_cancelled_revenue,
      avgDurationSec: row.week_avg_duration,
      peak: periodicPeak
    });

    const monthDTO = new TimeframeStatsDTO({
      timeframeKey: 'last_month',
      confirmed: row.month_confirmed,
      noAnswer: row.month_no_answer,
      cancelled: row.month_cancelled,
      inQueue: inQueueCount,
      totalCalls: row.month_total,
      confirmedRevenue: row.month_confirmed_revenue,
      cancelledRevenue: row.month_cancelled_revenue,
      avgDurationSec: row.month_avg_duration,
      peak: periodicPeak
    });

    const yearDTO = new TimeframeStatsDTO({
      timeframeKey: 'last_year',
      confirmed: row.year_confirmed,
      noAnswer: row.year_no_answer,
      cancelled: row.year_cancelled,
      inQueue: inQueueCount,
      totalCalls: row.year_total,
      confirmedRevenue: row.year_confirmed_revenue,
      cancelledRevenue: row.year_cancelled_revenue,
      avgDurationSec: row.year_avg_duration,
      peak: periodicPeak
    });

    const allTimeDTO = new TimeframeStatsDTO({
      timeframeKey: 'all_time',
      confirmed: row.all_time_confirmed,
      noAnswer: row.all_time_no_answer,
      cancelled: row.all_time_cancelled,
      inQueue: inQueueCount,
      totalCalls: row.all_time_total,
      confirmedRevenue: row.all_time_confirmed_revenue,
      cancelledRevenue: row.all_time_cancelled_revenue,
      avgDurationSec: row.all_time_avg_duration,
      peak: null
    });

    const timeframes = {
      today: todayDTO,
      last_week: weekDTO,
      last_month: monthDTO,
      last_year: yearDTO,
      all_time: allTimeDTO
    };

    // 3. Instantiate WalletRunwayDTO
    const rawBalance = billingResult ? billingResult.balance : 0;
    const weeklySpend = Number(row.week_total_spend) || 0;
    const averageDailySpend = weeklySpend > 0 ? Number((weeklySpend / 7).toFixed(2)) : 0;

    const walletDTO = new WalletRunwayDTO({
      balance: rawBalance,
      averageDailySpend,
      businessesCount: row.total_businesses || 1
    });

    // 4. Instantiate RecentCallDTO list
    const recentCalls = rawCalls.map((c) => new RecentCallDTO(c));

    // 5. Construct master DashboardMetricsDTO
    return new DashboardMetricsDTO({
      businessId: targetBusinessId,
      timeframes,
      wallet: walletDTO,
      recentCalls
    });
  }

  /**
   * Fast high-level summary utilizing custom DashboardSummaryDTO.
   * 
   * @param {number} businessId 
   * @returns {Promise<DashboardSummaryDTO>}
   */
  async getQuickSummary(businessId = 1) {
    const targetBusinessId = (businessId === null || businessId === undefined)
      ? 0
      : (parseInt(businessId, 10) || 0);
    const row = await dashboardRepository.getQuickSummary(targetBusinessId);

    return new DashboardSummaryDTO({
      businessId: targetBusinessId,
      totalCalls: row.total_calls,
      confirmedCalls: row.confirmed_calls,
      cancelledCalls: row.cancelled_calls,
      noAnswerCalls: row.no_answer_calls,
      inQueue: row.in_queue,
      confirmedRevenue: row.confirmed_revenue
    });
  }

  /**
   * Get formatted recent calls DTO list.
   * 
   * @param {number} businessId 
   * @param {number} limit 
   * @returns {Promise<Array<RecentCallDTO>>}
   */
  async getRecentCalls(businessId = 1, limit = 5) {
    const rawCalls = await dashboardRepository.getRecentCalls(businessId, limit);
    return rawCalls.map((c) => new RecentCallDTO(c));
  }
}

module.exports = new DashboardService();
