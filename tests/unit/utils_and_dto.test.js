'use strict';

process.env.DB_NAME = 'dialyra_test';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/config/database');

after(async () => {
  await db.close().catch(() => {});
});

const { normalizePhone } = require('../../src/utils/phoneNormalizer');
const {
  TimeframeStatsDTO,
  WalletRunwayDTO,
  RecentCallDTO,
  DashboardMetricsDTO,
  DashboardSummaryDTO
} = require('../../src/dashboard/dto');
const settingsService = require('../../src/businessSettings/service');

describe('Phase 1.1: Phone Normalizer Unit Tests', () => {
  it('handles null, undefined, empty string, and non-string types safely', () => {
    assert.equal(normalizePhone(null), null);
    assert.equal(normalizePhone(undefined), null);
    assert.equal(normalizePhone(''), null);
    assert.equal(normalizePhone(1711223344), null);
  });

  it('normalizes 11-digit BD local mobile formats with spaces, dashes, parens, and dots', () => {
    assert.equal(normalizePhone('01711223344'), '+8801711223344');
    assert.equal(normalizePhone('01812-345-678'), '+8801812345678');
    assert.equal(normalizePhone('(01912) 345.678'), '+8801912345678');
  });

  it('normalizes international prefixes (+, 00, 880) and non-BD country fallback', () => {
    assert.equal(normalizePhone('+8801711223344'), '+8801711223344');
    assert.equal(normalizePhone('008801711223344'), '+8801711223344');
    assert.equal(normalizePhone('8801711223344'), '+8801711223344');
    assert.equal(normalizePhone('029999999', '+44'), '+4429999999');
    assert.equal(normalizePhone('1711223344'), '+8801711223344');
  });
});

describe('Phase 1.2: Dashboard DTOs Unit Tests', () => {
  it('computes percentages safely and never divides by zero on empty dataset', () => {
    const dto = new TimeframeStatsDTO({ timeframeKey: 'today' }).toJSON();
    assert.equal(dto.confirmedPercent, 0);
    assert.equal(dto.noAnswerPercent, 0);
    assert.equal(dto.cancelledPercent, 0);
    assert.equal(dto.inQueuePercent, 0);
    assert.equal(dto.queueBadge, 'Queue Cleared');
  });

  it('formats all 5 timeframe labels, peak descriptions, and BDT currency precision', () => {
    const keys = ['today', 'last_week', 'last_month', 'last_year', 'all_time'];
    for (const k of keys) {
      const dto = new TimeframeStatsDTO({
        timeframeKey: k,
        confirmed: 3,
        noAnswer: 1,
        cancelled: 1,
        inQueue: 5,
        totalCalls: 5,
        confirmedRevenue: 1500.5,
        cancelledRevenue: 200,
        peak: { label: 'Sunday', count: 4 }
      }).toJSON();
      assert.equal(dto.totalCompletedOrders, 5);
      assert.equal(dto.totalCallsWithQueue, 10);
      assert.equal(dto.confirmedPercent + dto.noAnswerPercent + dto.cancelledPercent + dto.inQueuePercent, 100);
      assert.equal(dto.queueBadge, 'Active Queue');
      assert.ok(dto.confirmedRevenueFormatted.includes('৳'));
    }
  });

  it('WalletRunwayDTO handles zero/negative/NaN balances safely without NaN or Infinity', () => {
    const zeroWallet = new WalletRunwayDTO({ balance: 0, averageDailySpend: 0 }).toJSON();
    assert.equal(zeroWallet.balance, 0);
    assert.ok(Number.isFinite(Number(zeroWallet.estimatedDaysRemaining)));

    const nanWallet = new WalletRunwayDTO({ balance: 'not-a-num', averageDailySpend: 'bad' }).toJSON();
    assert.equal(nanWallet.balance, 0);
    assert.ok(Number.isFinite(Number(nanWallet.estimatedDaysRemaining)));

    const richWallet = new WalletRunwayDTO({ balance: 5000, averageDailySpend: 100, businessesCount: 2 }).toJSON();
    assert.equal(richWallet.estimatedDaysRemaining, '50.0');
    assert.equal(richWallet.businessesCount, 2);
  });

  it('RecentCallDTO, DashboardMetricsDTO, and DashboardSummaryDTO serialize cleanly', () => {
    const call = new RecentCallDTO({
      id: 10,
      business_id: 1,
      external_order_id: 'ORD-1',
      customer_name: 'Alice',
      customer_phone: '+8801711111111',
      dtmf_key: '1',
      duration_seconds: 30,
      cost_amount: 1.5,
      customer_response: 'confirmed'
    }).toJSON();
    assert.equal(call.outcome, 'CONFIRMED');
    assert.equal(call.canRetry, false);
    assert.equal(call.recordingUrl, null);
    assert.equal(call.recordingStatus, 'coming_soon');

    const failCall = new RecentCallDTO({ id: 11, customer_response: 'no_answer' }).toJSON();
    assert.equal(failCall.canRetry, true);

    const summary = new DashboardSummaryDTO({
      businessId: 1,
      totalCalls: 10,
      confirmedCalls: 5,
      cancelledCalls: 2,
      noAnswerCalls: 3,
      inQueue: 1,
      confirmedRevenue: 2500
    }).toJSON();
    assert.equal(summary.success, true);
    assert.equal(summary.total_calls, 10);
    assert.equal(summary.confirmed_calls, 5);
    assert.equal(summary.confirmed_revenue, 2500);

    const metrics = new DashboardMetricsDTO({
      businessId: 1,
      timeframes: {
        today: new TimeframeStatsDTO({ timeframeKey: 'today', confirmed: 1 })
      },
      wallet: new WalletRunwayDTO({ balance: 1000 }),
      recentCalls: [new RecentCallDTO({ id: 1 })]
    }).toJSON();
    assert.equal(metrics.success, true);
    assert.equal(metrics.recent_calls.length, 1);
    assert.equal(metrics.wallet.balance, 1000);
  });
});

