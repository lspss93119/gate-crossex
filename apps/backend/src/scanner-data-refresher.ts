import type Database from 'better-sqlite3';
import {
  FUNDING_STAT_VENUES,
  PublicMarketDataError,
  type FundingRatePoint,
  type FundingStatVenue,
  type PublicMarketDataGateway,
  type VenueFundingStat,
} from '@gate-crossex/public-data';
import type { Candle, CrossExInstrument, ScannerRefreshProgress, ScannerVenueFreshness } from '@gate-crossex/shared-types';
import {
  clearScannerDataFailure,
  readFundingHistoryCoverage,
  readScannerDataFailure,
  recordFundingHistoryFailure,
  recordScannerDataFailure,
  type ScannerDataKind,
} from './repositories.js';
import { scannerCandidates } from './scanner-universe.js';

const DAY = 24 * 60 * 60_000;
const HOUR4 = 4 * 60 * 60_000;
const OI_REFRESH_MS = 2 * 60 * 60_000;
const TAIL_OVERLAP_MS = DAY;
const VENUES = [...FUNDING_STAT_VENUES];

/**
 * Conservative public REST lane spacing. Sources: Gate API v4 public endpoints (200 requests/10s,
 * https://www.gate.com/docs/developers/apiv4/en/),
 * per endpoint/IP), Binance USDⓈ-M exchange-info limits (2,400 weight/min and funding-rate
 * request limits; https://developers.binance.com/docs/derivatives/usds-margined-futures/limits),
 * OKX V5 public REST limits (https://www.okx.com/docs-v5/en/), Bybit V5 IP limits
 * (https://bybit-exchange.github.io/docs/v5/rate-limit), Hyperliquid REST 1,200 weight/min
 * (https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits),
 * and the public Kraken Futures, Deribit and Lighter API limit documentation. These values stay
 * below the documented budgets and are intentionally slower than the theoretical maximum.
 */
export const SCANNER_VENUE_LANE_SPACING_MS: Readonly<Record<FundingStatVenue, number>> = {
  GATE: 100, BINANCE: 700, OKX: 150, BYBIT: 150, KRAKEN: 200,
  HYPERLIQUID: 2_000, DERIBIT: 200, LIGHTER: 250,
};
export const SCANNER_VENUE_LANE_CONCURRENCY: Readonly<Record<FundingStatVenue, number>> = {
  GATE: 4, BINANCE: 4, OKX: 4, BYBIT: 4, KRAKEN: 3,
  HYPERLIQUID: 2, DERIBIT: 3, LIGHTER: 3,
};

class ScannerRefreshStopped extends Error { constructor() { super('scanner_refresh_stopped'); } }

interface Catalog { items: readonly CrossExInstrument[]; fetchedAt: string; }
interface PauseState { until: number; backoffMs: number; loggedUntil: number; reason: string; }
export interface ScannerDataRefresherOptions {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  requiredDataDays?: () => number;
  minOpenInterestUsd?: () => number;
  loadCatalog: () => Catalog | null;
  prioritySymbols?: () => readonly string[];
  setProgress?: (progress: ScannerRefreshProgress) => void;
  onChanged?: () => void;
  warn?: (details: Record<string, unknown>, message: string) => void;
}

function venueOf(symbol: string): FundingStatVenue | null {
  const venue = symbol.split('_', 1)[0] as FundingStatVenue;
  return VENUES.includes(venue) ? venue : null;
}
function intervalHours(symbol: string): number {
  return ['KRAKEN', 'HYPERLIQUID', 'DERIBIT', 'LIGHTER'].includes(venueOf(symbol) ?? '') ? 1 : 8;
}
function keyForStat(stat: VenueFundingStat): string {
  return `${stat.venue}_FUTURE_${stat.base}_${stat.quote}`;
}
function rateLimited(error: unknown): boolean {
  const code = error instanceof PublicMarketDataError ? error.code : error instanceof Error ? error.message : String(error);
  return /(?:HTTP_)?(?:403|418|429)|RATE_LIMIT|TOO_MANY|50011|10006/i.test(code);
}
function errorReason(error: unknown): string {
  return error instanceof PublicMarketDataError ? error.code : error instanceof Error ? error.message : 'PUBLIC_DATA_ERROR';
}
function retryAfter(error: unknown): number {
  return error instanceof PublicMarketDataError && error.retryAfterMs !== null ? error.retryAfterMs : 0;
}

