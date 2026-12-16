import { describe, expect, it } from 'vitest';
import type { ScannerResponse, ScannerResult } from './api.js';
import { translate } from './i18n.js';
import {
  estimatedNetUsd,
  formatPositiveHours,
  groupScannerRows,
  scannerDataStatus,
  scannerReasonText,
  scannerSectionCounts,
  scoreBacktest,
  scoreCheckLabel,
  sortScannerResults,
  validateScannerSettings,
} from './scanner-route.js';

const t = (key: string) => translate('zh', key);

function row(overrides: Partial<ScannerResult>): ScannerResult {
  return {
    pairKey: `BTC:${overrides.verdict ?? '观察'}:${overrides.estimatedNet7d ?? 0}`,
    asset: 'BTC',
    shortVenue: 'BINANCE',
    longVenue: 'OKX',
    shortSymbol: 'BINANCE_FUTURE_BTC_USDT',
    longSymbol: 'OKX_FUTURE_BTC_USDT',
    makerVenue: 'BINANCE',
    shortOpenInterestUsd: 2_000_000,
    longOpenInterestUsd: 2_000_000,
    realized24h: 0.002,
    realized7d: 0.01,
    currentSpread: 0,
    meanSpread7d: 0,
    targetSpread: null,
    currentNetPer8h: 0,
    averageNetPer8h: 0,
    checks: {
      every24hPositive: true,
      sustained: true,
      spreadAtMean: true,
      notExtreme: true,
      mostlyPositive: true,
    },
    score: 5,
    cooling: false,
    estimatedNet7d: 0.01,
    verdict: '观察',
    excludedReason: null,
    sortedValue: 0,
    priceIsLive: false,
    roundTripCost: null,
    costIsLive: false,
    shortFundingRate8h: null,
    longFundingRate8h: null,
    shortFundingIntervalHours: null,
    longFundingIntervalHours: null,
    positiveHours: null,
    positiveHoursCapped: false,
    reason: null,
    ...overrides,
  };
}

function freshness(overrides: Partial<ScannerResponse['dataFreshness'][number]> = {}): ScannerResponse['dataFreshness'] {
  return [{
    venue: 'BINANCE',
    newestFundingAt: null,
    newestCandleAt: null,
    newestOpenInterestAt: null,
    staleSymbols: 0,
    missingSymbols: 0,
    maintainedSymbols: 0,
    pausedSymbols: 0,
    pausedUntil: null,
    pauseReason: null,
    ...overrides,
  }];
}

