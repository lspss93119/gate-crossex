import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Candle, CrossExInstrument, FundingHistorySeriesEntry, ScannerDiagnostics, ScannerOpenInterestCoverage, ScannerProgress, ScannerRefreshProgress, ScannerResponse, ScannerResult, ScannerSettings, ScannerVenueFreshness } from '@gate-crossex/shared-types';
import { ScannerDiagnosticsSchema, ScannerOpenInterestCoverageSchema, ScannerProgressSchema, ScannerResultSchema, ScannerSettingsSchema } from '@gate-crossex/shared-types';
import { calculateScannerMetrics, inferCurrentSettlementIntervalHours, type ScannerCandle, type ScannerFundingPoint, type ScannerMetricSettings, type ScannerQuote } from './scanner-metrics.js';
import { buildScannerUniverse, countMissingOpenInterestPairs } from './scanner-universe.js';
import { readScannerDataFailure } from './repositories.js';
const DEFAULT_SETTINGS: ScannerSettings = {
  minOpenInterestUsd: 1_000_000,
  sustainDelta7d24h: 0.002,
  sustainNetPer8h: 0.0001,
  sustainHours: 24,
  requiredDataDays: 30,
  entry24h: 0.001,
  max24h: 0.01,
  max7d: 0.02,
  minPositiveRatio7d: 0.7,
  maxPriceRange7d: 1,
  continuationFactor: 0.62,
  roundTripCost: 0.002,
  feeRoundTrip: 0.0014,
  positionSizeUsd: 10_000,
  onePairPerAsset: true,
  minEstimatedNet: 0.002,
  refreshHours: 4,
  showExcluded: false,
};

export interface ScannerCatalog { items: readonly CrossExInstrument[]; fetchedAt: string; }
export interface ScannerCandleStore {
  readScannerCandles(symbol: string): Candle[];
}
export interface ScannerOpenInterestSnapshot {
  values: ReadonlyMap<string, number>;
  coverage: readonly ScannerOpenInterestCoverage[];
}
export interface ScannerDependencies {
  loadCatalog(): ScannerCatalog | null;
  loadOpenInterest(catalog: ScannerCatalog): ReadonlyMap<string, number> | ScannerOpenInterestSnapshot;
  loadFundingHistory(symbols: readonly string[], requiredDataDays?: number): ReadonlyMap<string, FundingHistorySeriesEntry>;
  candleStore: ScannerCandleStore;
  dataFreshness?: (catalog: ScannerCatalog, symbols: readonly string[], now: number) => readonly ScannerVenueFreshness[];
  refreshProgress?: () => ScannerRefreshProgress;
  notify(type: 'scanner_hit' | 'scanner_target', pairKey: string, text: string, dedupeMinutes?: number, hooks?: { onDelivered?: () => void; onFailed?: () => void }): boolean;
  buildNotification(result: ScannerResult): string;
  buildTargetNotification?: (result: ScannerResult) => string;
  loadQuotes?: (symbols: readonly string[], signal?: AbortSignal) => Promise<ReadonlyMap<string, ScannerQuote>>;
  loadFundingStats?: (symbols?: readonly string[]) => Promise<ReadonlyMap<string, ScannerFundingStat>>;
  now?: () => number;
  warn?: (details: Record<string, unknown>, message: string) => void;
}

export interface ScannerFundingStat {
  venue?: string;
  fundingRate: string | number | null;
  fundingIntervalHours: number;
  fundingRate8h: string | number | null;
}

interface PersistedRun {
  run_id: string | null;
  status: string;
  progress_json: string;
  results_json: string;
  diagnostics_json: string;
  last_run_at: string | null;
  next_run_at: string | null;
  oi_coverage_json: string;
}

const STARTUP_SCAN_DELAY_MS = 60_000;
const ALERT_DEDUPE_MINUTES = 24 * 60;

function safeNumber(value: number): number { return Number.isFinite(value) ? value : 0; }
/** Funding history stores native realized fractions. Gate/Binance/OKX/Bybit normally settle 8h;
 * Kraken, Hyperliquid, Deribit and Lighter history feeds are hourly. Lighter's public adapter has
 * already applied its single-sided payer sign, so the scanner only performs short-minus-long. */
