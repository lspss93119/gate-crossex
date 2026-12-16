import { describe, expect, it } from 'vitest';
import { calculateScannerMetrics, hasRequiredFundingHistory, inferCurrentSettlementIntervalHours, MAX_OPEN_COST, positiveFundingHours, type ScannerCandle, type ScannerFundingPoint } from './scanner-metrics.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const now = 30 * DAY;
const settings = {
  sustainDelta7d24h: 0.002, sustainNetPer8h: 0.0001, sustainHours: 24, entry24h: 0.001,
  max24h: 0.01, max7d: 0.02, minPositiveRatio7d: 0.7, maxPriceRange7d: 1,
  continuationFactor: 0.62, roundTripCost: 0.002, minEstimatedNet: 0.002, requiredDataDays: 30,
};

function fixture(rate = 0.0004, lastRate = rate): { funding: ScannerFundingPoint[]; candles: ScannerCandle[] } {
  const funding: ScannerFundingPoint[] = [];
  const candles: ScannerCandle[] = [];
  for (let index = 0; index < 180; index += 1) {
    const timestamp = now - 30 * DAY + (index + 1) * 4 * HOUR;
    const value = index >= 178 ? lastRate : rate;
    funding.push({ timestamp, rate: value, intervalHours: 4 });
    candles.push({ startTime: timestamp, close: 110, high: 111, low: 109 });
  }
  return { funding, candles };
}

function input(overrides: Partial<Parameters<typeof calculateScannerMetrics>[0]> = {}) {
  const short = fixture();
  const long = fixture(0);
  return {
    now, shortFunding: { points: short.funding }, longFunding: { points: long.funding },
    shortCandles: short.candles, longCandles: long.candles.map((candle) => ({ ...candle, close: 100, high: 101, low: 99 })), settings,
    ...overrides,
  };
}

