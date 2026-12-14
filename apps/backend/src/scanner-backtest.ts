import { calculateScannerMetrics, netFundingBetween, type ScannerCandle, type ScannerMetricSettings, type ScannerMetrics, type ScannerSeries } from './scanner-metrics.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const STEP_MS = 4 * HOUR_MS;
const HOLD_MS = 7 * DAY_MS;

export interface ScannerBacktestPair {
  pairKey: string;
  shortSymbol: string;
  longSymbol: string;
  shortFunding: ScannerSeries;
  longFunding: ScannerSeries;
  shortCandles: readonly ScannerCandle[];
  longCandles: readonly ScannerCandle[];
}

export interface ScannerBacktestInput {
  pairs: readonly ScannerBacktestPair[];
  settings: ScannerMetricSettings;
  startTime?: number;
  endTime?: number;
}

export interface ScannerBacktestEntry {
  pairKey: string;
  enteredAt: number;
  score: number;
  metric: ScannerMetrics;
  net: number;
  continuationRatio: number | null;
}

export interface ScannerBacktestScoreSummary {
  score: number;
  entries: number;
  winRate: number;
  medianNet: number | null;
  continuationRatio5of5: number | null;
}

export interface ScannerBacktestReport {
  entries: readonly ScannerBacktestEntry[];
  byScore: readonly ScannerBacktestScoreSummary[];
  startTime: number | null;
  endTime: number | null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function range(pair: ScannerBacktestPair): { first: number; last: number } | null {
  const timestamps = [
    ...pair.shortFunding.points.map((point) => point.timestamp),
    ...pair.longFunding.points.map((point) => point.timestamp),
    ...pair.shortCandles.map((candle) => candle.startTime),
    ...pair.longCandles.map((candle) => candle.startTime),
  ].filter((value) => Number.isFinite(value));
  if (timestamps.length === 0) return null;
  return { first: Math.min(...timestamps), last: Math.max(...timestamps) };
}

/** Index of the first element whose key is > `value` (sorted ascending). */
function upperBound<T>(items: readonly T[], value: number, key: (item: T) => number): number {
  let low = 0; let high = items.length;
  while (low < high) { const mid = (low + high) >> 1; if (key(items[mid]!) <= value) low = mid + 1; else high = mid; }
  return low;
}

/** Only what was knowable at `now`: no point or candle after `now`, and at most `lookbackMs` back. */
function asOf<T>(items: readonly T[], now: number, lookbackMs: number, key: (item: T) => number): T[] {
  return items.slice(upperBound(items, now - lookbackMs, key), upperBound(items, now, key));
}

function sortedPair(pair: ScannerBacktestPair): ScannerBacktestPair {
  const byTime = <T>(items: readonly T[], key: (item: T) => number) => [...items].sort((left, right) => key(left) - key(right));
  return {
    ...pair,
    shortFunding: { points: byTime(pair.shortFunding.points, (point) => point.timestamp) },
    longFunding: { points: byTime(pair.longFunding.points, (point) => point.timestamp) },
    shortCandles: byTime(pair.shortCandles, (candle) => candle.startTime),
    longCandles: byTime(pair.longCandles, (candle) => candle.startTime),
  };
}

function ceilStep(timestamp: number): number { return Math.ceil(timestamp / STEP_MS) * STEP_MS; }
function floorStep(timestamp: number): number { return Math.floor(timestamp / STEP_MS) * STEP_MS; }

/** Pure replay: no SQLite, network, gateway, or order-placement dependency. */
export function replayScannerBacktest(input: ScannerBacktestInput): ScannerBacktestReport {
  if (input.pairs.length === 0) return { entries: [], byScore: [], startTime: null, endTime: null };
  // Each pair is replayed over its own available history (a newly listed symbol must not shrink
  // every other pair's window), and metrics only ever see data up to `now` (no look-ahead).
  const pairs = input.pairs.flatMap((raw) => {
    const window = range(raw);
    if (!window) return [];
    return [{ pair: sortedPair(raw), start: ceilStep(window.first + input.settings.requiredDataDays * DAY_MS), end: floorStep(window.last - HOLD_MS) }];
  }).filter((item) => item.start <= item.end);
  if (pairs.length === 0) return { entries: [], byScore: [], startTime: null, endTime: null };
  const startTime = input.startTime ?? Math.min(...pairs.map((item) => item.start));
  const endTime = input.endTime ?? Math.max(...pairs.map((item) => item.end));
  const lookbackMs = (input.settings.requiredDataDays + 2) * DAY_MS;

  const lastEntryAt = new Map<string, number>();
  const entries: ScannerBacktestEntry[] = [];
  for (let now = startTime; now <= endTime; now += STEP_MS) {
    for (const { pair, start, end } of pairs) {
      if (now < start || now > end) continue;
      const previous = lastEntryAt.get(pair.pairKey);
      if (previous !== undefined && now - previous < HOLD_MS) continue;
      const metric = calculateScannerMetrics({
        now,
        shortFunding: { points: asOf(pair.shortFunding.points, now, lookbackMs, (point) => point.timestamp) },
        longFunding: { points: asOf(pair.longFunding.points, now, lookbackMs, (point) => point.timestamp) },
        shortCandles: asOf(pair.shortCandles, now, lookbackMs, (candle) => candle.startTime),
        longCandles: asOf(pair.longCandles, now, lookbackMs, (candle) => candle.startTime),
        settings: input.settings,
      });
      if (metric.excludedReason !== null || metric.score < 1) continue;
      const nextNet = netFundingBetween(pair.shortFunding.points, pair.longFunding.points, now, now + HOLD_MS) - input.settings.roundTripCost;
      const previousNet = netFundingBetween(pair.shortFunding.points, pair.longFunding.points, now - HOLD_MS, now);
      entries.push({
        pairKey: pair.pairKey,
        enteredAt: now,
        score: metric.score,
        metric,
        net: nextNet,
        continuationRatio: metric.score === 5 && previousNet !== 0 ? netFundingBetween(pair.shortFunding.points, pair.longFunding.points, now, now + HOLD_MS) / previousNet : null,
      });
      lastEntryAt.set(pair.pairKey, now);
    }
  }

  const byScore = [1, 2, 3, 4, 5].map((score) => {
    const scoreEntries = entries.filter((entry) => entry.score === score);
    const continuation = score === 5 ? scoreEntries.map((entry) => entry.continuationRatio).filter((value): value is number => value !== null) : [];
    return {
      score,
      entries: scoreEntries.length,
      winRate: scoreEntries.length === 0 ? 0 : scoreEntries.filter((entry) => entry.net > 0).length / scoreEntries.length,
      medianNet: median(scoreEntries.map((entry) => entry.net)),
      continuationRatio5of5: median(continuation),
    };
  });
  return { entries, byScore, startTime, endTime };
}
