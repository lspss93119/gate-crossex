#!/usr/bin/env node
// Public read-only backtest data fetcher. It never opens the app database, imports credentials,
// or constructs an order/transfer request. The output path is intentionally mandatory.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const outputArgument = process.argv[2];
if (!outputArgument) {
  console.error('Usage: node scripts/scanner-backtest-fetch.mjs /path/to/separate-backtest.sqlite');
  process.exitCode = 2;
} else {
  const outputPath = resolve(outputArgument);
  mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
  const database = new Database(outputPath);
  database.pragma('journal_mode = WAL');
  database.pragma('busy_timeout = 5000');
  database.exec(`
    CREATE TABLE IF NOT EXISTS backtest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS backtest_symbols (
      symbol TEXT PRIMARY KEY, venue TEXT NOT NULL, asset TEXT NOT NULL, open_interest_usd REAL,
      status TEXT NOT NULL CHECK (status IN ('ok', 'unknown')), fetched_at TEXT NOT NULL, error TEXT
    );
    CREATE TABLE IF NOT EXISTS backtest_funding (
      symbol TEXT NOT NULL, funding_time INTEGER NOT NULL, rate TEXT NOT NULL,
      PRIMARY KEY (symbol, funding_time)
    );
    CREATE TABLE IF NOT EXISTS backtest_candles (
      symbol TEXT NOT NULL, start_time INTEGER NOT NULL, open TEXT NOT NULL, high TEXT NOT NULL,
      low TEXT NOT NULL, close TEXT NOT NULL, volume TEXT NOT NULL,
      PRIMARY KEY (symbol, start_time)
    );
    CREATE TABLE IF NOT EXISTS backtest_fetch_state (
      kind TEXT NOT NULL, symbol TEXT NOT NULL, status TEXT NOT NULL, first_time INTEGER,
      last_time INTEGER, fetched_at TEXT NOT NULL, error TEXT, PRIMARY KEY (kind, symbol)
    );
  `);

  const DAY = 24 * 60 * 60_000;
  const FOUR_HOURS = 4 * 60 * 60_000;
  const HISTORY_DAYS = 150;
  // Binance public futures endpoints share an IP budget (fundingRate: 500 requests / 5 min); a
  // faster pace got the IP temporarily blocked with HTTP 403 during validation.
  const FUNDING_SPACING = { GATE: 75, BINANCE: 700, BYBIT: 125 };
  const CANDLE_PAGE_SIZE = 500;
  const now = Date.now();
  const endTime = Math.floor((now - FOUR_HOURS) / FOUR_HOURS) * FOUR_HOURS;
  const startTime = endTime - HISTORY_DAYS * DAY;
  const fetchedAt = () => new Date().toISOString();
  const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
  const nextRequestAt = new Map();
  const throttle = async (venue) => {
    const wait = (nextRequestAt.get(venue) ?? 0) - Date.now();
    if (wait > 0) await sleep(wait);
    nextRequestAt.set(venue, Date.now() + (FUNDING_SPACING[venue] ?? 125));
  };

  const moduleRoot = resolve('.');
  const [{ GateCrossExClient }, { VenuePublicMarketDataClient }] = await Promise.all([
    import(resolve(moduleRoot, 'apps/backend/dist/crossex-client.js')),
    import(resolve(moduleRoot, 'packages/public-data/dist/index.js')),
  ]);
  const catalogClient = new GateCrossExClient();
  const marketClient = new VenuePublicMarketDataClient();
  const allowedVenues = new Set(['BINANCE', 'BYBIT', 'GATE']);
  const parseSymbol = (symbol) => {
    const match = /^([A-Z]+)_FUTURE_(.+)_([A-Z0-9]+)$/.exec(symbol);
    return match?.[1] && match[2] && match[3] ? { venue: match[1], asset: match[2], quote: match[3] } : null;
  };
  const supportCross = (value) => value !== false && value !== 0 && value !== '0' && value !== 'false';
  const rawCatalog = await catalogClient.querySymbols();
  const catalog = rawCatalog
    .map((item) => ({ symbol: item.symbol, businessType: item.business_type, state: item.state, supportCross: supportCross(item.support_cross), parsed: parseSymbol(item.symbol) }))
    .filter((item) => item.businessType === 'FUTURE' && item.state === 'live' && item.supportCross && item.parsed && allowedVenues.has(item.parsed.venue))
    .sort((left, right) => left.symbol.localeCompare(right.symbol));
  const upsertSymbol = database.prepare(`
    INSERT INTO backtest_symbols (symbol, venue, asset, open_interest_usd, status, fetched_at, error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET venue = excluded.venue, asset = excluded.asset,
      open_interest_usd = excluded.open_interest_usd, status = excluded.status,
      fetched_at = excluded.fetched_at, error = excluded.error
  `);
  const readExistingSymbol = database.prepare('SELECT open_interest_usd, status FROM backtest_symbols WHERE symbol = ?');
  const existingSymbol = (symbol) => readExistingSymbol.get(symbol);
  const statsBySymbol = new Map();
  for (const venue of ['GATE', 'BYBIT']) {
    try {
      const stats = await marketClient.queryVenueFundingStats(venue);
      for (const stat of stats) statsBySymbol.set(`${stat.venue}_FUTURE_${stat.base}_${stat.quote}`, Number(stat.openInterestValue));
    } catch (error) {
      console.warn(`oi_bulk_failed\t${venue}\t${error instanceof Error ? error.message : 'PUBLIC_DATA_ERROR'}`);
    }
  }

  const binanceItems = catalog.filter((item) => item.parsed?.venue === 'BINANCE');
  console.log(`catalog_live_target\t${catalog.length}`);
  console.log(`window\t${new Date(startTime).toISOString()}\t${new Date(endTime).toISOString()}`);
  let oiDone = 0;
  for (const item of catalog) {
    const parsed = item.parsed;
    if (!parsed) continue;
    const previous = existingSymbol(item.symbol);
    let oi = Number(previous?.open_interest_usd);
    let status = Number.isFinite(oi) && oi > 0 ? 'ok' : 'unknown';
    let error = null;
    if (status !== 'ok') {
      try {
        if (parsed.venue === 'BINANCE') {
          await throttle(parsed.venue);
          oi = Number(await marketClient.queryOpenInterestValue(item.symbol));
        } else oi = Number(statsBySymbol.get(item.symbol));
        if (!Number.isFinite(oi) || oi <= 0) throw new Error('open_interest_unavailable');
        status = 'ok';
      } catch (cause) {
        oi = null;
        status = 'unknown';
        error = cause instanceof Error ? cause.message : 'OPEN_INTEREST_FAILED';
      }
    }
    upsertSymbol.run(item.symbol, parsed.venue, parsed.asset, oi, status, fetchedAt(), error);
    oiDone += 1;
    if (oiDone % 25 === 0 || oiDone === catalog.length) console.log(`oi\t${oiDone}/${catalog.length}`);
  }
  const eligible = database.prepare("SELECT symbol, venue FROM backtest_symbols WHERE status = 'ok' AND open_interest_usd >= 1000000 ORDER BY venue, symbol").all();
  const estimateRequests = eligible.length * (1 + Math.ceil((HISTORY_DAYS * 24) / 4 / CANDLE_PAGE_SIZE)) + binanceItems.length;
  console.log(`eligible_symbols\t${eligible.length}`);
  console.log(`estimated_requests\t${estimateRequests}\testimated_minutes\t${Math.max(1, Math.ceil(estimateRequests * 0.22 / 60))}`);

  const readState = database.prepare('SELECT status, first_time, last_time FROM backtest_fetch_state WHERE kind = ? AND symbol = ?');
  const writeState = database.prepare(`
    INSERT INTO backtest_fetch_state (kind, symbol, status, first_time, last_time, fetched_at, error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, symbol) DO UPDATE SET status = excluded.status, first_time = excluded.first_time,
      last_time = excluded.last_time, fetched_at = excluded.fetched_at, error = excluded.error
  `);
  const completeEnough = (state, interval) => state?.status === 'complete'
    && Number(state.first_time) <= startTime + interval
    && Number(state.last_time) >= endTime - interval;
  const fundingInsert = database.prepare('INSERT OR REPLACE INTO backtest_funding (symbol, funding_time, rate) VALUES (?, ?, ?)');
  const candleInsert = database.prepare('INSERT OR REPLACE INTO backtest_candles (symbol, start_time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  let fundingDone = 0;
  let candleDone = 0;
  for (const row of eligible) {
    const symbol = row.symbol;
    const venue = row.venue;
    const fundingState = readState.get('funding', symbol);
    if (!completeEnough(fundingState, 8 * 60 * 60_000)) {
      try {
        await throttle(venue);
        const points = await marketClient.queryFundingHistory(symbol, startTime, endTime);
        const valid = points.filter((point) => point.timestamp > startTime && point.timestamp <= endTime);
        database.transaction(() => {
          database.prepare('DELETE FROM backtest_funding WHERE symbol = ?').run(symbol);
          for (const point of valid) fundingInsert.run(symbol, point.timestamp, point.rate);
          writeState.run('funding', symbol, valid.length > 0 ? 'complete' : 'partial', valid[0]?.timestamp ?? null, valid.at(-1)?.timestamp ?? null, fetchedAt(), valid.length > 0 ? null : 'empty_history');
        })();
      } catch (error) {
        writeState.run('funding', symbol, 'error', null, null, fetchedAt(), error instanceof Error ? error.message : 'FUNDING_FAILED');
      }
    }
    fundingDone += 1;
    if (fundingDone % 10 === 0 || fundingDone === eligible.length) console.log(`funding\t${fundingDone}/${eligible.length}`);

    const candleState = readState.get('candles', symbol);
    if (!completeEnough(candleState, FOUR_HOURS)) {
      try {
        const candles = [];
        let before;
        for (let page = 0; page < 10; page += 1) {
          await throttle(venue);
          const batch = await marketClient.queryCandles(symbol, '4h', CANDLE_PAGE_SIZE, before);
          if (batch.length === 0) break;
          candles.push(...batch);
          const oldest = Math.min(...batch.map((candle) => candle.startTime));
          if (!Number.isFinite(oldest) || oldest <= startTime || batch.length < CANDLE_PAGE_SIZE) break;
          before = oldest;
        }
        const valid = candles.filter((candle) => candle.startTime >= startTime && candle.startTime <= endTime);
        const first = valid[0]?.startTime ?? null;
        const last = valid.at(-1)?.startTime ?? null;
        database.transaction(() => {
          database.prepare('DELETE FROM backtest_candles WHERE symbol = ?').run(symbol);
          for (const candle of valid) candleInsert.run(symbol, candle.startTime, candle.open, candle.high, candle.low, candle.close, candle.volume);
          writeState.run('candles', symbol, first !== null && last !== null && first <= startTime + FOUR_HOURS && last >= endTime - FOUR_HOURS ? 'complete' : 'partial', first, last, fetchedAt(), first === null ? 'empty_history' : null);
        })();
      } catch (error) {
        writeState.run('candles', symbol, 'error', null, null, fetchedAt(), error instanceof Error ? error.message : 'CANDLE_FAILED');
      }
    }
    candleDone += 1;
    if (candleDone % 10 === 0 || candleDone === eligible.length) console.log(`candles\t${candleDone}/${eligible.length}`);
  }
  database.prepare('INSERT OR REPLACE INTO backtest_meta (key, value) VALUES (?, ?)').run('start_time', String(startTime));
  database.prepare('INSERT OR REPLACE INTO backtest_meta (key, value) VALUES (?, ?)').run('end_time', String(endTime));
  database.prepare('INSERT OR REPLACE INTO backtest_meta (key, value) VALUES (?, ?)').run('history_days', String(HISTORY_DAYS));
  console.log(`done\t${outputPath}`);
  database.close();
}
