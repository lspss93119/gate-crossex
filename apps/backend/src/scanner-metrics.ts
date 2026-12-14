const HOUR_MS = 60 * 60_000;
const BUCKET_4H_MS = 4 * HOUR_MS;
const WINDOW_24H_MS = 24 * HOUR_MS;
const WINDOW_7D_MS = 7 * 24 * HOUR_MS;

export interface ScannerFundingPoint {
  timestamp: number;
  /** Native realized rate as a fraction; positive means longs pay shorts. */
  rate: number;
  /** The venue's native settlement period. Tests may mix 1h/4h/8h points. */
  intervalHours?: number;
}

export interface ScannerCandle {
  startTime: number;
  close: number;
  high: number;
  low: number;
}

export interface ScannerSeries {
  points: readonly ScannerFundingPoint[];
  coverageFrom?: number;
  coverageTo?: number;
  unavailableReason?: string;
}

export interface ScannerMetricSettings {
  sustainDelta7d24h: number;
  sustainNetPer8h: number;
  sustainHours: number;
  entry24h: number;
  max24h: number;
  max7d: number;
  minPositiveRatio7d: number;
  maxPriceRange7d: number;
  continuationFactor: number;
  roundTripCost: number;
  minEstimatedNet: number;
  requiredDataDays: number;
}

export interface ScannerMetricInput {
  now: number;
  shortFunding: ScannerSeries;
  longFunding: ScannerSeries;
  shortCandles: readonly ScannerCandle[];
  longCandles: readonly ScannerCandle[];
  shortPriceUnavailable?: boolean;
  longPriceUnavailable?: boolean;
  settings: ScannerMetricSettings;
}

export interface ScannerMetrics {
  realized24h: number;
  realized7d: number;
  currentSpread: number;
  meanSpread7d: number;
  currentNetPer8h: number;
  averageNetPer8h: number;
  positiveRatio7d: number;
  checks: {
    every24hPositive: boolean;
    sustained: boolean;
    spreadAtMean: boolean;
    notExtreme: boolean;
    mostlyPositive: boolean;
  };
  score: number;
  cooling: boolean;
  estimatedNet7d: number;
  excludedReason: string | null;
  targetSpread: number | null;
  verdict: '可开' | '等价差' | '观察' | '不列';
}

interface Bucket { start: number; net: number; }

function finite(value: number): boolean { return Number.isFinite(value); }
function bucketStart(timestamp: number, width: number): number { return Math.floor(timestamp / width) * width; }
function validPoints(series: ScannerSeries): ScannerFundingPoint[] {
  return series.points
    .filter((point) => finite(point.timestamp) && finite(point.rate) && point.timestamp > 0)
    .sort((left, right) => left.timestamp - right.timestamp);
}

function expectedIntervalHours(points: readonly ScannerFundingPoint[]): number {
  const explicit = points.map((point) => point.intervalHours ?? 0).filter((value) => value > 0 && value <= 24);
  if (explicit.length > 0) return explicit.reduce((sum, value) => sum + value, 0) / explicit.length;
  const gaps = points.slice(1).map((point, index) => (point.timestamp - points[index]!.timestamp) / HOUR_MS)
    .filter((value) => value > 0 && value <= 24);
  return gaps.length > 0 ? gaps.sort((left, right) => left - right)[Math.floor(gaps.length / 2)]! : 8;
}

/**
 * A settlement stamped at the end of its native period may be one native interval inside the
 * requested lower bound. That is the only permitted slack; a missing earlier settlement is not
 * hidden by a fixed four-hour tolerance.
 */
export function hasRequiredFundingHistory(
  series: ScannerSeries,
  now: number,
  requiredDataDays: number,
): boolean {
  const points = validPoints(series);
  const coveredFrom = series.coverageFrom ?? points[0]?.timestamp;
  if (coveredFrom === undefined) return false;
  const nativeIntervalMs = expectedIntervalHours(points) * HOUR_MS;
  return coveredFrom <= now - requiredDataDays * 24 * HOUR_MS + nativeIntervalMs;
}

