import { describe, expect, it } from 'vitest';
import type { HedgeGroup } from '@gate-crossex/shared-types';
import {
  buildFundingFlipMessage, buildLegGuardSingleMessage, buildScannerNewOpenMessage, buildScannerTargetMessage,
  translateLegGuardReason, TELEGRAM_TEST_MESSAGE,
} from './notification-messages.js';

const group = {
  id: 'HG-1', asset: 'DASH', leftSymbol: 'BINANCE_FUTURE_DASH_USDT', rightSymbol: 'KRAKEN_FUTURE_DASH_USDT',
  leftDirection: 'LONG', rightDirection: 'SHORT', leftTargetQuantity: '50', rightTargetQuantity: '50',
  createdAt: '2026-01-01T00:00:00.000Z', source: 'manual', sourceStrategyId: null, status: 'single_leg', autoFlattenEnabled: true,
} as HedgeGroup;

describe('Telegram message text', () => {
  it('reads like a sentence with venues, short leg first, and no raw symbols or ids', () => {
    const text = buildLegGuardSingleMessage({ group, asset: 'DASH', leftQuantity: '50.000000', rightQuantity: '0', reason: 'CrossEx order attribute LIQ', autoFlattenEnabled: true });
    expect(text).toBe('單腿風險：DASH：Kraken 空 0 / Binance 多 50；原因為持倉被強平；自動補平已開啟。建議立即確認兩邊持倉並處理風險。');
    expect(text).not.toMatch(/_FUTURE_|HG-/);
  });

  it('maps every leg-guard reason to Chinese', () => {
    expect(translateLegGuardReason('Single leg not confirmed: exchange snapshot unavailable')).toBe('一腿讀不到，且無法向交易所確認');
    expect(translateLegGuardReason('Single leg position missing')).toBe('一側持倉消失');
    expect(translateLegGuardReason('External reduction fill not created by this terminal')).toBe('有一腿被非本終端的訂單減倉');
    expect(translateLegGuardReason('direction_mismatch')).toBe('兩腿方向不一致');
  });

  it('shows funding as a percentage per hour and uses Traditional Chinese', () => {
    expect(buildFundingFlipMessage({ asset: 'eth', netPerHour: '-0.0000125', count: 3 })).toContain('-0.0013%');
    expect(TELEGRAM_TEST_MESSAGE).toContain('連線正常');
  });

  it('formats scanner verdicts, target spreads, income, and capped duration in Traditional Chinese', () => {
    const target = buildScannerTargetMessage({ asset: 'btc', shortVenue: 'BINANCE', longVenue: 'OKX', currentSpread: 0.0123456, targetSpread: 0.0234567, verdict: '等价差' });
    expect(target).toContain('價差目標 ≥ 2.346%');
    expect(target).toContain('目前判定 等價差；目前狀態請先確認條件');
    const open = buildScannerNewOpenMessage({
      asset: 'btc', shortVenue: 'BINANCE', longVenue: 'OKX', realized24h: 0.001, realized7d: 0.007,
      estimatedNet7d: 0.003, positiveHours: 3 * 24 + 4, positiveHoursCapped: false,
    });
    expect(open).toContain('24H 實收 0.10%');
    expect(open).toContain('7D 0.70%');
    expect(open).toContain('3 天 4 小時');
    expect(buildScannerNewOpenMessage({ ...openInput(), positiveHours: 32 * 24, positiveHoursCapped: true })).toContain('32 天以上');
  });
});

function openInput() {
  return {
    asset: 'btc', shortVenue: 'BINANCE', longVenue: 'OKX', realized24h: 0, realized7d: 0,
    estimatedNet7d: 0, positiveHours: null, positiveHoursCapped: false,
  };
}
