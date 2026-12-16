const HOUR_MS = 60 * 60_000;
const BUCKET_4H_MS = 4 * HOUR_MS;
const WINDOW_24H_MS = 24 * HOUR_MS;
const WINDOW_7D_MS = 7 * 24 * HOUR_MS;

export const MAX_OPEN_COST = 0.002;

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
  feeRoundTrip?: number;
  minEstimatedNet: number;
  requiredDataDays: number;
}

export interface ScannerMetricInput {
  now: number;
  shortFunding: ScannerSeries;
  longFunding: ScannerSeries;
  shortCandles: readonly ScannerCandle[];
  longCandles: readonly ScannerCandle[];
  shortQuote?: ScannerQuote;
  longQuote?: ScannerQuote;
  shortPriceUnavailable?: boolean;
  longPriceUnavailable?: boolean;
  /** Disable the display-only streak calculation for the scanner's cheap first pass. */
  includePositiveHours?: boolean;
  settings: ScannerMetricSettings;
}

export interface ScannerQuote { bid: number; ask: number; }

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
  priceIsLive: boolean;
  roundTripCost: number;
  costIsLive: boolean;
  positiveHours: number | null;
  positiveHoursCapped: boolean;
  reason: { code: 'excluded' | 'entry_gate' | 'cooling' | 'failed_checks' | 'cost_too_high' | 'estimate_too_low' | 'spread_below_mean' | 'new_listing'; value: number | null; failedChecks: number[] } | null;
  excludedReason: string | null;
  targetSpread: number | null;
  verdict: '可开' | '等价差' | '观察' | '不列';
}

interface Bucket { start: number; net: number; }

interface FundingInterval {
  from: number;
  to: number;
  rate: number;
  intervalHours: number;
  gap: boolean;
}

function finite(value: number): boolean { return Number.isFinite(value); }
function bucketStart(timestamp: number, width: number): number { return Math.floor(timestamp / width) * width; }
function validPoints(series: ScannerSeries): ScannerFundingPoint[] {
  return series.points
    .filter((point) => finite(point.timestamp) && finite(point.rate) && point.timestamp > 0)
    .sort((left, right) => left.timestamp - right.timestamp);
}

function normalisedTimestamp(timestamp: number): number {
  return Math.round(timestamp / HOUR_MS) * HOUR_MS;
}

/** Infer the current native settlement interval from the most recent five observed gaps. */
export function inferCurrentSettlementIntervalHours(points: readonly ScannerFundingPoint[]): number | null {
  const timestamps = points
    .filter((point) => finite(point.timestamp) && point.timestamp > 0)
    .map((point) => normalisedTimestamp(point.timestamp))
    .sort((left, right) => left - right);
  const gaps: number[] = [];
  for (let index = Math.max(1, timestamps.length - 5); index < timestamps.length; index += 1) {
    const gap = (timestamps[index]! - timestamps[index - 1]!) / HOUR_MS;
    if (gap > 0 && gap <= 24) gaps.push(gap);
  }
  if (gaps.length === 0) return null;
  gaps.sort((left, right) => left - right);
  return Math.max(1, Math.round(gaps[Math.floor(gaps.length / 2)]!));
}

function fundingIntervals(points: readonly ScannerFundingPoint[]): { intervals: FundingInterval[]; typicalHours: number | null } {
  const ordered = validPoints({ points }).map((point) => ({ ...point, timestamp: normalisedTimestamp(point.timestamp) }))
    .sort((left, right) => left.timestamp - right.timestamp);
  const typicalHours = inferCurrentSettlementIntervalHours(ordered);
  if (ordered.length === 0 || typicalHours === null) return { intervals: [], typicalHours };
  const intervals: FundingInterval[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const point = ordered[index]!;
    const previous = ordered[index - 1];
    const intervalHours = previous
      ? (point.timestamp - previous.timestamp) / HOUR_MS
      : typicalHours;
    if (!finite(intervalHours) || intervalHours <= 0 || intervalHours > 24) continue;
    const next = ordered[index + 1];
    const nextGapHours = next ? (next.timestamp - point.timestamp) / HOUR_MS : null;
    const previousIntervalHours = intervals.at(-1)?.intervalHours;
    const unusuallyLong = intervalHours > typicalHours * 1.75;
    // A settlement schedule can change (for example 8h to 4h). The first old-schedule
    // interval is not a data gap when the following point confirms the same old cadence.
    const scheduleTransition = unusuallyLong && nextGapHours !== null
      && (Math.abs(nextGapHours - intervalHours) < 1e-6 || previousIntervalHours === intervalHours);
    intervals.push({
      from: point.timestamp - intervalHours * HOUR_MS,
      to: point.timestamp,
      rate: point.rate,
      intervalHours,
      gap: Boolean(previous && unusuallyLong && !scheduleTransition),
    });
  }
  return { intervals, typicalHours };
}

function integralInWindow(intervals: readonly FundingInterval[], from: number, to: number): { value: number; usable: boolean } {
  let value = 0;
  let covered = 0;
  for (const interval of intervals) {
    const overlapFrom = Math.max(from, interval.from);
    const overlapTo = Math.min(to, interval.to);
    if (overlapTo <= overlapFrom) continue;
    if (interval.gap) return { value: 0, usable: false };
    const hours = (overlapTo - overlapFrom) / HOUR_MS;
    value += interval.rate * hours / interval.intervalHours;
    covered += overlapTo - overlapFrom;
  }
  return { value, usable: covered >= to - from - 1e-6 };
}

/**
 * Count the continuous positive short-minus-long funding streak at the common latest settlement.
 * This is display-only; it deliberately does not feed any verdict or score.
 */
