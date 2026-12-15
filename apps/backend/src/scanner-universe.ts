import { canonicalMarketAsset, type CrossExInstrument } from '@gate-crossex/shared-types';

export const SCANNER_VENUES = ['GATE', 'BINANCE', 'OKX', 'BYBIT', 'KRAKEN', 'DERIBIT', 'HYPERLIQUID', 'LIGHTER'] as const;
export type ScannerVenue = typeof SCANNER_VENUES[number];

export interface ScannerUniverseInput {
  items: readonly CrossExInstrument[];
  openInterestUsd: ReadonlyMap<string, number>;
  minOpenInterestUsd: number;
}

/** One row that is allowed to participate in scanner OI coverage and refresh work. */
export function isScannerCandidate(item: CrossExInstrument): boolean {
  const symbolVenue = /^([A-Z]+)_FUTURE_/.exec(item.symbol)?.[1];
  return item.businessType === 'FUTURE'
    && item.state === 'live'
    && item.supportCross !== false
    && symbolVenue === item.exchangeType
    && (SCANNER_VENUES as readonly string[]).includes(item.exchangeType);
}

export function scannerCandidates(items: readonly CrossExInstrument[]): CrossExInstrument[] {
  return items.filter(isScannerCandidate);
}

export interface ScannerPair {
  pairKey: string;
  asset: string;
  shortVenue: ScannerVenue;
  longVenue: ScannerVenue;
  shortSymbol: string;
  longSymbol: string;
  shortOpenInterestUsd: number;
  longOpenInterestUsd: number;
  makerVenue: ScannerVenue;
}

function venueAndAsset(symbol: string): { venue: string; asset: string } | null {
  const match = /^([A-Z]+)_FUTURE_(.+)_[A-Z0-9]+$/.exec(symbol);
  if (!match?.[1] || !match[2]) return null;
  return { venue: match[1], asset: match[2] };
}

/** Build both short/long directions from the Gate CrossEx catalog only. */
export function buildScannerUniverse(input: ScannerUniverseInput): ScannerPair[] {
  const byAsset = new Map<string, Map<string, { item: CrossExInstrument; oi: number }>>();
  for (const item of input.items) {
    if (!isScannerCandidate(item)) continue;
    const parsed = venueAndAsset(item.symbol);
    if (!parsed || !(SCANNER_VENUES as readonly string[]).includes(parsed.venue)) continue;
    const oi = input.openInterestUsd.get(item.symbol);
    if (oi === undefined || !Number.isFinite(oi) || oi < input.minOpenInterestUsd) continue;
    const asset = canonicalMarketAsset(parsed.venue, item.businessType, parsed.asset);
    const venues = byAsset.get(asset) ?? new Map();
    const previous = venues.get(parsed.venue);
    // One executable symbol per venue. Prefer the first catalog row; the catalog already orders
    // quotes by the application's preferred settlement currency.
    if (!previous) venues.set(parsed.venue, { item, oi });
    byAsset.set(asset, venues);
  }

  const pairs: ScannerPair[] = [];
  for (const [asset, venues] of [...byAsset.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const entries = [...venues.entries()].sort(([left], [right]) => SCANNER_VENUES.indexOf(left as ScannerVenue) - SCANNER_VENUES.indexOf(right as ScannerVenue));
    for (let left = 0; left < entries.length; left += 1) {
      for (let right = left + 1; right < entries.length; right += 1) {
        const [leftVenue, leftEntry] = entries[left]!;
        const [rightVenue, rightEntry] = entries[right]!;
        const make = (shortVenue: ScannerVenue, shortEntry: { item: CrossExInstrument; oi: number }, longVenue: ScannerVenue, longEntry: { item: CrossExInstrument; oi: number }): ScannerPair => ({
          pairKey: `${asset}:${shortVenue}:${longVenue}`,
          asset, shortVenue, longVenue,
          shortSymbol: shortEntry.item.symbol, longSymbol: longEntry.item.symbol,
          shortOpenInterestUsd: shortEntry.oi, longOpenInterestUsd: longEntry.oi,
          makerVenue: shortEntry.oi <= longEntry.oi ? shortVenue : longVenue,
        });
        pairs.push(make(leftVenue as ScannerVenue, leftEntry, rightVenue as ScannerVenue, rightEntry));
        pairs.push(make(rightVenue as ScannerVenue, rightEntry, leftVenue as ScannerVenue, leftEntry));
      }
    }
  }
  return pairs;
}

/** Count both directional pairs that could not enter the universe because OI was unavailable. */
export function countMissingOpenInterestPairs(input: ScannerUniverseInput): number {
  const byAsset = new Map<string, Map<string, { symbol: string; hasOpenInterest: boolean }>>();
  for (const item of input.items) {
    if (!isScannerCandidate(item)) continue;
    const parsed = venueAndAsset(item.symbol);
    if (!parsed || !(SCANNER_VENUES as readonly string[]).includes(parsed.venue)) continue;
    const asset = canonicalMarketAsset(parsed.venue, item.businessType, parsed.asset);
    const venues = byAsset.get(asset) ?? new Map();
    if (!venues.has(parsed.venue)) {
      const oi = input.openInterestUsd.get(item.symbol);
      venues.set(parsed.venue, { symbol: item.symbol, hasOpenInterest: oi !== undefined && Number.isFinite(oi) });
    }
    byAsset.set(asset, venues);
  }

  let missingPairs = 0;
  for (const venues of byAsset.values()) {
    const entries = [...venues.values()];
    for (let left = 0; left < entries.length; left += 1) {
      for (let right = left + 1; right < entries.length; right += 1) {
        if (!entries[left]!.hasOpenInterest || !entries[right]!.hasOpenInterest) missingPairs += 2;
      }
    }
  }
  return missingPairs;
}
