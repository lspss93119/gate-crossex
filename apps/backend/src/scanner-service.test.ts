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
    notify: (_type, pairKey, text, _dedupe, hooks) => { notifications.push(`${pairKey}:${text}`); hooks?.onDelivered?.(); return true; },
    buildNotification: (result) => `${result.asset} ${result.verdict}`,
  });
  return { service, notifications, setPositive: (value: boolean) => { positive = value; } };
}

function multiVenueAlertHarness(database: Database.Database, state: { enabled: boolean; deliver: boolean }) {
  const symbols = ['BINANCE_FUTURE_BTC_USDT', 'OKX_FUTURE_BTC_USDT', 'BYBIT_FUTURE_BTC_USDT'];
  const notifications: string[] = [];
  const service = new ScannerService(database, {
    now: () => NOW,
    loadCatalog: () => ({ items: symbols.map((symbol) => item(symbol, symbol.split('_', 1)[0]!)), fetchedAt: new Date(NOW).toISOString() }),
    loadOpenInterest: () => ({ values: new Map(symbols.map((symbol) => [symbol, 2_000_000])), coverage: [] }),
    loadFundingHistory: (requested) => new Map(requested.map((symbol) => [symbol, entry(symbol, symbol.startsWith('BINANCE') ? 0.0004 : 0)])),
    candleStore: { readScannerCandles: (symbol: string) => candles(symbol.startsWith('BINANCE') ? '110' : '100') },
    notify: (type, pairKey, _text, _dedupe, hooks) => {
      if (!state.enabled) return false;
      notifications.push(`${type}:${pairKey}`);
      if (state.deliver) hooks?.onDelivered?.(); else hooks?.onFailed?.();
      return true;
    },
    buildNotification: (result) => `${result.asset} ${result.verdict}`,
  });
  return { service, notifications };
}

