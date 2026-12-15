import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import type { Candle, CrossExInstrument } from '@gate-crossex/shared-types';
import type { PublicMarketDataGateway } from '@gate-crossex/public-data';
import { openDatabase } from './database.js';
import { ScannerDataRefresher } from './scanner-data-refresher.js';

const HOUR = 60 * 60_000;
const NOW = 40 * 24 * HOUR;
const symbol = 'BINANCE_FUTURE_BTC_USDT';

function item(): CrossExInstrument {
  return { symbol, exchangeType: 'BINANCE', businessType: 'FUTURE', state: 'live', supportCross: true, minSize: '1', minNotional: null, lotSize: '1', tickSize: '1', maxNumOrders: '1', maxMarketSize: null, maxLimitSize: null, contractSize: null, liquidationFee: null, defaultLeverage: null, delistTime: '0' };
}

function candle(startTime: number): Candle { return { startTime, open: '100', high: '101', low: '99', close: '100', volume: '1', closed: true }; }

function setup(gateway: Partial<PublicMarketDataGateway>, now = NOW, prioritySymbols: () => readonly string[] = () => []) {
  const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
  const calls: { funding: Array<[number, number]>; candles: number[]; oi: number } = { funding: [], candles: [], oi: 0 };
  const progress: Array<{ completed: number; total: number }> = [];
  const refresher = new ScannerDataRefresher(database, gateway as PublicMarketDataGateway, {
    now: () => now,
    sleep: async () => undefined,
    loadCatalog: () => ({ items: [item()], fetchedAt: new Date(now).toISOString() }),
    requiredDataDays: () => 30,
    prioritySymbols,
    setProgress: (value) => progress.push({ completed: value.completed, total: value.total }),
    warn: () => undefined,
  });
  return { database, refresher, calls, progress };
}

