import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ScannerResponse, ScannerResult, ScannerSettings } from './api.js';
import { api, apiErrorMessage, ApiError } from './api.js';
import { Modal } from './leg-guard-panel.js';
import { useLanguage } from './i18n.js';
import type { PairedPositionPrefill } from './route-shared.js';
import type { ExchangeLogoId } from './exchange-logos.js';

const DEFAULT_SETTINGS: ScannerSettings = {
  minOpenInterestUsd: 1_000_000, sustainDelta7d24h: 0.002, sustainNetPer8h: 0.0001, sustainHours: 24,
  requiredDataDays: 30, entry24h: 0.001, max24h: 0.01, max7d: 0.02, minPositiveRatio7d: 0.7,
  maxPriceRange7d: 1, continuationFactor: 0.62, roundTripCost: 0.002, feeRoundTrip: 0.0014, positionSizeUsd: 10_000,
  onePairPerAsset: true, minEstimatedNet: 0.002, refreshHours: 4, showExcluded: false,
};

const CHECK_KEYS = ['every24hPositive', 'sustained', 'spreadAtMean', 'notExtreme', 'mostlyPositive'] as const;
const CHECK_MARKS = ['①', '②', '③', '④', '⑤'];
const SECTION_VERDICTS = ['可开', '等价差', '观察', '不列'] as const;
type SectionVerdict = (typeof SECTION_VERDICTS)[number];

