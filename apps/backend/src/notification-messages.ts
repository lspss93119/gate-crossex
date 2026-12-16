import { Decimal } from 'decimal.js';
import type { HedgeGroup } from '@gate-crossex/shared-types';

export interface LegGuardMessageInput {
  group?: HedgeGroup | null;
  asset: string;
  leftQuantity: string;
  rightQuantity: string;
  reason?: string | null;
  autoFlattenEnabled?: boolean;
}

function venueDisplayName(symbol: string): string {
  const venue = symbol.split('_', 1)[0] ?? '';
  const names: Record<string, string> = {
    GATE: 'Gate', BINANCE: 'Binance', OKX: 'OKX', BYBIT: 'Bybit', KRAKEN: 'Kraken',
    HYPERLIQUID: 'Hyperliquid', DERIBIT: 'Deribit', LIGHTER: 'Lighter',
  };
  return names[venue] ?? '交易所';
}

function quantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '未知';
  try {
    const decimal = new Decimal(value);
    if (!decimal.isFinite()) return '未知';
    return decimal.toDecimalPlaces(8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '') || '0';
  } catch {
    return '未知';
  }
}

function assetDisplayName(asset: string): string {
  return asset.trim().toUpperCase() || '未知資產';
}

function directionDisplayName(direction: 'LONG' | 'SHORT'): string {
  return direction === 'SHORT' ? '空' : '多';
}

function legLabel(symbol: string, direction: 'LONG' | 'SHORT', amount: string): string {
  return `${venueDisplayName(symbol)} ${directionDisplayName(direction)} ${quantity(amount)}`;
}

export function hedgeLegSummary(group: HedgeGroup | null | undefined, asset: string, leftQuantity: string, rightQuantity: string): string {
  if (!group) return `${assetDisplayName(asset)}：兩腿數量 ${quantity(leftQuantity)} / ${quantity(rightQuantity)}`;
  const legs = [
    { symbol: group.leftSymbol, direction: group.leftDirection, amount: leftQuantity },
    { symbol: group.rightSymbol, direction: group.rightDirection, amount: rightQuantity },
  ].sort((a, b) => (a.direction === b.direction ? 0 : a.direction === 'SHORT' ? -1 : 1));
  return `${assetDisplayName(asset)}：${legLabel(legs[0].symbol, legs[0].direction, legs[0].amount)} / ${legLabel(legs[1].symbol, legs[1].direction, legs[1].amount)}`;
}

export function translateLegGuardReason(reason: string | null | undefined): string {
  const value = reason ?? '';
  if (/ADL\s*rank\s*(\d+)/i.test(value)) return `ADL 排名 ${value.match(/ADL\s*rank\s*(\d+)/i)?.[1] ?? '未知'}`;
  if (/LIQ|liquidat/i.test(value)) return '持倉被強平';
  if (/ADL/i.test(value)) return '觸發 ADL 自動減倉';
  if (/REDUCE|External reduction/i.test(value)) return '有一腿被非本終端的訂單減倉';
  if (/not confirmed|unavailable|unconfirmed|snapshot/i.test(value)) return '一腿讀不到，且無法向交易所確認';
  if (/missing|single leg|leg not/i.test(value)) return '一側持倉消失';
  if (/imbalance|unbalanced|difference/i.test(value)) return '兩腿數量不平衡';
  if (/direction|side mismatch/i.test(value)) return '兩腿方向不一致';
  return value ? '持倉狀態異常' : '持倉狀態異常';
}

export function isTransientLegGuardReason(reason: string | null | undefined): boolean {
  return /awaiting exchange confirmation|grace|等待交易所確認/i.test(reason ?? '');
}

export function buildLegGuardSingleMessage(input: LegGuardMessageInput): string {
  const summary = hedgeLegSummary(input.group, input.asset, input.leftQuantity, input.rightQuantity);
  const flatten = input.autoFlattenEnabled ? '自動補平已開啟' : '自動補平未開啟';
  return `單腿風險：${summary}；原因為${translateLegGuardReason(input.reason)}；${flatten}。建議立即確認兩邊持倉並處理風險。`;
}

export function buildLegGuardRecoveryMessage(input: LegGuardMessageInput & { autoFlattenPlaced: boolean }): string {
  const summary = hedgeLegSummary(input.group, input.asset, input.leftQuantity, input.rightQuantity);
  const flatten = input.autoFlattenPlaced ? '本次自動補平已送出修復訂單' : '本次未送出自動補平訂單';
  return `單腿風險已恢復：${summary}；${flatten}。建議確認兩腿數量與策略狀態。`;
}

export function buildAdlWarningMessage(input: LegGuardMessageInput): string {
  const summary = hedgeLegSummary(input.group, input.asset, input.leftQuantity, input.rightQuantity);
  return `ADL 風險升高：${summary}；${translateLegGuardReason(input.reason)}。建議降低倉位並檢查交易所 ADL 狀態。`;
}

