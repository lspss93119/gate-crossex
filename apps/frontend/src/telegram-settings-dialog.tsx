import { useCallback, useEffect, useState } from 'react';
import type { NotificationResponse, NotificationSettings } from './api.js';
import { api, ApiError } from './api.js';
import { Modal } from './leg-guard-panel.js';
import { useLanguage } from './i18n.js';
import { telegramTestErrorMessageKey } from './telegram-settings.js';

export interface TelegramSettingsDialogProps {
  notification: NotificationResponse;
  onClose: () => void;
  onChanged: (notification: NotificationResponse) => void;
}

function chatIdValid(value: string): boolean { return /^-?\d+$/.test(value.trim()); }
function errorCode(error: unknown): string | undefined { return error instanceof ApiError ? error.code : undefined; }
function isChatError(code: string | undefined): boolean {
  return code === 'telegram_chat_is_bot' || code === 'telegram_chat_not_started'
    || code === 'telegram_chat_not_found' || code === 'telegram_chat_id_invalid';
}

type BusyAction = 'token' | 'chat' | 'test' | 'settings' | 'remove' | null;

export function TelegramSettingsDialog({ notification, onClose, onChanged }: TelegramSettingsDialogProps) {
  const { t } = useLanguage();
  const [current, setCurrent] = useState(notification);
  const [settings, setSettings] = useState<NotificationSettings>(notification.settings);
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenEditing, setTokenEditing] = useState(!notification.tokenConfigured);
  const [chatDraft, setChatDraft] = useState(notification.settings.chatId ?? '');
  const [busy, setBusy] = useState<BusyAction>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; key: string } | null>(null);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    setCurrent(notification);
    setSettings(notification.settings);
    setChatDraft(notification.settings.chatId ?? '');
    setTokenEditing(!notification.tokenConfigured);
  }, [notification]);

  const adopt = useCallback((next: NotificationResponse) => {
    setCurrent(next);
    setSettings(next.settings);
    setChatDraft(next.settings.chatId ?? '');
    onChanged(next);
  }, [onChanged]);

  const refreshAfterError = useCallback(async (error: unknown) => {
    const csrfToken = error instanceof ApiError && typeof error.details?.csrfToken === 'string'
      ? error.details.csrfToken : null;
    if (csrfToken) {
      const next = { ...current, csrfToken };
      setCurrent(next);
      onChanged(next);
      return;
    }
    try { adopt(await api.notifications()); } catch { /* keep inline error */ }
  }, [adopt, current, onChanged]);

  const saveToken = useCallback(async () => {
    if (!tokenDraft.trim()) return;
    setBusy('token');
    setTokenError(null);
    try {
      const result = await api.setTelegramToken(tokenDraft.trim(), current.csrfToken);
      setTokenDraft('');
      setTokenEditing(false);
      adopt({ ...current, tokenConfigured: result.tokenConfigured, csrfToken: result.csrfToken });
    } catch (error) {
      await refreshAfterError(error);
      const code = errorCode(error);
      setTokenError(code === 'telegram_token_keychain_required'
        ? 'Telegram token requires OS keychain; no token was stored.'
        : 'Unable to save Telegram token.');
    } finally { setBusy(null); }
  }, [adopt, current, refreshAfterError, tokenDraft]);

  const removeToken = useCallback(async () => {
    setBusy('remove');
    setTokenError(null);
    try {
      const result = await api.deleteTelegramToken(current.csrfToken);
      setRemoveConfirm(false);
      setTokenEditing(true);
      adopt({ ...current, tokenConfigured: result.tokenConfigured, csrfToken: result.csrfToken });
    } catch (error) {
      await refreshAfterError(error);
      setTokenError('Unable to remove Telegram token.');
    } finally { setBusy(null); }
  }, [adopt, current, refreshAfterError]);

  const saveChat = useCallback(async () => {
    const value = chatDraft.trim();
    if (!chatIdValid(value)) {
      setChatError('Telegram error chat id invalid');
      return;
    }
    setBusy('chat');
    setChatError(null);
    try {
      const result = await api.updateNotificationSettings({ ...current.settings, chatId: value }, current.csrfToken);
      adopt({ ...current, ...result });
    } catch (error) {
      await refreshAfterError(error);
      const code = errorCode(error);
      setChatError(isChatError(code) ? telegramTestErrorMessageKey(code) : 'Unable to save Telegram settings.');
    } finally { setBusy(null); }
  }, [adopt, chatDraft, current, refreshAfterError]);

  const saveSettingsPatch = useCallback(async (patch: Partial<NotificationSettings>) => {
    const previous = current;
    const nextSettings = { ...current.settings, ...patch };
    adopt({ ...current, settings: nextSettings });
    setBusy('settings');
    setSettingsError(null);
    try {
      const result = await api.updateNotificationSettings(nextSettings, current.csrfToken);
      adopt({ ...current, ...result });
    } catch (error) {
      adopt(previous);
      await refreshAfterError(error);
      setSettingsError(telegramTestErrorMessageKey(errorCode(error)));
    } finally { setBusy(null); }
  }, [adopt, current, refreshAfterError]);

  const sendTest = useCallback(async () => {
    setBusy('test');
    setTestResult(null);
    setChatError(null);
    try {
      const result = await api.testNotification(current.csrfToken);
      setTestResult({ ok: result.ok, key: result.ok ? 'Telegram test sent' : telegramTestErrorMessageKey(result.error) });
      adopt({ ...current, csrfToken: result.csrfToken, lastTestAt: result.lastTestAt, lastTestOk: result.lastTestOk });
      if (!result.ok && isChatError(result.error)) setChatError(telegramTestErrorMessageKey(result.error));
    } catch (error) {
      await refreshAfterError(error);
      const code = errorCode(error);
      setTestResult({ ok: false, key: telegramTestErrorMessageKey(code) });
      if (isChatError(code)) setChatError(telegramTestErrorMessageKey(code));
    } finally { setBusy(null); }
  }, [adopt, current, refreshAfterError]);

  const lastTest = current.lastTestAt
    ? t('Last test') + ': ' + new Date(current.lastTestAt).toLocaleString() + ' · ' + t(current.lastTestOk ? 'Success' : 'Failed')
    : t('No test sent yet');
  const canUseTelegram = current.tokenConfigured && Boolean(current.settings.chatId);
  const toggle = (key: 'enabled' | 'legGuard' | 'fillsStrategy' | 'fundingFlip' | 'scannerHit' | 'scannerTarget') => {
    void saveSettingsPatch({ [key]: !current.settings[key] });
  };

  return <Modal labelledBy="telegram-settings-title" onClose={onClose} wide className="telegram-settings-modal">
    <header className="telegram-dialog-header">
      <div><p className="eyebrow">{t('Telegram notifications')}</p><h2 id="telegram-settings-title">{t('Set up Telegram notifications')}</h2></div>
      <button type="button" className="telegram-dialog-close" onClick={onClose} aria-label={t('Close')}>×</button>
    </header>
    <div className="telegram-dialog-body">
      <p className="telegram-dialog-intro">{t('Follow these three steps. You can change notification types below at any time.')}</p>
      <ol className="telegram-steps">
        <li>
          <div className="telegram-step-heading"><span>1</span><div><strong>{t('Bot token')}</strong><small>{t('In Telegram: @BotFather → /mybots → choose your bot → API Token.')}</small></div></div>
          {current.tokenConfigured && !tokenEditing
            ? <div className="telegram-token-configured"><strong>{t('Configured')} ✓</strong><button type="button" onClick={() => setTokenEditing(true)} disabled={busy !== null}>{t('Replace')}</button><button type="button" onClick={() => setRemoveConfirm(true)} disabled={busy !== null}>{t('Remove')}</button></div>
            : <div className="telegram-inline-field"><input type="password" value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} placeholder={t('Paste your bot token')} autoComplete="new-password" /><button type="button" className="telegram-primary-button" onClick={() => void saveToken()} disabled={busy !== null || !tokenDraft.trim()}>{busy === 'token' ? t('Saving…') : t('Save')}</button></div>}
          {removeConfirm && <div className="telegram-confirm"><span>{t('Remove this Telegram token?')}</span><button type="button" onClick={() => void removeToken()} disabled={busy !== null}>{busy === 'remove' ? t('Removing…') : t('Remove')}</button><button type="button" onClick={() => setRemoveConfirm(false)} disabled={busy !== null}>{t('Cancel')}</button></div>}
          {tokenError && <p className="telegram-inline-error" role="alert">{t(tokenError)}</p>}
        </li>
        <li>
          <div className="telegram-step-heading"><span>2</span><div><strong>{t('Your Chat ID')}</strong><small>{t('This is your own Telegram account ID, not the bot. Message @userinfobot to get the number, and press Start on your bot first.')}</small></div></div>
          <div className="telegram-inline-field"><input inputMode="numeric" value={chatDraft} onChange={(event) => setChatDraft(event.target.value)} placeholder={t('Your numeric Chat ID')} /><button type="button" className="telegram-primary-button" onClick={() => void saveChat()} disabled={busy !== null || chatDraft.trim() === current.settings.chatId || !chatIdValid(chatDraft)}>{busy === 'chat' ? t('Saving…') : t('Save')}</button></div>
          {chatError && <p className="telegram-inline-error" role="alert">{t(chatError)}</p>}
        </li>
        <li>
          <div className="telegram-step-heading"><span>3</span><div><strong>{t('Send a test message')}</strong><small>{t('The test uses the saved token and Chat ID and does not depend on the master switch.')}</small></div></div>
          <button type="button" className="telegram-primary-button telegram-test-button" onClick={() => void sendTest()} disabled={busy !== null || !canUseTelegram}>{busy === 'test' ? t('Sending…') : t('Send test message')}</button>
          {testResult && <p className={'telegram-test-result ' + (testResult.ok ? 'success' : 'error')} role="status"><span aria-hidden="true">{testResult.ok ? '✓' : '!'}</span>{t(testResult.key)}</p>}
          <p className="telegram-last-test">{lastTest}</p>
        </li>
      </ol>
      <section className="telegram-notification-types" aria-labelledby="telegram-types-title">
        <div className="telegram-section-heading"><h3 id="telegram-types-title">{t('What should be notified')}</h3><small>{t('Switches save immediately.')}</small></div>
        <div className="telegram-toggle-row master"><div><strong>{t('Enable Telegram notifications')}</strong><small>{canUseTelegram ? t('Notifications are off by default.') : t('Save a bot token and Chat ID first.')}</small></div><label className="preference-switch"><input type="checkbox" checked={settings.enabled} disabled={busy !== null || !canUseTelegram} onChange={() => toggle('enabled')} aria-label={t('Enable Telegram notifications')} /><i /></label></div>
        {([
          ['legGuard', 'Leg-guard alerts', 'Single-leg, auto-flatten, recovery and ADL alerts.'],
          ['fillsStrategy', 'Fills and strategy alerts', 'Finished, failed, paused strategies and manual fills.'],
          ['fundingFlip', 'Funding flip alerts', 'A negative net funding flip after consecutive settlements.'],
          ['scannerHit', 'Scanner hits', 'Scanner opportunities that pass all checks.'],
          ['scannerTarget', 'Scanner target alerts', 'Notify when a pair last marked Wait for spread reaches its target spread.'],
          ['exitRule', 'Exit rules', 'Reserved for a later stage.', true],
        ] as const).map(([key, label, description, reserved = false]) => <div className={'telegram-toggle-row' + (reserved ? ' reserved' : '')} key={key}><div><strong>{t(label)}</strong><small>{reserved ? t('Available in a later stage') : t(description)}</small></div><label className="preference-switch"><input type="checkbox" checked={reserved ? false : settings[key]} disabled={reserved || busy !== null || !canUseTelegram} onChange={() => { if (!reserved) toggle(key as 'legGuard' | 'fillsStrategy' | 'fundingFlip' | 'scannerHit' | 'scannerTarget'); }} aria-label={t(label)} /><i /></label></div>)}
        {settingsError && <p className="telegram-inline-error" role="alert">{t(settingsError)}</p>}
      </section>
      <section className="telegram-advanced">
        <button type="button" className="telegram-advanced-toggle" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((open) => !open)}><strong>{t('Advanced')}</strong><span>{advancedOpen ? '⌃' : '⌄'}</span></button>
        {advancedOpen && <div className="telegram-advanced-body"><label><strong>{t('Dedupe minutes')}</strong><small>{t('The same event will not repeat during this window.')}</small><input type="number" min="0" max="1440" value={settings.dedupeMinutes} onChange={(event) => setSettings({ ...settings, dedupeMinutes: Number(event.target.value) })} onBlur={() => { if (Number.isInteger(settings.dedupeMinutes) && settings.dedupeMinutes >= 0 && settings.dedupeMinutes <= 1440) void saveSettingsPatch({ dedupeMinutes: settings.dedupeMinutes }); else setSettingsError('Dedupe minutes must be between 0 and 1440.'); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></label><label><strong>{t('Funding flip count N')}</strong><small>{t('Notify after this many consecutive settlement periods are negative.')}</small><input type="number" min="1" max="1000" value={settings.fundingFlipCount} onChange={(event) => setSettings({ ...settings, fundingFlipCount: Number(event.target.value) })} onBlur={() => { if (Number.isInteger(settings.fundingFlipCount) && settings.fundingFlipCount >= 1 && settings.fundingFlipCount <= 1000) void saveSettingsPatch({ fundingFlipCount: settings.fundingFlipCount }); else setSettingsError('Funding flip count must be between 1 and 1000.'); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></label></div>}
      </section>
    </div>
  </Modal>;
}