export class ScannerDataRefresher {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly requiredDataDays: () => number;
  private readonly minOpenInterestUsd: () => number;
  private readonly pauses = new Map<FundingStatVenue, PauseState>();
  private readonly nextStartAt = new Map<string, number>();
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private progressValue: ScannerRefreshProgress = { status: 'idle', phase: 'scanner_refresh_idle', completed: 0, total: 0, changed: 0, lastRunAt: null, error: null };
  private readonly warn: (details: Record<string, unknown>, message: string) => void;
  private cycleFailures = new Map<FundingStatVenue, Map<string, number>>();

  constructor(
    private readonly database: Database.Database,
    private readonly gateway: PublicMarketDataGateway,
    private readonly options: ScannerDataRefresherOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (async (milliseconds) => await new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.requiredDataDays = options.requiredDataDays ?? (() => 30);
    this.minOpenInterestUsd = options.minOpenInterestUsd ?? (() => 1_000_000);
    this.warn = options.warn ?? (() => undefined);
  }

  progress(): ScannerRefreshProgress { return this.progressValue; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.run();
    this.timer = setInterval(() => { void this.run(); }, 60_000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // In-flight lanes stop at their next request boundary; never wait for a whole cycle.
    await this.running?.catch(() => undefined);
  }

  async run(): Promise<void> {
    if (this.stopped && this.running === null) return;
    if (this.running) return await this.running;
    const pending = this.refresh().finally(() => { if (this.running === pending) this.running = null; });
    this.running = pending;
    await pending;
  }

  freshness(catalog: Catalog, symbols: readonly string[], now = this.now()): ScannerVenueFreshness[] {
    const rows = scannerCandidates(catalog.items);
    const oiRows = rows.length === 0 ? [] : this.database.prepare('SELECT symbol, open_interest_usd, fetched_at, status FROM scanner_open_interest_cache WHERE symbol IN (' + rows.map(() => '?').join(',') + ')').all(...rows.map((item) => item.symbol)) as Array<{ symbol: string; open_interest_usd: number | null; fetched_at: string; status: string }>;
    const oi = new Map(oiRows.map((row) => [row.symbol, row]));
    const priority = new Set([...(this.options.prioritySymbols?.() ?? []), ...symbols]);
    const result: ScannerVenueFreshness[] = [];
    for (const venue of VENUES) {
      const venueRows = rows.filter((item) => item.exchangeType === venue);
      const maintained = venueRows.filter((item) => priority.has(item.symbol) || this.cachedOpenInterest(item.symbol) >= this.minOpenInterestUsd());
      const funding = new Map(venueRows.map((item) => [item.symbol, readFundingHistoryCoverage(this.database, item.symbol)]));
      const candles = new Map(venueRows.map((item) => [item.symbol, (this.database.prepare('SELECT MAX(start_time) AS latest FROM candle_cache WHERE symbol = ? AND interval = ?').get(item.symbol, '4h') as { latest: number | null }).latest]));
      const newest = (values: number[]) => values.length ? new Date(Math.max(...values)).toISOString() : null;
      const oiFresh = venueRows.filter((item) => { const row = oi.get(item.symbol); return row && row.status === 'ok' && now - Date.parse(row.fetched_at) < OI_REFRESH_MS; });
      const pause = this.pauses.get(venue);
      const overdue = (item: CrossExInstrument): boolean => !oiFresh.some((candidate) => candidate.symbol === item.symbol)
        || !funding.get(item.symbol) || funding.get(item.symbol)!.coveredTo + intervalHours(item.symbol) * 60 * 60_000 <= now
        || (candles.get(item.symbol) ?? null) === null || candles.get(item.symbol)! < Math.floor(now / HOUR4) * HOUR4 - HOUR4;
      const paused = Boolean(pause && pause.until > now);
      result.push({
        venue,
        newestFundingAt: newest([...funding.values()].flatMap((row) => row ? [row.coveredTo] : [])),
        newestCandleAt: newest([...candles.values()].flatMap((latest) => latest === null ? [] : [latest])),
        newestOpenInterestAt: newest(oiRows.filter((row) => row.status === 'ok' && venueRows.some((item) => item.symbol === row.symbol)).map((row) => Date.parse(row.fetched_at)).filter(Number.isFinite)),
        staleSymbols: maintained.filter(overdue).length,
        missingSymbols: maintained.filter((item) => {
          const oiRow = oi.get(item.symbol);
          return !oiRow || oiRow.status !== 'ok' || oiRow.open_interest_usd === null || !funding.get(item.symbol) || candles.get(item.symbol) === null;
        }).length,
        maintainedSymbols: maintained.length,
        pausedSymbols: paused ? maintained.filter(overdue).length : 0,
        pausedUntil: paused ? new Date(pause!.until).toISOString() : null,
        pauseReason: paused ? pause!.reason : null,
      });
    }
    return result;
  }

  private setProgress(value: ScannerRefreshProgress): void { this.progressValue = value; this.options.setProgress?.(value); }

  private async refresh(): Promise<void> {
    const catalog = this.options.loadCatalog();
    if (!catalog) return;
    const eligible = scannerCandidates(catalog.items).filter((item) => venueOf(item.symbol));
    const priority = new Set(this.options.prioritySymbols?.() ?? []);
    const symbols = [...eligible].sort((left, right) => Number(priority.has(right.symbol)) - Number(priority.has(left.symbol))).map((item) => item.symbol);
    // Deliberately snapshot the existing OI cache before refreshing OI. A symbol which
    // crosses the threshold during this cycle receives its initial history fill next cycle.
    const dataSymbols = symbols.filter((symbol) => priority.has(symbol) || this.cachedOpenInterest(symbol) >= this.minOpenInterestUsd());
    this.cycleFailures = new Map();
    let completed = 0;
    let total = 0;
    let changed = 0;
    let phase = 'scanner_refresh_open_interest';
    const report = () => this.setProgress({ status: 'running', phase, completed: Math.min(completed, total), total, changed, lastRunAt: this.progressValue.lastRunAt, error: null });
    const scheduled = (nextPhase: string) => { phase = nextPhase; total += 1; report(); };
    const completedTask = () => { completed = Math.min(total, completed + 1); report(); };
    report();
    try {
      changed += await this.refreshOpenInterest(eligible, () => scheduled('scanner_refresh_open_interest'), completedTask);
      phase = 'scanner_refresh_funding'; report();
      changed += await this.refreshFunding(dataSymbols, priority, () => scheduled('scanner_refresh_funding'), completedTask);
      phase = 'scanner_refresh_candles'; report();
      changed += await this.refreshCandles(dataSymbols, priority, () => scheduled('scanner_refresh_candles'), completedTask);
      this.flushAggregatedFailures();
      const lastRunAt = new Date(this.now()).toISOString();
      completed = Math.min(completed, total);
      this.setProgress({ status: 'completed', phase: 'scanner_refresh_completed', completed, total, changed, lastRunAt, error: null });
      if (changed > 0 && !this.stopped) this.options.onChanged?.();
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'SCANNER_REFRESH_FAILED';
      this.warn({ reason }, 'scanner data refresh failed');
      this.flushAggregatedFailures();
      this.setProgress({ ...this.progressValue, status: 'error', phase: 'scanner_refresh_failed', error: reason });
    }
  }

  private cachedOpenInterest(symbol: string): number {
    const row = this.database.prepare('SELECT open_interest_usd, status FROM scanner_open_interest_cache WHERE symbol = ?').get(symbol) as { open_interest_usd: number | null; status: string } | undefined;
    return row?.status === 'ok' && row.open_interest_usd !== null && Number.isFinite(row.open_interest_usd) ? row.open_interest_usd : 0;
  }

  private async refreshOpenInterest(items: readonly CrossExInstrument[], onScheduled: () => void, onCompleted: () => void): Promise<number> {
    const perVenue = await Promise.all(VENUES.map(async (venue) => {
      let changed = 0;
      if (this.isPaused(venue)) return 0;
      const venueItems = items.filter((item) => item.exchangeType === venue);
      const stale = venueItems.filter((item) => {
        const row = this.database.prepare('SELECT fetched_at FROM scanner_open_interest_cache WHERE symbol = ?').get(item.symbol) as { fetched_at?: string } | undefined;
        return !this.failureCooling(item.symbol, 'open_interest')
          && (!row || this.now() - Date.parse(row.fetched_at ?? '') >= OI_REFRESH_MS);
      });
      if (stale.length === 0) return 0;
      try {
        if (this.gateway.queryVenueFundingStats) {
          onScheduled();
          let stats: VenueFundingStat[] = [];
          try { stats = await this.lane([venue], venue, async () => await this.gateway.queryVenueFundingStats?.(venue) ?? [], 'oi'); }
          finally { onCompleted(); }
          this.recovered(venue);
          if (stats.length > 0) {
            const bySymbol = new Map(stats.map((stat) => [keyForStat(stat), stat.openInterestValue]));
            if (venue !== 'BINANCE') {
              for (const item of stale) changed += this.writeOi(item.symbol, venue, bySymbol.get(item.symbol), bySymbol.has(item.symbol) ? null : 'open_interest_unavailable');
            } else {
              for (const item of venueItems) if (bySymbol.has(item.symbol)) changed += this.writeOi(item.symbol, venue, bySymbol.get(item.symbol), null);
            }
            if (venue !== 'BINANCE') return changed;
          }
          if (venue !== 'BINANCE') {
            for (const item of stale) changed += this.writeOi(item.symbol, venue, null, 'open_interest_unavailable');
            return changed;
          }
        }
        if (venue === 'BINANCE' && this.gateway.queryOpenInterestValue) {
          changed += await this.runItems(stale, venue, async (symbol) => {
            if (this.isPaused(venue) || this.failureCooling(symbol, 'open_interest')) return 0;
            onScheduled();
            try {
              const value = await this.gateway.queryOpenInterestValue?.(symbol);
              this.recovered(venue);
              this.clearFailure(symbol, 'open_interest');
              return this.writeOi(symbol, venue, value, null);
            } catch (error) {
              this.recordFailure(symbol, venue, 'open_interest', error);
              this.handleError(venue, error, symbol);
              return 0;
            } finally { onCompleted(); }
          }, 'oi');
        }
      } catch (error) {
        for (const item of stale) this.recordFailure(item.symbol, venue, 'open_interest', error);
        this.handleError(venue, error);
      }
      return changed;
    }));
    return perVenue.reduce((sum, value) => sum + value, 0);
  }

  private async refreshFunding(symbols: readonly string[], priority: ReadonlySet<string>, onScheduled: () => void, onCompleted: () => void): Promise<number> {
    const perVenue = await Promise.all(VENUES.map(async (venue) => {
      let changed = 0;
      const venueSymbols = symbols.filter((symbol) => venueOf(symbol) === venue).sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
      changed += await this.runItems(venueSymbols, venue, async (symbol) => {
        if (this.isPaused(venue) || !this.gateway.queryFundingHistory || !this.fundingDue(symbol)) return 0;
        const now = this.now();
        const coverage = readFundingHistoryCoverage(this.database, symbol);
        const start = coverage ? coverage.coveredTo - TAIL_OVERLAP_MS : now - (this.requiredDataDays() + 2) * DAY;
        onScheduled();
        try {
          const points = await this.gateway.queryFundingHistory(symbol, Math.max(0, start), now);
          this.recovered(venue);
          this.writeFunding(symbol, Math.max(0, start), now, points);
          this.clearFailure(symbol, 'funding');
          return 1;
        } catch (error) {
          recordFundingHistoryFailure(this.database, symbol, new Date(this.now()).toISOString(), error instanceof PublicMarketDataError ? error.code : 'PUBLIC_DATA_ERROR');
          this.recordFailure(symbol, venue, 'funding', error);
          this.handleError(venue, error, symbol);
          return 0;
        }
        finally { onCompleted(); }
      }, 'funding', (symbol) => this.fundingDue(symbol));
      return changed;
    }));
    return perVenue.reduce((sum, value) => sum + value, 0);
  }

  private async refreshCandles(symbols: readonly string[], priority: ReadonlySet<string>, onScheduled: () => void, onCompleted: () => void): Promise<number> {
    if (!this.gateway.queryCandles) return 0;
    const perVenue = await Promise.all(VENUES.map(async (venue) => {
      let changed = 0;
      const venueSymbols = symbols.filter((symbol) => venueOf(symbol) === venue).sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
      changed += await this.runItems(venueSymbols, venue, async (symbol) => {
        if (this.isPaused(venue) || !this.candlesDue(symbol)) return 0;
        onScheduled();
        try {
          const candles = await this.gateway.queryCandles?.(symbol, '4h', 300);
          this.recovered(venue);
          this.writeCandles(symbol, candles ?? []);
          this.clearFailure(symbol, 'candles');
          return candles && candles.length > 0 ? 1 : 0;
        } catch (error) { this.recordFailure(symbol, venue, 'candles', error); this.handleError(venue, error, symbol); return 0; }
        finally { onCompleted(); }
      }, 'candles', (symbol) => this.candlesDue(symbol));
      return changed;
    }));
    return perVenue.reduce((sum, value) => sum + value, 0);
  }

  private fundingDue(symbol: string): boolean {
    if (this.failureCooling(symbol, 'funding')) return false;
    const coverage = readFundingHistoryCoverage(this.database, symbol);
    return !coverage || coverage.coveredTo + intervalHours(symbol) * 60 * 60_000 <= this.now();
  }

  private candlesDue(symbol: string): boolean {
    if (this.failureCooling(symbol, 'candles')) return false;
    const row = this.database.prepare('SELECT MAX(start_time) AS latest FROM candle_cache WHERE symbol = ? AND interval = ?').get(symbol, '4h') as { latest: number | null };
    return row.latest === null || row.latest < Math.floor(this.now() / HOUR4) * HOUR4 - HOUR4;
  }

  private async runItems(items: readonly string[] | readonly CrossExInstrument[], venue: FundingStatVenue, task: (symbol: string) => Promise<number>, laneKind = 'default', due: (symbol: string) => boolean = () => true): Promise<number> {
    // Only symbols that will actually send a request take a rate-limit slot; up-to-date ones are skipped for free.
    const symbols = items.map((item) => typeof item === 'string' ? item : item.symbol).filter(due);
    const concurrency = SCANNER_VENUE_LANE_CONCURRENCY[venue];
    let cursor = 0; let total = 0;
    const worker = async () => {
      while (cursor < symbols.length && !this.stopped) {
        const symbol = symbols[cursor++];
        if (!symbol) continue;
        total += await this.lane([], venue, async () => await task(symbol), laneKind);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, symbols.length) }, worker));
    return total;
  }