function targetAlertHarness(database: Database.Database, state: { live: boolean; deliver?: boolean }) {
  const symbols = ['BINANCE_FUTURE_BTC_USDT', 'OKX_FUTURE_BTC_USDT'];
  const notifications: string[] = [];
  const service = new ScannerService(database, {
    now: () => NOW,
    loadCatalog: () => ({ items: symbols.map((symbol, index) => item(symbol, index === 0 ? 'BINANCE' : 'OKX')), fetchedAt: new Date(NOW).toISOString() }),
    loadOpenInterest: () => ({ values: new Map(symbols.map((symbol) => [symbol, 2_000_000])), coverage: [] }),
    loadFundingHistory: (requested) => new Map(requested.map((symbol) => [symbol, entry(symbol, symbol.startsWith('BINANCE') ? 0.0004 : 0)])),
    candleStore: { readScannerCandles: (symbol: string) => {
      const values = candles(symbol.startsWith('BINANCE') ? '110' : '100');
      return symbol.startsWith('BINANCE') ? values.map((candle, index) => index === values.length - 1 ? { ...candle, close: '90' } : candle) : values;
    } },
    loadQuotes: async () => state.live ? new Map([
      ['BINANCE_FUTURE_BTC_USDT', { bid: 110, ask: 110 }],
      ['OKX_FUTURE_BTC_USDT', { bid: 100, ask: 100 }],
    ]) : new Map(),
    notify: (type, _pairKey, _text, _dedupe, hooks) => {
      if (type === 'scanner_hit') return false;
      notifications.push(type);
      if (state.deliver === false) hooks?.onFailed?.(); else hooks?.onDelivered?.();
      return true;
    },
    buildNotification: () => 'new open',
    buildTargetNotification: () => 'target reached',
  });
  return { service, notifications };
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
    // Reopened within 24 h: still at most one message per asset per day.
    expect(notifications).toHaveLength(1);
    setPositive(false);
    await service.run();
    database.prepare('UPDATE scanner_alerts SET sent_at = ?').run(new Date(NOW - 25 * 60 * 60_000).toISOString());
    setPositive(true);
    await service.run();
    expect(notifications).toHaveLength(2);
    // Still open when the 24 h run out: not new, so no reminder.
    database.prepare('UPDATE scanner_alerts SET sent_at = ?').run(new Date(NOW - 25 * 60 * 60_000).toISOString());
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

  it('fills defaults when persisted scanner settings predate newer fields', () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    database.prepare('UPDATE scanner_settings SET settings_json = ? WHERE singleton = 1').run(JSON.stringify({ minOpenInterestUsd: 2_000_000 }));
    const { service } = harness(database);
    expect(service.settings()).toMatchObject({ minOpenInterestUsd: 2_000_000, feeRoundTrip: 0.0014, positionSizeUsd: 10_000, onePairPerAsset: true });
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
      notify: () => false,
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

  it('reschedules settings without aborting a scan that is waiting for quotes', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    let releaseQuotes!: (quotes: ReadonlyMap<string, { bid: number; ask: number }>) => void;
    let quotesStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => { quotesStarted = resolveStarted; });
    const waitingQuotes = new Promise<ReadonlyMap<string, { bid: number; ask: number }>>((resolveQuotes) => { releaseQuotes = resolveQuotes; });
    const symbols = ['BINANCE_FUTURE_BTC_USDT', 'OKX_FUTURE_BTC_USDT'];
    const service = new ScannerService(database, {
      now: () => NOW,
      loadCatalog: () => ({ items: symbols.map((symbol, index) => item(symbol, index === 0 ? 'BINANCE' : 'OKX')), fetchedAt: new Date(NOW).toISOString() }),
      loadOpenInterest: () => ({ values: new Map(symbols.map((symbol) => [symbol, 2_000_000])), coverage: [] }),
      loadFundingHistory: (requested) => new Map(requested.map((symbol) => [symbol, entry(symbol, symbol.startsWith('BINANCE') ? 0.0004 : 0)])),
      candleStore: { readScannerCandles: (symbol: string) => candles(symbol.startsWith('BINANCE') ? '110' : '100') },
      loadQuotes: async () => { quotesStarted(); return await waitingQuotes; },
      notify: () => false,
      buildNotification: () => '',
    });
    service.start();
    const running = service.run();
    await started;
    service.updateSettings({ ...service.settings(), refreshHours: 2 });
    releaseQuotes(new Map());
    expect((await running).progress.status).toBe('completed');
    // The automatic schedule must survive a settings change made during a manual scan.
    expect(service.response('csrf-token-12345678901234567890').nextRunAt).not.toBeNull();
    service.stop();
    database.close();
  });

  it('retries C1 after the flag is enabled or delivery fails, then restores announced state after restart', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const state = { enabled: false, deliver: true };
    const first = multiVenueAlertHarness(database, state);
    await first.service.run();
    expect(first.notifications).toHaveLength(0);
    state.enabled = true;
    state.deliver = false;
    await first.service.run();
    expect(first.notifications).toHaveLength(1);
    state.deliver = true;
    await first.service.run();
    expect(first.notifications).toHaveLength(2);
    await first.service.run();
    expect(first.notifications).toHaveLength(2);

    const restarted = multiVenueAlertHarness(database, state);
    await restarted.service.run();
    expect(restarted.notifications).toHaveLength(0);
    database.close();
  });

  it('sends C2 only after an equivalent-spread row reaches its target with live quotes', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const state = { live: false };
    const harnessValue = targetAlertHarness(database, state);
    const first = await harnessValue.service.run();
    expect(first.results[0]?.verdict).toBe('等价差');
    expect(harnessValue.notifications).toHaveLength(0);
    await harnessValue.service.run();
    expect(harnessValue.notifications).toHaveLength(0);
    state.live = true;
    await harnessValue.service.run();
    expect(harnessValue.notifications).toEqual(['scanner_target']);
    database.close();
  });

  it('retries a failed C2 message on the next scan, then stops once delivered', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const state = { live: false, deliver: false };
    const { service, notifications } = targetAlertHarness(database, state);
    await service.run();
    state.live = true;
    await service.run();
    expect(notifications).toHaveLength(1);
    state.deliver = true;
    await service.run();
    expect(notifications).toHaveLength(2);
    await service.run();
    expect(notifications).toHaveLength(2);
    database.close();
  });
});