function hasUnfillableGap(series: ScannerSeries): boolean {
  const points = validPoints(series);
  if (points.length < 2) return false;
  const expected = expectedIntervalHours(points);
  return points.slice(1).some((point, index) => (point.timestamp - points[index]!.timestamp) / HOUR_MS > Math.max(2, expected * 1.75));
}

function buildBuckets(short: readonly ScannerFundingPoint[], long: readonly ScannerFundingPoint[], from: number, to: number): Bucket[] {
  const buckets = new Map<number, number>();
  for (const point of short) {
    if (point.timestamp <= from || point.timestamp > to) continue;
    const key = bucketStart(point.timestamp, BUCKET_4H_MS);
    buckets.set(key, (buckets.get(key) ?? 0) + point.rate);
  }
  for (const point of long) {
    if (point.timestamp <= from || point.timestamp > to) continue;
    const key = bucketStart(point.timestamp, BUCKET_4H_MS);
    buckets.set(key, (buckets.get(key) ?? 0) - point.rate);
  }
  return [...buckets.entries()].sort(([left], [right]) => left - right).map(([start, net]) => ({ start, net }));
}

function sum(points: readonly Bucket[]): number { return points.reduce((total, point) => total + point.net, 0); }

/** Net realized funding for a hold window: short-leg settlements minus long-leg settlements. */
export function netFundingBetween(
  shortFunding: readonly ScannerFundingPoint[],
  longFunding: readonly ScannerFundingPoint[],
  from: number,
  to: number,
): number {
  return shortFunding
    .filter((point) => point.timestamp > from && point.timestamp <= to && finite(point.rate))
    .reduce((total, point) => total + point.rate, 0)
    - longFunding
      .filter((point) => point.timestamp > from && point.timestamp <= to && finite(point.rate))
      .reduce((total, point) => total + point.rate, 0);
}

/** The spread must have held up to now: the trailing 8h windows ending at `now` all net > threshold. */
function sustainedPositive(buckets: readonly Bucket[], settings: ScannerMetricSettings, now: number): boolean {
  const requiredWindows = Math.max(1, Math.ceil(settings.sustainHours / 8));
  for (let index = 0; index < requiredWindows; index += 1) {
    const to = now - index * 8 * HOUR_MS;
    const from = to - 8 * HOUR_MS;
    // Same (from, to] convention as the 24h/7d windows (settlements are stamped at period end).
    const inWindow = buckets.filter((bucket) => bucket.start > from && bucket.start <= to);
    if (inWindow.length === 0 || sum(inWindow) <= settings.sustainNetPer8h) return false;
  }
  return true;
}

function alignedSpreads(shortCandles: readonly ScannerCandle[], longCandles: readonly ScannerCandle[], from: number, to: number): Array<{ time: number; spread: number }> {
  const longByTime = new Map(longCandles.filter((candle) => candle.startTime > from && candle.startTime <= to).map((candle) => [candle.startTime, candle]));
  return shortCandles
    .filter((candle) => candle.startTime > from && candle.startTime <= to)
    .map((candle) => {
      const other = longByTime.get(candle.startTime);
      const spread = other && candle.close > 0 && other.close > 0 ? candle.close / other.close - 1 : null;
      return spread === null || !finite(spread) ? null : { time: candle.startTime, spread };
    })
    .filter((value): value is { time: number; spread: number } => value !== null)
    .sort((left, right) => left.time - right.time);
}

function priceRange(candles: readonly ScannerCandle[], from: number, to: number): number | null {
  const selected = candles.filter((candle) => candle.startTime > from && candle.startTime <= to && candle.low > 0 && candle.high >= candle.low);
  if (selected.length === 0) return null;
  const low = Math.min(...selected.map((candle) => candle.low));
  const high = Math.max(...selected.map((candle) => candle.high));
  return low > 0 ? high / low - 1 : null;
}