function nativeIntervalHours(symbol: string): number {
  const venue = symbol.split('_', 1)[0];
  return ['KRAKEN', 'HYPERLIQUID', 'DERIBIT', 'LIGHTER'].includes(venue) ? 1 : 8;
}
function toFunding(entry: FundingHistorySeriesEntry | undefined, symbol: string): { points: ScannerFundingPoint[]; coverageFrom?: number; coverageTo?: number; unavailableReason?: string } {
  if (!entry || entry.status !== 'ok') return { points: [], unavailableReason: entry?.unavailableReason ?? 'data_unavailable' };
  const intervalHours = nativeIntervalHours(symbol);
  const points = entry.points.map((point) => ({ timestamp: point.timestamp, rate: Number(point.rate), intervalHours })).filter((point) => Number.isFinite(point.rate));
  return { points, coverageFrom: entry.points[0]?.timestamp, coverageTo: entry.points.at(-1)?.timestamp, ...(entry.unavailableReason ? { unavailableReason: entry.unavailableReason } : {}) };
}

function asFinite(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function currentFundingRate8h(
  symbol: string,
  history: ScannerFundingPoint[],
  stat: ScannerFundingStat | undefined,
  intervalHours: number,
): number | null {
  if (stat) {
    const native = asFinite(stat.fundingRate);
    const normalised = asFinite(stat.fundingRate8h);
    const venue = symbol.split('_', 1)[0];
    if (normalised !== null && (venue === 'DERIBIT' || stat.fundingIntervalHours === intervalHours)) return normalised;
    if (native !== null && intervalHours > 0) return native * 8 / intervalHours;
  }
  const last = history.at(-1)?.rate;
  return last !== undefined && intervalHours > 0 ? last * 8 / intervalHours : null;
}
function toCandles(candles: readonly Candle[]): ScannerCandle[] {
  return candles.flatMap((candle) => {
    const close = Number(candle.close); const high = Number(candle.high); const low = Number(candle.low);
    return Number.isFinite(close) && Number.isFinite(high) && Number.isFinite(low) ? [{ startTime: candle.startTime, close, high, low }] : [];
  });
}
function settingDefaults(value: unknown): ScannerSettings {
  const parsed = ScannerSettingsSchema.partial().safeParse(value);
  return ScannerSettingsSchema.parse({ ...DEFAULT_SETTINGS, ...(parsed.success ? parsed.data : {}) });
}
function progress(status: ScannerProgress['status'], completed: number, total: number, phase: string, runId: string | null, error: string | null = null): ScannerProgress {
  return ScannerProgressSchema.parse({ status, completed, total, phase, runId, error });
}

function emptyDiagnostics(missingOi = 0, evaluatedPairs = 0): ScannerDiagnostics {
  return ScannerDiagnosticsSchema.parse({
    evaluatedPairs,
    candidatePairs: evaluatedPairs + missingOi,
    dataAvailablePairs: 0,
    scoredPairs: 0,
    listedPairs: 0,
    outcomes: { open: 0, spread: 0, watch: 0, hidden: 0 },
    exclusions: { belowEntryGate: 0, insufficientHistory: 0, dataGap: 0, dataUnavailable: 0, priceRange: 0, missingPrice: 0, missingOi },
  });
}

/** Read-only scanner orchestration. It has no order, transfer, leverage, or credential dependency. */
export class ScannerService {
  private readonly now: () => number;
  private readonly warn: (details: Record<string, unknown>, message: string) => void;
  private settingsValue: ScannerSettings;
  private results: ScannerResult[] = [];
  private progressValue: ScannerProgress = progress('idle', 0, 0, 'scanner_phase_idle', null);
  private oiCoverage: ScannerOpenInterestCoverage[] = [];
  private diagnosticsValue: ScannerDiagnostics = emptyDiagnostics();
  private freshnessValue: ScannerVenueFreshness[] = [];
  private refreshProgressValue: ScannerRefreshProgress = { status: 'idle', phase: 'scanner_refresh_idle', completed: 0, total: 0, changed: 0, lastRunAt: null, error: null };
  private lastRunAt: string | null = null;
  private nextRunAt: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private scheduleGeneration = 0;
  private running: Promise<ScannerResponse> | null = null;
  private stopping = false;
  private runAbortController: AbortController | null = null;
  /** 可开 pairs whose message was delivered, or suppressed because the asset was alerted within 24 h. */
  private readonly announcedPairs = new Set<string>();
  /** Assets whose new-open message is queued but not delivered yet. */
  private readonly pendingAssets = new Set<string>();
  /** Pairs whose target message failed; retried while the spread stays at or above its target. */
  private readonly failedTargets = new Set<string>();

  constructor(private readonly database: Database.Database, private readonly dependencies: ScannerDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.warn = dependencies.warn ?? (() => undefined);
    this.settingsValue = this.loadSettings();
    this.loadPersistedRun();
  }

  settings(): ScannerSettings { return { ...this.settingsValue }; }

  setRefreshProgress(value: ScannerRefreshProgress): void { this.refreshProgressValue = value; }

  response(csrfToken: string): ScannerResponse {
    return { results: this.results, progress: this.progressValue, settings: this.settings(), lastRunAt: this.lastRunAt, nextRunAt: this.nextRunAt, openInterestCoverage: this.oiCoverage, diagnostics: this.diagnosticsValue, dataFreshness: this.freshnessValue, refreshProgress: this.refreshProgressValue, csrfToken };
  }

  updateSettings(settings: ScannerSettings): ScannerSettings {
    this.settingsValue = ScannerSettingsSchema.parse(settings);
    this.database.prepare('UPDATE scanner_settings SET settings_json = ?, updated_at = ? WHERE singleton = 1')
      .run(JSON.stringify(this.settingsValue), new Date(this.now()).toISOString());
    // Without a timer a scheduled scan is running; it picks up the new interval when it finishes.
    if (this.timer) this.restartTimer();
    return this.settings();
  }

  start(): void {
    if (this.started) return;
    this.stopping = false;
    this.started = true;
    const generation = ++this.scheduleGeneration;
    const intervalMs = this.settingsValue.refreshHours * 60 * 60_000;
    const lastRun = this.lastRunAt ? Date.parse(this.lastRunAt) : Number.NaN;
    const due = !Number.isFinite(lastRun) || this.now() - lastRun >= intervalMs;
    this.scheduleNext(due ? STARTUP_SCAN_DELAY_MS : Math.max(1_000, lastRun + intervalMs - this.now()), generation, due ? 'startup' : 'timer');
  }

  stop(): void {
    this.stopping = true;
    this.runAbortController?.abort();
    this.clearSchedule();
  }

  private clearSchedule(): void {
    this.started = false;
    this.scheduleGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }

  /** Reschedule only: a scan already in progress keeps running with the settings it started with. */
  private restartTimer(): void { this.clearSchedule(); this.start(); }

  private scheduleNext(delayMs: number, generation: number, source: 'startup' | 'timer'): void {
    if (!this.started || generation !== this.scheduleGeneration) return;
    this.nextRunAt = new Date(this.now() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.started || generation !== this.scheduleGeneration) return;
      this.nextRunAt = null;
      void this.run(source).finally(() => {
        if (this.started && generation === this.scheduleGeneration) {
          this.scheduleNext(this.settingsValue.refreshHours * 60 * 60_000, generation, 'timer');
        }
      });
    }, delayMs);
    this.timer.unref?.();
    this.persistRun();
  }

  async run(source: 'manual' | 'timer' | 'startup' = 'manual'): Promise<ScannerResponse> {
    void source;
    if (this.running) return this.running;
    const runId = randomUUID();
    this.running = this.execute(runId).finally(() => { this.running = null; });
    return this.running;
  }

  private async execute(runId: string): Promise<ScannerResponse> {
    const settings = { ...this.settingsValue };
    const runNow = this.now();
    const abortController = new AbortController();
    this.runAbortController = abortController;
    try {
      if (this.stopping) return this.response('');
      this.progressValue = progress('running', 0, 0, 'scanner_phase_catalog', runId);
      const catalog = this.dependencies.loadCatalog();
      if (!catalog) throw new Error('market_catalog_unavailable');
      this.progressValue = progress('running', 0, 0, 'scanner_phase_open_interest', runId);
      const openInterest = this.dependencies.loadOpenInterest(catalog);
      const oi = 'coverage' in openInterest ? openInterest.values : openInterest;
      this.oiCoverage = 'coverage' in openInterest ? [...openInterest.coverage] : [];
      const universeInput = { items: catalog.items, openInterestUsd: oi, minOpenInterestUsd: settings.minOpenInterestUsd };
      const pairs = buildScannerUniverse(universeInput);
      const diagnosticsOpenInterest = new Map(oi);
      for (const [symbol, value] of diagnosticsOpenInterest) if (!Number.isFinite(value) || value < settings.minOpenInterestUsd) diagnosticsOpenInterest.delete(symbol);
      const diagnostics = emptyDiagnostics(countMissingOpenInterestPairs({ ...universeInput, openInterestUsd: diagnosticsOpenInterest }), pairs.length);
      const symbols = [...new Set(pairs.flatMap((pair) => [pair.shortSymbol, pair.longSymbol]))];
      this.progressValue = progress('running', 0, symbols.length * 2 + pairs.length, 'scanner_phase_funding_history', runId);
      const funding = this.dependencies.loadFundingHistory(symbols, settings.requiredDataDays);
      const candles = new Map<string, ScannerCandle[]>();
      for (let index = 0; index < symbols.length; index += 1) {
        const symbol = symbols[index]!;
        const loadedCandles = toCandles(this.dependencies.candleStore.readScannerCandles(symbol));
        candles.set(symbol, loadedCandles);
        this.progressValue = progress('running', symbols.length + index + 1, symbols.length * 2 + pairs.length, 'scanner_phase_candles', runId);
      }

      const preparedFunding = new Map(symbols.map((symbol) => {
        const series = toFunding(funding.get(symbol), symbol);
        return [symbol, { series, historyInterval: inferCurrentSettlementIntervalHours(series.points) }];
      }));
      const buildResult = (
        pair: ReturnType<typeof buildScannerUniverse>[number],
        quotes: ReadonlyMap<string, ScannerQuote>,
        fundingStats: ReadonlyMap<string, ScannerFundingStat>,
        calculatePositiveHours: boolean,
      ): ScannerResult => {
        const { series: shortFunding, historyInterval: shortHistoryInterval } = preparedFunding.get(pair.shortSymbol)!;
        const { series: longFunding, historyInterval: longHistoryInterval } = preparedFunding.get(pair.longSymbol)!;
        const shortStat = fundingStats.get(pair.shortSymbol);
        const longStat = fundingStats.get(pair.longSymbol);
        const shortInterval = shortHistoryInterval ?? asFinite(shortStat?.fundingIntervalHours) ?? nativeIntervalHours(pair.shortSymbol);
        const longInterval = longHistoryInterval ?? asFinite(longStat?.fundingIntervalHours) ?? nativeIntervalHours(pair.longSymbol);
        const metrics = calculateScannerMetrics({
          now: runNow, shortFunding, longFunding,
          shortCandles: candles.get(pair.shortSymbol) ?? [], longCandles: candles.get(pair.longSymbol) ?? [],
          shortQuote: quotes.get(pair.shortSymbol), longQuote: quotes.get(pair.longSymbol),
          shortPriceUnavailable: Boolean(readScannerDataFailure(this.database, pair.shortSymbol, 'candles')),
          longPriceUnavailable: Boolean(readScannerDataFailure(this.database, pair.longSymbol, 'candles')),
          includePositiveHours: calculatePositiveHours,
          settings: settings as ScannerMetricSettings,
        });
        return ScannerResultSchema.parse({
          pairKey: pair.pairKey, asset: pair.asset, shortVenue: pair.shortVenue, longVenue: pair.longVenue,
          shortSymbol: pair.shortSymbol, longSymbol: pair.longSymbol, makerVenue: pair.makerVenue,
          shortOpenInterestUsd: pair.shortOpenInterestUsd, longOpenInterestUsd: pair.longOpenInterestUsd,
          realized24h: safeNumber(metrics.realized24h), realized7d: safeNumber(metrics.realized7d),
          currentSpread: safeNumber(metrics.currentSpread), meanSpread7d: safeNumber(metrics.meanSpread7d),
          targetSpread: metrics.targetSpread === null ? null : safeNumber(metrics.targetSpread),
          currentNetPer8h: safeNumber(metrics.currentNetPer8h), averageNetPer8h: safeNumber(metrics.averageNetPer8h),
          checks: metrics.checks, score: metrics.score, cooling: metrics.cooling,
          estimatedNet7d: safeNumber(metrics.estimatedNet7d), verdict: metrics.verdict,
          excludedReason: metrics.excludedReason, sortedValue: safeNumber(metrics.realized7d - metrics.roundTripCost),
          priceIsLive: metrics.priceIsLive, roundTripCost: safeNumber(metrics.roundTripCost), costIsLive: metrics.costIsLive,
          shortFundingRate8h: currentFundingRate8h(pair.shortSymbol, shortFunding.points, shortStat, shortInterval),
          longFundingRate8h: currentFundingRate8h(pair.longSymbol, longFunding.points, longStat, longInterval),
          shortFundingIntervalHours: shortInterval, longFundingIntervalHours: longInterval,
          positiveHours: metrics.positiveHours, positiveHoursCapped: metrics.positiveHoursCapped,
          reason: metrics.reason,
        });
      };
      const firstPass = new Map<string, ScannerResult>();
      for (let index = 0; index < pairs.length; index += 1) {
        const pair = pairs[index]!;
        firstPass.set(pair.pairKey, buildResult(pair, new Map(), new Map(), false));
        this.progressValue = progress('running', symbols.length + symbols.length + index + 1, symbols.length * 2 + pairs.length, 'scanner_phase_metrics', runId);
      }
      if (this.stopping || abortController.signal.aborted) return this.response('');
      let quotes: ReadonlyMap<string, ScannerQuote> = new Map();
      let fundingStats: ReadonlyMap<string, ScannerFundingStat> = new Map();
      const eligiblePairs = pairs.filter((pair) => {
        const result = firstPass.get(pair.pairKey);
        return result?.excludedReason === null && result.realized24h >= settings.entry24h;
      });
      const eligibleSymbols = [...new Set(eligiblePairs.flatMap((pair) => [pair.shortSymbol, pair.longSymbol]))];
      const quotePromise = this.dependencies.loadQuotes && eligibleSymbols.length > 0
        ? Promise.resolve().then(() => this.dependencies.loadQuotes!(eligibleSymbols, abortController.signal)).catch(() => new Map<string, ScannerQuote>())
        : Promise.resolve(new Map<string, ScannerQuote>());
      const statsPromise = this.dependencies.loadFundingStats && eligibleSymbols.length > 0
        ? Promise.resolve().then(() => this.dependencies.loadFundingStats!(eligibleSymbols)).catch(() => new Map<string, ScannerFundingStat>())
        : Promise.resolve(new Map<string, ScannerFundingStat>());
      [quotes, fundingStats] = await Promise.all([quotePromise, statsPromise]);
      if (this.stopping || abortController.signal.aborted) return this.response('');
      const allResults = pairs.map((pair) => {
        const first = firstPass.get(pair.pairKey)!;
        const hasBothQuotes = Boolean(quotes.get(pair.shortSymbol) && quotes.get(pair.longSymbol));
        const statsNeeded = first.excludedReason === null && first.realized24h >= settings.entry24h;
        return hasBothQuotes || statsNeeded
          ? buildResult(pair, quotes, fundingStats, statsNeeded)
          : first;
      }).sort((left, right) => right.sortedValue - left.sortedValue);
      this.updateDiagnostics(diagnostics, allResults, settings);
      const previousResults = this.results;
      this.results = settings.showExcluded ? allResults : allResults.filter((result) => result.verdict !== '不列');
      this.sendScannerAlerts(previousResults, allResults, runNow);
      this.diagnosticsValue = diagnostics;
      this.freshnessValue = this.dependencies.dataFreshness
        ? [...this.dependencies.dataFreshness(catalog, symbols, runNow)]
        : [];
      if (this.dependencies.refreshProgress) this.refreshProgressValue = this.dependencies.refreshProgress();
      this.lastRunAt = new Date(runNow).toISOString();
      this.progressValue = progress('completed', symbols.length * 2 + pairs.length, symbols.length * 2 + pairs.length, 'scanner_phase_completed', runId);
      this.persistRun();
      return this.response('');
    } catch (error) {
      if (this.stopping || abortController.signal.aborted) return this.response('');
      const reason = error instanceof Error ? error.message : 'SCANNER_FAILED';
      this.warn({ reason }, 'scanner run failed');
      this.progressValue = progress('error', this.progressValue.completed, this.progressValue.total, 'scanner_phase_failed', runId, reason);
      this.persistRun();
      return this.response('');
    } finally {
      if (this.runAbortController === abortController) this.runAbortController = null;
    }
  }

  private updateDiagnostics(diagnostics: ScannerDiagnostics, results: readonly ScannerResult[], settings: ScannerSettings): void {
    for (const result of results) {
      const dataExcluded = result.excludedReason === 'data_unavailable'
        || result.excludedReason === 'insufficient_history'
        || result.excludedReason === 'funding_gap'
        || result.excludedReason === 'funding_unavailable'
        || result.excludedReason === 'price_unavailable';
      if (!dataExcluded) diagnostics.dataAvailablePairs += 1;
      if (!dataExcluded && result.excludedReason !== 'price_volatility' && result.realized24h >= settings.entry24h) diagnostics.scoredPairs += 1;
      if (result.verdict === '可开') diagnostics.outcomes.open += 1;
      else if (result.verdict === '等价差') diagnostics.outcomes.spread += 1;
      else if (result.verdict === '观察') diagnostics.outcomes.watch += 1;
      else diagnostics.outcomes.hidden += 1;
      if (result.verdict !== '不列') diagnostics.listedPairs += 1;
      if (result.excludedReason === 'insufficient_history') diagnostics.exclusions.insufficientHistory += 1;
      else if (result.excludedReason === 'data_unavailable') diagnostics.exclusions.dataUnavailable += 1;
      else if (result.excludedReason === 'funding_gap' || result.excludedReason === 'funding_unavailable') diagnostics.exclusions.dataGap += 1;
      else if (result.excludedReason === 'price_volatility') diagnostics.exclusions.priceRange += 1;
      else if (result.excludedReason === 'price_unavailable') diagnostics.exclusions.missingPrice += 1;
      else if (result.verdict === '不列') diagnostics.exclusions.belowEntryGate += 1;
    }
  }

  private alertSentRecently(kind: string, alertKey: string, now: number): boolean {
    const row = this.database.prepare('SELECT sent_at FROM scanner_alerts WHERE kind = ? AND alert_key = ?').get(kind, alertKey) as { sent_at?: string } | undefined;
    const sentAt = row?.sent_at ? Date.parse(row.sent_at) : Number.NaN;
    return Number.isFinite(sentAt) && now - sentAt < ALERT_DEDUPE_MINUTES * 60_000;
  }

  private markAlertDelivered(kind: string, alertKey: string): void {
    if (this.stopping) return;
    try {
      this.database.prepare(`
        INSERT INTO scanner_alerts (kind, alert_key, sent_at) VALUES (?, ?, ?)
        ON CONFLICT(kind, alert_key) DO UPDATE SET sent_at = excluded.sent_at
      `).run(kind, alertKey, new Date(this.now()).toISOString());
    } catch {
      // Shutdown may close the database while a fire-and-forget delivery is in flight.
    }
  }

  private sendScannerAlerts(previous: readonly ScannerResult[], current: readonly ScannerResult[], now: number): void {
    if (this.stopping) return;
    try {
      const previousByPair = new Map(previous.map((result) => [result.pairKey, result]));
      const openResults = current.filter((result) => result.verdict === '可开');
      const openKeys = new Set(openResults.map((result) => result.pairKey));
      for (const pairKey of this.announcedPairs) if (!openKeys.has(pairKey)) this.announcedPairs.delete(pairKey);
      // A pair stays "new" until its asset's message is delivered (or suppressed by the 24 h limit),
      // so a disabled switch or a failed delivery is retried by the next scan.
      const newByAsset = new Map<string, ScannerResult[]>();
      for (const result of openResults) {
        if (this.announcedPairs.has(result.pairKey)) continue;
        newByAsset.set(result.asset, [...(newByAsset.get(result.asset) ?? []), result]);
      }
      const acceptedAssets = new Set<string>();
      for (const [asset, rows] of newByAsset) {
        const announce = () => { for (const row of rows) this.announcedPairs.add(row.pairKey); };
        if (this.pendingAssets.has(asset)) { acceptedAssets.add(asset); continue; }
        if (this.alertSentRecently('scanner_hit', asset, now)) { announce(); continue; }
        const best = rows.reduce((winner, row) => row.estimatedNet7d > winner.estimatedNet7d ? row : winner);
        this.pendingAssets.add(asset);
        const accepted = this.dependencies.notify('scanner_hit', asset, this.dependencies.buildNotification(best), ALERT_DEDUPE_MINUTES, {
          onDelivered: () => { this.pendingAssets.delete(asset); announce(); this.markAlertDelivered('scanner_hit', asset); },
          onFailed: () => { this.pendingAssets.delete(asset); },
        });
        if (accepted) acceptedAssets.add(asset);
        else this.pendingAssets.delete(asset);
      }
      for (const result of current) {
        const retrying = this.failedTargets.delete(result.pairKey);
        if (!retrying && previousByPair.get(result.pairKey)?.verdict !== '等价差') continue;
        if (!result.priceIsLive || result.currentSpread < result.meanSpread7d) continue;
        if (acceptedAssets.has(result.asset) || this.alertSentRecently('scanner_target', result.pairKey, now)) continue;
        const text = this.dependencies.buildTargetNotification?.(result) ?? this.dependencies.buildNotification(result);
        this.dependencies.notify('scanner_target', result.pairKey, text, ALERT_DEDUPE_MINUTES, {
          onDelivered: () => this.markAlertDelivered('scanner_target', result.pairKey),
          onFailed: () => { this.failedTargets.add(result.pairKey); },
        });
      }
    } catch (error) {
      this.warn({ reason: error instanceof Error ? error.message : 'SCANNER_NOTIFICATION_FAILED' }, 'scanner notification failed');
    }
  }

  private loadSettings(): ScannerSettings {
    const row = this.database.prepare('SELECT settings_json FROM scanner_settings WHERE singleton = 1').get() as { settings_json?: string } | undefined;
    try { return settingDefaults(row?.settings_json ? JSON.parse(row.settings_json) : {}); } catch { return { ...DEFAULT_SETTINGS }; }
  }

  private loadPersistedRun(): void {
    const row = this.database.prepare('SELECT run_id, status, progress_json, results_json, diagnostics_json, last_run_at, next_run_at, oi_coverage_json FROM scanner_runs WHERE singleton = 1').get() as PersistedRun | undefined;
    if (!row) return;
    try {
      const parsedProgress = ScannerProgressSchema.safeParse(JSON.parse(row.progress_json));
      const parsedResults = JSON.parse(row.results_json);
      if (parsedProgress.success) this.progressValue = parsedProgress.data;
      if (Array.isArray(parsedResults)) this.results = parsedResults.flatMap((result) => { const parsed = ScannerResultSchema.safeParse(result); return parsed.success ? [parsed.data] : []; });
      const announcedAssets = new Set((this.database.prepare("SELECT alert_key FROM scanner_alerts WHERE kind = 'scanner_hit'").all() as Array<{ alert_key: string }>).map((alert) => alert.alert_key));
      for (const result of this.results) if (result.verdict === '可开' && announcedAssets.has(result.asset)) this.announcedPairs.add(result.pairKey);
      const parsedDiagnostics = ScannerDiagnosticsSchema.safeParse(JSON.parse(row.diagnostics_json || '{}'));
      if (parsedDiagnostics.success) this.diagnosticsValue = parsedDiagnostics.data;
      const coverage = JSON.parse(row.oi_coverage_json || '[]');
      if (Array.isArray(coverage)) this.oiCoverage = coverage.flatMap((item) => {
        const parsed = ScannerOpenInterestCoverageSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
      this.lastRunAt = row.last_run_at; this.nextRunAt = row.next_run_at;
    } catch { /* corrupt scanner cache is ignored; a manual run can rebuild it */ }
  }

  private persistRun(): void {
    this.database.prepare(`
      INSERT INTO scanner_runs (singleton, run_id, status, progress_json, results_json, diagnostics_json, last_run_at, next_run_at, oi_coverage_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET run_id = excluded.run_id, status = excluded.status,
        progress_json = excluded.progress_json, results_json = excluded.results_json, diagnostics_json = excluded.diagnostics_json, last_run_at = excluded.last_run_at,
        next_run_at = excluded.next_run_at, oi_coverage_json = excluded.oi_coverage_json, updated_at = excluded.updated_at
    `).run(this.progressValue.runId, this.progressValue.status, JSON.stringify(this.progressValue), JSON.stringify(this.results), JSON.stringify(this.diagnosticsValue), this.lastRunAt, this.nextRunAt, JSON.stringify(this.oiCoverage), new Date(this.now()).toISOString());
  }

  private cacheInput(symbol: string, kind: 'funding' | 'candles', payload: unknown): void {
    this.database.prepare(`
      INSERT INTO scanner_input_cache (symbol, input_kind, payload_json, fetched_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(symbol, input_kind) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at
    `).run(symbol, kind, JSON.stringify(payload), new Date(this.now()).toISOString());
  }
}

export { DEFAULT_SETTINGS as DEFAULT_SCANNER_SETTINGS };