export function positiveFundingHours(
  shortFunding: readonly ScannerFundingPoint[],
  longFunding: readonly ScannerFundingPoint[],
): { positiveHours: number | null; positiveHoursCapped: boolean } {
  const short = fundingIntervals(shortFunding);
  const long = fundingIntervals(longFunding);
  if (short.intervals.length === 0 || long.intervals.length === 0 || short.typicalHours === null || long.typicalHours === null) {
    return { positiveHours: null, positiveHoursCapped: false };
  }
  const shortLast = short.intervals.at(-1)!.to;
  const longLast = long.intervals.at(-1)!.to;
  const end = Math.min(shortLast, longLast);
  const widthHours = Math.max(short.typicalHours, long.typicalHours);
  const commonStart = Math.max(short.intervals[0]!.from, long.intervals[0]!.from);
  let positiveHours = 0;
  let to = end;
  let capped = false;
  while (to > commonStart + 1e-6) {
    const from = Math.max(commonStart, to - widthHours * HOUR_MS);
    const shortIntegral = integralInWindow(short.intervals, from, to);
    const longIntegral = integralInWindow(long.intervals, from, to);
    if (!shortIntegral.usable || !longIntegral.usable) break;
    if (shortIntegral.value - longIntegral.value <= 0) break;
    const hours = (to - from) / HOUR_MS;
    positiveHours += hours;
    to = from;
    if (from <= commonStart + 1e-6) {
      capped = true;
      break;
    }
  }
  return { positiveHours, positiveHoursCapped: capped };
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

function liveQuote(quote: ScannerQuote | undefined): quote is ScannerQuote {
  return Boolean(quote && finite(quote.bid) && finite(quote.ask) && quote.bid > 0 && quote.ask >= quote.bid);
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
  const shortQuote = input.shortQuote;
  const longQuote = input.longQuote;
  const quotesAreLive = liveQuote(shortQuote) && liveQuote(longQuote);
  const currentSpread = quotesAreLive
    ? shortQuote.bid / longQuote.ask - 1
    : spreads.at(-1)?.spread ?? Number.NaN;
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
  const roundTripCost = quotesAreLive
    ? (settings.feeRoundTrip ?? settings.roundTripCost)
      + 2 * ((shortQuote.ask - shortQuote.bid) / ((shortQuote.ask + shortQuote.bid) / 2)
        + (longQuote.ask - longQuote.bid) / ((longQuote.ask + longQuote.bid) / 2))
    : settings.roundTripCost;
  const estimatedNet7d = realized7d * settings.continuationFactor - roundTripCost;
  const checks = { every24hPositive: check1, sustained: check2, spreadAtMean: check3, notExtreme: check4, mostlyPositive: check5 };
  const entryEligible = realized24h >= settings.entry24h;
  // The five checks remain visible for diagnosis, but the score is gated until the
  // minimum realized 24h entry rate is met.
  const score = entryEligible ? Object.values(checks).filter(Boolean).length : 0;
  const notExcluded = excludedReason === null;
  const costTooHigh = roundTripCost > MAX_OPEN_COST + 1e-9;
  const verdict = score === 5 && notExcluded && !cooling && !costTooHigh && estimatedNet7d >= settings.minEstimatedNet && entryEligible
    ? '可开'
    : score === 4 && !check3 && check1 && check2 && check4 && check5 && notExcluded && !cooling && !costTooHigh && estimatedNet7d >= settings.minEstimatedNet && entryEligible
      ? '等价差' : notExcluded && entryEligible ? '观察' : '不列';
  const failedChecks = [check1, check2, check3, check4, check5]
    .map((passed, index) => passed ? null : index + 1)
    .filter((value): value is number => value !== null);
  const historyStart = Math.max(short[0]?.timestamp ?? now, long[0]?.timestamp ?? now);
  const reason = verdict === '可开' ? null
    : excludedReason === 'insufficient_history' ? { code: 'new_listing' as const, value: Math.max(0, Math.floor((now - historyStart) / (24 * HOUR_MS))), failedChecks: [] }
      : excludedReason !== null ? { code: 'excluded' as const, value: null, failedChecks: [] }
        : !entryEligible ? { code: 'entry_gate' as const, value: realized24h, failedChecks: [] }
          : cooling ? { code: 'cooling' as const, value: averageNetPer8h === 0 ? null : current8h / averageNetPer8h, failedChecks: [] }
            : failedChecks.some((value) => value !== 3) ? { code: 'failed_checks' as const, value: null, failedChecks }
              : costTooHigh ? { code: 'cost_too_high' as const, value: roundTripCost, failedChecks: [] }
                : estimatedNet7d < settings.minEstimatedNet ? { code: 'estimate_too_low' as const, value: estimatedNet7d, failedChecks: [] }
                  : !check3 ? { code: 'spread_below_mean' as const, value: meanSpread7d, failedChecks: [] }
                    : { code: 'failed_checks' as const, value: null, failedChecks };
  const positive = input.includePositiveHours === false
    ? { positiveHours: null, positiveHoursCapped: false }
    : positiveFundingHours(short, long);
  return {
    realized24h, realized7d, currentSpread, meanSpread7d,
    currentNetPer8h: current8h, averageNetPer8h, positiveRatio7d,
    checks, score, cooling, estimatedNet7d, excludedReason,
    targetSpread: verdict === '等价差' ? meanSpread7d : null,
    priceIsLive: quotesAreLive,
    roundTripCost,
    costIsLive: quotesAreLive,
    positiveHours: positive.positiveHours,
    positiveHoursCapped: positive.positiveHoursCapped,
    reason,
    verdict,
  };
}
