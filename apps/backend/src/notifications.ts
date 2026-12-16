import type Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import {
  NotificationSettingsSchema,
  TelegramBotTokenSchema,
  NotificationTypeSchema,
  TelegramChatIdSchema,
  type HedgeGroup,
  type NotificationSettings,
  type NotificationType,
} from '@gate-crossex/shared-types';
import { readFundingRateHistory } from './repositories.js';
import type { CredentialVault } from './credential-vault.js';
import { buildFundingFlipMessage, TELEGRAM_TEST_MESSAGE } from './notification-messages.js';

export const TELEGRAM_CREDENTIAL_PROFILE = 'telegram-bot-token';
const TELEGRAM_SECRET_MARKER = 'telegram-bot-token';
const TELEGRAM_URL = 'https://api.telegram.org/bot';
const DEFAULT_SETTINGS: NotificationSettings = {
  enabled: false,
  chatId: null,
  legGuard: true,
  fillsStrategy: true,
  fundingFlip: true,
  scannerHit: false,
  scannerTarget: false,
  exitRule: true,
  dedupeMinutes: 30,
  fundingFlipCount: 3,
};

interface NotificationRow {
  enabled: number; chat_id: string | null; leg_guard: number; fills_strategy: number;
  funding_flip: number; scanner_hit: number; scanner_target: number; exit_rule: number; dedupe_minutes: number;
  funding_flip_count: number;
}

interface NotificationLogger {
  warn(details: Record<string, unknown>, message: string): void;
}

interface QueueItem {
  type: NotificationType | 'test';
  text: string;
  dedupeKey?: string;
  attempts: number;
  onDelivered?: () => void;
  onFailed?: () => void;
  resolve?: (result: NotificationSendResult) => void;
}

interface SendAttemptResult extends NotificationSendResult {
  retryable: boolean;
  retryAfterMs?: number;
}

interface NotificationDeliveryHooks {
  onDelivered?: () => void;
  onFailed?: () => void;
}

const MAX_SEND_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [30_000, 120_000] as const;

export interface NotificationSendResult {
  ok: boolean;
  error?: string;
}

export class NotificationConfigurationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'NotificationConfigurationError';
  }
}

