import { describe, expect, it } from 'vitest';
import { replayScannerBacktest } from './scanner-backtest.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = 50 * DAY;

const settings = {
  sustainDelta7d24h: 0.002, sustainNetPer8h: 0.0001, sustainHours: 24, entry24h: 0.001,
  max24h: 0.01, max7d: 0.02, minPositiveRatio7d: 0.7, maxPriceRange7d: 1,
  continuationFactor: 0.62, roundTripCost: 0, minEstimatedNet: 0, requiredDataDays: 1,
};

function pair() {
  const shortFunding = Array.from({ length: 120 }, (_, index) => ({ timestamp: NOW - 12 * DAY + (index + 1) * 4 * HOUR, rate: 0.0004, intervalHours: 4 }));
  const longFunding = shortFunding.map((point) => ({ ...point, rate: 0 }));
  const shortCandles = shortFunding.map((point) => ({ startTime: point.timestamp, close: 110, high: 111, low: 109 }));
  const longCandles = shortFunding.map((point) => ({ startTime: point.timestamp, close: 100, high: 101, low: 99 }));
  return {
    pairKey: 'BTC:GATE:BINANCE', shortSymbol: 'GATE_FUTURE_BTC_USDT', longSymbol: 'BINANCE_FUTURE_BTC_USDT',
    shortFunding: { points: shortFunding }, longFunding: { points: longFunding }, shortCandles, longCandles,
  };
}

describe('scanner backtest replay', () => {
  it('uses the scanner metrics, holds seven days, and enters each pair at most once per hold', () => {
    const report = replayScannerBacktest({ pairs: [pair()], settings, startTime: NOW - 2 * DAY, endTime: NOW });
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]?.score).toBe(5);
    expect(report.entries[0]?.net).toBeGreaterThan(0);
    expect(report.entries[0]?.continuationRatio).toBeCloseTo(1);
    expect(report.byScore.find((summary) => summary.score === 5)).toMatchObject({ entries: 1, winRate: 1, continuationRatio5of5: 1 });
  });
});
