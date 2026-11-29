'use strict';

/**
 * Dashboard Data Transfer Objects (DTOs)
 * 
 * Strict Clean Architecture / DTO Pattern:
 * Encapsulates presentation data structures, defensive percentage calculations,
 * currency formatting, and guarantees contract stability between backend domain
 * and frontend clients.
 */

function formatCurrency(amount) {
  const num = Number(amount) || 0;
  return `৳ ${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatShortCurrency(amount) {
  const num = Number(amount) || 0;
  return `৳ ${num.toLocaleString('en-US', { minimumFractionDigits: 0 })}`;
}

class TimeframeStatsDTO {
  /**
   * @param {Object} params
   * @param {'today'|'last_week'|'last_month'|'last_year'|'all_time'} params.timeframeKey
   * @param {number} params.confirmed
   * @param {number} params.noAnswer
   * @param {number} params.cancelled
   * @param {number} params.inQueue
   * @param {number} params.totalCalls
   * @param {number} params.confirmedRevenue
   * @param {number} params.cancelledRevenue
   * @param {number} params.avgDurationSec
   * @param {Object} [params.peak]
   */
  constructor({
    timeframeKey,
    confirmed = 0,
    noAnswer = 0,
    cancelled = 0,
    inQueue = 0,
    totalCalls = 0,
    confirmedRevenue = 0,
    cancelledRevenue = 0,
    avgDurationSec = 0,
    peak = null
  }) {
    this.confirmed = Number(confirmed) || 0;
    this.noAnswer = Number(noAnswer) || 0;
    this.cancelled = Number(cancelled) || 0;
    this.inQueue = Number(inQueue) || 0;

    this.totalCompletedOrders = this.confirmed + this.noAnswer + this.cancelled;
    this.totalCallsWithQueue = this.totalCompletedOrders + this.inQueue;

    // Zero-division protected percentage calculations
    if (this.totalCallsWithQueue > 0) {
      this.confirmedPercent = Number(((this.confirmed / this.totalCallsWithQueue) * 100).toFixed(1));
      this.noAnswerPercent = Number(((this.noAnswer / this.totalCallsWithQueue) * 100).toFixed(1));
      this.cancelledPercent = Number(((this.cancelled / this.totalCallsWithQueue) * 100).toFixed(1));
      this.inQueuePercent = Number(((this.inQueue / this.totalCallsWithQueue) * 100).toFixed(1));
    } else {
      this.confirmedPercent = 0;
      this.noAnswerPercent = 0;
      this.cancelledPercent = 0;
      this.inQueuePercent = 0;
    }

    // Dynamic UI labels & summary text
    const displayTotal = totalCalls || this.totalCompletedOrders;
    switch (timeframeKey) {
      case 'today':
        this.label = 'Today';
        this.donutSubtitle = 'Calls Today';
        this.summaryText = peak && peak.count > 0
          ? `${displayTotal} Total Calls Today — Peak ${peak.label} (${peak.count} calls)`
          : `${displayTotal} Total Calls Today`;
        break;
      case 'last_week':
        this.label = 'Last Week';
        this.donutSubtitle = 'Past 7 Days';
        this.summaryText = peak && peak.count > 0
          ? `${displayTotal} Total Calls Past 7 Days — Peak ${peak.label} (${peak.count} calls)`
          : `${displayTotal} Total Calls Past 7 Days`;
        break;
      case 'last_month':
        this.label = 'Last Month';
        this.donutSubtitle = 'Last 30 Days';
        this.summaryText = peak && peak.count > 0
          ? `${displayTotal} Total Calls Last 30 Days — Peak ${peak.label} (${peak.count} calls)`
          : `${displayTotal} Total Calls Last 30 Days`;
        break;
      case 'last_year':
        this.label = 'Last Year';
        this.donutSubtitle = 'Past 12 Months';
        this.summaryText = peak && peak.count > 0
          ? `${displayTotal} Total Calls Past Year — Peak ${peak.label} (${peak.count} calls)`
          : `${displayTotal} Total Calls Past Year`;
        break;
      case 'all_time':
      default:
        this.label = 'All Time';
        this.donutSubtitle = 'All Time Calls';
        this.summaryText = `${displayTotal} Total Lifetime Calls — Balanced ${this.confirmedPercent.toFixed(1)}% Confirmation`;
        break;
    }

    this.queueBadge = this.inQueue > 0 ? 'Active Queue' : 'Queue Cleared';
    this.queueFootnote = this.inQueue > 0
      ? `${this.inQueue} Pending call${this.inQueue > 1 ? 's' : ''} in outbound queue`
      : `All ${displayTotal} calls processed & completed`;

    this.confirmedRevenue = Number(confirmedRevenue) || 0;
    this.confirmedRevenueFormatted = formatCurrency(this.confirmedRevenue);
    this.cancelledRevenue = Number(cancelledRevenue) || 0;
    this.cancelledRevenueFormatted = formatCurrency(this.cancelledRevenue);
    this.avgDurationSec = Math.round(Number(avgDurationSec) || 0);
  }

  toJSON() {
    return {
      label: this.label,
      confirmed: this.confirmed,
      inQueue: this.inQueue,
      noAnswer: this.noAnswer,
      cancelled: this.cancelled,
      totalCompletedOrders: this.totalCompletedOrders,
      totalCallsWithQueue: this.totalCallsWithQueue,
      confirmedPercent: this.confirmedPercent,
      noAnswerPercent: this.noAnswerPercent,
      cancelledPercent: this.cancelledPercent,
      inQueuePercent: this.inQueuePercent,
      summaryText: this.summaryText,
      donutSubtitle: this.donutSubtitle,
      queueBadge: this.queueBadge,
      queueFootnote: this.queueFootnote,
      confirmedRevenue: this.confirmedRevenue,
      confirmedRevenueFormatted: this.confirmedRevenueFormatted,
      cancelledRevenue: this.cancelledRevenue,
      cancelledRevenueFormatted: this.cancelledRevenueFormatted,
      avgDurationSec: this.avgDurationSec
    };
  }
}

class WalletRunwayDTO {
  /**
   * @param {Object} params
   * @param {number} params.balance
   * @param {number} [params.averageDailySpend]
   * @param {number} [params.businessesCount]
   */
  constructor({ balance = 2450.0, averageDailySpend = 14.25, businessesCount = 1 }) {
    const rawBalance = parseFloat(balance) || 0;
    this.balance = Number(rawBalance.toFixed(2));
    this.unit = 'BDT';

    this.capAmount = Math.max(1000.0, Math.ceil(this.balance / 1000) * 1000);
    this.usedAmount = Math.max(0, Number((this.capAmount - this.balance).toFixed(2)));
    this.availPercent = Math.min(100, Math.max(0, Number(((this.balance / this.capAmount) * 100).toFixed(1))));

    this.averageDailySpend = Number((parseFloat(averageDailySpend) || 14.25).toFixed(2));
    this.estimatedDaysRemaining = (this.balance / this.averageDailySpend).toFixed(1);
    this.businessesCount = Math.max(1, parseInt(businessesCount, 10) || 1);
    this.thresholdNotice = 'Refill alert under ৳ 100.00';
  }

  toJSON() {
    return {
      balance: this.balance,
      unit: this.unit,
      capAmount: this.capAmount,
      usedAmount: this.usedAmount,
      availPercent: this.availPercent,
      averageDailySpend: this.averageDailySpend,
      estimatedDaysRemaining: this.estimatedDaysRemaining,
      businessesCount: this.businessesCount,
      thresholdNotice: this.thresholdNotice
    };
  }
}

class RecentCallDTO {
  /**
   * @param {Object} row Raw MySQL joined row
   */
  constructor(row = {}) {
    this.id = String(row.id || '');
    this.businessId = `biz-${row.business_id || 1}`;
    this.orderId = row.order_pk ? String(row.order_pk) : String(row.id || '');
    this.externalOrderId = row.external_order_id ? String(row.external_order_id) : null;
    this.customerName = row.customer_name || 'Anonymous Customer';
    this.normalizedPhone = row.customer_phone || '+8801700000000';
    this.dtmfKey = row.dtmf_key || null;
    this.durationSec = Number(row.duration_seconds || 0);
    this.billsec = Number(row.billsec || 0);
    this.costAmount = Number(row.cost_amount || 0);

    // Canonical outcome evaluation
    if (row.customer_response === 'confirmed') {
      this.outcome = 'CONFIRMED';
    } else if (row.customer_response === 'cancelled') {
      this.outcome = 'CANCELLED';
    } else if (row.call_status === 'busy') {
      this.outcome = 'BUSY';
    } else if (row.call_status === 'failed') {
      this.outcome = 'FAILED';
    } else if (row.call_status === 'no_answer') {
      this.outcome = 'NO_ANSWER';
    } else if (row.call_status === 'completed') {
      this.outcome = 'CONFIRMED';
    } else {
      this.outcome = 'NO_ANSWER';
    }

    this.canRetry = this.outcome !== 'CONFIRMED';
    this.orderAmount = row.order_total ? formatShortCurrency(row.order_total) : '৳ 0';
    this.city = row.delivery_address
      ? (row.delivery_address.split(',').pop()?.trim() || 'Dhaka')
      : 'Dhaka';
    this.startedAt = row.created_at
      ? new Date(row.created_at).toISOString()
      : new Date().toISOString();

    // Call Recording - coming soon contract
    this.recordingUrl = null;
    this.recordingAvailable = false;
    this.recordingStatus = 'coming_soon';
  }

  toJSON() {
    return {
      id: this.id,
      businessId: this.businessId,
      orderId: this.orderId,
      externalOrderId: this.externalOrderId,
      customerName: this.customerName,
      normalizedPhone: this.normalizedPhone,
      dtmfKey: this.dtmfKey,
      durationSec: this.durationSec,
      billsec: this.billsec,
      costAmount: this.costAmount,
      outcome: this.outcome,
      canRetry: this.canRetry,
      orderAmount: this.orderAmount,
      city: this.city,
      startedAt: this.startedAt,
      recordingUrl: this.recordingUrl,
      recordingAvailable: this.recordingAvailable,
      recordingStatus: this.recordingStatus
    };
  }
}

class DashboardMetricsDTO {
  /**
   * @param {Object} params
   * @param {number} params.businessId
   * @param {Object.<string, TimeframeStatsDTO>} params.timeframes
   * @param {WalletRunwayDTO} params.wallet
   * @param {RecentCallDTO[]} params.recentCalls
   */
  constructor({ businessId, timeframes, wallet, recentCalls = [] }) {
    this.success = true;
    this.business_id = Number(businessId) || 1;
    this.timeframes = timeframes;
    this.wallet = wallet;
    this.recent_calls = recentCalls;
  }

  toJSON() {
    const serializedTimeframes = {};
    for (const [key, dto] of Object.entries(this.timeframes)) {
      serializedTimeframes[key] = dto.toJSON ? dto.toJSON() : dto;
    }

    return {
      success: this.success,
      business_id: this.business_id,
      timeframes: serializedTimeframes,
      wallet: this.wallet.toJSON ? this.wallet.toJSON() : this.wallet,
      recent_calls: this.recent_calls.map((c) => (c.toJSON ? c.toJSON() : c))
    };
  }
}

class DashboardSummaryDTO {
  /**
   * @param {Object} params
   * @param {number} params.businessId
   * @param {number} params.totalCalls
   * @param {number} params.confirmedCalls
   * @param {number} params.cancelledCalls
   * @param {number} params.noAnswerCalls
   * @param {number} params.inQueue
   * @param {number} params.confirmedRevenue
   */
  constructor({
    businessId,
    totalCalls = 0,
    confirmedCalls = 0,
    cancelledCalls = 0,
    noAnswerCalls = 0,
    inQueue = 0,
    confirmedRevenue = 0
  }) {
    this.success = true;
    this.business_id = Number(businessId) || 1;
    this.total_calls = Number(totalCalls) || 0;
    this.confirmed_calls = Number(confirmedCalls) || 0;
    this.cancelled_calls = Number(cancelledCalls) || 0;
    this.no_answer_calls = Number(noAnswerCalls) || 0;
    this.in_queue = Number(inQueue) || 0;
    this.confirmed_revenue = Number(confirmedRevenue) || 0;
  }

  toJSON() {
    return {
      success: this.success,
      business_id: this.business_id,
      total_calls: this.total_calls,
      confirmed_calls: this.confirmed_calls,
      cancelled_calls: this.cancelled_calls,
      no_answer_calls: this.no_answer_calls,
      in_queue: this.in_queue,
      confirmed_revenue: this.confirmed_revenue
    };
  }
}

module.exports = {
  TimeframeStatsDTO,
  WalletRunwayDTO,
  RecentCallDTO,
  DashboardMetricsDTO,
  DashboardSummaryDTO
};