describe('scanner metrics', () => {
  it('scores all five checks and estimates continuation net', () => {
    const result = calculateScannerMetrics(input());
    expect(result.checks).toEqual({ every24hPositive: true, sustained: true, spreadAtMean: true, notExtreme: true, mostlyPositive: true });
    expect(result.score).toBe(5);
    expect(result.verdict).toBe('可开');
    expect(result.estimatedNet7d).toBeGreaterThan(0.002);
  });

  it('uses short close / long close and offers equivalent-spread target', () => {
    const base = input();
    const short = fixture();
    const long = fixture(0);
    const result = calculateScannerMetrics({ ...base, shortCandles: short.candles.map((candle) => ({ ...candle, close: 90 })), longCandles: long.candles.map((candle) => ({ ...candle, close: 100 })) });
    expect(result.currentSpread).toBeCloseTo(-0.1);
    expect(result.meanSpread7d).toBeCloseTo(-0.1);
    expect(result.checks.spreadAtMean).toBe(true);
    const worse = calculateScannerMetrics({ ...base, shortCandles: short.candles.map((candle) => ({ ...candle, close: 90 })), longCandles: long.candles.map((candle) => ({ ...candle, close: 80 })) });
    expect(worse.currentSpread).toBeCloseTo(0.125);
    expect(worse.verdict).toBe('可开');
  });

  it('excludes insufficient data, gaps, and a >100% price range', () => {
    const base = input();
    const newListing = calculateScannerMetrics({ ...base, shortFunding: { points: base.shortFunding.points.slice(-20) } });
    expect(newListing.excludedReason).toBe('insufficient_history');
    expect(newListing.reason?.code).toBe('new_listing');
    const gap = base.shortFunding.points.filter((point) => point.timestamp < now - 20 * HOUR || point.timestamp > now - 12 * HOUR);
    expect(calculateScannerMetrics({ ...base, shortFunding: { points: gap, coverageFrom: now - 30 * DAY, coverageTo: now } }).excludedReason).toBe('funding_gap');
    const volatile = base.shortCandles.map((candle, index) => index === 170 ? { ...candle, high: 250 } : candle);
    expect(calculateScannerMetrics({ ...base, shortCandles: volatile }).excludedReason).toBe('price_volatility');
    const missingPrice = calculateScannerMetrics({ ...base, shortPriceUnavailable: true });
    expect(missingPrice.excludedReason).toBe('data_unavailable');
    expect(missingPrice.reason?.code).toBe('excluded');
  });

  it('handles mixed 1h/4h/8h intervals and single-sided signed rates', () => {
    const short = fixture(0.0001);
    const long = fixture(0);
    const mixed = short.funding.map((point, index) => ({ ...point, intervalHours: index % 3 === 0 ? 1 : index % 3 === 1 ? 4 : 8 }));
    const result = calculateScannerMetrics(input({ shortFunding: { points: mixed }, longFunding: { points: long.funding.map((point) => ({ ...point, intervalHours: 1 })) } }));
    expect(result.realized7d).toBeGreaterThan(0);
    const singleSided = calculateScannerMetrics(input({ shortFunding: { points: short.funding.map((point) => ({ ...point, rate: -point.rate })) } }));
    expect(singleSided.realized7d).toBeLessThan(0);
  });

  it('marks cooling when the latest 8h is below half the 7d average', () => {
    const result = calculateScannerMetrics(input({
      shortFunding: { points: fixture(0.0008, 0.00001).funding },
      longFunding: { points: fixture(0).funding },
    }));
    expect(result.cooling).toBe(true);
  });

  it('returns equivalent-spread, observe, and hidden verdicts', () => {
    const base = input();
    const short = fixture();
    const long = fixture(0);
    const spreadBelowMean = short.candles.map((candle, index) => ({ ...candle, close: index === short.candles.length - 1 ? 90 : 110 }));
    const equivalent = calculateScannerMetrics({ ...base, shortCandles: spreadBelowMean, longCandles: long.candles.map((candle) => ({ ...candle, close: 100 })) });
    expect(equivalent.score).toBe(4);
    expect(equivalent.verdict).toBe('等价差');
    expect(equivalent.targetSpread).toBeCloseTo(equivalent.meanSpread7d);
    const observed = calculateScannerMetrics({ ...base, shortFunding: { points: short.funding.map((point, index) => index === 176 ? { ...point, rate: -0.0002 } : point) } });
    expect(observed.verdict).toBe('观察');
    expect(calculateScannerMetrics({ ...base, shortFunding: { points: short.funding.slice(-20) } }).verdict).toBe('不列');
  });

  it('requires the 24h sustain run to reach now, not just exist earlier in the week', () => {
    // Small 7D-24H gap (< 0.2%), positive only on days 3-4 of the week, flat for the last 24h.
    const oldRun = fixture(0).funding.map((point) => (
      point.timestamp > now - 5 * DAY && point.timestamp <= now - 3 * DAY ? { ...point, rate: 0.0001 } : point
    ));
    const result = calculateScannerMetrics(input({ shortFunding: { points: oldRun } }));
    expect(result.realized7d - result.realized24h).toBeLessThan(settings.sustainDelta7d24h);
    expect(result.checks.sustained).toBe(false);
    const recentRun = fixture(0).funding.map((point) => (point.timestamp > now - DAY ? { ...point, rate: 0.0001 } : point));
    expect(calculateScannerMetrics(input({ shortFunding: { points: recentRun } })).checks.sustained).toBe(true);
  });

  it('does not assign a score before the 24h entry gate', () => {
    const short = fixture(0.00001);
    const result = calculateScannerMetrics(input({ shortFunding: { points: short.funding } }));
    expect(result.realized24h).toBeLessThan(settings.entry24h);
    expect(result.score).toBe(0);
    expect(result.verdict).toBe('不列');
  });

  it('uses one native settlement interval of slack for history coverage, not a fixed 4h fudge', () => {
    const makeSeries = (listedDays: number, intervalHours: number) => {
      const interval = intervalHours * HOUR;
      const first = now - listedDays * DAY + interval;
      const points = Array.from({ length: Math.ceil((listedDays * 24) / intervalHours) }, (_, index) => ({
        timestamp: first + index * interval, rate: 0.0001, intervalHours,
      }));
      return { points, coverageFrom: points[0]?.timestamp, coverageTo: points.at(-1)?.timestamp };
    };
    expect(hasRequiredFundingHistory(makeSeries(30, 8), now, 30)).toBe(true);
    expect(hasRequiredFundingHistory(makeSeries(30, 4), now, 30)).toBe(true);
    expect(hasRequiredFundingHistory(makeSeries(30, 1), now, 30)).toBe(true);
    expect(hasRequiredFundingHistory(makeSeries(29, 8), now, 30)).toBe(false);
    expect(hasRequiredFundingHistory(makeSeries(31, 4), now, 30)).toBe(true);
    expect(hasRequiredFundingHistory(makeSeries(180, 1), now, 30)).toBe(true);
  });

  it('uses live bid/ask quotes for spread and cost, with safe fallback for invalid quotes', () => {
    const live = calculateScannerMetrics(input({
      shortQuote: { bid: 110, ask: 110 }, longQuote: { bid: 100, ask: 100 },
      settings: { ...settings, feeRoundTrip: MAX_OPEN_COST },
    }));
    expect(live.priceIsLive).toBe(true);
    expect(live.costIsLive).toBe(true);
    expect(live.currentSpread).toBeCloseTo(0.1);
    expect(live.roundTripCost).toBe(MAX_OPEN_COST);
    expect(live.verdict).toBe('可开');

    const fallback = calculateScannerMetrics(input({ shortQuote: { bid: 0, ask: 110 }, longQuote: { bid: 100, ask: 100 } }));
    expect(fallback.priceIsLive).toBe(false);
    expect(fallback.currentSpread).toBeCloseTo(0.1);
    expect(fallback.roundTripCost).toBe(settings.roundTripCost);
    const oneSided = calculateScannerMetrics(input({ shortQuote: { bid: 110, ask: 110 } }));
    expect(oneSided.priceIsLive).toBe(false);
    const crossed = calculateScannerMetrics(input({ shortQuote: { bid: 111, ask: 110 }, longQuote: { bid: 100, ask: 100 } }));
    expect(crossed.priceIsLive).toBe(false);
  });

  it('keeps an equivalent-spread pair at observe when the estimate is below minimum', () => {
    const lowRate = fixture(0.00004);
    const long = fixture(0);
    const result = calculateScannerMetrics(input({
      shortFunding: { points: lowRate.funding }, longFunding: { points: long.funding },
      shortCandles: lowRate.candles.map((candle, index) => ({ ...candle, close: index === lowRate.candles.length - 1 ? 90 : 110 })),
      longCandles: long.candles.map((candle) => ({ ...candle, close: 100 })),
      settings: { ...settings, sustainDelta7d24h: 0, sustainNetPer8h: 0, entry24h: 0, minEstimatedNet: 0.002 },
    }));
    expect(result.score).toBe(4);
    expect(result.estimatedNet7d).toBeLessThan(settings.minEstimatedNet);
    expect(result.verdict).toBe('观察');
  });

  it('keeps the reason priority stable from entry gate through cost, estimate, and spread', () => {
    expect(calculateScannerMetrics(input({ shortFunding: { points: fixture(0.00001).funding } })).reason?.code).toBe('entry_gate');
    expect(calculateScannerMetrics(input({ shortFunding: { points: fixture(0.0008, 0.00001).funding }, longFunding: { points: fixture(0).funding } })).reason?.code).toBe('cooling');
    expect(calculateScannerMetrics(input({
      shortQuote: { bid: 100, ask: 101 }, longQuote: { bid: 100, ask: 100 },
      settings: { ...settings, minEstimatedNet: -1 },
    })).reason?.code).toBe('cost_too_high');
    expect(calculateScannerMetrics(input({ settings: { ...settings, minEstimatedNet: 1 } })).reason?.code).toBe('estimate_too_low');
    const short = fixture();
    const long = fixture(0);
    expect(calculateScannerMetrics(input({
      shortCandles: short.candles.map((candle, index) => ({ ...candle, close: index === short.candles.length - 1 ? 90 : 110 })),
      longCandles: long.candles.map((candle) => ({ ...candle, close: 100 })),
    })).reason?.code).toBe('spread_below_mean');
  });

  it('infers current intervals and integrates mixed 1h/8h streaks without interpolating gaps', () => {
    const start = now - 24 * HOUR;
    const hourly = Array.from({ length: 25 }, (_, index) => ({ timestamp: start + index * HOUR, rate: 0.0001 }));
    const eightHourly = Array.from({ length: 4 }, (_, index) => ({ timestamp: start + (index + 1) * 8 * HOUR, rate: 0 }));
    expect(inferCurrentSettlementIntervalHours(hourly)).toBe(1);
    expect(inferCurrentSettlementIntervalHours(eightHourly)).toBe(8);
    expect(positiveFundingHours(hourly, eightHourly)).toEqual({ positiveHours: 24, positiveHoursCapped: true });

    const gapStart = now - 56 * HOUR;
    const longWithGap = [8, 16, 32, 40, 48, 56].map((hours) => ({ timestamp: gapStart + hours * HOUR, rate: 0 }));
    const hourlyWithGap = Array.from({ length: 57 }, (_, index) => ({ timestamp: gapStart + index * HOUR, rate: 0.0001 }));
    expect(positiveFundingHours(hourlyWithGap, longWithGap).positiveHours).toBe(24);

    const changedStart = now - 28 * HOUR;
    const changed = [
      { timestamp: changedStart, rate: 0.0001 }, { timestamp: changedStart + 8 * HOUR, rate: 0.0001 },
      { timestamp: changedStart + 16 * HOUR, rate: 0.0001 }, { timestamp: changedStart + 20 * HOUR, rate: 0.0001 },
      { timestamp: changedStart + 24 * HOUR, rate: 0.0001 }, { timestamp: changedStart + 28 * HOUR, rate: 0.0001 },
    ];
    expect(inferCurrentSettlementIntervalHours(changed)).toBe(4);
    expect(positiveFundingHours(changed, hourly.map((point) => ({ ...point, rate: 0 })))).toEqual({ positiveHours: 25, positiveHoursCapped: true });
  });
});
