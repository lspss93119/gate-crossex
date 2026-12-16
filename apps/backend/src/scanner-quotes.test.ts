import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadScannerQuotes } from './scanner-quotes.js';

class FakeSocket extends EventEmitter {
  readyState = 0;
  closeCount = 0;
  sent: string[] = [];

  send(value: string): void { this.sent.push(value); }
  close(): void { this.closeCount += 1; this.readyState = 3; this.emit('close'); }
}

afterEach(() => vi.useRealTimers());

describe('scanner quotes', () => {
  it('reuses only a fresh healthy hub quote without opening a socket', async () => {
    const factory = vi.fn();
    const result = await loadScannerQuotes(['BINANCE_FUTURE_BTC_USDT'], {
      url: 'wss://public.example',
      now: () => 1_700_000_000_000,
      marketHub: {
        connectionState: () => 'healthy',
        snapshot: () => ({
          connectionState: 'healthy', updatedAt: new Date(1_700_000_000_000).toISOString(), markets: [{
            symbol: 'BINANCE_FUTURE_BTC_USDT', venue: 'BINANCE', asset: 'BTC', lastPrice: '100', bidPrice: '99', bidSize: '1',
            askPrice: '101', askSize: '1', open24h: '100', high24h: '101', low24h: '99', volume24h: '1', quoteVolume24h: '1',
            fundingRate: '0', nextFundingAt: new Date(1_000_000).toISOString(), openInterest: '0', openInterestValue: '0',
            receivedAt: new Date(1_699_999_990_000).toISOString(), updatedAt: new Date(1_700_000_000_000).toISOString(), source: 'gate_crossex_websocket',
          }],
        }),
      },
      websocketFactory: factory,
    });
    expect(result.get('BINANCE_FUTURE_BTC_USDT')).toEqual({ bid: 99, ask: 101 });
    expect(factory).not.toHaveBeenCalled();
  });

  it('ignores stale hub data and accepts a public ticker update', async () => {
    const socket = new FakeSocket();
    const promise = loadScannerQuotes(['BINANCE_FUTURE_ETH_USDT'], {
      url: 'wss://public.example',
      now: () => 1_700_000_000_000,
      marketHub: {
        connectionState: () => 'healthy',
        snapshot: () => ({ connectionState: 'healthy', updatedAt: '', markets: [{
          symbol: 'BINANCE_FUTURE_ETH_USDT', receivedAt: new Date(1_699_999_900_000).toISOString(), source: 'gate_crossex_websocket',
        }] } as never),
      },
      websocketFactory: () => {
        queueMicrotask(() => {
          socket.readyState = WebSocket.OPEN;
          socket.emit('open');
          socket.emit('message', JSON.stringify({ channel: 'ticker', event: 'update', result: { s: 'BINANCE_FUTURE_ETH_USDT', bp: '199', ap: '201', ts: 1_700_000_000_000 } }));
        });
        return socket as unknown as WebSocket;
      },
    });
    await expect(promise).resolves.toEqual(new Map([['BINANCE_FUTURE_ETH_USDT', { bid: 199, ask: 201 }]]));
    expect(socket.closeCount).toBe(1);
  });

  it('closes all sockets on timeout and abort', async () => {
    vi.useFakeTimers();
    const first = new FakeSocket();
    const timedOut = loadScannerQuotes(['BINANCE_FUTURE_BTC_USDT'], { url: 'wss://public.example', websocketFactory: () => first as unknown as WebSocket });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(timedOut).resolves.toEqual(new Map());
    expect(first.closeCount).toBe(1);

    const second = new FakeSocket();
    const controller = new AbortController();
    const aborted = loadScannerQuotes(['BINANCE_FUTURE_ETH_USDT'], {
      url: 'wss://public.example', signal: controller.signal, websocketFactory: () => second as unknown as WebSocket,
    });
    controller.abort();
    await expect(aborted).resolves.toEqual(new Map());
    expect(second.closeCount).toBe(1);
  });

  it('drops invalid symbols from the pending batch without waiting for the timeout', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const promise = loadScannerQuotes(['BINANCE_FUTURE_UNKNOWN_USDT'], {
      url: 'wss://public.example', websocketFactory: () => {
        queueMicrotask(() => {
          socket.readyState = WebSocket.OPEN;
          socket.emit('open');
          socket.emit('message', JSON.stringify({ event: 'subscribe', error: { message: 'invalidSymbols:[BINANCE_FUTURE_UNKNOWN_USDT]' } }));
        });
        return socket as unknown as WebSocket;
      },
    });
    await expect(promise).resolves.toEqual(new Map());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('only tracks the four supported batches when more than 400 symbols are requested', async () => {
    const sockets: FakeSocket[] = [];
    const symbols = Array.from({ length: 401 }, (_, index) => `BINANCE_FUTURE_ASSET${index}_USDT`);
    const result = await loadScannerQuotes(symbols, {
      url: 'wss://public.example', websocketFactory: () => {
        const socket = new FakeSocket(); sockets.push(socket);
        queueMicrotask(() => { socket.readyState = WebSocket.OPEN; socket.emit('open'); socket.emit('close'); });
        return socket as unknown as WebSocket;
      },
    });
    expect(result).toEqual(new Map());
    expect(sockets).toHaveLength(4);
  });

  it('finishes when every socket fails before opening', async () => {
    const socket = new FakeSocket();
    const promise = loadScannerQuotes(['BINANCE_FUTURE_FAIL_USDT'], {
      url: 'wss://public.example', websocketFactory: () => {
        queueMicrotask(() => socket.emit('error', new Error('connect failed')));
        return socket as unknown as WebSocket;
      },
    });
    await expect(promise).resolves.toEqual(new Map());
    expect(socket.closeCount).toBe(1);
  });
});