function percent(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

function plainPercent(value: number | null, digits = 3): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

function valueClass(value: number): string {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : '';
}

function netClass(row: ScannerResult): string {
  if (row.estimatedNet7d < 0) return 'negative';
  return row.verdict === '可开' || row.verdict === '等价差' ? 'positive' : '';
}

function usd(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (absolute >= 1_000) return `$${(value / 1_000).toFixed(0)}K`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function venueName(value: string): string {
  const names: Record<string, string> = {
    GATE: 'Gate', BINANCE: 'Binance', OKX: 'OKX', BYBIT: 'Bybit',
    KRAKEN: 'Kraken', DERIBIT: 'Deribit', HYPERLIQUID: 'Hyperliquid', LIGHTER: 'Lighter',
  };
  return names[value] ?? value;
}

function safeVenue(value: string): ExchangeLogoId {
  return value.toLowerCase() as ExchangeLogoId;
}

function checkTitle(key: keyof ScannerResult['checks'], t: (value: string) => string): string {
  return t(`scanner_check_${key}`);
}

export type ScannerSortKey = 'asset' | 'estimatedNet7d' | 'currentSpread' | 'positiveHours' | 'score';
export type ScannerSortDirection = 'asc' | 'desc';

function compareNullable(left: number | string | null | undefined, right: number | string | null | undefined, direction: ScannerSortDirection): number {
  const leftMissing = left === null || left === undefined;
  const rightMissing = right === null || right === undefined;
  if (leftMissing || rightMissing) {
    if (leftMissing && rightMissing) return 0;
    return leftMissing ? 1 : -1;
  }
  const comparison = typeof left === 'string' && typeof right === 'string'
    ? left.localeCompare(right)
    : Number(left) - Number(right);
  return comparison * (direction === 'asc' ? 1 : -1);
}

export function sortScannerResults(rows: readonly ScannerResult[], key: ScannerSortKey = 'score', direction: ScannerSortDirection = 'desc'): ScannerResult[] {
  return [...rows].sort((left, right) => {
    const leftValue = key === 'asset' ? left.asset : left[key];
    const rightValue = key === 'asset' ? right.asset : right[key];
    const comparison = compareNullable(leftValue, rightValue, direction);
    if (comparison !== 0) return comparison;
    if (left.score !== right.score) return right.score - left.score;
    return right.estimatedNet7d - left.estimatedNet7d;
  });
}

export function formatPositiveHours(value: number | null, capped: boolean, t: (key: string) => string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const totalHours = Math.max(0, Math.floor(value));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${t('days')}`);
  if (hours > 0 || parts.length === 0) parts.push(`${hours} ${t('hours')}`);
  return `${parts.join(' ')}${capped ? '+' : ''}`;
}

export function estimatedNetUsd(value: number, positionSizeUsd: number): string {
  const amount = value * positionSizeUsd;
  if (!Number.isFinite(amount)) return '—';
  const absolute = Math.abs(amount);
  const rounded = absolute >= 1_000_000 ? `${(absolute / 1_000_000).toFixed(1)}M` : Math.round(absolute).toLocaleString('en-US');
  return `${amount > 0 ? '+' : amount < 0 ? '-' : ''}$${rounded}`;
}

export function scoreBacktest(score: number): { winRate: number; median: number } {
  const values: Record<number, { winRate: number; median: number }> = {
    5: { winRate: 85, median: 0.0034 }, 4: { winRate: 74, median: 0.0022 }, 3: { winRate: 66, median: 0.0015 },
    2: { winRate: 56, median: 0.0006 }, 1: { winRate: 42, median: -0.0009 }, 0: { winRate: 42, median: -0.0009 },
  };
  return values[Math.max(0, Math.min(5, Math.round(score)))] ?? values[0]!;
}

export function scannerReasonText(row: ScannerResult, t: (key: string) => string): string | null {
  const reason = row.reason;
  if (!reason) return null;
  switch (reason.code) {
    case 'excluded': return row.excludedReason ? t(row.excludedReason) : null;
    case 'spread_below_mean': return `${t('scanner_reason_spread_below_mean')}${plainPercent(reason.value)}`;
    case 'cooling': return reason.value !== null && reason.value <= 0 ? t('scanner_reason_cooling_zero') : `${t('scanner_reason_cooling_prefix')}${Math.round((reason.value ?? 0) * 100)}%`;
    case 'new_listing': return `${t('scanner_reason_new_listing_prefix')}${Math.round(reason.value ?? 0)}${t('scanner_reason_new_listing_suffix')}`;
    case 'cost_too_high': return `${t('scanner_reason_cost_too_high_prefix')}${plainPercent(reason.value, 2)}${t('scanner_reason_cost_too_high_suffix')}`;
    case 'estimate_too_low': return t('scanner_reason_estimate_too_low');
    case 'entry_gate': return `${t('scanner_reason_entry_gate_prefix')}${plainPercent(reason.value, 2)}${t('scanner_reason_entry_gate_suffix')}`;
    case 'failed_checks': {
      const phrases = reason.failedChecks.map((check) => t(`scanner_reason_failed_check_${check}`));
      const shown = phrases.slice(0, 2).join(t('scanner_reason_joiner'));
      const remaining = Math.max(0, phrases.length - 2);
      return `${shown}${remaining > 0 ? `${t('scanner_reason_more_prefix')}${remaining}${t('scanner_reason_more_suffix')}` : ''}`;
    }
    default: return null;
  }
}

export function intervalLabel(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : `${value}h`;
}

export function groupScannerRows(rows: readonly ScannerResult[], onePairPerAsset: boolean, expandedAssets: ReadonlySet<string>, sortKey: ScannerSortKey = 'score', sortDirection: ScannerSortDirection = 'desc'): Array<{ row: ScannerResult; hidden: boolean; hiddenRows: ScannerResult[] }> {
  if (!onePairPerAsset) return sortScannerResults(rows, sortKey, sortDirection).map((row) => ({ row, hidden: false, hiddenRows: [] }));
  const groups = new Map<string, ScannerResult[]>();
  for (const row of sortScannerResults(rows, 'score', 'desc')) {
    const group = groups.get(row.asset);
    if (group) group.push(row); else groups.set(row.asset, [row]);
  }
  const representatives = [...groups.values()].map((group) => group[0]!).filter(Boolean);
  return sortScannerResults(representatives, sortKey, sortDirection).flatMap((row) => {
    const hiddenRows = (groups.get(row.asset) ?? []).slice(1);
    return [{ row, hidden: false, hiddenRows }, ...(expandedAssets.has(row.asset) ? hiddenRows.map((hiddenRow) => ({ row: hiddenRow, hidden: true, hiddenRows: [] })) : [])];
  });
}

export function scannerSectionCounts(rows: readonly ScannerResult[]): Record<SectionVerdict, number> {
  return { 可开: rows.filter((row) => row.verdict === '可开').length, 等价差: rows.filter((row) => row.verdict === '等价差').length, 观察: rows.filter((row) => row.verdict === '观察').length, 不列: rows.filter((row) => row.verdict === '不列').length };
}

export function scoreCheckLabel(row: ScannerResult, key: keyof ScannerResult['checks'], t: (key: string) => string): string {
  return `${checkTitle(key, t)}：${row.checks[key] ? t('scanner_check_pass') : t('scanner_check_fail')}`;
}

export function scannerDataStatus(freshness: ScannerResponse['dataFreshness'], refreshStatus: ScannerResponse['refreshProgress']['status'], t: (key: string) => string, now = Date.now()): string {
  const paused = freshness.filter((row) => row.pausedUntil && Date.parse(row.pausedUntil) > now && row.pausedSymbols > 0);
  if (paused.length > 0) {
    return paused.map((row) => {
      const minutes = Math.max(1, Math.ceil((Date.parse(row.pausedUntil!) - now) / 60_000));
      return `${venueName(row.venue)} ${t('scanner_temporarily_limited')}，${t('scanner_retry_about')}${minutes}${t('minutes')}${t('scanner_affected_prefix')}${row.pausedSymbols}${t('scanner_affected_suffix')}`;
    }).join(' · ');
  }
  const stale = freshness.reduce((total, row) => total + row.staleSymbols, 0);
  if (stale === 0) return t('scanner_data_latest');
  if (refreshStatus === 'running') return `${stale} ${t('scanner_contracts_waiting')}`;
  return `${stale} ${t('scanner_contracts_waiting_background')}`;
}

export function validateScannerSettings(settings: ScannerSettings): string | null {
  const numeric = [settings.minOpenInterestUsd, settings.sustainDelta7d24h, settings.sustainNetPer8h, settings.sustainHours, settings.requiredDataDays, settings.entry24h, settings.max24h, settings.max7d, settings.minPositiveRatio7d, settings.maxPriceRange7d, settings.continuationFactor, settings.roundTripCost, settings.feeRoundTrip, settings.positionSizeUsd, settings.minEstimatedNet, settings.refreshHours];
  if (numeric.some((value) => !Number.isFinite(value))) return 'scanner_settings_invalid';
  if (settings.sustainHours < 8 || settings.requiredDataDays < 30 || settings.refreshHours < 1 || settings.positionSizeUsd < 1 || typeof settings.onePairPerAsset !== 'boolean') return 'scanner_settings_invalid';
  return null;
}

interface SettingFieldProps { label: string; description: string; value: number; unit?: string; step?: string; min?: string; max?: string; onChange: (value: string) => void; }

function SettingField({ label, description, value, unit, step = '0.01', min, max, onChange }: SettingFieldProps) {
  return <label className="scanner-setting-field"><strong>{label}</strong><small>{description}</small><span><input type="number" step={step} min={min} max={max} value={value} onChange={(event) => onChange(event.target.value)} />{unit && <em>{unit}</em>}</span></label>;
}

function SettingsDialog({ settings, onClose, onSave }: { settings: ScannerSettings; onClose: () => void; onSave: (settings: ScannerSettings) => Promise<void> }) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setPercent = (key: keyof ScannerSettings, value: string) => setDraft((current) => ({ ...current, [key]: Number(value) / 100 }));
  const setNumber = (key: keyof ScannerSettings, value: string) => setDraft((current) => ({ ...current, [key]: Number(value) }));
  const save = async () => {
    const validationError = validateScannerSettings(draft);
    if (validationError) { setError(validationError); return; }
    setSaving(true); setError(null);
    try { await onSave(draft); } catch (cause) { setError(cause instanceof ApiError ? apiErrorMessage(cause) : 'scanner_settings_save_failed'); } finally { setSaving(false); }
  };
  const percentField = (key: keyof ScannerSettings, label: string, description: string, step = '0.01') => <SettingField label={t(label)} description={t(description)} value={Number((Number(draft[key]) * 100).toFixed(6))} unit="%" step={step} min="0" onChange={(value) => setPercent(key, value)} />;
  return <Modal labelledBy="scanner-settings-title" wide onClose={onClose} className="scanner-settings-modal">
    <header className="telegram-dialog-header"><div><p className="eyebrow">{t('Opportunity scanner')}</p><h2 id="scanner-settings-title">{t('Scanner settings')}</h2></div><button type="button" className="telegram-dialog-close" onClick={onClose} aria-label={t('Close')}>×</button></header>
    <div className="scanner-settings-body">
      <section><h3>{t('scanner_group_entry')}</h3><div className="scanner-settings-grid">
        <SettingField label={t('Minimum open interest (USD)')} description={t('scanner_desc_min_oi')} value={draft.minOpenInterestUsd} step="1000" min="0" onChange={(value) => setNumber('minOpenInterestUsd', value)} />
        {percentField('entry24h', 'Entry gate 24h', 'scanner_desc_entry')}
        <SettingField label={t('Required history')} description={t('scanner_desc_history')} value={draft.requiredDataDays} unit={t('days')} step="1" min="30" onChange={(value) => setNumber('requiredDataDays', value)} />
      </div></section>
      <section><h3>{t('scanner_group_checks')}</h3><div className="scanner-settings-grid">
        {percentField('sustainDelta7d24h', '7d minus 24h sustain threshold', 'scanner_desc_sustain_delta')}
        {percentField('sustainNetPer8h', 'Sustained net per 8h', 'scanner_desc_sustain_rate', '0.001')}
        <SettingField label={t('Sustain duration')} description={t('scanner_desc_sustain_duration')} value={draft.sustainHours} unit={t('hours')} step="8" min="8" onChange={(value) => setNumber('sustainHours', value)} />
        {percentField('max24h', 'Maximum realized 24h', 'scanner_desc_max_24h', '0.1')}
        {percentField('max7d', 'Maximum realized 7d', 'scanner_desc_max_7d', '0.1')}
        {percentField('minPositiveRatio7d', 'Positive bucket ratio', 'scanner_desc_positive_ratio', '1')}
        {percentField('maxPriceRange7d', 'Maximum 7d price range', 'scanner_desc_price_range', '1')}
      </div></section>
      <section><h3>{t('scanner_group_estimate')}</h3><div className="scanner-settings-grid">
        {percentField('continuationFactor', 'Continuation factor', 'scanner_desc_continuation', '1')}
        {percentField('feeRoundTrip', 'scanner_fee_roundtrip', 'scanner_desc_fee_roundtrip')}
        {percentField('roundTripCost', 'scanner_fixed_roundtrip_cost', 'scanner_desc_roundtrip')}
        <SettingField label={t('scanner_position_size')} description={t('scanner_desc_position_size')} value={draft.positionSizeUsd} unit="USD" step="1" min="1" onChange={(value) => setNumber('positionSizeUsd', value)} />
        {percentField('minEstimatedNet', 'Minimum estimated 7d net', 'scanner_desc_min_estimated')}
      </div></section>
      <section><h3>{t('scanner_group_other')}</h3><div className="scanner-settings-grid">
        <SettingField label={t('Scan interval')} description={t('scanner_desc_scan_interval')} value={draft.refreshHours} unit={t('hours')} step="1" min="1" onChange={(value) => setNumber('refreshHours', value)} />
        <label className="scanner-settings-checkbox"><strong>{t('Show excluded pairs')}</strong><small>{t('scanner_desc_show_excluded')}</small><input type="checkbox" checked={draft.showExcluded} onChange={(event) => setDraft({ ...draft, showExcluded: event.target.checked })} /></label>
        <label className="scanner-settings-checkbox"><strong>{t('scanner_one_pair_per_asset')}</strong><small>{t('scanner_desc_one_pair_per_asset')}</small><input type="checkbox" checked={draft.onePairPerAsset} onChange={(event) => setDraft({ ...draft, onePairPerAsset: event.target.checked })} /></label>
      </div></section>
    </div>
    {error && <p className="telegram-inline-error" role="alert">{t(error)}</p>}
    <footer className="scanner-settings-actions"><button type="button" onClick={() => setDraft(DEFAULT_SETTINGS)}>{t('Restore defaults')}</button><button type="button" className="telegram-primary-button" disabled={saving} onClick={() => void save()}>{saving ? t('Saving…') : t('Save')}</button></footer>
  </Modal>;
}

function LegLines({ row, t }: { row: ScannerResult; t: (key: string) => string }) {
  const line = (side: string, venue: string, rate: number | null, interval: number | null, oi: number) => <span className="scanner-leg-line"><b>{side}</b> {venueName(venue)} {percent(rate, 3)}/8h · {intervalLabel(interval)} · OI {usd(oi)}</span>;
  return <div className="scanner-leg-lines">{line(t('short'), row.shortVenue, row.shortFundingRate8h, row.shortFundingIntervalHours, row.shortOpenInterestUsd)}{line(t('long'), row.longVenue, row.longFundingRate8h, row.longFundingIntervalHours, row.longOpenInterestUsd)}</div>;
}

function intervalsDiffer(row: ScannerResult): boolean {
  return row.shortFundingIntervalHours !== null && row.longFundingIntervalHours !== null && row.shortFundingIntervalHours !== row.longFundingIntervalHours;
}

function ScannerDetails({ row, fixedRoundTripCost, t }: { row: ScannerResult; fixedRoundTripCost: number; t: (key: string) => string }) {
  const target = row.targetSpread ?? row.meanSpread7d;
  return <div className="scanner-details-grid">
    <div><strong>{t('scanner_detail_short')}</strong><span>{venueName(row.shortVenue)} · {t('short')} · {percent(row.shortFundingRate8h, 3)}/8h · {intervalLabel(row.shortFundingIntervalHours)} · OI {usd(row.shortOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_long')}</strong><span>{venueName(row.longVenue)} · {t('long')} · {percent(row.longFundingRate8h, 3)}/8h · {intervalLabel(row.longFundingIntervalHours)} · OI {usd(row.longOpenInterestUsd)}</span></div>
    <div><strong>{t('scanner_detail_income')}</strong><span><b className={valueClass(row.realized24h)}>{t('24H')} {percent(row.realized24h, 3)}</b> / <b className={valueClass(row.realized7d)}>{t('7D')} {percent(row.realized7d, 3)}</b></span></div>
    <div><strong>{t('scanner_detail_duration')}</strong><span>{formatPositiveHours(row.positiveHours, row.positiveHoursCapped, t)}</span></div>
    <div><strong>{t('Spread')}</strong><span><b className={valueClass(row.currentSpread)}>{percent(row.currentSpread, 3)}</b> · {t('scanner_spread_mean')} {percent(row.meanSpread7d, 3)} · {t('scanner_detail_target_spread')} {percent(target, 3)} {!row.priceIsLive && <small className="scanner-non-live-tag">{t('scanner_price_not_live')}</small>}</span></div>
    <div><strong>{t('scanner_detail_cost')}</strong><span>{plainPercent(row.roundTripCost ?? fixedRoundTripCost)} · {row.costIsLive ? t('scanner_cost_live') : t('scanner_cost_fixed')}</span></div>
    <div className="scanner-detail-checks"><strong>{t('scanner_checks')}</strong><div>{CHECK_KEYS.map((key) => <span key={key} className={row.checks[key] ? 'scanner-check-pass' : 'scanner-check-fail'}>{scoreCheckLabel(row, key, t)}</span>)}</div></div>
  </div>;
}

function GroupButton({ hiddenRows, expanded, onToggle, t }: { hiddenRows: ScannerResult[]; expanded: boolean; onToggle: () => void; t: (key: string) => string }) {
  if (hiddenRows.length === 0) return null;
  return <button type="button" className="scanner-other-pairs" aria-expanded={expanded} onClick={(event) => { event.stopPropagation(); onToggle(); }}>{t('scanner_other_pairs')} {hiddenRows.length} {t('scanner_pair_unit')}</button>;
}

function MetricTile({ label, children, sub }: { label: string; children: ReactNode; sub: ReactNode }) {
  return <div className="scanner-metric-tile"><span>{label}</span><strong>{children}</strong><small>{sub}</small></div>;
}

function OpenableCard({ row, onOpenStrategy, fixedRoundTripCost, positionSizeUsd, t }: { row: ScannerResult; onOpenStrategy: (row: ScannerResult) => void; fixedRoundTripCost: number; positionSizeUsd: number; t: (key: string) => string }) {
  const backtest = scoreBacktest(row.score);
  return <article className="scanner-open-card">
    <header className="scanner-open-card-header">
      <div className="scanner-open-identity">
        <div className="scanner-asset-heading"><strong>{row.asset}</strong>{intervalsDiffer(row) && <small className="scanner-interval-tag">{intervalLabel(row.shortFundingIntervalHours)}/{intervalLabel(row.longFundingIntervalHours)}</small>}</div>
        <LegLines row={row} t={t} />
      </div>
      <div className={`scanner-open-estimate ${netClass(row)}`}><span>{t('Est. 7d net')}</span><strong>{estimatedNetUsd(row.estimatedNet7d, positionSizeUsd)}</strong><small>{percent(row.estimatedNet7d)}</small></div>
    </header>
    <div className="scanner-metrics">
      <MetricTile label={t('scanner_metric_current_spread')} sub={<>{t('scanner_spread_mean')} {percent(row.meanSpread7d)} {!row.priceIsLive && <span className="scanner-non-live-tag">{t('scanner_price_not_live')}</span>}</>}><span className={valueClass(row.currentSpread)}>{percent(row.currentSpread)}</span></MetricTile>
      <MetricTile label={t('scanner_metric_cost')} sub={row.costIsLive ? t('scanner_cost_live') : t('scanner_cost_fixed')}>{plainPercent(row.roundTripCost ?? fixedRoundTripCost)}</MetricTile>
      <MetricTile label={t('scanner_metric_duration')} sub={<>{t('24H')} {percent(row.realized24h)} · {t('7D')} {percent(row.realized7d)}</>}>{formatPositiveHours(row.positiveHours, row.positiveHoursCapped, t)}</MetricTile>
      <MetricTile label={t('scanner_metric_score')} sub={<>{t('scanner_win_rate')} {backtest.winRate}%</>}>{row.score}/5</MetricTile>
    </div>
    <footer className="scanner-open-card-footer"><button type="button" className="scanner-open-button-primary" onClick={() => onOpenStrategy(row)}>{t('Open Strategy')}</button></footer>
  </article>;
}

function SortButton({ label, sortKey, currentKey, direction, onSort, t }: { label: string; sortKey: ScannerSortKey; currentKey: ScannerSortKey; direction: ScannerSortDirection; onSort: (key: ScannerSortKey) => void; t: (key: string) => string }) {
  const active = currentKey === sortKey;
  return <button type="button" className="scanner-sort-button" data-sort-direction={active ? direction : 'none'} onClick={() => onSort(sortKey)} aria-label={`${t('scanner_sort_by')} ${label}`}>{label}</button>;
}

function CompactSection({ verdict, groups, expandedPair, groupKeys, onTogglePair, onToggleGroup, sortKey, sortDirection, onSort, fixedRoundTripCost, positionSizeUsd, t }: { verdict: SectionVerdict; groups: Array<{ row: ScannerResult; hidden: boolean; hiddenRows: ScannerResult[] }>; expandedPair: string | null; groupKeys: ReadonlySet<string>; onTogglePair: (pairKey: string) => void; onToggleGroup: (asset: string) => void; sortKey: ScannerSortKey; sortDirection: ScannerSortDirection; onSort: (key: ScannerSortKey) => void; fixedRoundTripCost: number; positionSizeUsd: number; t: (key: string) => string }) {
  const renderRow = ({ row, hidden, hiddenRows }: { row: ScannerResult; hidden: boolean; hiddenRows: ScannerResult[] }) => {
    const expanded = expandedPair === row.pairKey;
    const backtest = scoreBacktest(row.score);
    const target = row.targetSpread ?? row.meanSpread7d;
    const groupExpanded = groupKeys.has(row.asset);
    const reason = scannerReasonText(row, t);
    return <Fragment key={row.pairKey}>
      <tr tabIndex={0} className={`scanner-compact-row ${hidden ? 'scanner-row-hidden-pair ' : ''}${expanded ? 'expanded' : ''}`} onClick={() => onTogglePair(row.pairKey)} onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onTogglePair(row.pairKey); } }}>
        <td className="scanner-col-asset"><div className="scanner-compact-asset"><strong>{row.asset}</strong>{intervalsDiffer(row) && <small className="scanner-interval-tag">{intervalLabel(row.shortFundingIntervalHours)}/{intervalLabel(row.longFundingIntervalHours)}</small>}</div><span className="scanner-compact-legs">{t('short')} {venueName(row.shortVenue)} · {t('long')} {venueName(row.longVenue)}</span>{reason && <span className="scanner-reason">{reason}</span>}{row.cooling && row.reason?.code !== 'cooling' && <span className="scanner-cooling" title={t('scanner_detail_cooling')}>{t('Cooling')}</span>}{!hidden && <GroupButton hiddenRows={hiddenRows} expanded={groupExpanded} onToggle={() => onToggleGroup(row.asset)} t={t} />}</td>
        <td data-label={t('Est. 7d net')} className={`scanner-col-estimate ${netClass(row)}`}><strong>{estimatedNetUsd(row.estimatedNet7d, positionSizeUsd)}</strong><small>{percent(row.estimatedNet7d)}</small></td>
        <td data-label={t('Spread')} className={`scanner-col-spread ${valueClass(row.currentSpread)}`}><strong>{percent(row.currentSpread)}</strong><small>{t('scanner_spread_target_prefix')}{percent(target)} {!row.priceIsLive && <span className="scanner-non-live-tag">{t('scanner_price_not_live')}</span>}</small></td>
        <td data-label={t('Score')} className="scanner-col-score"><div className="scanner-score-bar" role="group" aria-label={`${t('Score')} ${row.score}/5`}>{CHECK_KEYS.map((key, index) => { const label = scoreCheckLabel(row, key, t); return <span key={key} className={row.checks[key] ? 'pass' : 'fail'} role="img" aria-label={`${CHECK_MARKS[index]} ${label}`} title={`${CHECK_MARKS[index]} ${label}`}></span>; })}</div><small className="scanner-score-meta">{t('scanner_win_rate')} {backtest.winRate}% · {t('scanner_duration')} {formatPositiveHours(row.positiveHours, row.positiveHoursCapped, t)}</small></td>
        <td className="scanner-col-action"><button type="button" className="scanner-view-button" aria-expanded={expanded} onClick={(event) => { event.stopPropagation(); onTogglePair(row.pairKey); }}>{t('scanner_view')}</button></td>
      </tr>
      {expanded && <tr className="scanner-details-row"><td className="scanner-col-details" colSpan={5}><ScannerDetails row={row} fixedRoundTripCost={fixedRoundTripCost} t={t} /></td></tr>}
    </Fragment>;
  };
  return <table className="scanner-compact-table">
    <caption className="sr-only">{t(`scanner_section_${verdict}`)}</caption>
    <thead><tr><th className="scanner-col-asset" scope="col"><SortButton label={t('Asset / pair')} sortKey="asset" currentKey={sortKey} direction={sortDirection} onSort={onSort} t={t} /></th><th className="scanner-col-estimate" scope="col"><SortButton label={t('Est. 7d net')} sortKey="estimatedNet7d" currentKey={sortKey} direction={sortDirection} onSort={onSort} t={t} /></th><th className="scanner-col-spread" scope="col"><SortButton label={t('Spread')} sortKey="currentSpread" currentKey={sortKey} direction={sortDirection} onSort={onSort} t={t} /></th><th className="scanner-col-score" scope="col"><div className="scanner-sort-pair"><SortButton label={t('Score')} sortKey="score" currentKey={sortKey} direction={sortDirection} onSort={onSort} t={t} /><SortButton label={t('scanner_duration')} sortKey="positiveHours" currentKey={sortKey} direction={sortDirection} onSort={onSort} t={t} /></div></th><th className="scanner-col-action" scope="col"><span className="sr-only">{t('scanner_view')}</span></th></tr></thead>
    <tbody>{groups.map(renderRow)}</tbody>
  </table>;
}

function ExplanatoryPanel({ t }: { t: (key: string) => string }) {
  return <div className="scanner-legend-panel" aria-label={t('scanner_legend_label')}>
    <div className="scanner-legend-checks">{CHECK_KEYS.map((key, index) => <p key={key}><b>{CHECK_MARKS[index]}</b><span>{t(`scanner_check_${key}`)}</span></p>)}</div>
    <div className="scanner-legend-meanings"><p><b className="scanner-verdict verdict-可开">{t('可开')}</b>{t('scanner_legend_open')}</p><p><b className="scanner-verdict verdict-等价差">{t('等价差')}</b>{t('scanner_legend_spread')}</p><p><b className="scanner-verdict verdict-观察">{t('观察')}</b>{t('scanner_legend_watch')}</p><p><b className="scanner-cooling">{t('Cooling')}</b>{t('scanner_legend_cooling')}</p></div>
  </div>;
}

function ScannerStats({ response, coverageText, t }: { response: ScannerResponse | null; coverageText: string; t: (key: string) => string }) {
  if (!response?.lastRunAt || !response.diagnostics) return null;
  return <details className="scanner-summary"><summary>{t('scanner_stats_title')}</summary><div className="scanner-summary-grid"><div className="scanner-funnel"><strong>{t('scanner_funnel')}</strong><span>{t('scanner_funnel_candidates')} {response.diagnostics.candidatePairs} → {t('scanner_funnel_data')} {response.diagnostics.dataAvailablePairs} → {t('scanner_funnel_scored')} {response.diagnostics.scoredPairs} → {t('scanner_funnel_listed')} {response.diagnostics.listedPairs}</span></div><div><strong>{t('scanner_stats_outcomes')}</strong><span>{t('scanner_outcome_open')} {response.diagnostics.outcomes.open} · {t('scanner_outcome_spread')} {response.diagnostics.outcomes.spread} · {t('scanner_outcome_watch')} {response.diagnostics.outcomes.watch}</span></div><div className="scanner-summary-wide"><strong>{t('scanner_stats_exclusions')}</strong><span>{t('scanner_exclusion_oi')} {response.diagnostics.exclusions.missingOi} · {t('data_unavailable')} {response.diagnostics.exclusions.dataUnavailable} · {t('scanner_exclusion_history')} {response.diagnostics.exclusions.insufficientHistory} · {t('scanner_exclusion_gap')} {response.diagnostics.exclusions.dataGap} · {t('scanner_exclusion_price')} {response.diagnostics.exclusions.missingPrice} · {t('scanner_exclusion_range')} {response.diagnostics.exclusions.priceRange} · {t('scanner_exclusion_entry')} {response.diagnostics.exclusions.belowEntryGate}</span></div><div className="scanner-summary-wide"><strong>{t('scanner_oi_coverage')}</strong><span>{coverageText || '—'}</span></div></div></details>;
}

function SectionHeading({ verdict, count, hint, t }: { verdict: SectionVerdict; count: number; hint?: string; t: (key: string) => string }) {
  return <div className="scanner-section-heading"><div><h2>{t(`scanner_section_${verdict}`)}</h2><span>{count} {t('scanner_pair_unit')}</span></div>{hint && <p>{hint}</p>}</div>;
}

export function ScannerView({ onOpenStrategy }: { onOpenStrategy: (prefill: PairedPositionPrefill) => void }) {
  const { t } = useLanguage();
  const [response, setResponse] = useState<ScannerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [expandedPair, setExpandedPair] = useState<string | null>(null);
  const [expandedAssets, setExpandedAssets] = useState<Set<string>>(() => new Set());
  const [verdictFilter, setVerdictFilter] = useState<'all' | SectionVerdict>('all');
  const [venue, setVenue] = useState('all');
  const [minScore, setMinScore] = useState(0);
  const [sortKey, setSortKey] = useState<ScannerSortKey>('score');
  const [sortDirection, setSortDirection] = useState<ScannerSortDirection>('desc');
  const [legendOpen, setLegendOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => api.scanner().then(setResponse).catch((cause) => setError(cause instanceof ApiError ? cause.code : 'Backend unavailable')).finally(() => setLoading(false)), []);
  const scanning = response?.progress.status === 'running';

  useEffect(() => { void refresh(); const timer = window.setInterval(() => { void refresh(); }, scanning ? 1_000 : 30_000); return () => window.clearInterval(timer); }, [refresh, scanning]);

  const run = async () => {
    if (!response) return;
    setRunning(true); setError(null);
    try { setResponse(await api.runScanner(response.csrfToken)); } catch (cause) { setError(cause instanceof ApiError ? apiErrorMessage(cause) : 'scanner_run_failed'); } finally { setRunning(false); }
  };
  const saveSettings = async (settings: ScannerSettings) => { if (!response) return; setResponse(await api.updateScannerSettings(settings, response.csrfToken)); setSettingsOpen(false); };
  const filteredRows = useMemo(() => (response?.results ?? []).filter((row) => (venue === 'all' || row.shortVenue === venue || row.longVenue === venue) && row.score >= minScore), [minScore, response, venue]);
  const counts = useMemo(() => scannerSectionCounts(filteredRows), [filteredRows]);
  const activeSections = useMemo(() => verdictFilter === 'all' ? SECTION_VERDICTS : [verdictFilter], [verdictFilter]);
  const onePairPerAsset = response?.settings.onePairPerAsset ?? DEFAULT_SETTINGS.onePairPerAsset;
  const fixedRoundTripCost = response?.settings.roundTripCost ?? DEFAULT_SETTINGS.roundTripCost;
  const positionSizeUsd = response?.settings.positionSizeUsd ?? DEFAULT_SETTINGS.positionSizeUsd;
  const groupForSection = (section: SectionVerdict) => {
    const rows = filteredRows.filter((row) => row.verdict === section);
    // Openable pairs are never collapsed and keep their own order: best score, then best estimate.
    if (section === '可开') return groupScannerRows(rows, false, new Set());
    const assets = new Set([...expandedAssets].filter((key) => key.startsWith(`${section}:`)).map((key) => key.slice(section.length + 1)));
    return groupScannerRows(rows, onePairPerAsset, assets, sortKey, sortDirection);
  };
  const togglePair = (pairKey: string) => setExpandedPair((current) => current === pairKey ? null : pairKey);
  const toggleGroup = (section: SectionVerdict, asset: string) => setExpandedAssets((current) => { const key = `${section}:${asset}`; const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const sort = (key: ScannerSortKey) => { if (sortKey === key) setSortDirection((current) => current === 'asc' ? 'desc' : 'asc'); else { setSortKey(key); setSortDirection(key === 'asset' ? 'asc' : 'desc'); } };
  const openStrategy = (row: ScannerResult) => onOpenStrategy({ asset: row.asset, shortVenue: safeVenue(row.shortVenue), longVenue: safeVenue(row.longVenue), executionMethod: 'Maker–Taker', makerLeg: row.makerVenue === row.shortVenue ? 'left' : 'right' });
  const progress = response?.progress;
  const progressPercent = progress && progress.total > 0 ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
  const coverageText = response?.openInterestCoverage?.map((item) => `${venueName(item.venue)} ${item.covered}/${item.total}`).join(' · ') ?? '';
  const freshnessRows = response?.dataFreshness ?? [];
  const newestDataAt = freshnessRows.flatMap((row) => [row.newestFundingAt, row.newestCandleAt, row.newestOpenInterestAt]).filter((value): value is string => Boolean(value)).sort().at(-1);
  const dataStatus = scannerDataStatus(freshnessRows, response?.refreshProgress.status ?? 'idle', t);
  const neverScanned = !response?.lastRunAt && progress?.status === 'idle';
  const emptyState = loading ? t('Loading scanner…') : error ? t(error) : neverScanned ? t('scanner_empty_never') : scanning ? t('scanner_empty_loading') : null;
  const hasScannedResults = Boolean(response?.lastRunAt && response.results.length > 0);

  return <main className="scanner-page" aria-labelledby="scanner-title">
    <section className="scanner-hero"><div className="scanner-hero-main"><div className="scanner-title-row"><h1 id="scanner-title">{t('Opportunity scanner')}</h1><span className="scanner-readonly-chip">{t('scanner_readonly_chip')}</span></div><p>{t('scanner_description_short')}</p></div><div className="scanner-hero-actions"><button type="button" onClick={() => setSettingsOpen(true)}>{t('Scanner settings')}</button><button type="button" className="scanner-run-button telegram-primary-button" disabled={running || scanning} onClick={() => void run()}>{running || scanning ? t('Scanning…') : t('Scan now')}</button></div></section>
    <section className="scanner-toolbar" aria-label={t('Scanner filters')}>
      <div className="scanner-segmented-filter" role="group" aria-label={t('Verdict')}><button type="button" aria-pressed={verdictFilter === 'all'} onClick={() => setVerdictFilter('all')}>{t('All')} {counts['可开'] + counts['等价差'] + counts['观察'] + counts['不列']}</button>{SECTION_VERDICTS.filter((section) => section !== '不列' || counts['不列'] > 0).map((section) => <button key={section} type="button" aria-pressed={verdictFilter === section} onClick={() => setVerdictFilter(section)}>{t(section)} {counts[section]}</button>)}</div>
      <label className="scanner-filter-select"><span>{t('Venue')}</span><select value={venue} onChange={(event) => setVenue(event.target.value)}><option value="all">{t('All')}</option>{['GATE', 'BINANCE', 'OKX', 'BYBIT', 'KRAKEN', 'DERIBIT', 'HYPERLIQUID', 'LIGHTER'].map((item) => <option key={item} value={item}>{venueName(item)}</option>)}</select></label>
      <label className="scanner-filter-select"><span>{t('Minimum score')}</span><select value={minScore} onChange={(event) => setMinScore(Number(event.target.value))}><option value="0">0/5</option><option value="1">1/5</option><option value="2">2/5</option><option value="3">3/5</option><option value="4">4/5</option><option value="5">5/5</option></select></label>
      <button type="button" className="scanner-explain-button" aria-expanded={legendOpen} onClick={() => setLegendOpen((current) => !current)}>{t('scanner_explanation')}</button>
      {legendOpen && <ExplanatoryPanel t={t} />}
    </section>
    <section className="scanner-status" aria-live="polite"><span>{t('Last scan')}: {response?.lastRunAt ? new Date(response.lastRunAt).toLocaleString() : '—'}</span><span>{t('Next scan')}: {response?.nextRunAt ? new Date(response.nextRunAt).toLocaleString() : '—'}</span><span className={dataStatus.includes(t('scanner_temporarily_limited')) ? 'negative' : ''}>{dataStatus}{newestDataAt && <> · {t('scanner_data_updated')} {new Date(newestDataAt).toLocaleString()}</>}</span>{(scanning || response?.refreshProgress.status === 'running') && <span className="scanner-inline-progress"><span>{scanning ? `${progress?.completed ?? 0}/${progress?.total ?? 0}` : `${response?.refreshProgress.completed ?? 0}/${response?.refreshProgress.total ?? 0}`}</span><i style={{ width: `${scanning ? progressPercent : response?.refreshProgress.total ? Math.round((response.refreshProgress.completed / response.refreshProgress.total) * 100) : 0}%` }} /></span>}</section>
    {emptyState && (error || filteredRows.length === 0) && <div className="scanner-empty" role="status">{emptyState}</div>}
    {!emptyState && response?.lastRunAt && verdictFilter !== '可开' && (verdictFilter === 'all' ? filteredRows.length : counts[verdictFilter]) === 0 && <div className="scanner-empty" role="status">{t('scanner_empty_none')}</div>}
    {(filteredRows.length > 0 || (!emptyState && verdictFilter === '可开')) && activeSections.map((section) => {
      const groups = groupForSection(section);
      const sectionRowsExist = filteredRows.some((row) => row.verdict === section);
      if (!sectionRowsExist && section === '可开' && hasScannedResults) return <section key={section} className="scanner-section scanner-section-open"><SectionHeading verdict={section} count={counts[section]} t={t} /><p className="scanner-section-empty">{t('scanner_summary_current')}</p></section>;
      if (!sectionRowsExist) return null;
      if (section === '可开') return <section key={section} className="scanner-section scanner-section-open"><SectionHeading verdict={section} count={counts[section]} t={t} /><div className="scanner-open-grid">{groups.map(({ row }) => <OpenableCard key={row.pairKey} row={row} onOpenStrategy={openStrategy} fixedRoundTripCost={fixedRoundTripCost} positionSizeUsd={positionSizeUsd} t={t} />)}</div></section>;
      return <section key={section} className={`scanner-section scanner-section-${section === '等价差' ? 'spread' : section === '观察' ? 'watch' : 'excluded'}`}><SectionHeading verdict={section} count={counts[section]} hint={section === '等价差' ? t('scanner_section_spread_hint') : undefined} t={t} /><CompactSection verdict={section} groups={groups} expandedPair={expandedPair} groupKeys={new Set([...expandedAssets].filter((key) => key.startsWith(`${section}:`)).map((key) => key.slice(section.length + 1)))} onTogglePair={togglePair} onToggleGroup={(asset) => toggleGroup(section, asset)} sortKey={sortKey} sortDirection={sortDirection} onSort={sort} fixedRoundTripCost={fixedRoundTripCost} positionSizeUsd={positionSizeUsd} t={t} /></section>;
    })}
    <ScannerStats response={response} coverageText={coverageText} t={t} />
    {(scanning || response?.refreshProgress.status === 'running') && <small className="sr-only">{t(scanning ? (progress?.phase ?? 'scanner_phase_catalog') : response?.refreshProgress.phase ?? 'scanner_refresh_idle')}</small>}
    {settingsOpen && response && <SettingsDialog settings={response.settings} onClose={() => setSettingsOpen(false)} onSave={saveSettings} />}
  </main>;
}