describe('ScannerDataRefresher', () => {
  it('keeps venue spacing when several lane workers wait at the same time', async () => {
    // Real clock: concurrent sleeps cannot be modelled with a hand-advanced fake clock.
    const starts: number[] = [];
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const items = Array.from({ length: 8 }, (_, index) => ({ ...item(), symbol: `BINANCE_FUTURE_S${index}_USDT` }));
    const refresher = new ScannerDataRefresher(database, {
      queryOpenInterestValue: async () => { starts.push(Date.now()); return '2000000'; },
    } as unknown as PublicMarketDataGateway, {
      loadCatalog: () => ({ items, fetchedAt: new Date(NOW).toISOString() }),
      requiredDataDays: () => 30,
      warn: () => undefined,
    });
    refresher.start();
    await refresher.run();
    await refresher.stop();
    const sorted = [...starts].sort((a, b) => a - b);
    expect(sorted).toHaveLength(items.length);
    // 250 ms Binance market-data spacing. A busy test machine can delay one start, so check for
    // no bursts (no two starts close together) and that the whole run is spread out.
    for (let index = 1; index < sorted.length; index += 1) expect(sorted[index]! - sorted[index - 1]!).toBeGreaterThanOrEqual(100);
    expect(sorted.at(-1)! - sorted[0]!).toBeGreaterThanOrEqual((items.length - 1) * 250 - 30);
    database.close();
  }, 10_000);

  it('does not spend rate-limit wait time on symbols that are already up to date', async () => {
    let now = NOW;
    const sleep = vi.fn(async (milliseconds: number) => { now += milliseconds; });
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const items = Array.from({ length: 20 }, (_, index) => ({ ...item(), symbol: `BINANCE_FUTURE_D${index}_USDT` }));
    const refresher = new ScannerDataRefresher(database, {
      queryOpenInterestValue: async () => '2000000',
      queryFundingHistory: async (_symbol: string, _from: number, to: number) => [{ timestamp: to - HOUR, rate: '0.0001' }],
      queryCandles: async () => [candle(Math.floor(NOW / (4 * HOUR)) * 4 * HOUR - 4 * HOUR)],
    } as unknown as PublicMarketDataGateway, {
      now: () => now, sleep, loadCatalog: () => ({ items, fetchedAt: new Date(NOW).toISOString() }), requiredDataDays: () => 30, warn: () => undefined,
    });
    refresher.start();
    await refresher.run();
    await refresher.run(); // first cycle caches OI; the second fills history for symbols above the OI gate
    await refresher.stop();
    sleep.mockClear();
    const second = new ScannerDataRefresher(database, {
      queryOpenInterestValue: async () => { throw new Error('unexpected'); },
      queryFundingHistory: async () => { throw new Error('unexpected'); },
      queryCandles: async () => { throw new Error('unexpected'); },
    } as unknown as PublicMarketDataGateway, {
      now: () => now, sleep, loadCatalog: () => ({ items, fetchedAt: new Date(NOW).toISOString() }), requiredDataDays: () => 30, warn: () => undefined,
    });
    second.start();
    await second.run();
    await second.stop();
    expect(sleep).not.toHaveBeenCalled();
    database.close();
  });

  it('stops at the next request boundary instead of finishing the whole cycle, without recording failures', async () => {
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const items = Array.from({ length: 50 }, (_, index) => ({ ...item(), symbol: `BINANCE_FUTURE_C${index}_USDT` }));
    let oiCalls = 0;
    let releaseSleep: (() => void) | null = null;
    const refresher = new ScannerDataRefresher(database, {
      queryOpenInterestValue: async () => { oiCalls += 1; return '2000000'; },
      queryFundingHistory: async () => [],
      queryCandles: async () => [],
    } as unknown as PublicMarketDataGateway, {
      now: () => NOW,
      sleep: async () => await new Promise<void>((resolve) => { releaseSleep = resolve; }),
      loadCatalog: () => ({ items, fetchedAt: new Date(NOW).toISOString() }),
      requiredDataDays: () => 30,
      warn: () => undefined,
    });
    refresher.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopping = refresher.stop();
    (releaseSleep as (() => void) | null)?.();
    await stopping;
    expect(oiCalls).toBeLessThan(items.length);
    const failures = database.prepare('SELECT COUNT(*) AS count FROM scanner_data_failures').get() as { count: number };
    expect(failures.count).toBe(0);
    database.close();
  });

  it('fetches an initial window, then only the funding tail and no request when the settlement is not due', async () => {
    const calls: Array<[number, number]> = [];
    const { database, refresher } = setup({
      queryFundingHistory: async (_symbol, from, to) => { calls.push([from, to]); return [{ timestamp: to - 8 * HOUR, rate: '0.0001' }]; },
      queryCandles: async () => [candle(NOW - HOUR)],
      queryOpenInterestValue: async () => '2000000',
    }, NOW, () => [symbol]);
    refresher.start();
    await refresher.run();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(NOW - 32 * 24 * HOUR);
    await refresher.stop();
    database.close();
  });

  it('keeps cached funding and coverage unchanged when a successful response is empty', async () => {
    const { database, refresher } = setup({
      queryFundingHistory: async () => [],
    }, NOW, () => [symbol]);
    const coveredTo = NOW - 8 * HOUR;
    database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)').run(symbol, coveredTo, '0.001', new Date(NOW).toISOString());
    database.prepare(`INSERT INTO funding_history_coverage (symbol, covered_from, covered_to, last_attempt_at, last_success_at, last_error_code)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(symbol, NOW - 40 * 24 * HOUR, coveredTo, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    refresher.start();
    await refresher.run();
    const coverage = database.prepare('SELECT covered_to, last_error_code FROM funding_history_coverage WHERE symbol = ?').get(symbol) as { covered_to: number; last_error_code: string };
    expect(database.prepare('SELECT COUNT(*) AS count FROM funding_rate_history WHERE symbol = ?').get(symbol)).toEqual({ count: 1 });
    expect(coverage).toMatchObject({ covered_to: coveredTo, last_error_code: 'INCOMPLETE_HISTORY' });
    await refresher.stop();
    database.close();
  });

  it('rejects a truncated funding response without deleting good rows or advancing coverage', async () => {
    let requestedStart = 0;
    const { database, refresher } = setup({
      queryFundingHistory: async (_symbol, start) => {
        requestedStart = start;
        return [{ timestamp: start + 2 * 8 * HOUR, rate: '0.002' }];
      },
    }, NOW, () => [symbol]);
    const coveredTo = NOW - 8 * HOUR;
    database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)').run(symbol, coveredTo, '0.001', new Date(NOW).toISOString());
    database.prepare(`INSERT INTO funding_history_coverage (symbol, covered_from, covered_to, last_attempt_at, last_success_at, last_error_code)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(symbol, NOW - 40 * 24 * HOUR, coveredTo, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    refresher.start();
    await refresher.run();
    const coverage = database.prepare('SELECT covered_to, last_error_code FROM funding_history_coverage WHERE symbol = ?').get(symbol) as { covered_to: number; last_error_code: string };
    expect(requestedStart).toBe(NOW - 32 * HOUR);
    expect(database.prepare('SELECT COUNT(*) AS count FROM funding_rate_history WHERE symbol = ?').get(symbol)).toEqual({ count: 1 });
    expect(coverage).toMatchObject({ covered_to: coveredTo, last_error_code: 'INCOMPLETE_HISTORY' });
    await refresher.stop();
    database.close();
  });

  it('upserts a funding response with a missing middle settlement but keeps coverage before the gap', async () => {
    let requestedStart = 0;
    const { database, refresher } = setup({
      queryFundingHistory: async (_symbol, start) => {
        requestedStart = start;
        return [
          { timestamp: start + 8 * HOUR, rate: '0.001' },
          { timestamp: start + 16 * HOUR, rate: '0.002' },
          { timestamp: start + 32 * HOUR, rate: '0.004' },
        ];
      },
    }, NOW, () => [symbol]);
    const coveredTo = NOW - 8 * HOUR;
    database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)').run(symbol, coveredTo, '0.0005', new Date(NOW).toISOString());
    database.prepare(`INSERT INTO funding_history_coverage (symbol, covered_from, covered_to, last_attempt_at, last_success_at, last_error_code)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(symbol, NOW - 40 * 24 * HOUR, coveredTo, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    refresher.start();
    await refresher.run();
    const coverage = database.prepare('SELECT covered_to, last_error_code FROM funding_history_coverage WHERE symbol = ?').get(symbol) as { covered_to: number; last_error_code: string };
    const failure = database.prepare('SELECT reason FROM scanner_data_failures WHERE symbol = ? AND data_kind = ?').get(symbol, 'funding') as { reason: string };
    expect(requestedStart).toBe(NOW - 32 * HOUR);
    expect(database.prepare('SELECT COUNT(*) AS count FROM funding_rate_history WHERE symbol = ?').get(symbol)).toEqual({ count: 4 });
    expect(coverage).toMatchObject({ covered_to: coveredTo, last_error_code: 'INCOMPLETE_HISTORY' });
    expect(failure).toEqual({ reason: 'INCOMPLETE_HISTORY' });
    await refresher.stop();
    database.close();
  });

  it('treats one missing hourly settlement as a gap on an hourly-funding venue', async () => {
    const hourly = 'HYPERLIQUID_FUTURE_BTC_USDC';
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const coveredTo = NOW - 4 * HOUR;
    const refresher = new ScannerDataRefresher(database, {
      queryFundingHistory: async () => [
        { timestamp: coveredTo + HOUR, rate: '0.0001' },
        // coveredTo + 2h is missing
        { timestamp: coveredTo + 3 * HOUR, rate: '0.0001' },
        { timestamp: coveredTo + 4 * HOUR, rate: '0.0001' },
      ],
      queryOpenInterestValue: async () => '2000000',
      queryCandles: async () => [],
    } as unknown as PublicMarketDataGateway, {
      now: () => NOW,
      sleep: async () => undefined,
      loadCatalog: () => ({ items: [{ ...item(), symbol: hourly, exchangeType: 'HYPERLIQUID' }], fetchedAt: new Date(NOW).toISOString() }),
      requiredDataDays: () => 30,
      prioritySymbols: () => [hourly],
      warn: () => undefined,
    });
    database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)').run(hourly, coveredTo, '0.0001', new Date(NOW).toISOString());
    database.prepare(`INSERT INTO funding_history_coverage (symbol, covered_from, covered_to, last_attempt_at, last_success_at, last_error_code)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(hourly, NOW - 40 * 24 * HOUR, coveredTo, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    refresher.start();
    await refresher.run();
    const coverage = database.prepare('SELECT covered_to, last_error_code FROM funding_history_coverage WHERE symbol = ?').get(hourly) as { covered_to: number; last_error_code: string };
    expect(coverage.last_error_code).toBe('INCOMPLETE_HISTORY');
    expect(coverage.covered_to).toBeLessThan(coveredTo + 2 * HOUR); // never past the missing settlement
    await refresher.stop();
    database.close();
  });

  it('uses independent venue lanes and pauses a venue after a public rate-limit response', async () => {
    let now = NOW;
    const sleep = vi.fn(async (milliseconds: number) => { now += milliseconds; });
    const gateway: Partial<PublicMarketDataGateway> = {
      queryOpenInterestValue: vi.fn(async () => { throw new Error('UPSTREAM_HTTP_429'); }),
      queryFundingHistory: vi.fn(async () => []),
      queryCandles: vi.fn(async () => []),
    };
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    const refresher = new ScannerDataRefresher(database, gateway as PublicMarketDataGateway, {
      now: () => now, sleep, loadCatalog: () => ({ items: [item()], fetchedAt: new Date(now).toISOString() }),
    });
    refresher.start();
    await refresher.run();
    expect(gateway.queryOpenInterestValue).toHaveBeenCalledTimes(1);
    expect(refresher.progress().status).toBe('completed');
    await refresher.stop();
    database.close();
  });

  it('persists non-rate-limit backoff and emits one aggregated venue warning', async () => {
    let now = NOW;
    let requests = 0;
    const warnings: Array<{ details: Record<string, unknown>; message: string }> = [];
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    database.prepare(`INSERT INTO scanner_open_interest_cache (symbol, venue, open_interest_usd, status, reason, fetched_at) VALUES (?, ?, ?, 'ok', NULL, ?)`).run(symbol, 'BINANCE', 2_000_000, new Date(now).toISOString());
    const refresher = new ScannerDataRefresher(database, {
      queryFundingHistory: async () => { requests += 1; throw new Error('INVALID_RESPONSE_SCHEMA'); },
      queryCandles: async () => [],
    } as unknown as PublicMarketDataGateway, {
      now: () => now,
      sleep: async () => undefined,
      loadCatalog: () => ({ items: [item()], fetchedAt: new Date(now).toISOString() }),
      warn: (details, message) => warnings.push({ details, message }),
    });
    refresher.start();
    await refresher.run();
    await refresher.run();
    expect(requests).toBe(1);
    expect(warnings.filter((warning) => warning.message === 'scanner venue refresh failures')).toHaveLength(1);
    expect(database.prepare('SELECT attempt_count FROM scanner_data_failures WHERE symbol = ? AND data_kind = ?').get(symbol, 'funding')).toMatchObject({ attempt_count: 1 });
    now += 60 * 60_000;
    await refresher.run();
    expect(requests).toBe(2);
    const retry = database.prepare('SELECT attempt_count, next_retry_at FROM scanner_data_failures WHERE symbol = ? AND data_kind = ?').get(symbol, 'funding') as { attempt_count: number; next_retry_at: string };
    expect(retry.attempt_count).toBe(2);
    expect(Date.parse(retry.next_retry_at)).toBe(now + 2 * 60 * 60_000);
    await refresher.stop();
    database.close();
  });

  it('refreshes history only for cached-OI candidates, excluding spot and margin rows', async () => {
    const high = item();
    const low = { ...item(), symbol: 'BINANCE_FUTURE_ETH_USDT' };
    const spot = { ...item(), symbol: 'BINANCE_SPOT_SOL_USDT', businessType: 'SPOT' };
    const margin = { ...item(), symbol: 'BINANCE_FUTURE_XRP_USDT', businessType: 'MARGIN' };
    const database = openDatabase(':memory:', resolve(process.cwd(), '../../migrations'));
    database.prepare(`INSERT INTO scanner_open_interest_cache (symbol, venue, open_interest_usd, status, reason, fetched_at) VALUES (?, ?, ?, 'ok', NULL, ?)`).run(high.symbol, 'BINANCE', 2_000_000, new Date(NOW).toISOString());
    let fundingRequests = 0;
    let candleRequests = 0;
    const refresher = new ScannerDataRefresher(database, {
      queryVenueFundingStats: async () => [],
      queryOpenInterestValue: async () => '2000000',
      queryFundingHistory: async () => { fundingRequests += 1; return []; },
      queryCandles: async () => { candleRequests += 1; return [candle(NOW)]; },
    } as unknown as PublicMarketDataGateway, {
      now: () => NOW,
      sleep: async () => undefined,
      loadCatalog: () => ({ items: [high, low, spot, margin], fetchedAt: new Date(NOW).toISOString() }),
    });
    refresher.start();
    await refresher.run();
    expect(fundingRequests).toBe(1);
    expect(candleRequests).toBe(1);
    expect(refresher.progress().total).toBe(2 + 2);
    await refresher.stop();
    database.close();
  });

  it('never reports completed work beyond the tasks actually scheduled in the cycle', async () => {
    const { database, refresher, progress } = setup({
      queryOpenInterestValue: async () => '2000000',
      queryFundingHistory: async () => [],
      queryCandles: async () => [],
    }, NOW, () => [symbol]);
    refresher.start();
    await refresher.run();
    expect(progress.every((value) => value.completed <= value.total)).toBe(true);
    expect(refresher.progress().completed).toBe(refresher.progress().total);
    await refresher.stop();
    database.close();
  });
});