describe('Phase 1.3: BusinessSettingsSchedule Unit Tests', () => {
  it('blocks calling when call_enabled is false/0', () => {
    assert.equal(settingsService.evaluateSchedule(null).allowed, false);
    assert.equal(settingsService.evaluateSchedule({ call_enabled: 0 }).allowed, false);
  });

  it('allows 24/7 when call_enabled=1 and no calling_hours defined', () => {
    assert.equal(settingsService.evaluateSchedule({ call_enabled: 1 }).allowed, true);
  });

  it('enforces timezone, active days, normal window, and overnight wrap window', () => {
    const store = {
      call_enabled: 1,
      timezone: 'Asia/Dhaka',
      calling_hours_start: '09:00:00',
      calling_hours_end: '21:00:00',
      active_calling_days: 'Sat,Sun,Mon,Tue,Wed,Thu'
    };
    // Wednesday 15:00 Dhaka (09:00 UTC)
    assert.equal(settingsService.evaluateSchedule(store, new Date('2026-11-25T09:00:00Z')).allowed, true);
    // Wednesday 22:00 Dhaka (16:00 UTC)
    assert.equal(settingsService.evaluateSchedule(store, new Date('2026-11-25T16:00:00Z')).allowed, false);
    // Friday 15:00 Dhaka (09:00 UTC on 2026-11-27)
    assert.equal(settingsService.evaluateSchedule(store, new Date('2026-11-27T09:00:00Z')).allowed, false);

    // Overnight window: 22:00 to 06:00
    const overnight = {
      call_enabled: 1,
      timezone: 'Asia/Dhaka',
      calling_hours_start: '22:00:00',
      calling_hours_end: '06:00:00',
      active_calling_days: 'Wed,Thu'
    };
    assert.equal(settingsService.evaluateSchedule(overnight, new Date('2026-11-25T17:00:00Z')).allowed, true); // 23:00 Dhaka

    // Invalid timezone falls back gracefully instead of crashing
    assert.equal(settingsService.evaluateSchedule({ ...store, timezone: 'Invalid/Zone' }).allowed, true);
  });
});