  private async lane<T>(items: readonly FundingStatVenue[], venue: FundingStatVenue, task: () => Promise<T>, laneKind = 'default'): Promise<T> {
    void items;
    const key = `${venue}:${laneKind}`;
    // Binance's funding history endpoint is capped at 500 requests/5 minutes/IP;
    // OI and candle lanes use the lower-weight market-data budget separately.
    const spacing = venue === 'BINANCE' && laneKind !== 'funding'
      ? 250 : SCANNER_VENUE_LANE_SPACING_MS[venue];
    // Reserve the slot before sleeping so workers that wait together still start one spacing apart.
    if (this.stopped) throw new ScannerRefreshStopped();
    const startAt = Math.max(this.now(), this.nextStartAt.get(key) ?? 0);
    this.nextStartAt.set(key, startAt + spacing);
    const wait = startAt - this.now();
    if (wait > 0) await this.sleep(wait);
    if (this.stopped) throw new ScannerRefreshStopped();
    return await task();
  }

  private isPaused(venue: FundingStatVenue): boolean { return (this.pauses.get(venue)?.until ?? 0) > this.now(); }

  private recovered(venue: FundingStatVenue): void { this.pauses.delete(venue); }

  private handleError(venue: FundingStatVenue, error: unknown, symbol?: string): void {
    if (error instanceof ScannerRefreshStopped) return;
    void symbol;
    if (!rateLimited(error)) { this.noteFailure(venue, errorReason(error)); return; }
    const previous = this.pauses.get(venue);
    if (previous && previous.until > this.now()) return;
    const backoffMs = Math.min(previous ? previous.backoffMs * 2 : 5 * 60_000, 60 * 60_000);
    const until = this.now() + Math.max(backoffMs, retryAfter(error));
    const state = { until, backoffMs, loggedUntil: previous?.loggedUntil ?? 0, reason: 'rate_limited' };
    this.pauses.set(venue, state);
    if (state.loggedUntil < until) { state.loggedUntil = until; this.warn({ venue, until, symbol }, 'scanner venue temporarily rate limited'); }
  }