export function telegramFailureCode(status: number, description: string): string {
  const normalized = description.toLowerCase();
  if (status === 401) return 'telegram_token_invalid';
  if (status === 429) return 'notification_rate_limit_exceeded';
  if (status === 403 && /(?:bots?\s+can't|cannot)\s+send\s+messages\s+to\s+(?:the\s+)?bots?/i.test(normalized)) {
    return 'telegram_chat_is_bot';
  }
  if (status === 403 && /bot\s+can't\s+initiate\s+conversation|bot\s+was\s+blocked\s+by\s+the\s+user|user\s+is\s+deactivated/i.test(normalized)) {
    return 'telegram_chat_not_started';
  }
  if (status === 400 && /chat\s+not\s+found/i.test(normalized)) return 'telegram_chat_not_found';
  return `telegram_http_${status}`;
}

export interface NotificationServiceOptions {
  fetch?: typeof fetch;
  now?: () => number;
  logger?: NotificationLogger;
  getOpenGroups?: () => HedgeGroup[];
  loadFundingHistory?: (symbols: readonly string[]) => Promise<unknown>;
  /** Only unit/integration tests may use the in-memory vault; production requires OS keychain. */
  allowMemoryTestVault?: boolean;
}

export class TelegramTokenStorageError extends Error {
  readonly code = 'telegram_token_keychain_required';

  constructor() {
    super('Telegram bot token requires an OS keychain credential provider');
    this.name = 'TelegramTokenStorageError';
  }
}

function bool(value: number): boolean { return value === 1; }

function rowToSettings(row: NotificationRow | undefined): NotificationSettings {
  if (!row) return { ...DEFAULT_SETTINGS };
  return NotificationSettingsSchema.parse({
    enabled: bool(row.enabled),
    chatId: row.chat_id,
    legGuard: bool(row.leg_guard),
    fillsStrategy: bool(row.fills_strategy),
    fundingFlip: bool(row.funding_flip),
    scannerHit: bool(row.scanner_hit),
    scannerTarget: bool(row.scanner_target),
    exitRule: bool(row.exit_rule),
    dedupeMinutes: row.dedupe_minutes,
    fundingFlipCount: row.funding_flip_count,
  });
}

function notificationFlag(settings: NotificationSettings, type: NotificationType): boolean {
  return ({
    leg_guard: settings.legGuard,
    fills_strategy: settings.fillsStrategy,
    funding_flip: settings.fundingFlip,
    scanner_hit: settings.scannerHit,
    scanner_target: settings.scannerTarget,
    exit_rule: settings.exitRule,
  })[type];
}

function venueOf(symbol: string): string { return symbol.split('_', 1)[0] ?? ''; }

/** The persisted history contains native settlement rates; convert them to a per-hour rate. */
function fundingIntervalHours(symbol: string): number {
  return ['HYPERLIQUID', 'LIGHTER', 'DERIBIT', 'KRAKEN'].includes(venueOf(symbol)) ? 1 : 8;
}

function fundingNetAt(leftIntervalHours: number, rightIntervalHours: number, leftRate: string, rightRate: string): Decimal {
  // Hedge groups store the short and long directions, so this function is called with the
  // short point as `rightRate` only after the caller has selected the directional symbols.
  return new Decimal(rightRate).div(rightIntervalHours)
    .minus(new Decimal(leftRate).div(leftIntervalHours));
}

function inferredFundingIntervalHours(symbol: string, points: readonly { timestamp: number }[]): number {
  const last = points.at(-1)?.timestamp;
  const previous = points.at(-2)?.timestamp;
  if (last !== undefined && previous !== undefined && last > previous) {
    const hours = (last - previous) / 3_600_000;
    if (Number.isFinite(hours) && hours > 0 && hours <= 24) return hours;
  }
  return fundingIntervalHours(symbol);
}

export function isTelegramBotToken(value: string): boolean {
  return TelegramBotTokenSchema.safeParse(value).success;
}

export class NotificationService {
  private readonly fetchImplementation: typeof fetch;
  private readonly now: () => number;
  private readonly logger: NotificationLogger;
  private readonly getOpenGroups: () => HedgeGroup[];
  private fundingHistoryLoader: ((symbols: readonly string[]) => Promise<unknown>) | null;
  private readonly allowMemoryTestVault: boolean;
  private lastTestAt: string | null = null;
  private lastTestOk: boolean | null = null;
  private readonly dedupe = new Map<string, number>();
  private readonly pendingDedupe = new Set<string>();
  private readonly negativeFundingGroups = new Set<string>();
  private readonly negativeFundingEpoch = new Map<string, number>();
  private readonly queue: QueueItem[] = [];
  private readonly sentAt: number[] = [];
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private stopped = false;

  constructor(
    private readonly database: Database.Database,
    private readonly credentialVault: CredentialVault,
    options: NotificationServiceOptions = {},
  ) {
    this.fetchImplementation = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? { warn: () => undefined };
    this.getOpenGroups = options.getOpenGroups ?? (() => []);
    this.fundingHistoryLoader = options.loadFundingHistory ?? null;
    this.allowMemoryTestVault = options.allowMemoryTestVault ?? false;
  }

  settings(): NotificationSettings {
    const row = this.database.prepare(`
      SELECT enabled, chat_id, leg_guard, fills_strategy, funding_flip, scanner_hit, scanner_target, exit_rule,
        dedupe_minutes, funding_flip_count
      FROM notification_settings WHERE singleton = 1
    `).get() as NotificationRow | undefined;
    return rowToSettings(row);
  }

  async response(csrfToken: string): Promise<{ settings: NotificationSettings; tokenConfigured: boolean; lastTestAt: string | null; lastTestOk: boolean | null; csrfToken: string }> {
    return { settings: this.settings(), tokenConfigured: await this.tokenConfigured(), lastTestAt: this.lastTestAt, lastTestOk: this.lastTestOk, csrfToken };
  }

  async tokenConfigured(): Promise<boolean> {
    const credentials = await this.credentialVault.get(TELEGRAM_CREDENTIAL_PROFILE);
    return Boolean(credentials?.apiKey);
  }

  async updateSettings(input: NotificationSettings): Promise<NotificationSettings> {
    const settings = NotificationSettingsSchema.parse(input);
    this.validateChatIdFormat(settings.chatId);
    await this.validateBotChatId(settings.chatId);
    this.database.prepare(`
      UPDATE notification_settings SET enabled = ?, chat_id = ?, leg_guard = ?, fills_strategy = ?,
        funding_flip = ?, scanner_hit = ?, scanner_target = ?, exit_rule = ?, dedupe_minutes = ?, funding_flip_count = ?,
        updated_at = ? WHERE singleton = 1
    `).run(
      settings.enabled ? 1 : 0, settings.chatId, settings.legGuard ? 1 : 0,
      settings.fillsStrategy ? 1 : 0, settings.fundingFlip ? 1 : 0, settings.scannerHit ? 1 : 0, settings.scannerTarget ? 1 : 0,
      settings.exitRule ? 1 : 0, settings.dedupeMinutes, settings.fundingFlipCount,
      new Date(this.now()).toISOString(),
    );
    return settings;
  }

  private validateChatIdFormat(chatId: string | null): void {
    if (chatId && !TelegramChatIdSchema.safeParse(chatId).success) throw new NotificationConfigurationError('telegram_chat_id_invalid');
  }

  private async validateBotChatId(chatId: string | null): Promise<void> {
    if (!chatId) return;
    const token = (await this.credentialVault.get(TELEGRAM_CREDENTIAL_PROFILE))?.apiKey;
    const botId = token?.split(':', 1)[0];
    if (botId && chatId.trim() === botId) throw new NotificationConfigurationError('telegram_chat_is_bot');
  }

  async setToken(token: string): Promise<void> {
    const normalizedToken = TelegramBotTokenSchema.safeParse(token);
    if (!normalizedToken.success) throw new Error('invalid_telegram_bot_token');
    const provider = this.credentialVault.provider;
    if (provider !== 'os_keychain' && !(this.allowMemoryTestVault && provider === 'memory_test_only')) {
      throw new TelegramTokenStorageError();
    }
    // The existing vault deliberately has a Gate-shaped public contract. This is a separate
    // profile and is never resolved as the active Gate credential profile.
    await this.credentialVault.set(TELEGRAM_CREDENTIAL_PROFILE, {
      apiKey: normalizedToken.data,
      apiSecret: TELEGRAM_SECRET_MARKER,
    });
  }

  setFundingHistoryLoader(loader: ((symbols: readonly string[]) => Promise<unknown>) | null): void {
    this.fundingHistoryLoader = loader;
  }

  async deleteToken(): Promise<boolean> {
    return await this.credentialVault.delete(TELEGRAM_CREDENTIAL_PROFILE);
  }

  /** Fire-and-forget notification entry point. It cannot throw into trading callers. */
  notify(type: NotificationType, dedupeKey: string, text: string, dedupeMinutes?: number, hooks?: NotificationDeliveryHooks): boolean {
    try {
      const parsedType = NotificationTypeSchema.parse(type);
      const settings = this.settings();
      if (!settings.enabled || !notificationFlag(settings, parsedType) || !settings.chatId) return false;
      const key = `${parsedType}:${dedupeKey}`;
      const previous = this.dedupe.get(key) ?? Number.NEGATIVE_INFINITY;
      const windowMinutes = dedupeMinutes ?? settings.dedupeMinutes;
      if (this.now() - previous < windowMinutes * 60_000) return false;
      if (this.pendingDedupe.has(key)) return false;
      this.pendingDedupe.add(key);
      const accepted = this.enqueue({
        type: parsedType, text, attempts: 0, dedupeKey: key,
        onDelivered: hooks?.onDelivered,
        onFailed: hooks?.onFailed,
      });
      if (!accepted) this.pendingDedupe.delete(key);
      return accepted;
    } catch {
      // Notifications are deliberately isolated from order, leg-guard, and strategy code.
      return false;
    }
  }

  async sendTest(): Promise<NotificationSendResult> {
    const settings = this.settings();
    if (!settings.chatId) return this.finishTest({ ok: false, error: 'notification_chat_id_missing' });
    try {
      this.validateChatIdFormat(settings.chatId);
      await this.validateBotChatId(settings.chatId);
    } catch (error) {
      return this.finishTest({ ok: false, error: error instanceof NotificationConfigurationError ? error.code : 'telegram_network_error' });
    }
    if (!(await this.tokenConfigured())) return this.finishTest({ ok: false, error: 'telegram_token_missing' });
    const result = await new Promise<NotificationSendResult>((resolve) => {
      const accepted = this.enqueue({ type: 'test', text: TELEGRAM_TEST_MESSAGE, attempts: 0, resolve });
      if (!accepted) resolve({ ok: false, error: 'notification_rate_limit_exceeded' });
    });
    return this.finishTest(result);
  }

  private finishTest(result: NotificationSendResult): NotificationSendResult {
    this.lastTestAt = new Date(this.now()).toISOString();
    this.lastTestOk = result.ok;
    return result;
  }

  /** Load settled funding history for held symbols (via the cached loader), then evaluate it. */
  async evaluateFundingFlips(): Promise<void> {
    try {
      const settings = this.settings();
      if (!settings.enabled || !settings.fundingFlip) return;
      const groups = this.getOpenGroups().filter((group) => {
        try {
          return new Decimal(group.leftQuantity ?? '0').gt(0) && new Decimal(group.rightQuantity ?? '0').gt(0);
        } catch {
          return false;
        }
      });
      const symbols = [...new Set(groups.flatMap((group) => [group.leftSymbol, group.rightSymbol]))];
      if (this.fundingHistoryLoader && symbols.length > 0) await this.fundingHistoryLoader(symbols);
      const count = settings.fundingFlipCount;
      for (const group of groups) {
        const leftShort = group.leftDirection === 'SHORT';
        const shortSymbol = leftShort ? group.leftSymbol : group.rightSymbol;
        const longSymbol = leftShort ? group.rightSymbol : group.leftSymbol;
        const end = this.now();
        const start = end - 14 * 24 * 60 * 60_000;
        const shortPoints = readFundingRateHistory(this.database, shortSymbol, start, end);
        const longPoints = readFundingRateHistory(this.database, longSymbol, start, end);
        const shortIntervalHours = inferredFundingIntervalHours(shortSymbol, shortPoints);
        const longIntervalHours = inferredFundingIntervalHours(longSymbol, longPoints);
        const longByTime = new Map(longPoints.map((point) => [point.timestamp, point.rate]));
        const samples = shortPoints
          .filter((point) => longByTime.has(point.timestamp))
          .map((point) => ({ timestamp: point.timestamp, net: fundingNetAt(longIntervalHours, shortIntervalHours, longByTime.get(point.timestamp)!, point.rate) }))
          .sort((a, b) => a.timestamp - b.timestamp);
        if (samples.at(-1)?.net.gte(0)) {
          this.negativeFundingGroups.delete(group.id);
          this.negativeFundingEpoch.set(group.id, (this.negativeFundingEpoch.get(group.id) ?? 0) + 1);
          this.dedupe.delete(`funding_flip:${group.id}:negative`);
        }
        if (samples.length < count) continue;
        const recent = samples.slice(-count);
        const maximumSettlementGap = Math.max(shortIntervalHours, longIntervalHours) * 3_600_000 * 1.5;
        if (recent.some((sample, index) => {
          const previousSample = recent[index - 1];
          return previousSample !== undefined && sample.timestamp - previousSample.timestamp > maximumSettlementGap;
        })) continue;
        if (!recent.every((sample) => sample.net.lt(0))) {
          continue;
        }
        // Notify once per negative streak, even if the streak is already longer than N
        // (late start or an earlier failed delivery); a non-negative settlement resets it.
        {
          if (!this.negativeFundingGroups.has(group.id)) {
            const latest = recent.at(-1)?.net.toString() ?? '0';
            const epoch = this.negativeFundingEpoch.get(group.id) ?? 0;
            this.notify(
              'funding_flip', `${group.id}:negative`, buildFundingFlipMessage({ asset: group.asset, netPerHour: latest, count }),
              undefined,
              { onDelivered: () => {
                if ((this.negativeFundingEpoch.get(group.id) ?? 0) === epoch) this.negativeFundingGroups.add(group.id);
              } },
            );
          }
        }
      }
    } catch {
      // Missing/corrupt local history must never affect the trading loop.
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    for (const item of this.queue) {
      try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
    }
    this.queue.length = 0;
    this.pendingDedupe.clear();
  }

  private enqueue(item: QueueItem): boolean {
    if (this.stopped) return false;
    if (!this.reserveRateSlot(item.type)) return false;
    this.queue.push(item);
    this.startPump();
    return true;
  }

  private reserveRateSlot(type: string): boolean {
    const now = this.now();
    while (this.sentAt[0] !== undefined && this.sentAt[0] <= now - 60_000) this.sentAt.shift();
    if (this.sentAt.length + this.queue.length >= 20) {
      this.logger.warn({ type }, 'Telegram notification rate limit overflow; message dropped');
      return false;
    }
    return true;
  }

  private startPump(): void {
    if (this.stopped || this.pumping || this.pumpTimer || this.queue.length === 0) return;
    const wait = Math.max(0, this.lastSentAt + 1_000 - this.now());
    if (wait > 0) {
      this.pumpTimer = setTimeout(() => {
        this.pumpTimer = null;
        this.startPump();
      }, wait);
      this.pumpTimer.unref?.();
      return;
    }
    this.pumping = true;
    const item = this.queue.shift();
    if (!item) { this.pumping = false; return; }
    this.sentAt.push(this.now());
    this.lastSentAt = this.now();
    item.attempts += 1;
    void this.send(item).then((result) => {
      if (result.ok) {
        if (item.dedupeKey) {
          this.dedupe.set(item.dedupeKey, this.now());
          this.pendingDedupe.delete(item.dedupeKey);
        }
        try { item.onDelivered?.(); } catch { /* delivery hooks are isolated */ }
        item.resolve?.({ ok: true });
        return;
      }
      if (result.retryable && item.attempts < MAX_SEND_ATTEMPTS) {
        this.scheduleRetry(item, Math.max(result.retryAfterMs ?? 0, RETRY_BACKOFF_MS[item.attempts - 1] ?? RETRY_BACKOFF_MS.at(-1)!));
        return;
      }
      if (item.dedupeKey) this.pendingDedupe.delete(item.dedupeKey);
      try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
      item.resolve?.({ ok: false, error: result.error ?? 'notification_send_failed' });
    }).catch(() => {
      if (item.dedupeKey) this.pendingDedupe.delete(item.dedupeKey);
      try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
      item.resolve?.({ ok: false, error: 'notification_send_failed' });
    }).finally(() => {
      this.pumping = false;
      this.startPump();
    });
  }

  private scheduleRetry(item: QueueItem, delayMs: number): void {
    if (this.stopped) {
      if (item.dedupeKey) this.pendingDedupe.delete(item.dedupeKey);
      try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
      item.resolve?.({ ok: false, error: 'notification_send_failed' });
      return;
    }
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.stopped) {
        if (item.dedupeKey) this.pendingDedupe.delete(item.dedupeKey);
        try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
        item.resolve?.({ ok: false, error: 'notification_send_failed' });
        return;
      }
      if (item.dedupeKey && !this.pendingDedupe.has(item.dedupeKey)) return;
      if (!this.enqueue(item)) {
        if (item.dedupeKey) this.pendingDedupe.delete(item.dedupeKey);
        try { item.onFailed?.(); } catch { /* delivery hooks are isolated */ }
        item.resolve?.({ ok: false, error: 'notification_rate_limit_exceeded' });
      }
    }, Math.max(0, delayMs));
    this.retryTimers.add(timer);
    timer.unref?.();
  }

  private async send(item: QueueItem): Promise<SendAttemptResult> {
    try {
      const settings = this.settings();
      if (!settings.chatId) return { ok: false, error: 'notification_chat_id_missing', retryable: false };
      const credentials = await this.credentialVault.get(TELEGRAM_CREDENTIAL_PROFILE);
      const token = credentials?.apiKey;
      if (!token) return { ok: false, error: 'telegram_token_missing', retryable: false };
      const response = await this.fetchImplementation(`${TELEGRAM_URL}${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: settings.chatId, text: item.text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload = await response.json().catch(() => ({})) as { description?: unknown; parameters?: { retry_after?: unknown } };
      if (!response.ok) {
        const description = typeof payload.description === 'string' ? payload.description : 'unknown';
        const safeDescription = token.length > 0 ? description.replaceAll(token, '[REDACTED]') : description;
        this.logger.warn({ status: response.status, description: safeDescription }, 'Telegram notification failed');
        const retryAfter = Number(payload.parameters?.retry_after);
        return {
          ok: false,
          error: telegramFailureCode(response.status, description),
          retryable: response.status === 429 || response.status >= 500,
          ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1_000 } : {}),
        };
      }
      return { ok: true, retryable: false };
    } catch {
      this.logger.warn({ reason: 'network_error' }, 'Telegram notification failed');
      return { ok: false, error: 'telegram_network_error', retryable: true };
    }
  }
}
