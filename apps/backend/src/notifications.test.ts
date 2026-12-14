import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './database.js';
import { MemoryCredentialVault, type CredentialVault } from './credential-vault.js';
import { NotificationService, telegramFailureCode } from './notifications.js';
import {
  buildAdlWarningMessage,
  buildLegGuardRecoveryMessage,
  buildLegGuardSingleMessage,
  buildManualFillMessage,
  buildStrategyMessage,
} from './notification-messages.js';

const MIGRATIONS = fileURLToPath(new URL('../../../migrations/', import.meta.url));
const FAKE_TOKEN = '123456:TEST-TOKEN-NOT-REAL';

function setup() {
  const database = openDatabase(':memory:', MIGRATIONS);
  const vault = new MemoryCredentialVault();
  return { database, vault };
}

afterEach(() => vi.useRealTimers());

describe('NotificationService', () => {
  it('maps Telegram status and description pairs to safe user-facing error codes', () => {
    expect(telegramFailureCode(403, "Forbidden: bots can't send messages to bots")).toBe('telegram_chat_is_bot');
    expect(telegramFailureCode(403, "Forbidden: the bot can't send messages to the bot")).toBe('telegram_chat_is_bot');
    expect(telegramFailureCode(403, "Forbidden: bot can't initiate conversation with a user")).toBe('telegram_chat_not_started');
    expect(telegramFailureCode(403, 'Forbidden: bot was blocked by the user')).toBe('telegram_chat_not_started');
    expect(telegramFailureCode(403, 'Forbidden: user is deactivated')).toBe('telegram_chat_not_started');
    expect(telegramFailureCode(400, 'Bad Request: chat not found')).toBe('telegram_chat_not_found');
    expect(telegramFailureCode(401, 'Unauthorized')).toBe('telegram_token_invalid');
    expect(telegramFailureCode(429, 'Too Many Requests')).toBe('notification_rate_limit_exceeded');
    expect(telegramFailureCode(500, 'Internal Server Error')).toBe('telegram_http_500');
  });

  it('returns each mapped Telegram failure code through the mocked test sender', async () => {
    const cases = [
      [403, "Forbidden: bots can't send messages to bots", 'telegram_chat_is_bot'],
      [403, "Forbidden: bot can't initiate conversation with a user", 'telegram_chat_not_started'],
      [400, 'Bad Request: chat not found', 'telegram_chat_not_found'],
      [401, 'Unauthorized', 'telegram_token_invalid'],
    ] as const;
    for (const [status, description, errorCode] of cases) {
      const { database, vault } = setup();
      await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
      const service = new NotificationService(database, vault, {
        fetch: vi.fn(async () => {
          return new Response(JSON.stringify({ ok: false, description }), { status });
        }),
      });
      await service.updateSettings({ ...service.settings(), chatId: '12345' });
      await expect(service.sendTest()).resolves.toEqual({ ok: false, error: errorCode });
      service.stop();
      database.close();
    }
  });

  it('rejects the bot numeric id as Chat ID without contacting Telegram', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const fetcher = vi.fn();
    const service = new NotificationService(database, vault, { fetch: fetcher });
    await expect(service.updateSettings({ ...service.settings(), chatId: '123456' })).rejects.toMatchObject({ code: 'telegram_chat_is_bot' });
    expect(fetcher).not.toHaveBeenCalled();
    database.prepare('UPDATE notification_settings SET chat_id = ? WHERE singleton = 1').run('123456');
    await expect(service.sendTest()).resolves.toMatchObject({ ok: false, error: 'telegram_chat_is_bot' });
    expect(fetcher).not.toHaveBeenCalled();
    service.stop();
    database.close();
  });

  it('returns and records the last test result without exposing the token', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const service = new NotificationService(database, vault, {
      fetch: vi.fn(async () => new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 })),
      now: () => 1_700_000_000_000,
    });
    await service.updateSettings({ ...service.settings(), chatId: '12345' });
    const result = await service.sendTest();
    expect(result).toEqual({ ok: false, error: 'telegram_token_invalid' });
    const response = await service.response('csrf');
    expect(response.lastTestOk).toBe(false);
    expect(response.lastTestAt).toBe('2023-11-14T22:13:20.000Z');
    expect(JSON.stringify(response)).not.toContain(FAKE_TOKEN);
    service.stop();
    database.close();
  });

  it('is disabled by default and does not send', async () => {
    const { database, vault } = setup();
    const fetcher = vi.fn();
    const service = new NotificationService(database, vault, { fetch: fetcher });
    service.notify('leg_guard', 'group-1', '不應送出');
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
    service.stop();
    database.close();
  });

  it('deduplicates messages and isolates network failures without leaking the token', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const logs: unknown[] = [];
    const fetcher = vi.fn(async () => { throw new Error(`network failed for ${FAKE_TOKEN}`); });
    const service = new NotificationService(database, vault, {
      fetch: fetcher,
      logger: { warn: (details, message) => logs.push({ details, message }) },
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345' });

    expect(() => service.notify('leg_guard', 'group-1', '單腿')).not.toThrow();
    service.notify('leg_guard', 'group-1', '單腿重複');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(logs)).not.toContain(FAKE_TOKEN);
    service.stop();
    database.close();
  });

  it('logs Telegram status and description without logging the URL or token', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const logs: string[] = [];
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 }));
    const service = new NotificationService(database, vault, { fetch: fetcher, logger: { warn: (details, message) => logs.push(JSON.stringify({ details, message })) } });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345' });
    service.notify('leg_guard', '401', '測試');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(logs.join('\n')).toContain('401');
    expect(logs.join('\n')).toContain('Unauthorized');
    expect(logs.join('\n')).not.toContain(FAKE_TOKEN);
    expect(logs.join('\n')).not.toContain('api.telegram.org/bot');
    service.stop();
    database.close();
  });

  it('does not leak the token when Telegram returns 429', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const logs: unknown[] = [];
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: false, description: `Too Many Requests ${FAKE_TOKEN}` }), { status: 429 }));
    const service = new NotificationService(database, vault, { fetch: fetcher, logger: { warn: (details, message) => logs.push({ details, message }) } });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345' });
    service.notify('leg_guard', '429', '測試');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(logs)).toContain('429');
    expect(JSON.stringify(logs)).not.toContain(FAKE_TOKEN);
    service.stop();
    database.close();
  });

  it('refuses token storage when the configured provider is not the OS keychain', async () => {
    const { database } = setup();
    const set = vi.fn(async () => undefined);
    const unsafeVault: CredentialVault = {
      provider: 'env_file',
      availableProviders: ['env_file'],
      set,
      get: vi.fn(async () => null),
      getProvider: vi.fn(async () => null),
      delete: vi.fn(async () => false),
    };
    const service = new NotificationService(database, unsafeVault);
    await expect(service.setToken(FAKE_TOKEN)).rejects.toMatchObject({ code: 'telegram_token_keychain_required' });
    expect(set).not.toHaveBeenCalled();
    database.close();
  });

  it('supports a longer per-call dedupe window and drops queue overflow safely', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const logs: unknown[] = [];
    let now = 0;
    const service = new NotificationService(database, vault, {
      fetch: fetcher, now: () => now,
      logger: { warn: (details, message) => logs.push({ details, message }) },
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345' });
    service.notify('leg_guard', 'adl:3', '第一次', 720);
    service.notify('leg_guard', 'adl:3', '重複');
    now = 721 * 60_000;
    service.notify('leg_guard', 'adl:3', '十二小時後');
    for (let index = 0; index < 21; index += 1) service.notify('leg_guard', `overflow-${index}`, '佇列測試');
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(FAKE_TOKEN);
    service.stop();
    database.close();
  });

  it('retries transient failures twice, then clears dedupe so a later event can send', async () => {
    vi.useFakeTimers();
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    let attempts = 0;
    const logs: unknown[] = [];
    const fetcher = vi.fn(async () => {
      attempts += 1;
      if (attempts <= 3) throw new Error(`network failed for ${FAKE_TOKEN}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const service = new NotificationService(database, vault, {
      fetch: fetcher, logger: { warn: (details, message) => logs.push({ details, message }) },
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345' });
    service.notify('leg_guard', 'retry-me', '重試');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(3);
    service.notify('leg_guard', 'retry-me', '失敗後再次發送');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(logs)).not.toContain(FAKE_TOKEN);
    service.stop();
    database.close();
  });

  it('retries Telegram 429 with retry_after but never retries 401', async () => {
    vi.useFakeTimers();
    const first = setup();
    await first.vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const retryFetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const retryService = new NotificationService(first.database, first.vault, { fetch: retryFetcher });
    await retryService.updateSettings({ ...retryService.settings(), enabled: true, chatId: '12345' });
    retryService.notify('leg_guard', '429-retry', '429');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(retryFetcher).toHaveBeenCalledTimes(2);
    retryService.stop();
    first.database.close();

    const second = setup();
    await second.vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const unauthorizedFetcher = vi.fn(async () => new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 }));
    const unauthorizedService = new NotificationService(second.database, second.vault, { fetch: unauthorizedFetcher });
    await unauthorizedService.updateSettings({ ...unauthorizedService.settings(), enabled: true, chatId: '12345' });
    unauthorizedService.notify('leg_guard', '401-no-retry', '401');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(unauthorizedFetcher).toHaveBeenCalledTimes(1);
    unauthorizedService.stop();
    second.database.close();
  });

  it('re-evaluates a funding flip after all delivery attempts fail', async () => {
    vi.useFakeTimers();
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    let attempts = 0;
    const fetcher = vi.fn(async () => {
      attempts += 1;
      if (attempts <= 3) throw new Error(`network failed for ${FAKE_TOKEN}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const end = Date.now();
    const base = 60 * 60_000;
    const insert = database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= 4; i += 1) {
      const timestamp = end - (4 - i) * base;
      insert.run('BINANCE_FUTURE_BTC_USDT', timestamp, '0.0001', new Date(0).toISOString());
      insert.run('GATE_FUTURE_BTC_USDT', timestamp, i === 1 ? '0.0001' : '-0.0001', new Date(0).toISOString());
    }
    const service = new NotificationService(database, vault, {
      fetch: fetcher,
      getOpenGroups: () => [{
        id: 'HG-1', asset: 'BTC', leftSymbol: 'BINANCE_FUTURE_BTC_USDT', rightSymbol: 'GATE_FUTURE_BTC_USDT',
        leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: '1', rightTargetQuantity: '1',
        createdAt: '', source: 'manual', sourceStrategyId: null, status: 'normal', autoFlattenEnabled: false,
        leftQuantity: '1', rightQuantity: '1',
      }],
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345', fundingFlipCount: 3 });
    await service.evaluateFundingFlips();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await service.evaluateFundingFlips();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
    service.stop();
    database.close();
  });

  it('notifies a negative streak longer than N once, even without a positive settlement before it', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const end = Date.now();
    const insert = database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 6; i += 1) {
      const timestamp = end - i * 60 * 60_000;
      insert.run('BINANCE_FUTURE_BTC_USDT', timestamp, '0.0001', new Date(0).toISOString());
      insert.run('GATE_FUTURE_BTC_USDT', timestamp, '-0.0001', new Date(0).toISOString());
    }
    const service = new NotificationService(database, vault, {
      fetch: fetcher,
      getOpenGroups: () => [{
        id: 'HG-1', asset: 'BTC', leftSymbol: 'BINANCE_FUTURE_BTC_USDT', rightSymbol: 'GATE_FUTURE_BTC_USDT',
        leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: '1', rightTargetQuantity: '1',
        createdAt: '', source: 'manual', sourceStrategyId: null, status: 'normal', autoFlattenEnabled: false,
        leftQuantity: '1', rightQuantity: '1',
      }],
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345', fundingFlipCount: 3 });
    await service.evaluateFundingFlips();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await service.evaluateFundingFlips();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(1);
    service.stop();
    database.close();
  });

  it('detects a negative funding flip once and resets after recovery', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    let now = 10 * 60 * 60_000;
    const service = new NotificationService(database, vault, {
      fetch: fetcher,
      now: () => now,
      getOpenGroups: () => [{
        id: 'HG-1', asset: 'BTC', leftSymbol: 'BINANCE_FUTURE_BTC_USDT', rightSymbol: 'GATE_FUTURE_BTC_USDT',
        leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: '1', rightTargetQuantity: '1',
        createdAt: '', source: 'manual', sourceStrategyId: null, status: 'normal', autoFlattenEnabled: false,
        leftQuantity: '1', rightQuantity: '1',
      }],
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345', fundingFlipCount: 3 });
    const base = 60 * 60_000;
    const insert = database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= 4; i += 1) {
      const timestamp = i * base;
      insert.run('BINANCE_FUTURE_BTC_USDT', timestamp, i === 1 ? '0.0001' : '0.0001', new Date(0).toISOString());
      insert.run('GATE_FUTURE_BTC_USDT', timestamp, i === 1 ? '0.0001' : '-0.0001', new Date(0).toISOString());
    }
    await service.evaluateFundingFlips();
    // The latest three samples are negative: short minus long is negative.
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const internals = service as unknown as { negativeFundingGroups: Set<string>; dedupe: Map<string, number> };
    await vi.waitFor(() => expect(internals.negativeFundingGroups.has('HG-1')).toBe(true));
    await service.evaluateFundingFlips();
    expect(fetcher).toHaveBeenCalledTimes(1);
    insert.run('BINANCE_FUTURE_BTC_USDT', 5 * base, '0.001', new Date(0).toISOString());
    insert.run('GATE_FUTURE_BTC_USDT', 5 * base, '0.001', new Date(0).toISOString());
    await service.evaluateFundingFlips();
    for (let i = 6; i <= 8; i += 1) {
      insert.run('BINANCE_FUTURE_BTC_USDT', i * base, '0.0001', new Date(0).toISOString());
      insert.run('GATE_FUTURE_BTC_USDT', i * base, '-0.0001', new Date(0).toISOString());
    }
    now += 60_000;
    await service.evaluateFundingFlips();
    expect(internals.negativeFundingGroups.has('HG-1')).toBe(false);
    expect(internals.dedupe.has('funding_flip:HG-1:negative')).toBe(false);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    service.stop();
    database.close();
  });

  it('loads settled history for every held symbol before evaluating a funding flip', async () => {
    const { database, vault } = setup();
    await vault.set('telegram-bot-token', { apiKey: FAKE_TOKEN, apiSecret: 'telegram-bot-token' });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const insert = database.prepare('INSERT INTO funding_rate_history (symbol, funding_time, rate, fetched_at) VALUES (?, ?, ?, ?)');
    const base = 60 * 60_000;
    const loader = vi.fn(async (symbols: readonly string[]) => {
      expect(symbols).toEqual(['BINANCE_FUTURE_BTC_USDT', 'GATE_FUTURE_BTC_USDT']);
      for (let i = 1; i <= 4; i += 1) {
        const timestamp = i * base;
        insert.run('BINANCE_FUTURE_BTC_USDT', timestamp, '0.0001', new Date(0).toISOString());
        insert.run('GATE_FUTURE_BTC_USDT', timestamp, i === 1 ? '0.0001' : '-0.0001', new Date(0).toISOString());
      }
    });
    const service = new NotificationService(database, vault, {
      fetch: fetcher, loadFundingHistory: loader, now: () => 10 * base,
      getOpenGroups: () => [{
        id: 'HG-1', asset: 'BTC', leftSymbol: 'BINANCE_FUTURE_BTC_USDT', rightSymbol: 'GATE_FUTURE_BTC_USDT',
        leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: '1', rightTargetQuantity: '1',
        createdAt: '', source: 'manual', sourceStrategyId: null, status: 'normal', autoFlattenEnabled: false,
        leftQuantity: '1', rightQuantity: '1',
      }],
    });
    await service.updateSettings({ ...service.settings(), enabled: true, chatId: '12345', fundingFlipCount: 3 });
    await service.evaluateFundingFlips();
    expect(loader).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    service.stop();
    database.close();
  });
});

describe('Telegram notification message builders', () => {
  const group = {
    id: 'HG-PRIVATE', asset: 'DASH', leftSymbol: 'KRAKEN_FUTURE_DASH_USDT', rightSymbol: 'BINANCE_FUTURE_DASH_USDT',
    leftDirection: 'SHORT' as const, rightDirection: 'LONG' as const, leftTargetQuantity: '50', rightTargetQuantity: '50',
    createdAt: '', source: 'manual' as const, sourceStrategyId: null, status: 'single_leg' as const, autoFlattenEnabled: true,
    leftQuantity: '50.000000000', rightQuantity: '50',
  };

  it('uses Traditional Chinese and human-readable leg names', () => {
    const text = buildLegGuardSingleMessage({ group, asset: 'DASH', leftQuantity: '50.000000000', rightQuantity: '50', reason: 'imbalance' });
    expect(text).toContain('單腿風險');
    expect(text).toContain('Kraken 空 50 / Binance 多 50');
    expect(text).not.toContain('KRAKEN_FUTURE');
    expect(text).not.toContain('HG-PRIVATE');
    expect(text).not.toContain('单腿');
  });

  it('formats recovery, strategy and manual fill messages for non-engineers', () => {
    const recovery = buildLegGuardRecoveryMessage({ group, asset: 'DASH', leftQuantity: '50', rightQuantity: '50', autoFlattenPlaced: true });
    const strategy = buildStrategyMessage({ kind: 'auto', asset: 'DASH', status: 'COMPLETED', progress: 100, filledQuantity: '50.00000000' });
    const fill = buildManualFillMessage({ symbol: 'BINANCE_FUTURE_DASH_USDT', side: 'BUY', quantity: '50.00000000', price: '100.00000000' });
    expect(recovery).toContain('已送出修復訂單');
    expect(strategy).toContain('自動價差策略（DASH）');
    expect(fill).toContain('手動訂單已成交');
    expect(`${recovery}${strategy}${fill}`).not.toMatch(/[单两条测试订]/);
  });

  it('renders ADL warnings without a group id', () => {
    const text = buildAdlWarningMessage({ group, asset: 'DASH', leftQuantity: '50', rightQuantity: '50', reason: 'ADL rank 3' });
    expect(text).toContain('ADL 排名 3');
    expect(text).not.toContain('HG-PRIVATE');
  });
});