  private failureCooling(symbol: string, dataKind: ScannerDataKind): boolean {
    const failure = readScannerDataFailure(this.database, symbol, dataKind);
    return failure !== null && Date.parse(failure.nextRetryAt) > this.now();
  }

  private recordFailure(symbol: string, venue: FundingStatVenue, dataKind: ScannerDataKind, error: unknown): void {
    if (error instanceof ScannerRefreshStopped) return;
    const reason = errorReason(error);
    recordScannerDataFailure(
      this.database, symbol, dataKind, venue, reason, new Date(this.now()).toISOString(),
      rateLimited(error) ? 5 * 60_000 : 60 * 60_000,
    );
  }

  private clearFailure(symbol: string, dataKind: ScannerDataKind): void {
    clearScannerDataFailure(this.database, symbol, dataKind);
  }

  private noteFailure(venue: FundingStatVenue, reason: string): void {
    const reasons = this.cycleFailures.get(venue) ?? new Map<string, number>();
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    this.cycleFailures.set(venue, reasons);
  }

  private flushAggregatedFailures(): void {
    for (const [venue, reasons] of this.cycleFailures) {
      this.warn({ venue, failures: Object.fromEntries(reasons) }, 'scanner venue refresh failures');
    }
    this.cycleFailures.clear();
  }

