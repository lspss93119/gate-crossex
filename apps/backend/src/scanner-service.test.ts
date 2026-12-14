import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { Candle, CrossExInstrument, FundingHistorySeriesEntry } from '@gate-crossex/shared-types';
import { openDatabase } from './database.js';
import { ScannerService } from './scanner-service.js';
import { calculateScannerMetrics } from './scanner-metrics.js';

const DAY = 24 * 60 * 60_000;
const NOW = 30 * DAY;

function item(symbol: string, venue: string): CrossExInstrument {
  return { symbol, exchangeType: venue, businessType: 'FUTURE', state: 'live', supportCross: true, minSize: '1', minNotional: null, lotSize: '1', tickSize: '1', maxNumOrders: '1', maxMarketSize: null, maxLimitSize: null, contractSize: null, liquidationFee: null, defaultLeverage: null, delistTime: '0' };
}

function entry(symbol: string, rate: number): FundingHistorySeriesEntry {
  return { symbol, status: 'ok', points: Array.from({ length: 180 }, (_, index) => ({ timestamp: NOW - 30 * DAY + (index + 1) * 4 * 60 * 60_000, rate: String(rate) })), fetchedAt: new Date(NOW).toISOString() };
}

function candles(close: string): Candle[] {
  return Array.from({ length: 180 }, (_, index) => ({ startTime: NOW - 30 * DAY + (index + 1) * 4 * 60 * 60_000, open: close, high: close, low: close, close, volume: '1', closed: true }));
}

function harness(database: Database.Database) {
  const symbols = ['BINANCE_FUTURE_BTC_USDT', 'OKX_FUTURE_BTC_USDT'];
  let positive = true;
  const notifications: string[] = [];
  const service = new ScannerService(database, {
    now: () => NOW,
    loadCatalog: () => ({ items: symbols.map((symbol, index) => item(symbol, index === 0 ? 'BINANCE' : 'OKX')), fetchedAt: new Date(NOW).toISOString() }),
    loadOpenInterest: () => ({ values: new Map(symbols.map((symbol) => [symbol, 2_000_000])), coverage: [{ venue: 'BINANCE', covered: 1, total: 1 }, { venue: 'OKX', covered: 1, total: 1 }] }),
    loadFundingHistory: (requested) => new Map(requested.map((symbol) => [symbol, entry(symbol, positive && symbol.startsWith('BINANCE') ? 0.0004 : 0)])),
    candleStore: { readScannerCandles: (symbol: string) => candles(symbol.startsWith('BINANCE') ? '110' : '100') },
    notify: (_type, pairKey, text) => notifications.push(`${pairKey}:${text}`),
    buildNotification: (result) => `${result.asset} ${result.verdict}`,
  });
  return { service, notifications, setPositive: (value: boolean) => { positive = value; } };
}

describe('ScannerService', () => {
  it('is read-only and deduplicates scanner-hit notifications by episode', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const { service, notifications, setPositive } = harness(database);
    const first = await service.run();
    expect(first.progress.status).toBe('completed');
    expect(first.openInterestCoverage).toHaveLength(2);
    expect(first.diagnostics.evaluatedPairs).toBe(2);
    expect(first.diagnostics.candidatePairs).toBe(2);
    expect(first.diagnostics.listedPairs).toBe(first.diagnostics.outcomes.open + first.diagnostics.outcomes.spread + first.diagnostics.outcomes.watch);
    expect(first.diagnostics.exclusions.missingOi).toBe(0);
    expect(notifications).toHaveLength(1);
    const forwardSymbols = ['BINANCE_FUTURE_BTC_USDT', 'OKX_FUTURE_BTC_USDT'];
    const direct = calculateScannerMetrics({
      now: NOW,
      shortFunding: { points: entry(forwardSymbols[0]!, 0.0004).points.map((point) => ({ timestamp: point.timestamp, rate: Number(point.rate), intervalHours: 8 })) },
      longFunding: { points: entry(forwardSymbols[1]!, 0).points.map((point) => ({ timestamp: point.timestamp, rate: 0, intervalHours: 8 })) },
      shortCandles: candles('110').map((point) => ({ startTime: point.startTime, close: 110, high: 110, low: 110 })),
      longCandles: candles('100').map((point) => ({ startTime: point.startTime, close: 100, high: 100, low: 100 })),
      settings: first.settings,
    });
    const forward = first.results.find((result) => result.shortVenue === 'BINANCE');
    expect(forward?.realized7d).toBeCloseTo(direct.realized7d);
    await service.run();
    expect(notifications).toHaveLength(1);
    setPositive(false);
    await service.run();
    setPositive(true);
    await service.run();
    expect(notifications).toHaveLength(2);
    const restarted = harness(database);
    const afterRestart = await restarted.service.run();
    expect(afterRestart.progress.status).toBe('completed');
    expect(restarted.notifications).toHaveLength(0);
    const imports = readFileSync(resolve(process.cwd(), 'src/scanner-service.ts'), 'utf8').split('\n').filter((line) => line.startsWith('import ')).join('\n');
    expect(imports).not.toMatch(/trading-runtime|createOrder|cancelOrder|leverage|transfer/i);
    database.close();
  });

  it('computes a thousand-symbol cache snapshot without invoking any network path', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const symbols = Array.from({ length: 500 }, (_, index) => [
      `BINANCE_FUTURE_ASSET${index}_USDT`, `OKX_FUTURE_ASSET${index}_USDT`,
    ]).flat();
    const started = performance.now();
    const service = new ScannerService(database, {
      now: () => NOW,
      loadCatalog: () => ({ items: symbols.map((value, index) => item(value, index % 2 === 0 ? 'BINANCE' : 'OKX')), fetchedAt: new Date(NOW).toISOString() }),
      loadOpenInterest: () => ({ values: new Map(symbols.map((value) => [value, 2_000_000])), coverage: [] }),
      loadFundingHistory: (requested) => new Map(requested.map((value) => [value, entry(value, 0.0001)])),
      candleStore: { readScannerCandles: () => candles('100') },
      notify: () => undefined,
      buildNotification: () => '',
    });
    const result = await service.run();
    expect(result.progress.status).toBe('completed');
    expect(performance.now() - started).toBeLessThan(2_000);
    database.close();
  });

  it('schedules a one-minute first scan when the persisted run is absent', async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
      const { service } = harness(database);
      service.start();
      expect(service.response('csrf-token-12345678901234567890').nextRunAt).toBe(new Date(NOW + 60_000).toISOString());
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
      expect(service.response('csrf-token-12345678901234567890').progress.status).toBe('completed');
      expect(service.response('csrf-token-12345678901234567890').nextRunAt).toBe(new Date(NOW + 4 * 60 * 60_000).toISOString());
      service.stop();
      database.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
