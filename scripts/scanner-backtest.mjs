#!/usr/bin/env node
// Offline sanity check only. Opens a local SQLite cache read-only and delegates every metric and
// replay decision to the backend's pure scanner modules.
import Database from 'better-sqlite3';
import { resolve } from 'node:path';

const databasePath = resolve(process.argv[2] ?? '.local-data/gate-crossex.sqlite');
const database = new Database(databasePath, { readonly: true, fileMustExist: true });
const DAY = 24 * 60 * 60_000;
const DEFAULT_SETTINGS = {
  sustainDelta7d24h: 0.002, sustainNetPer8h: 0.0001, sustainHours: 24, requiredDataDays: 30,
  entry24h: 0.001, max24h: 0.01, max7d: 0.02, minPositiveRatio7d: 0.7, maxPriceRange7d: 1,
  continuationFactor: 0.62, roundTripCost: 0.001, minEstimatedNet: 0.002,
};

function readJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function hasTable(name) {
  return Boolean(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function addFunding(map, row) {
  const list = map.get(row.symbol) ?? [];
  const rate = Number(row.rate);
  if (Number.isFinite(rate)) list.push({ timestamp: Number(row.funding_time), rate, intervalHours: 8 });
  map.set(row.symbol, list);
}

function addCandle(map, row) {
  const list = map.get(row.symbol) ?? [];
  const values = [Number(row.start_time), Number(row.close), Number(row.high), Number(row.low)];
  if (values.slice(1).every(Number.isFinite)) list.push({ startTime: values[0], close: values[1], high: values[2], low: values[3] });
  map.set(row.symbol, list);
}

try {
  const replayPath = resolve('apps/backend/dist/scanner-backtest.js');
  const { replayScannerBacktest } = await import(replayPath);
  const funding = new Map();
  const candles = new Map();
  let pairRows = [];
  let settings = { ...DEFAULT_SETTINGS };

  const coverageRows = hasTable('backtest_funding')
    ? database.prepare('SELECT symbol, MIN(funding_time) AS first_time, MAX(funding_time) AS last_time FROM backtest_funding GROUP BY symbol').all()
    : database.prepare('SELECT symbol, MIN(funding_time) AS first_time, MAX(funding_time) AS last_time FROM funding_rate_history GROUP BY symbol').all();
  const coveredSymbols = coverageRows.filter((row) => Number(row.last_time) - Number(row.first_time) >= 30 * DAY).map((row) => row.symbol).sort();
  console.log(`coverage_30d\t${coveredSymbols.length}/${coverageRows.length}`);
  console.log(`covered_symbols\t${coveredSymbols.length > 0 ? coveredSymbols.join(',') : 'none'}`);

  if (hasTable('backtest_symbols')) {
    const symbols = database.prepare("SELECT symbol, venue, asset FROM backtest_symbols WHERE status = 'ok' AND open_interest_usd >= 1000000 ORDER BY asset, venue, symbol").all();
    const byAsset = new Map();
    for (const symbol of symbols) {
      const venues = byAsset.get(symbol.asset) ?? new Map();
      if (!venues.has(symbol.venue)) venues.set(symbol.venue, symbol.symbol);
      byAsset.set(symbol.asset, venues);
    }
    for (const [asset, venues] of byAsset) {
      const entries = [...venues.entries()];
      for (let left = 0; left < entries.length; left += 1) {
        for (let right = left + 1; right < entries.length; right += 1) {
          const [leftVenue, leftSymbol] = entries[left];
          const [rightVenue, rightSymbol] = entries[right];
          pairRows.push({ pairKey: `${asset}:${leftVenue}:${rightVenue}`, shortSymbol: leftSymbol, longSymbol: rightSymbol });
          pairRows.push({ pairKey: `${asset}:${rightVenue}:${leftVenue}`, shortSymbol: rightSymbol, longSymbol: leftSymbol });
        }
      }
    }
    for (const row of database.prepare('SELECT symbol, funding_time, rate FROM backtest_funding ORDER BY symbol, funding_time').all()) addFunding(funding, row);
    for (const row of database.prepare('SELECT symbol, start_time, close, high, low FROM backtest_candles ORDER BY symbol, start_time').all()) addCandle(candles, row);
    console.log(`pairs\t${pairRows.length}`);
  } else {
    const run = database.prepare('SELECT results_json FROM scanner_runs WHERE singleton = 1').get();
    const results = readJson(run?.results_json ?? '[]', []).filter((result) => result?.shortSymbol && result?.longSymbol);
    pairRows = results.map((result) => ({ pairKey: result.pairKey, shortSymbol: result.shortSymbol, longSymbol: result.longSymbol }));
    for (const row of database.prepare('SELECT symbol, funding_time, rate FROM funding_rate_history ORDER BY symbol, funding_time').all()) addFunding(funding, row);
    for (const row of database.prepare("SELECT symbol, start_time, close, high, low FROM candle_cache WHERE interval = '4h' ORDER BY symbol, start_time").all()) addCandle(candles, row);
    if (hasTable('scanner_settings')) {
      const settingsRow = database.prepare('SELECT settings_json FROM scanner_settings WHERE singleton = 1').get();
      settings = { ...settings, ...readJson(settingsRow?.settings_json ?? '{}', {}) };
    }
    console.log(`pairs_from_app_cache\t${pairRows.length}`);
  }

  const pairs = pairRows.map((pair) => ({
    ...pair,
    shortFunding: { points: funding.get(pair.shortSymbol) ?? [] },
    longFunding: { points: funding.get(pair.longSymbol) ?? [] },
    shortCandles: candles.get(pair.shortSymbol) ?? [],
    longCandles: candles.get(pair.longSymbol) ?? [],
  }));
  const report = replayScannerBacktest({ pairs, settings });
  console.log('score\tentries\twin_rate\tmedian_net\tcontinuation_ratio_5of5');
  for (const summary of report.byScore) {
    console.log(`${summary.score}/5\t${summary.entries}\t${(summary.winRate * 100).toFixed(1)}%\t${summary.medianNet === null ? '—' : `${(summary.medianNet * 100).toFixed(3)}%`}\t${summary.continuationRatio5of5 === null ? '—' : summary.continuationRatio5of5.toFixed(3)}`);
  }
  if (report.entries.length === 0) console.log('No complete 30d-plus-7d cached history; no entries to replay.');
} finally {
  database.close();
}
