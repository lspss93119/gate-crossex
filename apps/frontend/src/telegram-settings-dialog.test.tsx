import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { NotificationResponse } from './api.js';
import { LanguageContext } from './i18n.js';
import { TelegramSettingsDialog } from './telegram-settings-dialog.js';
import { telegramStatusKey, telegramTestErrorMessageKey } from './telegram-settings.js';

const base: NotificationResponse = {
  settings: {
    enabled: false, chatId: null, legGuard: true, fillsStrategy: true, fundingFlip: true,
    scannerHit: false, scannerTarget: false, exitRule: true, dedupeMinutes: 30, fundingFlipCount: 3,
  },
  tokenConfigured: false, lastTestAt: null, lastTestOk: null, csrfToken: 'x'.repeat(40),
};

function render(notification: NotificationResponse): string {
  return renderToStaticMarkup(
    <LanguageContext.Provider value={{ language: 'en', theme: 'dark', t: (key) => key, setLanguage: vi.fn() }}>
      <TelegramSettingsDialog notification={notification} onClose={vi.fn()} onChanged={vi.fn()} />
    </LanguageContext.Provider>,
  );
}

describe('TelegramSettingsDialog', () => {
  it('shows the guided steps and keeps only exit rules reserved', () => {
    const html = render(base);
    expect(html).toContain('Set up Telegram notifications');
    expect(html).toContain('Bot token');
    expect(html).toContain('Your Chat ID');
    expect(html).toContain('Send a test message');
    expect(html).toContain('Scanner hits');
    expect(html).toContain('Scanner target alerts');
    expect(html).toContain('Notify when a pair last marked Wait for spread reaches its target spread.');
    expect(html).toContain('Exit rules');
    expect(html).toMatch(/<div class="telegram-toggle-row"><div><strong>Scanner hits/);
    expect(html).toMatch(/Exit rules[\s\S]*?type="checkbox" disabled=""/);
  });

  it('derives the settings status pill from configuration and the last test result', () => {
    expect(telegramStatusKey(base)).toBe('Telegram status not configured');
    const configured = { ...base, tokenConfigured: true, settings: { ...base.settings, chatId: '12345' } };
    expect(telegramStatusKey(configured)).toBe('Telegram status disabled');
    expect(telegramStatusKey({ ...configured, settings: { ...configured.settings, enabled: true }, lastTestOk: true })).toBe('Telegram status enabled test succeeded');
    expect(telegramStatusKey({ ...configured, settings: { ...configured.settings, enabled: true }, lastTestOk: false })).toBe('Telegram status enabled test failed');
  });

  it('maps backend Telegram failures to the user-facing message keys', () => {
    expect(telegramTestErrorMessageKey('telegram_chat_is_bot')).toBe('Telegram error chat is bot');
    expect(telegramTestErrorMessageKey('telegram_chat_not_started')).toBe('Telegram error chat not started');
    expect(telegramTestErrorMessageKey('telegram_chat_not_found')).toBe('Telegram error chat not found');
    expect(telegramTestErrorMessageKey('telegram_token_invalid')).toBe('Telegram error token invalid');
    expect(telegramTestErrorMessageKey('telegram_network_error')).toBe('Telegram error network');
    expect(telegramTestErrorMessageKey('unknown')).toBe('Telegram error generic');
  });
});