describe('scanner page helpers', () => {
  it('uses the compact, read-only header copy', () => {
    expect(t('scanner_readonly_chip')).toBe('只读');
    expect(t('scanner_description_short')).toContain('只读、不会下单');
  });

  it('defaults to score descending, then estimated net descending', () => {
    const rows = [
      row({ pairKey: 'low-score', score: 3, estimatedNet7d: 0.4 }),
      row({ pairKey: 'top-net', score: 5, estimatedNet7d: 0.1 }),
      row({ pairKey: 'top-score', score: 5, estimatedNet7d: 0.4 }),
      row({ pairKey: 'middle', score: 4, estimatedNet7d: 0.9 }),
    ];
    expect(sortScannerResults(rows).map((item) => item.pairKey)).toEqual(['top-score', 'top-net', 'middle', 'low-score']);
    expect(sortScannerResults([row({ asset: 'ETH' }), row({ asset: 'BTC' })], 'asset', 'asc').map((item) => item.asset)).toEqual(['BTC', 'ETH']);
  });

  it('sorts positive duration with nulls last in both directions', () => {
    const rows = [row({ positiveHours: null }), row({ positiveHours: 20 }), row({ positiveHours: 4 })];
    expect(sortScannerResults(rows, 'positiveHours', 'asc').map((item) => item.positiveHours)).toEqual([4, 20, null]);
    expect(sortScannerResults(rows, 'positiveHours', 'desc').map((item) => item.positiveHours)).toEqual([20, 4, null]);
    expect(formatPositiveHours(76, true, t)).toBe('3 天 4 小时+');
    expect(formatPositiveHours(20, false, t)).toBe('20 小时');
    expect(formatPositiveHours(null, false, t)).toBe('—');
  });

  it('groups independently inside each verdict section', () => {
    const rows = [
      row({ pairKey: 'BTC-open', asset: 'BTC', verdict: '可开', score: 4, estimatedNet7d: 0.005 }),
      row({ pairKey: 'BTC-open-stronger', asset: 'BTC', verdict: '可开', score: 5, estimatedNet7d: 0.003 }),
      row({ pairKey: 'BTC-watch', asset: 'BTC', verdict: '观察', score: 5, estimatedNet7d: 0.04 }),
      row({ pairKey: 'ETH-watch', asset: 'ETH', verdict: '观察', score: 3, estimatedNet7d: 0.03 }),
    ];
    const openGroups = groupScannerRows(rows.filter((item) => item.verdict === '可开'), true, new Set());
    const watchGroups = groupScannerRows(rows.filter((item) => item.verdict === '观察'), true, new Set());
    expect(openGroups.map((item) => item.row.pairKey)).toEqual(['BTC-open-stronger']);
    expect(openGroups[0]!.hiddenRows.map((item) => item.pairKey)).toEqual(['BTC-open']);
    expect(watchGroups.map((item) => item.row.pairKey)).toEqual(['BTC-watch', 'ETH-watch']);
    expect(groupScannerRows(rows.filter((item) => item.verdict === '可开'), false, new Set()).map((item) => item.row.pairKey)).toEqual(['BTC-open-stronger', 'BTC-open']);
  });

  it('counts rows after venue and score filters without applying the verdict filter', () => {
    const rows = [
      row({ verdict: '可开', score: 5 }),
      row({ pairKey: 'spread', verdict: '等价差', score: 4 }),
      row({ pairKey: 'watch', verdict: '观察', score: 4 }),
      row({ pairKey: 'excluded', verdict: '不列', score: 2 }),
    ];
    expect(scannerSectionCounts(rows)).toEqual({ 可开: 1, 等价差: 1, 观察: 1, 不列: 1 });
    expect(scannerSectionCounts(rows.filter((item) => item.score >= 4))).toEqual({ 可开: 1, 等价差: 1, 观察: 1, 不列: 0 });
  });

  it('formats estimated USD, fixed score backtests, and plain-word reasons', () => {
    expect(estimatedNetUsd(0.0035, 10_000)).toBe('+$35');
    expect(estimatedNetUsd(-0.0012, 10_000)).toBe('-$12');
    expect(estimatedNetUsd(0.0035, 500_000)).toBe('+$1,750');
    expect(scoreBacktest(5)).toEqual({ winRate: 85, median: 0.0034 });
    expect(scoreBacktest(1)).toEqual({ winRate: 42, median: -0.0009 });
    const cases: Array<[ScannerResult['reason'], string]> = [
      [{ code: 'spread_below_mean', value: 0.0025, failedChecks: [] }, '等价差到 ≥ 0.250%'],
      [{ code: 'cooling', value: 0.38, failedChecks: [] }, '降温：目前 8h 收入只有平均的 38%'],
      [{ code: 'cooling', value: 0, failedChecks: [] }, '降温：目前 8h 没有收入'],
      [{ code: 'new_listing', value: 18, failedChecks: [] }, '上市第 18 天'],
      [{ code: 'cost_too_high', value: 0.0034, failedChecks: [] }, '成本 0.34% 过高'],
      [{ code: 'estimate_too_low', value: 0, failedChecks: [] }, '预估收益不足'],
      [{ code: 'entry_gate', value: 0.0005, failedChecks: [] }, '24h 实收 0.05%，低于门槛'],
      [{ code: 'failed_checks', value: null, failedChecks: [1, 2, 5] }, '24 小时内有没收到钱的时段、收益刚出现不久 等 1 项'],
    ];
    cases.forEach(([reason, expected]) => expect(scannerReasonText(row({ reason }), t)).toBe(expected));
  });

  it('exposes accessible pass/fail labels for every score segment', () => {
    const checked = row({ checks: { every24hPositive: true, sustained: false, spreadAtMean: true, notExtreme: false, mostlyPositive: true } });
    expect(scoreCheckLabel(checked, 'every24hPositive', t)).toBe('最近 24 小时每个已结算的 4 小时区间都为正收益：通过');
    expect(scoreCheckLabel(checked, 'sustained', t)).toBe('7 天收益不是刚刚出现，或最近 24 小时每个 8 小时都超过 0.01%：未通过');
  });

  it('validates scanner settings and keeps honest freshness text', () => {
    const settings = { minOpenInterestUsd: 1, sustainDelta7d24h: 0, sustainNetPer8h: 0, sustainHours: 8, requiredDataDays: 30, entry24h: 0, max24h: 1, max7d: 1, minPositiveRatio7d: 0, maxPriceRange7d: 1, continuationFactor: 0.6, roundTripCost: 0.002, feeRoundTrip: 0.0014, positionSizeUsd: 10_000, onePairPerAsset: true, minEstimatedNet: 0, refreshHours: 1, showExcluded: false };
    expect(validateScannerSettings(settings)).toBeNull();
    expect(validateScannerSettings({ ...settings, positionSizeUsd: 0 })).toBe('scanner_settings_invalid');
    expect(validateScannerSettings({ ...settings, feeRoundTrip: Number.NaN })).toBe('scanner_settings_invalid');
    expect(scannerDataStatus(freshness(), 'completed', t, 1_000)).toBe('数据已是最新');
    expect(scannerDataStatus(freshness({ staleSymbols: 7, maintainedSymbols: 7 }), 'running', t, 1_000)).toBe('7 个合约等待更新');
    const paused = freshness({ staleSymbols: 7, maintainedSymbols: 7, pausedSymbols: 3, pausedUntil: new Date(61 * 60_000).toISOString() });
    expect(scannerDataStatus(paused, 'completed', t, 1_000)).toContain('Binance 暂时限流');
    expect(scannerDataStatus(paused, 'completed', t, 1_000)).toContain('3 个合约受影响');
  });
});