  private writeOi(symbol: string, venue: FundingStatVenue, value: string | number | null | undefined, reason: string | null): number {
    const numeric = value === null || value === undefined ? null : Number(value);
    const valid = numeric !== null && Number.isFinite(numeric) && numeric > 0;
    if (valid) this.clearFailure(symbol, 'open_interest');
    this.database.prepare(`INSERT INTO scanner_open_interest_cache (symbol, venue, open_interest_usd, status, reason, fetched_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET venue=excluded.venue, open_interest_usd=excluded.open_interest_usd, status=excluded.status, reason=excluded.reason, fetched_at=excluded.fetched_at`).run(symbol, venue, valid ? numeric : null, valid ? 'ok' : 'unknown', reason ?? (valid ? null : 'open_interest_unavailable'), new Date(this.now()).toISOString());
    return 1;
  }

  private writeFunding(symbol: string, start: number, end: number, points: readonly FundingRatePoint[]): void {
    const fetchedAt = new Date(this.now()).toISOString();
    const returned = points
      .filter((point) => point.timestamp > start && point.timestamp <= end && Number.isFinite(point.timestamp))
      .sort((left, right) => left.timestamp - right.timestamp);
    if (returned.length === 0) throw new PublicMarketDataError('INCOMPLETE_HISTORY');
    const earliest = returned[0]!.timestamp;
    const latest = returned.at(-1)!.timestamp;
    const existing = readFundingHistoryCoverage(this.database, symbol);
    // A successful HTTP response can still be a truncated page. Do not claim the gap is covered
    // unless the response reaches the requested start, except for a newly listed symbol where the
    // first available point legitimately starts later than the initial backfill window.
    const nativeIntervalMs = intervalHours(symbol) * HOUR4 / 4;
    if (existing && earliest > start + nativeIntervalMs) {
      throw new PublicMarketDataError('INCOMPLETE_HISTORY');
    }
    // One missed settlement must break continuity: hourly venues get ~1.5 h, 8-hour venues ~12 h,
    // plus a little slack for timestamp jitter.
    const continuityLimitMs = 1.5 * nativeIntervalMs + 10 * 60_000;
    let contiguousTo = latest;
    let incomplete = false;
    if (existing && earliest - existing.coveredTo > continuityLimitMs) {
      incomplete = true;
      contiguousTo = existing.coveredTo;
    }
    for (let index = 1; index < returned.length; index += 1) {
      const previous = returned[index - 1]!.timestamp;
      const current = returned[index]!.timestamp;
      if (current - previous > continuityLimitMs) {
        incomplete = true;
        contiguousTo = existing ? Math.max(existing.coveredTo, previous) : previous;
        break;
      }
    }
    const insert = this.database.prepare('INSERT OR REPLACE INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)');
    this.database.transaction(() => {
      for (const point of returned) insert.run(symbol, point.timestamp, point.rate, fetchedAt);
      const coveredFrom = existing?.coveredFrom ?? earliest;
      const coveredTo = existing ? Math.max(existing.coveredTo, contiguousTo) : contiguousTo;
      const lastSuccessAt = incomplete ? existing?.lastSuccessAt ?? null : fetchedAt;
      const lastErrorCode = incomplete ? 'INCOMPLETE_HISTORY' : null;
      this.database.prepare(`INSERT INTO funding_history_coverage (symbol, covered_from, covered_to, last_attempt_at, last_success_at, last_error_code) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET covered_from=MIN(funding_history_coverage.covered_from, excluded.covered_from), covered_to=MAX(funding_history_coverage.covered_to, excluded.covered_to), last_attempt_at=excluded.last_attempt_at, last_success_at=excluded.last_success_at, last_error_code=excluded.last_error_code`).run(symbol, coveredFrom, coveredTo, fetchedAt, lastSuccessAt, lastErrorCode);
    })();
    if (incomplete) throw new PublicMarketDataError('INCOMPLETE_HISTORY');
  }

  private writeCandles(symbol: string, candles: readonly Candle[]): void {
    const insert = this.database.prepare('INSERT OR REPLACE INTO candle_cache (symbol, interval, start_time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    this.database.transaction(() => { for (const candle of candles.filter((item) => item.closed)) insert.run(symbol, '4h', candle.startTime, candle.open, candle.high, candle.low, candle.close, candle.volume); })();
  }
}