/** Pure P3 metric math. Rates remain fractions throughout; no I/O or venue code is imported. */
export function calculateScannerMetrics(input: ScannerMetricInput): ScannerMetrics {
  const { now, settings } = input;
  const short = validPoints(input.shortFunding);
  const long = validPoints(input.longFunding);
  const insufficient = !hasRequiredFundingHistory(input.shortFunding, now, settings.requiredDataDays)
    || !hasRequiredFundingHistory(input.longFunding, now, settings.requiredDataDays);
  const recent = (series: ScannerSeries): ScannerSeries => ({ points: series.points.filter((point) => point.timestamp > now - WINDOW_7D_MS) });
  const gap = hasUnfillableGap(recent(input.shortFunding)) || hasUnfillableGap(recent(input.longFunding));
  const excludedData = input.shortFunding.unavailableReason || input.longFunding.unavailableReason
    || input.shortPriceUnavailable || input.longPriceUnavailable
    ? 'data_unavailable' : insufficient ? 'insufficient_history' : gap ? 'funding_gap' : null;
  const from7d = now - WINDOW_7D_MS;
  const buckets7d = buildBuckets(short, long, from7d, now);
  const buckets24h = buckets7d.filter((bucket) => bucket.start > now - WINDOW_24H_MS);
  const realized24h = sum(buckets24h);
  const realized7d = sum(buckets7d);
  const positiveRatio7d = buckets7d.length > 0 ? buckets7d.filter((bucket) => bucket.net > 0).length / buckets7d.length : 0;
  const check1 = buckets24h.length > 0 && buckets24h.every((bucket) => bucket.net > 0);
  const check2 = realized7d - realized24h >= settings.sustainDelta7d24h || sustainedPositive(buckets7d, settings, now);
  const spreads = alignedSpreads(input.shortCandles, input.longCandles, from7d, now);
  const currentSpread = spreads.at(-1)?.spread ?? Number.NaN;
  const meanSpread7d = spreads.length > 0 ? spreads.reduce((total, point) => total + point.spread, 0) / spreads.length : Number.NaN;
  const check3 = finite(currentSpread) && finite(meanSpread7d) && currentSpread >= meanSpread7d;
  const ranges = [priceRange(input.shortCandles, from7d, now), priceRange(input.longCandles, from7d, now)];
  const check4 = realized24h < settings.max24h && realized7d < settings.max7d;
  const check5 = buckets7d.length > 0 && positiveRatio7d >= settings.minPositiveRatio7d;
  const current8h = sum(buckets7d.filter((bucket) => bucket.start > now - 8 * HOUR_MS));
  const averageNetPer8h = realized7d / 21;
  const cooling = averageNetPer8h > 0 && current8h < averageNetPer8h / 2;
  const excludedReason = excludedData
    ?? (buckets7d.length === 0 ? 'data_unavailable' : null)
    ?? (spreads.length === 0 ? 'price_unavailable' : null)
    ?? (ranges.some((range) => range !== null && range > settings.maxPriceRange7d) ? 'price_volatility' : null);
  const estimatedNet7d = realized7d * settings.continuationFactor - settings.roundTripCost;
  const checks = { every24hPositive: check1, sustained: check2, spreadAtMean: check3, notExtreme: check4, mostlyPositive: check5 };
  const entryEligible = realized24h >= settings.entry24h;
  // The five checks remain visible for diagnosis, but the score is gated until the
  // minimum realized 24h entry rate is met.
  const score = entryEligible ? Object.values(checks).filter(Boolean).length : 0;
  const notExcluded = excludedReason === null;
  const verdict = score === 5 && notExcluded && !cooling && estimatedNet7d >= settings.minEstimatedNet && entryEligible
    ? '可开'
    : score === 4 && !check3 && check1 && check2 && check4 && check5 && notExcluded && !cooling && entryEligible
      ? '等价差' : notExcluded && entryEligible ? '观察' : '不列';
  return {
    realized24h, realized7d, currentSpread, meanSpread7d,
    currentNetPer8h: current8h, averageNetPer8h, positiveRatio7d,
    checks, score, cooling, estimatedNet7d, excludedReason,
    targetSpread: verdict === '等价差' ? meanSpread7d : null,
    verdict,
  };
}