export function buildLegGuardFlattenMessage(input: LegGuardMessageInput, outcome: 'failed' | 'gave_up'): string {
  const summary = hedgeLegSummary(input.group, input.asset, input.leftQuantity, input.rightQuantity);
  const conclusion = outcome === 'failed' ? '自動補平失敗' : '自動補平已放棄';
  const action = outcome === 'failed' ? '立即人工檢查兩腿持倉' : '立即人工處理剩餘單腿風險';
  return `${conclusion}：${summary}。建議${action}。`;
}

export function strategyDisplayName(kind: string, asset: string): string {
  const names: Record<string, string> = {
    position: '配對持倉策略', auto: '自動價差策略', premium: '溢價策略',
  };
  return `${names[kind] ?? '交易策略'}（${assetDisplayName(asset)}）`;
}

export function buildStrategyMessage(input: {
  kind: string;
  asset: string;
  status: string;
  progress: string | number;
  filledQuantity: string;
}): string {
  const conclusion = input.status === 'COMPLETED' ? '已完成' : input.status === 'FAILED' ? '已失敗' : '已暫停';
  const action = input.status === 'COMPLETED' ? '確認兩腿持倉與風險' : '檢查策略日誌與目前持倉';
  return `策略${conclusion}：${strategyDisplayName(input.kind, input.asset)}；進度 ${quantity(input.progress)}%，已成交數量 ${quantity(input.filledQuantity)}。建議${action}。`;
}

export function buildManualFillMessage(input: {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  price: string | null;
}): string {
  const parts = input.symbol.split('_');
  const asset = parts[2] ?? '未知資產';
  const venue = venueDisplayName(input.symbol);
  const side = input.side === 'BUY' ? '買入' : '賣出';
  return `手動訂單已成交：${assetDisplayName(asset)}：${venue} ${side} ${quantityValue(input.quantity)}，成交均價 ${quantityValue(input.price)}。建議確認目前持倉與風險。`;
}

function quantityValue(value: string | number | null | undefined): string {
  return quantity(value);
}

export function buildFundingFlipMessage(input: { asset: string; netPerHour: string; count: number }): string {
  const percentPerHour = (() => {
    try { return `${new Decimal(input.netPerHour).mul(100).toDecimalPlaces(4).toString()}%`; } catch { return '未知'; }
  })();
  return `資金費率轉為支付：${assetDisplayName(input.asset)} 對沖組每小時淨資金費率 ${percentPerHour}，連續 ${input.count} 次結算為負。建議檢查兩邊費率並評估是否繼續持有。`;
}

function percentValue(value: number, decimals = 2): string { return `${(value * 100).toFixed(decimals)}%`; }

function verdictDisplay(verdict: string): string {
  return ({ '可開': '可開', '可开': '可開', '等價差': '等價差', '等价差': '等價差', '觀察': '觀察', '观察': '觀察', '不列': '不列' } as Record<string, string>)[verdict] ?? verdict;
}

function positiveDuration(hours: number | null, capped: boolean): string {
  if (hours === null || !Number.isFinite(hours)) return '未知';
  const wholeHours = Math.max(0, Math.floor(hours));
  const days = Math.floor(wholeHours / 24);
  const rest = wholeHours % 24;
  if (capped && days > 0) return `${days} 天以上`;
  return [days > 0 ? `${days} 天` : '', rest > 0 || days === 0 ? `${rest} 小時` : ''].filter(Boolean).join(' ') + (capped ? '以上' : '');
}

export function buildScannerTargetMessage(input: {
  asset: string;
  shortVenue: string;
  longVenue: string;
  currentSpread: number;
  targetSpread: number;
  verdict: string;
}): string {
  const verdict = verdictDisplay(input.verdict);
  const hint = verdict === '可開' ? '' : '；目前狀態請先確認條件';
  return `掃描器到價：${assetDisplayName(input.asset)} — ${venueDisplayName(input.shortVenue)} 空 / ${venueDisplayName(input.longVenue)} 多，現價差 ${percentValue(input.currentSpread, 3)}，價差目標 ≥ ${percentValue(input.targetSpread, 3)}，目前判定 ${verdict}${hint}。`;
}

export function buildScannerNewOpenMessage(input: {
  asset: string;
  shortVenue: string;
  longVenue: string;
  realized24h: number;
  realized7d: number;
  estimatedNet7d: number;
  positiveHours: number | null;
  positiveHoursCapped: boolean;
}): string {
  const duration = positiveDuration(input.positiveHours, input.positiveHoursCapped);
  return `掃描器新機會：${assetDisplayName(input.asset)} 可開 — ${venueDisplayName(input.shortVenue)} 空 / ${venueDisplayName(input.longVenue)} 多，24H 實收 ${percentValue(input.realized24h)}，7D ${percentValue(input.realized7d)}，預估 7 天淨收益 ${percentValue(input.estimatedNet7d)}，費率差已連續為正 ${duration}。建議到策略頁確認後再開倉。`;
}

export const TELEGRAM_TEST_MESSAGE = 'Gate CrossEx Telegram 通知測試：連線正常。';
