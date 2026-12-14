import { describe, expect, it } from 'vitest';
import type { ScannerResponse, ScannerResult } from './api.js';
import { translate } from './i18n.js';
import { scannerDataStatus, scannerSummaryText, sortScannerResults } from './scanner-route.js';

const t = (key: string) => translate('zh', key);

function row(overrides: Partial<ScannerResult>): ScannerResult {
  return {
    pairKey: `BTC:${overrides.verdict ?? '观察'}:${overrides.estimatedNet7d ?? 0}`,
    asset: 'BTC', shortVenue: 'BINANCE', longVenue: 'OKX', shortSymbol: 'BINANCE_FUTURE_BTC_USDT', longSymbol: 'OKX_FUTURE_BTC_USDT', makerVenue: 'BINANCE',
    shortOpenInterestUsd: 2_000_000, longOpenInterestUsd: 2_000_000, realized24h: 0.002, realized7d: 0.01, currentSpread: 0, meanSpread7d: 0,
    targetSpread: null, currentNetPer8h: 0, averageNetPer8h: 0, checks: { every24hPositive: true, sustained: true, spreadAtMean: true, notExtreme: true, mostlyPositive: true }, score: 5, cooling: false, estimatedNet7d: 0.01, verdict: '观察', excludedReason: null, sortedValue: 0,
    ...overrides,
  };
}

function freshness(overrides: Partial<ScannerResponse['dataFreshness'][number]> = {}): ScannerResponse['dataFreshness'] {
  return [{ venue: 'BINANCE', newestFundingAt: null, newestCandleAt: null, newestOpenInterestAt: null, staleSymbols: 0, missingSymbols: 0, maintainedSymbols: 0, pausedSymbols: 0, pausedUntil: null, pauseReason: null, ...overrides }];
}

describe('scanner page helpers', () => {
  it('uses the compact, plain-language header copy', () => {
    expect(t('scanner_readonly_chip')).toBe('只读');
    expect(t('scanner_description_short')).toBe('比较各交易所同一合约的资金费率收益，只读、不会下单。');
  });

  it('sorts by verdict rank then estimated net by default, and supports clickable columns', () => {
    const rows = [row({ verdict: '观察', estimatedNet7d: 0.3 }), row({ verdict: '可开', estimatedNet7d: 0.1 }), row({ verdict: '等价差', estimatedNet7d: 0.2 }), row({ verdict: '可开', estimatedNet7d: 0.4 })];
    expect(sortScannerResults(rows).map((item) => item.estimatedNet7d)).toEqual([0.4, 0.1, 0.2, 0.3]);
    expect(sortScannerResults([row({ asset: 'ETH' }), row({ asset: 'BTC' })], 'asset', 'asc').map((item) => item.asset)).toEqual(['BTC', 'ETH']);
  });

  it('builds the summary in pair units', () => {
    const text = scannerSummaryText([row({ verdict: '观察' }), row({ verdict: '等价差' }), row({ verdict: '观察' })], t);
    expect(text).toContain('目前没有可开机会');
    expect(text).toContain('观察 2');
    expect(text).toContain('等价差 1');
  });

  it('uses honest freshness text for latest, running and paused states', () => {
    expect(scannerDataStatus(freshness(), 'completed', t, 1_000)).toBe('数据已是最新');
    expect(scannerDataStatus(freshness({ staleSymbols: 7, maintainedSymbols: 7 }), 'running', t, 1_000)).toBe('7 个合约等待更新');
    const paused = freshness({ staleSymbols: 7, maintainedSymbols: 7, pausedSymbols: 3, pausedUntil: new Date(61 * 60_000).toISOString() });
    expect(scannerDataStatus(paused, 'completed', t, 1_000)).toContain('Binance 暂时限流');
    expect(scannerDataStatus(paused, 'completed', t, 1_000)).toContain('3 个合约受影响');
  });
});
