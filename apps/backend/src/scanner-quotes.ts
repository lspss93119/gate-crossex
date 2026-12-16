import WebSocket from 'ws';
import { invalidSymbolsFromMessage, type MarketSnapshot } from './market-hub.js';
import type { ScannerQuote } from './scanner-metrics.js';

const MAX_SYMBOLS_PER_CONNECTION = 100;
const MAX_CONNECTIONS = 4;
const QUOTE_TIMEOUT_MS = 10_000;
const MAX_SOURCE_AGE_MS = 10 * 60_000;
const HUB_MAX_AGE_MS = 60_000;

export interface ScannerQuoteHub {
  connectionState(): MarketSnapshot['connectionState'];
  snapshot(): MarketSnapshot;
}

export interface ScannerQuoteOptions {
  url: string;
  marketHub?: ScannerQuoteHub;
  now?: () => number;
  signal?: AbortSignal;
  websocketFactory?: (url: string) => WebSocket;
}

function validQuote(bid: number, ask: number): boolean {
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid;
}

function sourceTimestamp(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1_000_000_000_000 ? number * 1_000 : number;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) output.push(values.slice(index, index + size) as T[]);
  return output;
}

/**
 * Read executable bid/ask quotes without registering symbols in the shared market hub.
 * Existing healthy hub data wins; a bounded, short-lived public socket fills the remainder.
 */
export async function loadScannerQuotes(symbols: readonly string[], options: ScannerQuoteOptions): Promise<ReadonlyMap<string, ScannerQuote>> {
  const now = options.now ?? Date.now;
  const wanted = [...new Set(symbols)];
  const result = new Map<string, ScannerQuote>();
  const snapshot = options.marketHub?.snapshot();
  if (snapshot?.connectionState === 'healthy') {
    const receivedCutoff = now() - HUB_MAX_AGE_MS;
    for (const market of snapshot.markets) {
      if (!wanted.includes(market.symbol) || market.source !== 'gate_crossex_websocket') continue;
      const receivedAt = Date.parse(market.receivedAt);
      const bid = Number(market.bidPrice);
      const ask = Number(market.askPrice);
      if (Number.isFinite(receivedAt) && receivedAt >= receivedCutoff && validQuote(bid, ask)) result.set(market.symbol, { bid, ask });
    }
  }
  const remaining = wanted.filter((symbol) => !result.has(symbol));
  if (remaining.length === 0 || options.signal?.aborted) return result;
  const connectionBatches = chunks(remaining, MAX_SYMBOLS_PER_CONNECTION).slice(0, MAX_CONNECTIONS);
  const factory = options.websocketFactory ?? ((url: string) => new WebSocket(url));

  await new Promise<void>((resolve) => {
    const sockets: WebSocket[] = [];
    const assigned = new Map<WebSocket, Set<string>>();
    const pending = new Set(connectionBatches.flat());
    const terminalSockets = new Set<WebSocket>();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
      for (const socket of sockets) {
        try { socket.close(); } catch { /* socket may already be closed */ }
      }
      resolve();
    };
    const abort = () => finish();
    const timeout = setTimeout(finish, QUOTE_TIMEOUT_MS);
    timeout.unref?.();
    options.signal?.addEventListener('abort', abort, { once: true });
    const maybeFinish = () => {
      if (pending.size === 0 || terminalSockets.size === connectionBatches.length) finish();
    };
    const finishSocket = (socket: WebSocket) => {
      if (terminalSockets.has(socket)) return;
      terminalSockets.add(socket);
      for (const symbol of assigned.get(socket) ?? []) pending.delete(symbol);
      maybeFinish();
    };
    for (const batch of connectionBatches) {
      if (settled) break;
      let socket: WebSocket;
      try { socket = factory(options.url); } catch {
        for (const symbol of batch) pending.delete(symbol);
        continue;
      }
      sockets.push(socket);
      assigned.set(socket, new Set(batch));
      socket.on('open', () => {
        const current = [...(assigned.get(socket) ?? [])];
        if (current.length > 0 && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ time: Math.floor(now() / 1_000), event: 'subscribe', channel: 'ticker', payload: current }));
        }
      });
      socket.on('message', (data) => {
        if (settled) return;
        let payload: unknown;
        try { payload = JSON.parse(data.toString()); } catch { return; }
        if (!payload || typeof payload !== 'object') return;
        const frame = payload as { channel?: unknown; event?: unknown; result?: unknown; error?: { message?: unknown } };
        if (frame.event === 'subscribe' && frame.error?.message) {
          const invalid = invalidSymbolsFromMessage(String(frame.error.message));
          const current = assigned.get(socket);
          if (current && invalid.length > 0) {
            for (const symbol of invalid) {
              current.delete(symbol);
              pending.delete(symbol);
            }
            const valid = [...current];
            if (valid.length > 0 && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ time: Math.floor(now() / 1_000), event: 'subscribe', channel: 'ticker', payload: valid }));
            }
            maybeFinish();
          }
          return;
        }
        if (frame.channel !== 'ticker' || frame.event !== 'update' || !frame.result || typeof frame.result !== 'object') return;
        const update = frame.result as { s?: unknown; bp?: unknown; ap?: unknown; ts?: unknown };
        const symbol = typeof update.s === 'string' ? update.s : '';
        const timestamp = sourceTimestamp(update.ts);
        const bid = Number(update.bp);
        const ask = Number(update.ap);
        if (!pending.has(symbol) || timestamp === null || now() - timestamp > MAX_SOURCE_AGE_MS || !validQuote(bid, ask)) return;
        result.set(symbol, { bid, ask });
        assigned.get(socket)?.delete(symbol);
        pending.delete(symbol);
        maybeFinish();
      });
      socket.on('error', () => finishSocket(socket));
      socket.on('close', () => finishSocket(socket));
    }
    maybeFinish();
  });
  return result;
}

export { MAX_SOURCE_AGE_MS };
