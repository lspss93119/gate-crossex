import { describe, expect, it } from 'vitest';
import { buildScannerUniverse, countMissingOpenInterestPairs, scannerCandidates } from './scanner-universe.js';
import type { CrossExInstrument } from '@gate-crossex/shared-types';

function item(symbol: string, venue: string, supportCross = true): CrossExInstrument {
  return { symbol, exchangeType: venue, businessType: 'FUTURE', state: 'live', supportCross, minSize: '1', minNotional: null, lotSize: '1', tickSize: '1', maxNumOrders: '1', maxMarketSize: null, maxLimitSize: null, contractSize: null, liquidationFee: null, defaultLeverage: null, delistTime: '0' };
}

describe('scanner universe', () => {
  it('filters isolated-only, unknown venues, and OI below the threshold, then emits both directions', () => {
    const items = [
      item('BINANCE_FUTURE_BTC_USDT', 'BINANCE'), item('OKX_FUTURE_BTC_USDT', 'OKX'),
      item('HYPERLIQUID_FUTURE_BTC_USDC', 'HYPERLIQUID', false), item('FAKE_FUTURE_BTC_USDT', 'FAKE'),
      item('GATE_FUTURE_ETH_USDT', 'GATE'), item('OKX_FUTURE_ETH_USDT', 'OKX'),
    ];
    const pairs = buildScannerUniverse({ items, minOpenInterestUsd: 1_000_000, openInterestUsd: new Map([
      ['BINANCE_FUTURE_BTC_USDT', 2_000_000], ['OKX_FUTURE_BTC_USDT', 2_000_000],
      ['GATE_FUTURE_ETH_USDT', 900_000], ['OKX_FUTURE_ETH_USDT', 2_000_000],
    ]) });
    expect(pairs).toHaveLength(2);
    expect(pairs.map((pair) => `${pair.shortVenue}/${pair.longVenue}`)).toEqual(['BINANCE/OKX', 'OKX/BINANCE']);
  });

  it('chooses the smaller OI venue as maker leg', () => {
    const pairs = buildScannerUniverse({ items: [item('GATE_FUTURE_DOGE_USDT', 'GATE'), item('BYBIT_FUTURE_DOGE_USDT', 'BYBIT')], minOpenInterestUsd: 1_000_000, openInterestUsd: new Map([
      ['GATE_FUTURE_DOGE_USDT', 1_100_000], ['BYBIT_FUTURE_DOGE_USDT', 4_000_000],
    ]) });
    expect(pairs[0]?.makerVenue).toBe('GATE');
    expect(pairs[1]?.makerVenue).toBe('GATE');
  });

  it('counts both directional pairs whose OI is unknown for diagnostics', () => {
    const items = [item('GATE_FUTURE_SOL_USDT', 'GATE'), item('BINANCE_FUTURE_SOL_USDT', 'BINANCE'), item('BYBIT_FUTURE_SOL_USDT', 'BYBIT')];
    expect(countMissingOpenInterestPairs({ items, minOpenInterestUsd: 1_000_000, openInterestUsd: new Map([
      ['GATE_FUTURE_SOL_USDT', 2_000_000], ['BINANCE_FUTURE_SOL_USDT', 2_000_000],
    ]) })).toBe(4);
  });

  it('uses only live cross-supported futures as scanner candidates', () => {
    const candidates = scannerCandidates([
      item('BINANCE_FUTURE_BTC_USDT', 'BINANCE'),
      { ...item('BINANCE_SPOT_BTC_USDT', 'BINANCE'), businessType: 'SPOT' },
      { ...item('BINANCE_FUTURE_ETH_USDT', 'BINANCE'), businessType: 'MARGIN' },
      { ...item('OKX_FUTURE_SOL_USDT', 'OKX'), state: 'suspend' },
    ]);
    expect(candidates.map((candidate) => candidate.symbol)).toEqual(['BINANCE_FUTURE_BTC_USDT']);
  });
});
