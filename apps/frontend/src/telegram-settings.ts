import type { NotificationResponse } from './api.js';

export function telegramStatusKey(notification: NotificationResponse): string {
  if (!notification.tokenConfigured || !notification.settings.chatId) return 'Telegram status not configured';
  if (!notification.settings.enabled) return 'Telegram status disabled';
  if (notification.lastTestOk === true) return 'Telegram status enabled test succeeded';
  if (notification.lastTestOk === false) return 'Telegram status enabled test failed';
  return 'Telegram status enabled';
}

export function telegramTestErrorMessageKey(code: string | undefined): string {
  switch (code) {
    case 'telegram_chat_is_bot': return 'Telegram error chat is bot';
    case 'telegram_chat_not_started': return 'Telegram error chat not started';
    case 'telegram_chat_not_found': return 'Telegram error chat not found';
    case 'telegram_token_invalid': return 'Telegram error token invalid';
    case 'telegram_network_error': return 'Telegram error network';
    case 'notification_rate_limit_exceeded': return 'Telegram error rate limit';
    case 'telegram_chat_id_invalid': return 'Telegram error chat id invalid';
    default: return 'Telegram error generic';
  }
}
